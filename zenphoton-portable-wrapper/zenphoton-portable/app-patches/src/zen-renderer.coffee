#
#   Zen Photon Garden.
#
#   Copyright (c) 2013 Micah Elizabeth Scott <micah@scanlime.org>
#
#   Permission is hereby granted, free of charge, to any person
#   obtaining a copy of this software and associated documentation
#   files (the "Software"), to deal in the Software without
#   restriction, including without limitation the rights to use,
#   copy, modify, merge, publish, distribute, sublicense, and/or sell
#   copies of the Software, and to permit persons to whom the
#   Software is furnished to do so, subject to the following
#   conditions:
#
#   The above copyright notice and this permission notice shall be
#   included in all copies or substantial portions of the Software.
#
#   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
#   EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
#   OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
#   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
#   HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
#   WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
#   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
#   OTHER DEALINGS IN THE SOFTWARE.
#

class Segment
    # @ior is the index of refraction. It only has an optical effect when the
    # segment is transmissive (the worker refracts on the transmissive branch).
    # Default 1.5 matches the IOR slider's midpoint; 1.0 would mean no bending.
    constructor: (@x0, @y0, @x1, @y1, @diffuse, @reflective, @transmissive, @ior = 1.5) ->

    length: ->
        dx = @x1 - @x0
        dy = @y1 - @y0
        return Math.sqrt(dx*dx + dy*dy)


