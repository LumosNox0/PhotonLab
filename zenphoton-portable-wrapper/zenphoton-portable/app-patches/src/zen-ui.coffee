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


class UndoTracker
    constructor: (@renderer) ->
        @undoQueue = []
        @redoQueue = []

    checkpoint: ->
        # A new edit invalidates any redo history: clear the redo queue before
        # recording this checkpoint, so Redo cannot restore an obsolete state
        # after the user undoes and then makes a different edit.
        @redoQueue.length = 0
        @undoQueue.push(@checkpointData())

    checkpointData: ->
        return @renderer.getState()

    restore: (record) ->
        @renderer.setState(record)

    undo: ->
        if @undoQueue.length
            @redoQueue.push(@checkpointData())
            @restore(@undoQueue.pop())

    redo: ->
        if @redoQueue.length
            # Push current state onto the undo stack directly (not via
            # checkpoint(), which would wipe the redo queue we're about to
            # pop from), then restore the redo entry.
            @undoQueue.push(@checkpointData())
            @restore(@redoQueue.pop())


class GardenUI
    constructor: (canvasId) ->

        @renderer = new Renderer('histogramImage')
        @undo = new UndoTracker(@renderer)

        # Lens state: @ior is the index of refraction for the lens being drawn
        # or tuned; @activeLens is the lens currently being adjusted (faux-drag);
        # @placingLens is an in-progress right-drag placement (x0,y0 start).
        @ior = 1.5
        @activeLens = null
        @placingLens = null

        # First thing first, check compatibility. If we're good, hide the error message and show the help.
        # If not, bail out now.
        return unless @renderer.browserSupported()
        $('#notsupported').hide()
        $('#help').show()
        # Reveal the two-pane layout, then size the canvas to the now-visible
        # workspace. The Renderer constructor skipped resize() because the
        # columns were still display:none (zero dimensions); once fadeIn makes
        # them visible, run a real resize to set up the canvas and kick off the
        # initial trace.
        $('#leftColumn, #rightColumn').fadeIn(1000, () => @renderer.resize())

        # Set up our 'exposure' slider. All sliders are horizontal HSliders,
        # matching the material sliders. The numeric value is shown in a
        # .slider-val label on the right side of each slider.
        do (e = @exposureSlider = new HSlider $('#exposureSlider')) =>
            @setSliderValue(e, @renderer.exposure)
            e.valueChanged = (v) =>
                @renderer.setExposure(v)
                @showSliderValue(e, v.toFixed(2))
            e.beginChange = () => @undo.checkpoint()
            e.endChange = () => @updateLink()

        # Set up the 'ior' (index of refraction) slider. The slider range [0,1]
        # maps to ior [1.0, 2.0]. It sets the ior for whatever is being drawn or
        # tuned: the lens currently being tuned, or the line currently being
        # drawn. The ior only has an optical effect on transmissive lines/lenses
        # (the worker refracts on the transmissive branch), so a non-transmissive
        # line's ior is simply ignored.
        #
        # The slider is "static": valueChanged fires on every mousemove during a
        # drag and only updates the target ior -- it does not re-trace the
        # scene, which would drag the ior around and re-render on every pixel
        # of movement. The ior is applied to the active lens or the segment
        # being drawn on endChange, when the drag finishes.
        do (i = @iorSlider = new HSlider $('#iorSlider')) =>
            @setSliderValue(i, @ior - 1.0)
            i.valueChanged = (v) =>
                @ior = 1.0 + v
                @showSliderValue(i, @ior.toFixed(2))
            i.beginChange = () => @undo.checkpoint()
            i.endChange = () =>
                if @activeLens
                    @activeLens.ior = @ior
                    @renderer.clear()
                else if @drawingSegment
                    s = @renderer.segments[@renderer.segments.length - 1]
                    if s
                        s.ior = @ior
                        @renderer.clear()
                @updateLink()

        @renderer.callback = () =>
            $('#raysTraced').text(@renderer.raysTraced)
            $('#raySpeed').text(@renderer.raysPerSecond()|0)

        $('#histogramImage')
            .bind 'contextmenu', (e) =>
                e.preventDefault()
            .mousedown (e) =>
                e.preventDefault()
                return if @handlingTouch

                xy = @mouseXY e

                if e.shiftKey
                    # Moving light! This is a semi-hidden feature until I design a multi-tool
                    # UI that seems appropriately Zen. But anyway, how Zen is it to try and move
                    # the sun anyway? In the mean-time, shift-drag will do it.

                    @undo.checkpoint()
                    @movingLight = true
                    @renderer.moveLight xy
                    @renderer.clear()

                else if e.ctrlKey
                    # Ctrl+drag: lenses. A click on the active lens commits its
                    # curvature; otherwise start placing a new lens (the drag
                    # sets the diameter). Ctrl+drag is used instead of a
                    # right-click because button identity is unreliable across
                    # platforms/wrappers, so a modifier key is a robust trigger.
                    if @activeLens
                        @commitLens()
                    else
                        @undo.checkpoint()
                        @placingLens = {x0: xy[0], y0: xy[1], cx: xy[0], cy: xy[1], r: 8}
                        @activeLens = null
                        @renderer.clear()
                        @renderer.redraw()

                else
                    # Left button: commit the active lens, select a lens to tune,
                    # or start drawing a wall.
                    if @activeLens
                        @commitLens()
                    else
                        lens = @lensAt xy[0], xy[1]
                        if lens
                            @undo.checkpoint()
                            @activeLens = lens
                            # Reflect the lens's material and ior in the sliders so
                            # the user sees and can adjust what they're tuning.
                            @setSliderValue(@material[0], lens.diffuse or 0)
                            @setSliderValue(@material[1], lens.reflective or 0)
                            @setSliderValue(@material[2], lens.transmissive or 1)
                            @ior = lens.ior or 1.5
                            @setSliderValue(@iorSlider, @ior - 1.0, @ior.toFixed(2))
                            @renderer.clear()
                            @renderer.redraw()
                        else
                            # Starting to draw a line
                            @lineToolBegin e

            .bind 'touchstart', (e) =>
                e.preventDefault()
                @handlingTouch = true
                @lineToolBegin e.originalEvent.changedTouches[0]

            .bind 'touchmove', (e) =>
                return unless @handlingTouch
                if @drawingSegment
                    e.preventDefault()
                    @lineToolMove e.originalEvent.changedTouches[0]

            .bind 'touchend', (e) =>
                return unless @handlingTouch
                @handlingTouch = false
                if @drawingSegment
                    e.preventDefault()
                    @lineToolEnd e.originalEvent.changedTouches[0]

        $(window)
            .mouseup (e) =>
                return if @handlingTouch

                if @placingLens
                    @commitPlacement()

                if @drawingSegment
                    e.preventDefault()
                    @lineToolEnd e

                if @movingLight
                    e.preventDefault()
                    @updateLink()
                    @movingLight = false

            .mousemove (e) =>
                return if @handlingTouch

                xy = @mouseXY e

                if @placingLens
                    # Update the in-progress lens: center is the midpoint of the
                    # drag, radius is half the drag distance (the drag = diameter).
                    @placingLens.cx = (@placingLens.x0 + xy[0]) / 2
                    @placingLens.cy = (@placingLens.y0 + xy[1]) / 2
                    @placingLens.r = Math.max(8, Math.sqrt((xy[0]-@placingLens.x0)**2 + (xy[1]-@placingLens.y0)**2) / 2)
                    @renderer.previewLens = {
                        x: @placingLens.cx, y: @placingLens.cy, r: @placingLens.r,
                        f: 0, ior: @ior,
                        diffuse: @material[0].value,
                        reflective: @material[1].value,
                        transmissive: @material[2].value
                    }
                    @renderer.clear()
                    @renderer.redraw()

                else if @activeLens and !e.buttons and !e.ctrlKey
                    # Faux-drag: with no button (and no ctrl) held, the cursor
                    # position sets the lens curvature (signed f). Cursor above
                    # the lens -> convex (f>0); below -> concave (f<0). Only while
                    # the cursor is near the lens so moving to the UI doesn't
                    # scramble it. Ctrl is excluded so ctrl+drag places lenses
                    # rather than tuning the active one.
                    dx = xy[0] - @activeLens.x
                    dy = xy[1] - @activeLens.y
                    if dx*dx + dy*dy <= (@activeLens.r * 3) * (@activeLens.r * 3)
                        @activeLens.f = Math.max(-500, Math.min(500, -dy * 1.5))
                        @renderer.clear()
                        @renderer.redraw()

                if @drawingSegment
                    e.preventDefault()
                    @lineToolMove e

                if @movingLight
                    @renderer.moveLight xy
                    @renderer.clear()
                    e.preventDefault()

        @material = [
            @initMaterialSlider('#diffuseSlider', 1.0),
            @initMaterialSlider('#reflectiveSlider', 0.0),
            @initMaterialSlider('#transmissiveSlider', 0.0),
        ]

        # Show existing segments when hovering over undo/redo/clear
        $('.show-segments-on-hover')
            .mouseenter (e) =>
                @renderer.showSegments++
                @renderer.redraw()
            .mouseleave (e) =>
                @renderer.showSegments--
                @renderer.redraw()

        $('#clearButton').button()
            .click (e) =>
                return if !@renderer.segments.length and !@renderer.lenses.length and @renderer.isDefaultLightSource()
                @undo.checkpoint()
                @renderer.segments = []
                @renderer.lenses = []
                @activeLens = null
                @renderer.setDefaultLightSource()
                @renderer.clear()
                @updateLink()

        $('#undoButton').button()
            .hotkey('ctrl+z')
            .hotkey('meta+z')
            .click (e) =>
                @undo.undo()
                @setSliderValue(@exposureSlider, @renderer.exposure)
                @updateLink()

        $('#redoButton').button()
            .hotkey('ctrl+y')
            .hotkey('meta+shift+z')
            .click (e) =>
                @undo.redo()
                @setSliderValue(@exposureSlider, @renderer.exposure)
                @updateLink()

        $('#pngButton').button()
            .click () =>
                # Export via an <a download> element rather than navigating to a
                # data: URL. Electron's will-navigate handler blocks any
                # navigation outside zenphoton://, which silently killed the old
                # document.location.href = dataURL approach. A programmatic
                # anchor click triggers a download (will-download) instead of a
                # navigation, so it works in both browsers and Electron.
                dataUrl = @renderer.toDataURL('image/png')
                return unless dataUrl
                link = document.createElement('a')
                link.href = dataUrl.replace('image/png', 'image/octet-stream')
                link.download = 'zen-photon-garden.png'
                document.body.appendChild(link)
                link.click()
                document.body.removeChild(link)

        # Fullscreen: toggle the browser fullscreen on the light-sim screen so
        # it fills the whole display. The button itself only appears on hover.
        $('#fullscreenButton').button()
            .click () =>
                @toggleFullscreen()

        # Load saved state, if any. The hash is user-controlled (from a shared
        # link), so a truncated or malformed value must not crash startup.
        # Wrap the decode in try/catch and fall back to a fresh scene, clearing
        # the bad hash so it isn't retried on every load.
        saved = document.location.hash.replace('#', '')
        if saved
            try
                @renderer.setStateBlob(atob(saved))
                @setSliderValue(@exposureSlider, @renderer.exposure)
            catch
                document.location.hash = ''
        @renderer.clear()

        # If the scene is empty, let our 'first run' help show through.
        # This fades out when the first segment is drawn.
        if @renderer.segments.length or @renderer.lenses.length
            $('#help').hide()

    updateLink: ->
        document.location.hash = btoa @renderer.getStateBlob()

    toggleFullscreen: ->
        # Toggle browser fullscreen on the light-sim screen. Uses whichever
        # fullscreen API the browser exposes, and falls back gracefully.
        el = document.getElementById('workspace')
        if not document.fullscreenElement and not document.webkitFullscreenElement
            if el.requestFullscreen
                el.requestFullscreen()
            else if el.webkitRequestFullscreen
                el.webkitRequestFullscreen()
        else
            if document.exitFullscreen
                document.exitFullscreen()
            else if document.webkitExitFullscreen
                document.webkitExitFullscreen()

    mouseXY: (e) ->
        o = $(@renderer.canvas).offset()
        return [e.pageX - o.left, e.pageY - o.top]

    lensAt: (x, y) ->
        # Return the lens under (x,y), or null. Used to select a lens for tuning.
        for lens in @renderer.lenses
            dx = x - lens.x; dy = y - lens.y
            return lens if dx*dx + dy*dy <= lens.r*lens.r
        return null

    commitPlacement: ->
        # Finalize a ctrl-drag placement: add the lens to the scene and make it
        # the active lens so its curvature can be tuned with a faux-drag. The
        # lens inherits the current material (diffuse/reflective/transmissive)
        # from the material sliders, so a reflective lens doubles as a mirror.
        @renderer.lenses.push({
            x: @placingLens.cx,
            y: @placingLens.cy,
            r: @placingLens.r,
            f: 0,
            ior: @ior,
            diffuse: @material[0].value,
            reflective: @material[1].value,
            transmissive: @material[2].value
        })
        @renderer.previewLens = null
        @placingLens = null
        @activeLens = @renderer.lenses[@renderer.lenses.length - 1]
        @renderer.clear()
        @updateLink()

    commitLens: ->
        # Lock in the active lens's curvature and stop tuning it.
        return unless @activeLens
        @activeLens = null
        @renderer.clear()
        @updateLink()

    lineToolBegin: (e) ->
        $('#help').fadeOut(2000)
        @undo.checkpoint()

        [x, y] = @mouseXY e
        @renderer.segments.push(new Segment(x, y, x, y,
            @material[0].value, @material[1].value, @material[2].value, @ior))

        @drawingSegment = true
        @renderer.showSegments++
        @renderer.redraw()

    lineToolMove: (e) ->
        # Update a line segment previously started with beginLine

        s = @renderer.segments[@renderer.segments.length - 1]
        [s.x1, s.y1] = @mouseXY e

        @renderer.clear()   # Asynchronously start rendering the new scene
        @renderer.redraw()  # Immediately draw the updated segments

    lineToolEnd: (e) ->
        @renderer.trimSegments()
        @renderer.showSegments--
        @renderer.redraw()
        @updateLink()
        @drawingSegment = false

    # Set a slider's value (and its fill bar) and refresh the numeric amount
    # shown in its .slider-val label. HSlider.setValue only moves the fill bar
    # -- it does not fire valueChanged -- so programmatic updates (lens
    # selection, undo/redo, loading a saved link) must update the label here.
    setSliderValue: (slider, value, display) ->
        slider.setValue(value)
        text = if display != null then display else value.toFixed(2)
        slider.button.find('.slider-val').text(text)

    # Update just the numeric amount label on a slider.
    showSliderValue: (slider, text) ->
        slider.button.find('.slider-val').text(text)

    initMaterialSlider: (sel, defaultValue) ->
        widget = new HSlider $(sel)
        widget.setValue(defaultValue)
        @showSliderValue(widget, defaultValue.toFixed(2))

        # If the material properties add up to more than 1, rebalance them.
        # The material sliders drive whatever is being drawn or tuned: a line
        # currently being drawn, or the active lens. As with the ior slider,
        # valueChanged fires on every mousemove during a drag and only updates
        # the value and rebalances sibling sliders -- it does not re-trace the
        # scene. The final material is propagated to the active lens and the
        # scene is re-traced on endChange, when the drag finishes.
        widget.valueChanged = (v) =>
            @showSliderValue(widget, v.toFixed(2))
            total = 0
            for m in @material
                total += m.value

            if total > 1
                # Leave this one as-is, rescale all other material sliders.
                for m in @material
                    continue if m == widget
                    if v == 1
                        m.setValue(0)
                        @showSliderValue(m, '0.00')
                    else
                        nv = m.value * (1 - v) / (total - v)
                        m.setValue(nv)
                        @showSliderValue(m, nv.toFixed(2))

        widget.beginChange = () => @undo.checkpoint()
        widget.endChange = () =>
            if @activeLens
                @activeLens.diffuse = @material[0].value
                @activeLens.reflective = @material[1].value
                @activeLens.transmissive = @material[2].value
                @renderer.clear()
                @updateLink()

        return widget
