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
            @undoQueue.push(@checkpointData())
            @restore(@redoQueue.pop())


class GardenUI
    constructor: (canvasId) ->

        @renderer = new Renderer('histogramImage')
        @undo = new UndoTracker(@renderer)

        # Lens state: @ior is the index of refraction for the lens being drawn
        # or placed; @placingLens is an in-progress ctrl-drag placement.
        @ior = 1.5
        @placingLens = null

        # Settings state
        @settings = {
            theme: 'midnight'
            uiStyle: 'default'
            showStats: true
            defaultQuality: 2
            showLensOutlines: true
            defaultDispersion: 6
        }
        @loadSettings()
        @renderer.quality = @settings.defaultQuality if @settings.defaultQuality
        @renderer.bandCount = @settings.defaultDispersion if @settings.defaultDispersion
        @renderer.showLensOutlines = @settings.showLensOutlines if @settings.showLensOutlines?

        # First thing first, check compatibility.
        return unless @renderer.browserSupported()
        $('#notsupported').hide()
        $('#help').show()
        $('#leftColumn, #rightColumn').fadeIn(1000, () =>
            @renderer.resize()
            @applyTheme(@settings.theme)
            @refreshSliderFills())

        # ---- Collapsible sections ----
        $('[data-section]').each (i, el) =>
            $(el).click (e) =>
                e.stopPropagation()
                @toggleSection($(el).data('section'))

        # ---- Exposure slider ----
        do (e = @exposureSlider = new HSlider $('#exposureSlider')) =>
            @setSliderValue(e, @renderer.exposure)
            e.valueChanged = (v) =>
                @renderer.setExposure(v)
                @showSliderValue(e, v.toFixed(2))
            e.beginChange = () => @undo.checkpoint()
            e.endChange = () => @updateLink()

        # ---- IOR slider ----
        do (i = @iorSlider = new HSlider $('#iorSlider')) =>
            @setSliderValue(i, @ior - 1.0)
            i.valueChanged = (v) =>
                @ior = 1.0 + v
                @showSliderValue(i, @ior.toFixed(2))
            i.beginChange = () => @undo.checkpoint()
            i.endChange = () =>
                @applyIorToTarget()
                @updateLink()

        # ---- Curvature slider ----
        fMin = -2500.0
        fMax = 2500.0
        fToSlider = (f) -> 0.5 + (f - 0.0) / (fMax - fMin) * 0.5
        sliderToF = (v) -> (v - 0.5) * (fMax - fMin)
        do (c = @curvatureSlider = new HSlider $('#curvatureSlider')) =>
            @curvature = 800.0
            @setSliderValue(c, fToSlider(@curvature), @curvature.toFixed(0))
            c.valueChanged = (v) =>
                @curvature = sliderToF(v)
                @showSliderValue(c, @curvature.toFixed(0))
            c.beginChange = () => @undo.checkpoint()
            c.endChange = () =>
                @applyCurvatureToTarget()
                @updateLink()

        # ---- Stats callback ----
        @renderer.callback = () =>
            stats = @renderer.getStats()
            $('#raysTraced').text(stats.raysTraced)
            $('#raySpeed').text(stats.raySpeed|0)
            $('#statFPS').text(stats.fps)
            $('#statRenderTime').text(stats.renderTimeMs)
            $('#statSegments').text(stats.segmentCount)
            $('#statLenses').text(stats.lensCount)

        # ---- Canvas interaction: draw, place lens, move light ----
        $('#histogramImage')
            .bind 'contextmenu', (e) =>
                e.preventDefault()
            .mousedown (e) =>
                e.preventDefault()
                return if @handlingTouch

                xy = @mouseXY e

                if e.shiftKey
                    # Shift-drag to reposition the light source.
                    @undo.checkpoint()
                    @movingLight = true
                    @renderer.moveLight xy
                    @renderer.clear()

                else if e.ctrlKey
                    # Ctrl+drag: place a lens, created exactly like a line.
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
                    # Left button: start drawing a wall.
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

        # ---- Material sliders (apply to placing lens only) ----
        @material = [
            @initMaterialSlider('#diffuseSlider', 0.0),
            @initMaterialSlider('#reflectiveSlider', 0.0),
            @initMaterialSlider('#transmissiveSlider', 1.0),
        ]

        # ---- Light color picker ----
        do (input = $('#lightColorInput'), picker = $('#lightColorPicker')) =>
            @parseHexColor = (hex) ->
                m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex).trim())
                return null unless m
                n = parseInt(m[1], 16)
                return [
                    ((n >> 16) & 255) / 255.0
                    ((n >> 8) & 255) / 255.0
                    (n & 255) / 255.0
                ]

            @rgbToHex = (rgb) ->
                hex = '#'
                for v in rgb
                    hex += ('00' + Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16)).slice(-2)
                return hex

            @syncLightColorInput = =>
                hex = @rgbToHex(@renderer.lightColor)
                input.val(hex)
                picker.val(hex)

            @syncLightColorInput()

            commitLightColor = (hex) =>
                rgb = @parseHexColor(hex)
                return unless rgb
                @undo.checkpoint()
                @renderer.setLightColor(rgb)
                @syncLightColorInput()
                @updateLink()

            input.on 'change', => commitLightColor(input.val())
            input.on 'keydown', (e) =>
                if e.keyCode == 13
                    e.preventDefault()
                    input.trigger('change')
            input.on 'mousedown click', (e) -> e.stopPropagation()

            picker.on 'change', => commitLightColor(picker.val())
            picker.on 'mousedown click', (e) -> e.stopPropagation()

        # ---- Dispersion slider ----
        do (d = @dispersionSlider = new HSlider $('#dispersionSlider')) =>
            bandToSlider = (bc) -> (bc - 1) / 9.0
            sliderToBand = (v) -> Math.max(1, Math.min(10, Math.round(v * 9 + 1)))
            @setSliderValue(d, bandToSlider(@renderer.bandCount), @renderer.bandCount.toString())
            d.valueChanged = (v) =>
                @renderer.setDispersion(sliderToBand(v))
                @showSliderValue(d, sliderToBand(v).toString())
                @syncAccurateDispersionButton()
            d.beginChange = () => @undo.checkpoint()
            d.endChange = () => @updateLink()

        # ---- Accurate dispersion toggle ----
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
                @updateLink()

        # ---- Quality buttons ----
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

        # ---- Help overlay ----
        @syncHelpOverlay = (show) =>
            if show == null
                show = $('#helpOverlay').css('display') == 'none'
            $('#helpOverlay').toggle(show)

        $('#stats')
            .click () =>
                @syncHelpOverlay()

        # ---- Show segments on hover over undo/redo/clear ----
        $('.show-segments-on-hover')
            .mouseenter (e) =>
                @renderer.showSegments++
                @renderer.redraw()
            .mouseleave (e) =>
                @renderer.showSegments--
                @renderer.redraw()

        # ---- Clear button ----
        $('#clearButton').button()
            .click (e) =>
                return if !@renderer.segments.length and !@renderer.lenses.length and @renderer.isDefaultLightSource()
                @undo.checkpoint()
                @renderer.segments = []
                @renderer.lenses = []
                @renderer.setDefaultLightSource()
                @renderer.clear()
                @updateLink()

        # ---- Undo / Redo ----
        $('#undoButton').button()
            .hotkey('ctrl+z')
            .hotkey('meta+z')
            .click (e) =>
                @undo.undo()
                @syncAllControls()
                @updateLink()

        $('#redoButton').button()
            .hotkey('ctrl+y')
            .hotkey('meta+shift+z')
            .click (e) =>
                @undo.redo()
                @syncAllControls()
                @updateLink()

        # ---- PNG export ----
        $('#pngButton').button()
            .click () =>
                dataUrl = @renderer.toDataURL('image/png')
                return unless dataUrl
                link = document.createElement('a')
                link.href = dataUrl.replace('image/png', 'image/octet-stream')
                link.download = 'zen-photon-garden.png'
                document.body.appendChild(link)
                link.click()
                document.body.removeChild(link)

        # ---- Fullscreen ----
        $('#fullscreenButton').button()
            .click () =>
                @toggleFullscreen()

        # ---- Settings menu ----
        @initSettingsMenu()

        # ---- Keyboard shortcuts ----
        $(document)
            .keydown (e) =>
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
                else if key == 'a'
                    if @renderer.bandCount > 1
                        e.preventDefault()
                        @undo.checkpoint()
                        @renderer.setAccurateDispersion(!@renderer.accurateDispersion)
                        @syncAccurateDispersionButton()

        # ---- Load saved state ----
        saved = document.location.hash.replace('#', '')
        if saved
            try
                @renderer.setStateBlob(atob(saved))
                @syncAllControls()
            catch
                document.location.hash = ''
        @renderer.clear()

        if @renderer.segments.length or @renderer.lenses.length
            $('#help').hide()

        # Apply settings
        @applyTheme(@settings.theme)
        @applyUIStyle(@settings.uiStyle)
        $('#stats').toggle(@settings.showStats)
        @syncQualityButtons()

    updateLink: ->
        document.location.hash = btoa @renderer.getStateBlob()

    toggleFullscreen: ->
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
        rect = @renderer.canvas.getBoundingClientRect()
        return [e.clientX - rect.left, e.clientY - rect.top]

    toggleSection: (id) ->
        $('[data-section="' + id + '"]').closest('.section').toggleClass('collapsed')

    # ---- Settings ----

    loadSettings: ->
        try
            saved = localStorage.getItem('zenphoton-settings')
            if saved
                @settings = $.extend(@settings, JSON.parse(saved))
        catch

    saveSettings: ->
        try
            localStorage.setItem('zenphoton-settings', JSON.stringify(@settings))
        catch

    applyTheme: (theme) ->
        # Remove all theme classes from body
        $('body').removeClass('theme-midnight theme-dark theme-light theme-sunset theme-ocean theme-forest')
        $('body').addClass('theme-' + theme)
        @settings.theme = theme
        @saveSettings()

    applyUIStyle: (style) ->
        $('body').removeClass('ui-default ui-compact ui-large')
        $('body').addClass('ui-' + style)
        @settings.uiStyle = style
        @saveSettings()
        # Sidebar width changes with UI style, which changes the canvas CSS
        # display size. The canvas backing store must be resized to match,
        # otherwise the drawing coordinates (in CSS pixels) won't align with
        # the stretched backing store, causing an offset between the mouse
        # position and where lines/lenses are drawn.
        requestAnimationFrame =>
            @renderer.resize()
        @refreshSliderFills()

    themeNames: {
        midnight: 'Midnight'
        dark: 'Dark'
        light: 'Light'
        sunset: 'Sunset'
        ocean: 'Ocean'
        forest: 'Forest'
    }

    initSettingsMenu: ->
        # Settings gear button in the sidebar
        @settingsOpen = false

        $('#settingsButton').click (e) =>
            e.stopPropagation()
            @toggleSettingsMenu()

        # Close settings menu when clicking outside of it
        $(document).click (e) =>
            return unless @settingsOpen
            return if $(e.target).closest('#settingsMenu, #settingsButton').length
            @toggleSettingsMenu()

    toggleSettingsMenu: ->
        if @settingsOpen
            $('#settingsMenu').hide()
            @settingsOpen = false
        else
            $('#settingsMenu').show()
            @settingsOpen = true

        # ---- Set current theme dropdown ----
        $('#themeSelect').val(@settings.theme)
        $('#themeSelect').off('change').on 'change', (e) =>
            @applyTheme(e.target.value)

        # ---- Set current UI style dropdown ----
        $('#uiStyleSelect').val(@settings.uiStyle)
        $('#uiStyleSelect').off('change').on 'change', (e) =>
            @applyUIStyle(e.target.value)

        # ---- Toggle: Show stats panel ----
        $('#toggleStats').prop('checked', @settings.showStats)
        $('#toggleStats').off('change').on 'change', (e) =>
            @settings.showStats = e.target.checked
            $('#stats').toggle(@settings.showStats)
            @saveSettings()

        # ---- Toggle: Show lens outlines ----
        $('#toggleLensOutlines').prop('checked', @settings.showLensOutlines)
        $('#toggleLensOutlines').off('change').on 'change', (e) =>
            @settings.showLensOutlines = e.target.checked
            @renderer.showLensOutlines = @settings.showLensOutlines
            @renderer.redraw()
            @saveSettings()

        # ---- Default quality ----
        $('#defaultQualitySelect').val(String(@settings.defaultQuality))
        $('#defaultQualitySelect').off('change').on 'change', (e) =>
            @settings.defaultQuality = parseInt(e.target.value)
            @saveSettings()

    # Apply the current IOR slider value to the placing lens or drawing segment.
    applyIorToTarget: ->
        if @placingLens
            @placingLens.ior = @ior
            @renderer.clear()
            @renderer.redraw()
        else if @drawingSegment
            s = @renderer.segments[@renderer.segments.length - 1]
            if s
                s.ior = @ior
                @renderer.clear()

    # Apply the current curvature slider value to the placing lens.
    applyCurvatureToTarget: ->
        if @placingLens
            @placingLens.f = @curvature
            @renderer.clear()
            @renderer.redraw()

    # ---- Drawing tools ----

    commitPlacement: ->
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
        s = @renderer.segments[@renderer.segments.length - 1]
        [s.x1, s.y1] = @mouseXY e

        @renderer.clear()
        @renderer.redraw()

    lineToolEnd: (e) ->
        @renderer.trimSegments()
        @renderer.showSegments--
        @renderer.redraw()
        @updateLink()
        @drawingSegment = false

    # ---- Slider helpers ----

    setSliderValue: (slider, value, display) ->
        slider.setValue(value)
        text = if display != null then display else value.toFixed(2)
        slider.button.find('.slider-val').text(text)

    showSliderValue: (slider, text) ->
        slider.button.find('.slider-val').text(text)

    refreshSliderFills: () ->
        @setSliderValue(@exposureSlider, @renderer.exposure)
        @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
        @syncAccurateDispersionButton()
        @setSliderValue(@iorSlider, @ior - 1.0)
        @setSliderValue(@curvatureSlider, 0.5 + (@curvature / 5000.0) * 0.5)
        for m in @material
            m.setValue(m.value)
            @showSliderValue(m, m.value.toFixed(2))

    # Sync all UI controls from the renderer's current state.
    # Used after undo/redo and loading a saved link.
    syncAllControls: ->
        @setSliderValue(@exposureSlider, @renderer.exposure)
        @syncLightColorInput()
        @setSliderValue(@dispersionSlider, (@renderer.bandCount - 1) / 9.0, @renderer.bandCount.toString())
        @syncAccurateDispersionButton()
        @syncQualityButtons()
        if @renderer.lenses.length
            @syncCurvatureSlider(@renderer.lenses[0])

    syncCurvatureSlider: (lens) ->
        return unless lens
        f = lens.f or 0
        @curvature = f
        val = Math.max(0, Math.min(1, 0.5 + (f / 5000.0) * 0.5))
        @setSliderValue(@curvatureSlider, val, f.toFixed(0))

    initMaterialSlider: (sel, defaultValue) ->
        widget = new HSlider $(sel)
        widget.setValue(defaultValue)
        @showSliderValue(widget, defaultValue.toFixed(2))

        widget.valueChanged = (v) =>
            @showSliderValue(widget, v.toFixed(2))
            total = 0
            for m in @material
                total += m.value

            if total > 1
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