class Renderer
    # Frontend for running raytracing work on several worker threads, and plotting
    # the results on a Canvas. Uses worker threads for everything.

    # How many threads to use? Performance will suffer if this is higher than the
    # actual number of CPU cores available, and we'll be underutilizing the CPU if it's lower.
    # Aside from tuning this based on runtime profiling, there's not much we can do. Currently
    # hardcoding to 2 as a conservative default.

    kNumBatchWorkers = 2

    # Performance constants for scaling batch sizes. Batch sizes are specified as an expected
    # rendering duration or expected frame rate. This is scaled by the actual peak rendering
    # speed to yield number of rays per batch.

    kInteractiveTargetFPS = 60      # Rough target in FPS for interactive raytracing
    kMinBatchRays = 100             # Below this, the ratio of work to overhead is terrible.
    kMinBatchSeconds = 0.1          # Smallest batch workload, in estimated seconds
    kMaxBatchSeconds = 4.0          # Longest batch workload, in estimated seconds
    kBatchSizeFactor = 0.1          # Scale factor for total rays traced -> batch size

    # Spectral band decomposition (mirrors the worker). Each band requires a
    # subset of the light's RGB channels (product rule); a band is active only
    # when all its required channels are > 0. Used only to compute how many
    # bands a ray will trace, so batch ray counts can be scaled by the real
    # per-ray work (dispersion ON traces one path per active band).
    BAND_NEEDS_RG = [
        [true,  false, false],  # red:    R
        [true,  false, false],  # orange: R
        [true,  true,  false],  # yellow: R*G
        [false, true,  false],  # green:  G
        [false, true,  true ],  # cyan:   G*B
        [false, false, true ],  # blue:   B
    ]

    callback: () ->

    constructor: (canvasId) ->
        @canvas = document.getElementById(canvasId)
        @canvas.addEventListener('resize', (e) => @resize())
        # Also react to window-level resizes so the canvas keeps filling the
        # window as it is resized or maximized (dynamic sizing).
        window.addEventListener('resize', (e) => @resize())
        # Entering/leaving fullscreen can fire the window 'resize' event before
        # the layout has settled, leaving the canvas backing store at stale
        # dimensions and stretching the rendered scene. Re-run resize() on
        # fullscreen transitions (and once more after layout, via rAF) so the
        # canvas always matches the workspace size.
        fullscreenChange = ->
            requestAnimationFrame => @resize()
        document.addEventListener('fullscreenchange', fullscreenChange)
        document.addEventListener('webkitfullscreenchange', fullscreenChange)

        # We create one 'interactive' worker (where we do accumulation and merges).
        # All other workers are 'batch' workers, which perform bulk background rendering.

        @chooseWorker()
        @interactive = @newWorker()
        @batch = (@newWorker() for i in [1 .. kNumBatchWorkers] by 1)

        # Cookies for keeping track of in-flight changes while rendering
        @latestCookie = 1

        # Realistic but conservative speed estimate;
        # this determines how fast the batch size will initially ramp up.
        @speedEstimate = 5000

        @segments = []
        @lenses = []
        @previewLens = null
        @exposure = 0.5
        @running = false
        @showSegments = 0

        # Initialize the light source to null so resize()'s `@lightX == null`
        # check (compiled as === null) is true on the first call. Without this,
        # @lightX is undefined, undefined === null is false, and resize() takes
        # the moveLight([undefined, undefined]) branch, producing NaN light
        # coordinates and a black canvas with no light.
        @lightX = null
        @lightY = null

        # Light source color (RGB in [0,1]) and the dispersion toggle.
        # Default to white light with dispersion ON so the multi-band rainbow
        # is visible through lenses on load. Dispersion OFF keeps a single
        # shared IOR for all bands (light still refracts/bends, but does not
        # split into a spectrum). Refraction/Snell's law is always active.
        @lightColor = [1.0, 1.0, 1.0]
        @dispersion = true

        @resize()

    browserSupported: ->
        # Does this browser have the features we need?

        # Canvas
        return false unless @canvas   
        return false unless @canvas.getContext
        return false unless @canvas.getContext('2d')

        # Web Workers
        return false unless Worker

        # Typed Arrays
        return false unless Uint8ClampedArray
        return false unless Uint32Array

        # Good to go!
        return true

    trimSegments: ->
        # Remove any very small segments from the end of our list

        while @segments.length
            s = @segments.pop()
            if s.length() > 0.1
                @segments.push(s)
                return
        return

    chooseWorker: ->
        # Choose a variant of our worker implementation.
        #
        # The asm.js worker was historically faster on Chrome, but asm.js is no
        # longer supported by modern V8/Chromium (it runs as plain, unoptimized
        # JavaScript), so the asm.js worker no longer gives a speed advantage and
        # only adds a second code path to maintain. Always use the plain JavaScript
        # worker; lens optics live in exactly one place.
        @workerURI = 'rayworker.js'

    newWorker: ->
        w = new Worker(@workerURI)
        w._numPending = 0
        w._cookie = 0
        w.addEventListener 'message', (event) =>
            w = event.target
            msg = event.data

            # The worker just finished something!
            w._numPending--
            w._cookie = msg.cookie

            if msg.job == 'render' or msg.job == 'firstTrace'
                # An image is done rendering. Store it, and notify the UI.

                @raysTraced = msg.raysTraced
                @pixelImage.data.set new Uint8ClampedArray msg.pixels
                @updateSpeedEstimate()

                # Redraw the canvas and update our UI.
                @redraw()
                @callback()

            else if msg.job == 'trace'

                # Another thread finished tracing. Send the results to the interactive thread's accumulator,
                # and ask for an async render so we can see the results. Transfer ownership of the temporary
                # array, so we can send it from rendering thread to interactive thread without copying it.

                @interactive.postMessage($.extend(msg, {'job': 'accumulate'}), [msg.counts])
                @asyncRender()

            # Can we begin a firstTrace now?
            if @interactive._numPending == 0 and @interactive._cookie < @latestCookie
                @firstTrace()

            # Any async rendering to do?
            if @interactive._numPending == 0 and @needAsyncRender
                @asyncRender()

            # Can we start any new batch jobs? We only run new batch jobs if the interactive worker is idle.
            # This is lower priority than the above tasks; if we start an async render, for example, no batch jobs
            # will start until that completes.

            if @interactive._numPending == 0
                @startBatchJobs()

        return w

    stop: ->
        @running = false

    start: ->
        @running = true

    resize: ->
        # Set up our canvas
        @width = @canvas.clientWidth
        @height = @canvas.clientHeight

        # The canvas lives inside #rightColumn, which is display:none until the
        # UI is revealed by the constructor (fadeIn). With a hidden canvas the
        # client dimensions are 0, and getImageData(0, 0, 0, 0) throws an
        # IndexSizeError that would abort the Renderer constructor and leave a
        # blank screen. Defer the real canvas setup until the column is visible;
        # the UI re-calls resize() right after revealing the columns.
        return if @width == 0 or @height == 0

        @canvas.width = @width
        @canvas.height = @height
        @ctx = @canvas.getContext('2d')

        # Create an ImageData that we'll use to transfer pixels back to the canvas
        @pixelImage = @ctx.getImageData(0, 0, @width, @height)

        # Keep the light where it is (clamped into the new bounds) so resizing
        # the window doesn't yank it back to the center. On a fresh start this
        # is equivalent to centering it.
        if @lightX == null
            @setDefaultLightSource()
        else
            @moveLight([@lightX, @lightY])

        @setDefaultWalls()

        # The worker's accumulator is sized to the canvas, so a resize requires
        # a fresh trace at the new dimensions. The cookie mechanism discards any
        # in-flight trace from the old size.
        @clear()

    setDefaultLightSource: ->
        @lightX = @width / 2
        @lightY = @height / 2

    isDefaultLightSource: ->
        return @lightX == @width / 2 and @lightY == @height / 2

    moveLight: (xy) ->
        @lightX = Math.min( @width - 2, Math.max( 1, xy[0] ))
        @lightY = Math.min( @height - 2, Math.max( 1, xy[1] ))

    setDefaultWalls: ->
        @walls = [
            new Segment(0, 0, @width-1, 0, 0,0,0),
            new Segment(0, 0, 0, @height-1, 0,0,0),
            new Segment(@width-1, @height-1, @width-1, 0, 0,0,0),
            new Segment(@width-1, @height-1, 0, @height-1, 0,0,0),
        ]

    sceneMessage: (args) ->
        return $.extend args,
            width: @width
            height: @height
            lightX: @lightX
            lightY: @lightY
            exposure: @exposure
            lightColor: @lightColor
            dispersion: @dispersion
            segments: @walls.concat(@segments)
            lenses: @lenses
            cookie: @latestCookie

    bandCount: ->
        # Number of spectral bands a single ray will trace for the current
        # light color + dispersion. Dispersion OFF -> 1 band (one colored
        # path, shared IOR). ON -> the count of bands whose constituent
        # primaries are all present in the light color (the worker's product
        # decomposition). Used to scale batch ray counts: each ray does
        # `bandCount` times the work, so casting `bandCount` times the rays
        # restores the original visual density and progressive fill-in.
        return 1 unless @dispersion
        lr = @lightColor[0] or 0.0
        lg = @lightColor[1] or 0.0
        lb = @lightColor[2] or 0.0
        n = 0
        for needs in BAND_NEEDS_RG
            intensity = 1.0
            if needs[0]
                intensity *= lr
            if needs[1]
                intensity *= lg
            if needs[2]
                intensity *= lb
            n++ if intensity > 0.0
        return n

    startBatchJobs: ->
        # Start longer-running batch rendering jobs on worker threads that are idle.

        # Scale batches of work so they get longer after the image has settled.
        # Multiply by the active band count: each ray traces one path per band,
        # so `bandCount` rays are needed to restore the original visual density
        # (and the progressive fill-in) that a single-band ray used to provide.
        numRays = 0 | Math.min(kMaxBatchSeconds * @speedEstimate,
                      Math.max(kMinBatchRays,
                      Math.max(kMinBatchSeconds * @speedEstimate, @raysTraced * kBatchSizeFactor))) * @bandCount()

        for w in @batch
            continue if w._numPending
            w._numPending++
            w.postMessage @sceneMessage
                job: 'trace'
                numRays: numRays

    clear: ->
        # Clear the histogram, and start rendering an updated version of our scene
        # in a small interactive batch. This will get our 'interactive' worker onto
        # the latest cookie and reset its histogram. This can take some time, so if
        # the worker is already busy we'll defer this until it becomes idle. This is
        # important to prevent interactive udpates from piling up.

        # Don't start a trace before the scene is set up. resize() (deferred until
        # the UI is visible) sets @walls and the canvas; until then, posting a
        # trace would throw inside sceneMessage() (which reads @walls) -- but
        # firstTrace() has already incremented the interactive worker's
        # _numPending, so the throw leaves it incremented-but-unsatisfied. That
        # permanently blocks every later clear()/asyncRender(), producing a blank
        # canvas with no light, no drawing, and no slider response. Bail out early
        # so no message is sent and _numPending stays 0.
        return unless @walls

        @latestCookie++
        @startTime = new Date

        # Start working immediately?
        if @interactive._numPending == 0
            @firstTrace()

    firstTrace: ->
        # Begin the first trace on a new scene. This should be performed when
        # the interactive worker's cookie is out of date.

        # No scene to trace until resize() has set up the walls/canvas. Guard
        # here (not just in clear()) so a call before the scene exists can never
        # increment _numPending and then throw in sceneMessage(), which would
        # leave the worker permanently busy.
        return unless @walls

        # Scale our batch size to hit a target interactive frame rate. Multiply
        # by the active band count so each ray (which traces one path per band)
        # still paints enough pixels for a visible first frame.
        numRays = 0 | Math.max(kMinBatchRays, @speedEstimate / kInteractiveTargetFPS) * @bandCount()

        @interactive._numPending++
        @interactive.postMessage @sceneMessage
            job: 'firstTrace'
            numRays: numRays

    asyncRender: ->
        # Request an asynchronous rendering update, either immediately or once
        # the interactive thread becomes idle.

        # Same guard as firstTrace: never post a scene message before the scene
        # (walls) exists, or the throw in sceneMessage would strand _numPending.
        return unless @walls

        if @interactive._numPending == 0
            @interactive._numPending++
            @interactive.postMessage @sceneMessage
                job: 'render'
            @needAsyncRender = false
        else
            @needAsyncRender = true

    setExposure: (e) ->
        @exposure = e
        @asyncRender()

    setLightColor: (rgb) ->
        # Set the light's RGB color (array of three floats in [0,1]). The band
        # decomposition depends on the color, so the per-band histograms are
        # invalid and must be rebuilt -- a full re-trace (clear) is required.
        @lightColor = [rgb[0], rgb[1], rgb[2]]
        @clear()

    setDispersion: (enabled) ->
        # Toggle chromatic splitting. With dispersion ON each spectral band
        # refracts at its own wavelength-dependent IOR (a rainbow through
        # lenses); OFF all bands share the base IOR (light still bends, color
        # preserved). Either way the ray paths change, so re-trace.
        @dispersion = enabled
        @clear()

    toDataURL: (mime) ->
        # Return rendered image data

        # Canvas context only exists after resize() has run (deferred until the
        # UI is visible). If called before that, there is no rendered image to
        # export; bail out instead of throwing on undefined @ctx.
        return unless @ctx

        @ctx.putImageData(@pixelImage, 0, 0)
        return @canvas.toDataURL(mime)

    redraw: ->
        # Image data, as computed by our interactive worker

        # The canvas context and pixel buffer are only created by resize(),
        # which is deferred until the UI is visible (the columns start
        # display:none). redraw() is called from mouse/touch handlers and the
        # worker message loop, all of which require a visible canvas, but guard
        # here anyway so a call before resize() can never throw on undefined
        # @ctx or @pixelImage.
        return unless @ctx

        @ctx.putImageData(@pixelImage, 0, 0)

        # Draw lines over each segment in our scene
        if @showSegments
            @ctx.strokeStyle = '#ff8'
            @ctx.lineWidth = 3
            for s in @segments
                @ctx.beginPath()
                @ctx.moveTo(s.x0, s.y0)
                @ctx.lineTo(s.x1, s.y1)
                @ctx.stroke()

        # Draw lens bodies as clear glass: no border, no material color. The
        # lens is visible only through its faint neutral glass tint, and the
        # material is conveyed by the light (reflection/scatter/transmission),
        # not by color.
        #
        # Curvature is shown by the body shape, since a plain circle cannot
        # distinguish a converging lens from a diverging one: a convex lens
        # (f>0) is a solid filled circle (thick middle), a concave lens (f<0)
        # is a ring (hollow, caved-in middle). The light bending through each
        # lens is already drawn in the histogram (entry/exit segments), so the
        # optical curvature is visible alongside the shape.
        for lens in @lenses
            @drawLensBody lens

        # In-progress placement preview (drawn while dragging to create a new
        # lens, before it is committed to the scene). This is a transient
        # placement aid, not a committed lens, so it keeps a subtle stroke.
        if @previewLens
            @drawLensBody @previewLens, stroke: true

    drawLensBody: (lens, opts = {}) ->
        # Draw the lens as a clear-glass body with no border and no material
        # color (the material is shown by the light, not by color). The shape
        # encodes the curvature / focal length so it is readable at a glance.
        #
        # The lens is a body with two spherical surfaces ALONG the optical
        # axis: a front (entry) surface and a back (exit) surface. The
        # aperture (diameter) is PERPENDICULAR to the axis. Light traveling
        # along the axis refracts through both surfaces via Snell's law; the
        # curved surfaces + IOR determine the focal length. The optical axis
        # is PERPENDICULAR to the drag; the aperture lies ALONG the drag.
        #
        #   Convex (f >= 0): the two surfaces meet at the rim (x=0, y=±a) and
        #     bulge outward along the axis -- thick in the middle. Front surface
        #     sags to (-tt,0), back to (+tt,0).
        #   Concave (f < 0): the surfaces curve inward -- thin in the middle,
        #     with an edge thickness. Front surface sags to (-ct/2,0) (centre
        #     thickness ct), back to (+ct/2,0); edges at x=±rimX.
        #
        # The lens is oriented so its APERTURE lies along the drag
        # (x0,y0)->(x1,y1) and its optical axis is PERPENDICULAR to the
        # aperture. The geometry is built in a local frame (x along the
        # optical axis, y along the aperture) and the whole body is rotated so
        # the aperture aligns with the drag. The rotation angle is
        # atan2(-dx, dy): local-x (optical axis) maps to (dy, -dx)/L, i.e.
        # perpendicular to the drag, and local-y (aperture) maps to the drag
        # direction. This matches the ray tracer's local-frame transform, so
        # the visible shape and the light interaction always agree. (For a
        # symmetric biconvex/biconcave lens the +90/-90 choice is equivalent.)
        ctx = @ctx
        return unless ctx
        dx = lens.x1 - lens.x0
        dy = lens.y1 - lens.y0
        L = Math.sqrt(dx*dx + dy*dy)
        return if L <= 0
        cx = (lens.x0 + lens.x1) * 0.5
        cy = (lens.y0 + lens.y1) * 0.5
        angle = Math.atan2(-dx, dy)
        r = lens.r
        return if r <= 0

        f = lens.f or 0

        # Aperture half-width: the lens is ~L wide (along the drag, i.e.
        # along the aperture), with r as a minimum fallback. Sag tt
        # (half-thickness along the optical axis) grows with |f|, capped at
        # the aperture a (a hemisphere). A minimum sag ttFloor keeps the
        # circle math well-defined at f~0 (flat lens): the surfaces are
        # essentially flat planes.
        a = Math.max(L * 0.5, r)
        tt = a * Math.min(1.0, Math.abs(f) / 2500.0)
        if tt > a
            tt = a
        ttFloor = 0.5
        if tt < ttFloor
            ttEff = ttFloor
        else
            ttEff = tt

        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate(angle)
        if opts.stroke
            ctx.strokeStyle = '#fc8'
            ctx.lineWidth = 1.5
            ctx.setLineDash([])
        else
            ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
        ctx.beginPath()
        if f >= 0
            @_drawConvexLens ctx, a, ttEff
        else
            @_drawConcaveLens ctx, a, ttEff
        if opts.stroke
            ctx.stroke()
        else
            ctx.fill()
        ctx.restore()

    # Given a circle (cx,cy,R) and three points on it (start, end, mid),
    # return [startAngle, endAngle, anticlockwise] so that ctx.arc draws the
    # arc from start to end passing through mid. Picks the sweep direction by
    # which way around the circle reaches mid first, avoiding angle-wrap bugs.
    _arcParams: (cx, cy, R, pStart, pEnd, pMid) ->
        s = Math.atan2(pStart[1] - cy, pStart[0] - cx)
        e = Math.atan2(pEnd[1] - cy, pEnd[0] - cx)
        m = Math.atan2(pMid[1] - cy, pMid[0] - cx)
        n2 = 2 * Math.PI
        s = ((s % n2) + n2) % n2
        e = ((e % n2) + n2) % n2
        m = ((m % n2) + n2) % n2
        # Clockwise distances from start; if mid is reached before end going
        # clockwise, use clockwise (anticlockwise=false), else anticlockwise.
        dMid = (m - s + n2) % n2
        dEnd = (e - s + n2) % n2
        ac = dMid > dEnd
        return [s, e, ac]

    _drawConvexLens: (ctx, a, tt) ->
        # Biconvex in local frame: rims at (0,±a); the front surface sags to
        # (-tt,0), the back to (+tt,0). Circle through (0,±a) and (±tt,0):
        # centre (±c0,0), R = (a^2+tt^2)/(2tt), c0 = (a^2-tt^2)/(2tt).
        # Front surface is the LEFT arc (circle centre +c0), back the RIGHT
        # arc (circle centre -c0). Draw front arc top->bottom, then back arc
        # bottom->top, close.
        R = (a*a + tt*tt) / (2.0 * tt)
        c0 = (a*a - tt*tt) / (2.0 * tt)
        # Front arc: centre (c0,0), through (0,a),(-tt,0),(0,-a).
        p = @_arcParams(c0, 0, R, [0,a], [0,-a], [-tt,0])
        ctx.arc(c0, 0, R, p[0], p[1], p[2])
        # Back arc: centre (-c0,0), through (0,-a),(tt,0),(0,a).
        p = @_arcParams(-c0, 0, R, [0,-a], [0,a], [tt,0])
        ctx.arc(-c0, 0, R, p[0], p[1], p[2])
        ctx.closePath()


    _drawConcaveLens: (ctx, a, tt) ->
        # Biconcave in local frame: thin in the middle, thick at the edges.
        # Centre thickness ct, edge thickness et = 2*tt + ct, rim at x=±rimX.
        # Front surface passes through rim (-rimX,±a) and centre (-ct/2,0);
        # its circle centre is in the air (cxF < 0). Back is the mirror.
        ct = Math.max(1.0, a * 0.05)
        et = 2.0 * tt + ct
        rimX = et / 2.0
        # Front surface circle through (-rimX,a), (-rimX,-a), (-ct/2,0).
        cxF = (a*a + (et*et - ct*ct) / 4.0) / (ct - et)
        R = Math.abs(cxF + ct / 2.0)
        # Front arc: centre (cxF,0), through (-rimX,a),(-ct/2,0),(-rimX,-a).
        p = @_arcParams(cxF, 0, R, [-rimX,a], [-rimX,-a], [-ct/2,0])
        ctx.arc(cxF, 0, R, p[0], p[1], p[2])
        # Edge thickness: front-bottom rim -> back-bottom rim.
        ctx.lineTo(rimX, -a)
        # Back arc: centre (-cxF,0), through (rimX,-a),(ct/2,0),(rimX,a).
        p = @_arcParams(-cxF, 0, R, [rimX,-a], [rimX,a], [ct/2,0])
        ctx.arc(-cxF, 0, R, p[0], p[1], p[2])
        # Edge thickness: back-top rim -> front-top rim.
        ctx.lineTo(-rimX, a)
        ctx.closePath()

    elapsedSeconds: ->
        t = new Date()
        return (t.getTime() - @startTime.getTime()) * 1e-3

    raysPerSecond: ->
        return @raysTraced / @elapsedSeconds()

    updateSpeedEstimate: ->
        t = @elapsedSeconds()

        # Too soon to get a reliable measurement?
        return if t < 1.0

        # Low pass filter
        speed = @raysTraced / t
        @speedEstimate += (speed - @speedEstimate) * 0.1

    getState: ->
        # Return a deep copy of the scene so undo snapshots are independent of
        # later mutations. A shallow slice() would leave the Segment/lens
        # objects shared with the live scene, so editing a lens (curvature,
        # IOR, materials) after a checkpoint would mutate the snapshot too and
        # undo could never restore the original values.
        return [
            @exposure,
            (@cloneSegment(s) for s in @segments),
            (@cloneLens(l) for l in @lenses),
            @lightX,
            @lightY,
            @lightColor,
            @dispersion,
        ]

    cloneSegment: (s) ->
        # Preserve the Segment class (it has the length() method used by
        # trimSegments), but copy every field so it is independent.
        return new Segment(s.x0, s.y0, s.x1, s.y1, s.diffuse, s.reflective, s.transmissive, s.ior)

    cloneLens: (lens) ->
        return {
            x0: lens.x0
            y0: lens.y0
            x1: lens.x1
            y1: lens.y1
            r: lens.r
            f: lens.f
            ior: lens.ior
            diffuse: lens.diffuse
            reflective: lens.reflective
            transmissive: lens.transmissive
        }

    setState: (record) ->
        [
            @exposure,
            @segments,
            @lenses,
            @lightX,
            @lightY,
            @lightColor,
            @dispersion,
        ] = record
        # Backward-compat: older snapshots (5 elements) have no color/dispersion
        # fields; default to white light with dispersion off.
        @lightColor = [1.0, 1.0, 1.0] unless @lightColor
        @dispersion = false unless @dispersion
        @clear()

    getStateBlob: ->
        bytes = []
        # v4 adds the light color (3 bytes RGB) and the dispersion toggle
        # (1 byte) AFTER the lenses, so v0-v3 decoders (which stop after the
        # lens block) still parse v4 blobs cleanly. v3 adds per-lens material
        # fields; v2 (per-segment IOR), v1 (lenses, no segment IOR) and v0
        # (segments only) are still decodable below.
        formatVersion = 4

        push8 = (v) ->
            bytes.push(String.fromCharCode(v|0))

        push8F = (v) ->
            # Normalize a float from [0,1] to an 8-bit value
            push8(Math.max(0, Math.min(255, (v * 255)|0)))

        push16 = (v) ->
            push8(((v|0) >> 8) & 0xFF)
            push8((v|0) & 0xFF)

        push8(formatVersion)
        push16(@width)
        push16(@height)
        push16(@lightX)
        push16(@lightY)
        push8F(@exposure)
        push16(@segments.length)

        for s in @segments
            push16(s.x0)
            push16(s.y0)
            push16(s.x1)
            push16(s.y1)
            push8F(s.diffuse)
            push8F(s.reflective)
            push8F(s.transmissive)
            push8F(s.ior - 1.0)

        # Lenses: drag endpoints (x0,y0,x1,y1), radius (half-thickness,
        # unsigned), signed focal length f, ior (encoded as ior-1 so it fits
        # the 8-bit [0,1] float), and the lens's own material
        # (diffuse/reflective/transmissive). 16 bytes per lens.
        push16(@lenses.length)
        for lens in @lenses
            push16(lens.x0)
            push16(lens.y0)
            push16(lens.x1)
            push16(lens.y1)
            push16(lens.r)
            push16(lens.f)
            push8F(lens.ior - 1.0)
            push8F(lens.diffuse or 0.0)
            push8F(lens.reflective or 0.0)
            push8F(lens.transmissive or 1.0)

        # v4 trailing fields: light color (R, G, B as 8-bit [0,1]) and the
        # dispersion toggle (0 = off, 1 = on).
        push8F(@lightColor[0])
        push8F(@lightColor[1])
        push8F(@lightColor[2])
        push8(@dispersion ? 1 : 0)

        return bytes.join('')

    setStateBlob: (s) ->
        # Validate input before decoding: a malformed or truncated blob (from a
        # bad shared-link hash) must not throw during startup. Only a non-empty
        # string whose first byte is a known format version is decoded; anything
        # else is rejected silently, leaving the scene empty.
        return unless typeof s == 'string'
        return if s.length == 0
        formatVersion = s.charCodeAt(0)
        return unless formatVersion == 0 or formatVersion == 1 or formatVersion == 2 or formatVersion == 3 or formatVersion == 4
        if formatVersion == 0
            @setStateBlobV0(s)
        else if formatVersion == 1
            @setStateBlobV1(s)
        else if formatVersion == 2
            @setStateBlobV2(s)
        else if formatVersion == 3
            @setStateBlobV3(s)
            # v0-v3 blobs have no light color / dispersion fields. Default to
            # white light with dispersion off (faithful to the original
            # grayscale, undispersed rendering).
            @lightColor = [1.0, 1.0, 1.0]
            @dispersion = false
        else
            @setStateBlobV4(s)
        @clear()

    decode16: (s, n) ->
        # Decode a 16-bit signed big endian number from string 's' starting at location 'n'
        v = (s.charCodeAt(n) << 8) | s.charCodeAt(n + 1)
        if v & 0x8000
            v -= 0x10000
        return v

    decode8F: (s, n) ->
        # Decode an 8-bit value as a float in the range [0, 1]
        return s.charCodeAt(n) / 255.0

    setStateBlobV0: (s) ->
        @width = @decode16 s, 1
        @height = @decode16 s, 3
        @lightX = @decode16 s, 5
        @lightY = @decode16 s, 7
        @exposure = @decode8F s, 9
        numSegments = @decode16 s, 10

        o = 12
        @segments = []
        while numSegments > 0
            numSegments--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            diffuse = @decode8F s, o+8
            reflective = @decode8F s, o+9
            transmissive = @decode8F s, o+10

            o += 11
            @segments.push(new Segment(
                x0, y0, x1, y1, diffuse, reflective, transmissive))

    setStateBlobV1: (s) ->
        # v1 adds lenses after the segments (same segment layout as v0).
        @width = @decode16 s, 1
        @height = @decode16 s, 3
        @lightX = @decode16 s, 5
        @lightY = @decode16 s, 7
        @exposure = @decode8F s, 9
        numSegments = @decode16 s, 10

        o = 12
        @segments = []
        while numSegments > 0
            numSegments--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            diffuse = @decode8F s, o+8
            reflective = @decode8F s, o+9
            transmissive = @decode8F s, o+10

            o += 11
            @segments.push(new Segment(
                x0, y0, x1, y1, diffuse, reflective, transmissive))

        numLenses = @decode16 s, o
        o += 2
        @lenses = []
        while numLenses > 0
            numLenses--

            cx = @decode16 s, o+0
            cy = @decode16 s, o+2
            r = @decode16 s, o+4
            f = @decode16 s, o+6
            ior = 1.0 + @decode8F s, o+8

            o += 10
            # v1/v2 lenses have no material fields; default to fully
            # transmissive (plain refracting glass). Old lenses are stored as
            # a centre + radius; synthesize a horizontal drag-axis body of
            # length 2r so the new endpoint-based model (and the tracer) works.
            @lenses.push({
                x0: cx - r
                y0: cy
                x1: cx + r
                y1: cy
                r: r
                f: f
                ior: ior
                diffuse: 0.0
                reflective: 0.0
                transmissive: 1.0
            })

    setStateBlobV2: (s) ->
        # v2 is v1 plus a per-segment IOR field (12 bytes per segment).
        @width = @decode16 s, 1
        @height = @decode16 s, 3
        @lightX = @decode16 s, 5
        @lightY = @decode16 s, 7
        @exposure = @decode8F s, 9
        numSegments = @decode16 s, 10

        o = 12
        @segments = []
        while numSegments > 0
            numSegments--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            diffuse = @decode8F s, o+8
            reflective = @decode8F s, o+9
            transmissive = @decode8F s, o+10
            ior = 1.0 + @decode8F s, o+11

            o += 12
            @segments.push(new Segment(
                x0, y0, x1, y1, diffuse, reflective, transmissive, ior))

        numLenses = @decode16 s, o
        o += 2
        @lenses = []
        while numLenses > 0
            numLenses--

            cx = @decode16 s, o+0
            cy = @decode16 s, o+2
            r = @decode16 s, o+4
            f = @decode16 s, o+6
            ior = 1.0 + @decode8F s, o+8

            o += 10
            # v2 lenses have no material fields; default to fully transmissive.
            # Old centre+radius lenses are synthesized into a horizontal
            # drag-axis body of length 2r for the endpoint-based model.
            @lenses.push({
                x0: cx - r
                y0: cy
                x1: cx + r
                y1: cy
                r: r
                f: f
                ior: ior
                diffuse: 0.0
                reflective: 0.0
                transmissive: 1.0
            })

    setStateBlobV3: (s) ->
        # v3 stores lenses as drag endpoints + radius + focal length + ior +
        # material (16 bytes per lens); segments use the v2 12-byte layout.
        @width = @decode16 s, 1
        @height = @decode16 s, 3
        @lightX = @decode16 s, 5
        @lightY = @decode16 s, 7
        @exposure = @decode8F s, 9
        numSegments = @decode16 s, 10

        o = 12
        @segments = []
        while numSegments > 0
            numSegments--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            diffuse = @decode8F s, o+8
            reflective = @decode8F s, o+9
            transmissive = @decode8F s, o+10
            ior = 1.0 + @decode8F s, o+11

            o += 12
            @segments.push(new Segment(
                x0, y0, x1, y1, diffuse, reflective, transmissive, ior))

        numLenses = @decode16 s, o
        o += 2
        @lenses = []
        while numLenses > 0
            numLenses--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            r = @decode16 s, o+8
            f = @decode16 s, o+10
            ior = 1.0 + @decode8F s, o+12
            ld = @decode8F s, o+13
            lr = @decode8F s, o+14
            lt = @decode8F s, o+15

            o += 16
            @lenses.push({
                x0: x0
                y0: y0
                x1: x1
                y1: y1
                r: r
                f: f
                ior: ior
                diffuse: ld
                reflective: lr
                transmissive: lt
            })

    setStateBlobV4: (s) ->
        # v4 is v3 plus the trailing light color (3 bytes RGB) and dispersion
        # toggle (1 byte), read after the lens block.
        @width = @decode16 s, 1
        @height = @decode16 s, 3
        @lightX = @decode16 s, 5
        @lightY = @decode16 s, 7
        @exposure = @decode8F s, 9
        numSegments = @decode16 s, 10

        o = 12
        @segments = []
        while numSegments > 0
            numSegments--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            diffuse = @decode8F s, o+8
            reflective = @decode8F s, o+9
            transmissive = @decode8F s, o+10
            ior = 1.0 + @decode8F s, o+11

            o += 12
            @segments.push(new Segment(
                x0, y0, x1, y1, diffuse, reflective, transmissive, ior))

        numLenses = @decode16 s, o
        o += 2
        @lenses = []
        while numLenses > 0
            numLenses--

            x0 = @decode16 s, o+0
            y0 = @decode16 s, o+2
            x1 = @decode16 s, o+4
            y1 = @decode16 s, o+6
            r = @decode16 s, o+8
            f = @decode16 s, o+10
            ior = 1.0 + @decode8F s, o+12
            ld = @decode8F s, o+13
            lr = @decode8F s, o+14
            lt = @decode8F s, o+15

            o += 16
            @lenses.push({
                x0: x0
                y0: y0
                x1: x1
                y1: y1
                r: r
                f: f
                ior: ior
                diffuse: ld
                reflective: lr
                transmissive: lt
            })

        # Trailing v4 fields: light color RGB + dispersion toggle.
        @lightColor = [
            @decode8F s, o+0
            @decode8F s, o+1
            @decode8F s, o+2
        ]
        @dispersion = s.charCodeAt(o + 3) != 0

