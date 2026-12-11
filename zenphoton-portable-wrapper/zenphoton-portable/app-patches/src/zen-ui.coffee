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
        # or placed; @placingLens is an in-progress ctrl-drag placement
        # (x0,y0 start). A placed lens is immutable -- it is never selected or
        # tuned after placement.
        @ior = 1.5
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
        $('#leftColumn, #rightColumn').fadeIn(1000, () =>
            @renderer.resize()
            # The slider fill widths are value * innerWidth(). At setup time the
            # columns were still display:none (innerWidth()==0), so every orange
            # fill bar was set to 0px wide. Re-apply each slider's current value
            # now that the columns have real dimensions so the fills render.
            @refreshSliderFills())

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
                if @placingLens
                    @placingLens.ior = @ior
                    @renderer.clear()
                    @renderer.redraw()
                else if @drawingSegment
                    s = @renderer.segments[@renderer.segments.length - 1]
                    if s
                        s.ior = @ior
                        @renderer.clear()
                @updateLink()

        # Set up the 'curvature' slider. The slider range [0,1] maps to a signed
        # lens curvature f in [-2500, +2500]: the midpoint (0.5) is flat, the
        # right half is convex (f>0, converging), the left half is concave
        # (f<0, diverging). It sets the curvature for whatever lens is being
        # tuned or placed. Curvature is what actually bends light -- a flat lens
        # (f=0) has zero optical power and lets light pass straight through --
        # so this slider is the primary, direct way to make a lens affect light.
        # (Curvature is set only by this slider; there is no cursor-based tuning.)
        #
        # As with the ior slider, valueChanged fires on every mousemove and only
        # updates the target curvature -- the scene is re-traced on endChange.
        fMin = -2500.0
        fMax = 2500.0
        fToSlider = (f) -> 0.5 + (f - 0.0) / (fMax - fMin) * 0.5
        sliderToF = (v) -> (v - 0.5) * (fMax - fMin)
        do (c = @curvatureSlider = new HSlider $('#curvatureSlider')) =>
            @curvature = 800.0   # default convex curvature so a placed lens bends light
            @setSliderValue(c, fToSlider(@curvature), @curvature.toFixed(0))
            c.valueChanged = (v) =>
                @curvature = sliderToF(v)
                @showSliderValue(c, @curvature.toFixed(0))
            c.beginChange = () => @undo.checkpoint()
            c.endChange = () =>
                if @placingLens
                    @placingLens.f = @curvature
                    @renderer.clear()
                    @renderer.redraw()
                @updateLink()

        # Reflect a lens's curvature in the curvature slider (used when a lens
        # is selected for tuning.)
        @syncCurvatureSlider = (lens) =>
            if lens
                f = lens.f or 0
                @curvature = f
                @setSliderValue(@curvatureSlider, fToSlider(f), f.toFixed(0))

        @renderer.callback = () =>
            stats = @renderer.getStats()
            $('#raysTraced').text(stats.raysTraced)
            $('#raySpeed').text(stats.raySpeed|0)
            $('#statFPS').text(stats.fps)
            $('#statRenderTime').text(stats.renderTimeMs)
            $('#statSegments').text(stats.segmentCount)
            $('#statLenses').text(stats.lensCount)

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
                    # Ctrl+drag: place a lens, created exactly like a line -- the
                    # lens starts where the drag begins and ends where it ends,
                    # and its axis is the drag direction (so its rotation follows
                    # the drag). Ctrl+drag is used instead of a right-click
                    # because button identity is unreliable across
                    # platforms/wrappers, so a modifier key is a robust trigger.
                    @undo.checkpoint()
                    @placingLens = {
                        x0: xy[0], y0: xy[1], x1: xy[0], y1: xy[1],
                        r: 12, f: @curvature, ior: @ior,
                        diffuse: @material[0].value,
                        reflective: @material[1].value,
                        transmissive: @material[2].value
                    }
                    @renderer.clear()
                    @renderer.redraw()

                else
                    # Left button: start drawing a wall. A placed lens is
                    # immutable -- its curvature, material and ior are fixed at
                    # placement time -- so clicking on a lens does nothing (it
                    # does not select the lens for tuning and does not start a
                    # line through it). Only empty space starts a line.
                    lens = @lensAt xy[0], xy[1]
                    if not lens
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
                    # Update the in-progress lens: the drag defines the lens's
                    # extent and rotation exactly like a line -- the lens starts
                    # at the drag start (x0,y0) and ends at the current cursor
                    # (x1,y1), so its axis (and therefore its rotation) follows
                    # the drag direction. The half-thickness r stays fixed. The
                    # curvature is set by the curvature slider, not by the cursor.
                    @placingLens.x1 = xy[0]
                    @placingLens.y1 = xy[1]
                    @renderer.previewLens = @placingLens
                    @renderer.clear()
                    @renderer.redraw()

                if @drawingSegment
                    e.preventDefault()
                    @lineToolMove e

                if @movingLight
                    @renderer.moveLight xy
                    @renderer.clear()
                    e.preventDefault()

        # Material sliders default to a fully transmissive lens (diffuse=0,
        # reflective=0, transmissive=1): a lens is meant to transmit light and
        # bend it, not scatter it. A diffuse=1 default made every placed lens a
        # diffuse scatterer (the material roll always hit the diffuse branch),
        # so lenses never transmitted or reflected. Raise reflective to make a
        # mirror lens, or diffuse to make a scatterer, before drawing.
        @material = [
            @initMaterialSlider('#diffuseSlider', 0.0),
            @initMaterialSlider('#reflectiveSlider', 0.0),
            @initMaterialSlider('#transmissiveSlider', 1.0),
        ]

        # Light color picker: ANY color, hex input only. A plain text field
        # accepting any #rrggbb value -- no native color widget, no swatches.
        # On commit (change / Enter / blur) the hex is parsed to RGB [0,1] and
        # the scene is re-traced, because the band decomposition depends on the
        # color. Invalid hex is ignored (the field keeps its previous value).
        # Both a native color picker (GUI swatch) and a hex text field accept
        # any #rrggbb value and are kept in sync: picking a color rewrites the
        # hex field, and typing a hex updates the picker's swatch.
        do (input = $('#lightColorInput'), picker = $('#lightColorPicker')) =>
            # Hex -> RGB [0,1] for a valid #rrggbb (optional leading #).
            @parseHexColor = (hex) ->
                m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex).trim())
                return null unless m
                n = parseInt(m[1], 16)
                return [
                    ((n >> 16) & 255) / 255.0
                    ((n >> 8) & 255) / 255.0
                    (n & 255) / 255.0
                ]

            # RGB [0,1] -> canonical #rrggbb for display.
            @rgbToHex = (rgb) ->
                hex = '#'
                for v in rgb
                    hex += ('00' + Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16)).slice(-2)
                return hex

            # Push the renderer's current color into BOTH controls.
            @syncLightColorInput = =>
                hex = @rgbToHex(@renderer.lightColor)
                input.val(hex)
                picker.val(hex)

            @syncLightColorInput()

            # Commit a hex string from either control: parse, checkpoint, re-trace.
            commitLightColor = (hex) =>
                rgb = @parseHexColor(hex)
                return unless rgb
                @undo.checkpoint()
                @renderer.setLightColor(rgb)
                @syncLightColorInput()

            input.on 'change', => commitLightColor(input.val())
            input.on 'keydown', (e) =>
                # Enter commits the hex.
                if e.keyCode == 13
                    e.preventDefault()
                    input.trigger('change')
            # Keep clicks/drags on the field from bubbling to the ui-box (which
            # would otherwise be treated as a button press).
            input.on 'mousedown click', (e) -> e.stopPropagation()

            # Native color picker: fires 'change' with a #rrggbb value whenever
            # the user picks a new color. Reuse the same commit path.
            picker.on 'change', => commitLightColor(picker.val())
            picker.on 'mousedown click', (e) -> e.stopPropagation()

        # Dispersion amount slider (1-10 bands): controls how many spectral
        # bands the light splits into. 1 = no dispersion (single band, base
        # IOR, color preserved); higher = more bands, each refracting at its
        # own wavelength-dependent IOR (a wider rainbow through lenses).
        # Refraction/Snell's law is always active either way.
        do (d = @dispersionSlider = new HSlider $('#dispersionSlider')) =>
            # Map renderer bandCount (1-10) to slider value (0-1).
            bandToSlider = (bc) -> (bc - 1) / 9.0
            sliderToBand = (v) -> Math.max(1, Math.min(10, Math.round(v * 9 + 1)))
            @setSliderValue(d, bandToSlider(@renderer.bandCount), @renderer.bandCount.toString())
            d.valueChanged = (v) =>
                @renderer.setDispersion(sliderToBand(v))
                @showSliderValue(d, sliderToBand(v).toString())
                @syncAccurateDispersionButton()
            d.beginChange = () => @undo.checkpoint()
            d.endChange = () => @updateLink()

        # Accurate dispersion toggle: only visible when dispersion is active
        # (bandCount > 1). When on, adjacent band display colors are blended
        # so dispersed light appears as a smooth gradient rather than distinct
        # stripes. Default is on (matches the renderer default).
        @syncAccurateDispersionButton = =>
            btn = $('#accurateDispersionButton')
            if @renderer.bandCount > 1
                btn.show()
                if @renderer.accurateDispersion
                    btn.removeClass('ui-inactive').addClass('ui-active')
                else
                    btn.removeClass('ui-active').addClass('ui-inactive')
            else
                btn.hide()

        @syncAccurateDispersionButton()

        $('#accurateDispersionButton')
            .click (e) =>
                @undo.checkpoint()
                @renderer.setAccurateDispersion(!@renderer.accurateDispersion)
                @syncAccurateDispersionButton()

        # Quality buttons: Low / Medium / High. Sets the render quality level,
        # which scales the number of rays per batch. Medium is the default.
        @syncQualityButtons = =>
            level = @renderer.quality
            $('#qualityLowButton')
                .toggleClass('ui-active', level == 1)
                .toggleClass('ui-inactive', level != 1)
            $('#qualityMediumButton')
                .toggleClass('ui-active', level == 2)
                .toggleClass('ui-inactive', level != 2)
            $('#qualityHighButton')
                .toggleClass('ui-active', level == 3)
                .toggleClass('ui-inactive', level != 3)

        @syncQualityButtons()

        $('#qualityLowButton')
            .click () =>
                @undo.checkpoint()
                @renderer.setQuality(1)
                @syncQualityButtons()
                @updateLink()
        $('#qualityMediumButton')
            .click () =>
                @undo.checkpoint()
                @renderer.setQuality(2)
                @syncQualityButtons()
                @updateLink()
        $('#qualityHighButton')
            .click () =>
                @undo.checkpoint()
                @renderer.setQuality(3)
                @syncQualityButtons()
                @updateLink()

        # Help overlay: toggle a small documentation panel in the left column.
        @syncHelpOverlay = (show) =>
            if show == null
                show = $('#helpOverlay').css('display') == 'none'
            $('#helpOverlay').toggle(show)

        # Click on the stats panel area to toggle help (subtle affordance).
        $('#stats')
            .click () =>
                @syncHelpOverlay()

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
                @renderer.setDefaultLightSource()
                @renderer.clear()
                @updateLink()

        $('#undoButton').button()
            .hotkey('ctrl+z')
            .hotkey('meta+z')
            .click (e) =>
                @undo.undo()
                @setSliderValue(@exposureSlider, @renderer.exposure)
                @syncLightColorInput()
                @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
                @syncAccurateDispersionButton()
                @syncQualityButtons()
                @updateLink()

        $('#redoButton').button()
            .hotkey('ctrl+y')
            .hotkey('meta+shift+z')
            .click (e) =>
                @undo.redo()
                @setSliderValue(@exposureSlider, @renderer.exposure)
                @syncLightColorInput()
                @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
                @syncAccurateDispersionButton()
                @syncQualityButtons()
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

        # Keyboard shortcuts: Q cycles quality (Low -> Medium -> High -> Low),
        # H toggles the help overlay. F toggles fullscreen. These are global
        # shortcuts that work regardless of focus, but are ignored when the
        # user is typing in a text input (e.g. the hex color field).
        $(document).keydown (e) =>
            return if e.target.tagName == 'INPUT'
            key = String.fromCharCode(e.keyCode).toLowerCase()
            if key == 'q'
                e.preventDefault()
                @undo.checkpoint()
                nextQuality = switch @renderer.quality
                    when 1 then 2
                    when 2 then 3
                    else 1
                @renderer.setQuality(nextQuality)
                @syncQualityButtons()
                @updateLink()
            else if key == 'h'
                e.preventDefault()
                @syncHelpOverlay()
            else if key == 'f'
                e.preventDefault()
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
                @syncLightColorInput()
                @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
                @syncAccurateDispersionButton()
                @syncQualityButtons()
                if @renderer.lenses.length
                    @syncCurvatureSlider(@renderer.lenses[0])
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
        # Return the lens under (x,y), or null. Used to select a lens for
        # tuning. Hit-tests the real (rotated) lens body: transform the point
        # into the lens's local frame and check it falls within the body.
        for lens in @renderer.lenses
            dx = lens.x1 - lens.x0
            dy = lens.y1 - lens.y0
            L = Math.sqrt(dx*dx + dy*dy)
            continue if L <= 0
            cx = (lens.x0 + lens.x1) * 0.5
            cy = (lens.y0 + lens.y1) * 0.5
            cos = dx / L; sin = dy / L
            lx = (x - cx)*cos + (y - cy)*sin
            ly = -(x - cx)*sin + (y - cy)*cos
            h = L * 0.5
            r = lens.r or 0
            f = lens.f or 0
            t = Math.min(5.0, Math.abs(f) / 500.0)
            if f >= 0
                tt = Math.min(Math.max(r*t, 0.5), h)
                if Math.abs(lx) <= h + r and Math.abs(ly) <= tt + r
                    return lens
            else
                a = Math.min(Math.max(r*t, 1.0), h)
                if Math.abs(lx) <= h + r and Math.abs(ly) <= a + r
                    return lens
        return null

    commitPlacement: ->
        # Finalize a ctrl-drag placement: add the lens to the scene. A placed
        # lens is immutable -- its curvature, material and ior are fixed at
        # placement time and cannot be tuned afterward. The lens inherits the
        # current material (diffuse/reflective/transmissive) from the material
        # sliders, so a reflective lens doubles as a mirror.
        @renderer.lenses.push({
            x0: @placingLens.x0,
            y0: @placingLens.y0,
            x1: @placingLens.x1,
            y1: @placingLens.y1,
            r: @placingLens.r,
            f: @placingLens.f,
            ior: @placingLens.ior,
            diffuse: @placingLens.diffuse,
            reflective: @placingLens.reflective,
            transmissive: @placingLens.transmissive
        })
        @renderer.previewLens = null
        @placingLens = null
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

    # Re-apply every slider's current value so its orange fill bar is resized
    # to value * track-width. Called after the UI columns transition from
    # display:none to visible; the initial setSliderValue calls ran while the
    # columns had zero width, leaving every fill at 0px.
    refreshSliderFills: () ->
        @setSliderValue(@exposureSlider, @renderer.exposure)
        @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
        @syncAccurateDispersionButton()
        @setSliderValue(@iorSlider, @ior - 1.0)
        # Curvature slider: f in [-2500, 2500] maps to slider value in [0,1]
        # via 0.5 + (f / 5000) * 0.5 (same formula as the constructor's fToSlider).
        @setSliderValue(@curvatureSlider, 0.5 + (@curvature / 5000.0) * 0.5)
        for m in @material
            m.setValue(m.value)
            @showSliderValue(m, m.value.toFixed(2))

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
            if @placingLens
                @placingLens.diffuse = @material[0].value
                @placingLens.reflective = @material[1].value
                @placingLens.transmissive = @material[2].value
                @renderer.clear()
                @renderer.redraw()
                @updateLink()

        return widget
