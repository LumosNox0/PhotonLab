#
#   Worker thread for Zen Photon Garden.
#
#   Plain JavaScript implementation (no asm.js).
#   This one is still fastest on Safari and on released versions of Firefox
#
#   Workers are used for our CPU-intensive computing tasks:
#
#       - Rendering a scene to a ray histogram
#       - Combining multiple ray histograms
#       - Rendering a combined ray histogram to a bitmap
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

# --- Multi-band spectral dispersion ---------------------------------------
#
# Light is traced as N independent spectral bands. Each band has a wavelength
# (nm) and a display color. The light's RGB color decomposes into band
# intensities via a PRODUCT scheme that exactly preserves the guardrail that
# a color can only yield the spectral bands it actually contains:
#
#   red    = R            (needs red channel)
#   orange = R            (needs red channel)
#   yellow = R * G        (needs red AND green)
#   green  = G            (needs green channel)
#   cyan   = G * B        (needs green AND blue)
#   blue   = B            (needs blue channel)
#
# A color with B=0 (e.g. yellow) yields cyan = G*B = 0 and blue = B = 0 --
# it can never produce blue or cyan. White (1,1,1) yields all six bands.
# This is exact, not approximate: the decomposition is a product, so any
# missing primary zeros out every band that depends on it.

BAND_WAVELENGTHS = [650, 610, 580, 530, 500, 460]  # red, orange, yellow, green, cyan, blue
NUM_BANDS = BAND_WAVELENGTHS.length

# Display color (RGB in [0,1]) for each band. Each channel is independently
# scaled so the sum over all six bands is equal for R, G, and B: ΣR = ΣG = ΣB.
# This makes dispersed white light reconstruct to a neutral white (R=G=B)
# after luminance normalization, instead of drifting green (the raw vivid
# spectral palette sums to R=3, G=3.6, B=2, which biases white toward green).
# Individual band hues are preserved; only the per-channel magnitudes are
# balanced. Values may exceed 1 (blue/cyan) -- they are display weights, not
# final pixel values; renderLoopColor clamps via Uint8ClampedArray and the
# luminance normalization compensates the total.
BAND_COLORS = [
    [0.9556, 0.0000, 0.0000],   # red
    [0.9556, 0.3185, 0.0000],   # orange
    [0.9556, 0.7963, 0.0000],   # yellow
    [0.0000, 0.7963, 0.0000],   # green
    [0.0000, 0.7963, 1.4333],   # cyan
    [0.0000, 0.1593, 1.4333],   # blue
]

# Decomposition: which RGB channels a band requires (product). A band is
# active (intensity > 0) only when all its required channels are > 0.
# bandIndex -> [needsR, needsG, needsB]
BAND_NEEDS = [
    [true,  false, false],  # red:    R
    [true,  false, false],  # orange: R
    [true,  true,  false],  # yellow: R*G
    [false, true,  false],  # green:  G
    [false, true,  true ],  # cyan:   G*B
    [false, false, true ],  # blue:   B
]

# Wavelength-dependent IOR perturbation for dispersion. Shorter wavelengths
# (blue) refract more than longer (red). The offset is added to the base IOR
# of each lens/line at every Snell site. When dispersion is off, all offsets
# are zero and every band uses the same base IOR -- no rainbow, color
# preserved through bending.
DISPERSION_COEFF = 0.0003  # per nm; red(650)->0, blue(460)->0.0003*190=0.057
LAMBDA_RED = 650            # reference wavelength: red gets zero offset


lineLoop = (c, i, e, b, y, g, u, v) ->
    # Unrolled inner loop for line drawing algorithm.
    #
    # Most of the raytracer is inlined below, to avoid the costs
    # in accessing member variables or making function calls. Here,
    # we're tightly iterating using only a few variables, and a small
    # function runs much faster.

    loop

        return if i >= e
        t = b * (y - (y|0))
        c[j = i + v * (y|0)] += b - t
        c[j + v] += t
        y += g
        i += u

        return if i >= e
        t = b * (y - (y|0))
        c[j = i + v * (y|0)] += b - t
        c[j + v] += t
        y += g
        i += u

        return if i >= e
        t = b * (y - (y|0))
        c[j = i + v * (y|0)] += b - t
        c[j + v] += t
        y += g
        i += u

        return if i >= e
        t = b * (y - (y|0))
        c[j = i + v * (y|0)] += b - t
        c[j + v] += t
        y += g
        i += u


accumLoop = (s, d) ->
    # Unrolled inner loop for summing histogram data.

    i = 0
    e = s.length

    loop
        d[i] += s[i]
        i++
        d[i] += s[i]
        i++
        d[i] += s[i]
        i++
        d[i] += s[i]
        i++

        return if i >= e


accumLoopSat = (s, d) ->
    # Unrolled inner loop for summing histogram data, with saturation.

    i = 0
    e = s.length

    loop
        d[i] = 0xFFFFFFFF if (d[i] += s[i]) > 0xFFFFFFFF
        i++
        d[i] = 0xFFFFFFFF if (d[i] += s[i]) > 0xFFFFFFFF
        i++
        d[i] = 0xFFFFFFFF if (d[i] += s[i]) > 0xFFFFFFFF
        i++
        d[i] = 0xFFFFFFFF if (d[i] += s[i]) > 0xFFFFFFFF
        i++

        return if i >= e


@testClampedArray = () ->
    c = new Uint8ClampedArray(1)
    c[0] = 300
    return c[0] == 255


if @testClampedArray()
    # Normal image rendering loop

    renderLoop = (s, d, b) ->
        i = 0
        j = 0
        n = s.length
        loop
            d[i++] = d[i++] = d[i++] = s[j++] * b
            d[i++] = 0xFF
            d[i++] = d[i++] = d[i++] = s[j++] * b
            d[i++] = 0xFF
            d[i++] = d[i++] = d[i++] = s[j++] * b
            d[i++] = 0xFF
            d[i++] = d[i++] = d[i++] = s[j++] * b
            d[i++] = 0xFF
            return if j >= n

else
    # Image rendering loop with explicit clamps, in case Uint8ClampedArray()
    # isn't actually clamping like it's supposed to. (This seems to be the case
    # on current versions of Webkit, blan.)

    renderLoop = (s, d, b) ->
        i = 0
        j = 0
        n = s.length
        loop
            v = 0 | (s[j++] * b)
            v = 255 if v > 255
            d[i++] = d[i++] = d[i++] = v
            d[i++] = 0xFF

            v = 0 | (s[j++] * b)
            v = 255 if v > 255
            d[i++] = d[i++] = d[i++] = v
            d[i++] = 0xFF

            v = 0 | (s[j++] * b)
            v = 255 if v > 255
            d[i++] = d[i++] = d[i++] = v
            d[i++] = 0xFF

            v = 0 | (s[j++] * b)
            v = 255 if v > 255
            d[i++] = d[i++] = d[i++] = v
            d[i++] = 0xFF

            return if j >= n


renderLoopColor = (arrays, bands, d, b) ->
    # Render a colored RGBA image from per-band histograms. Each pixel's color
    # is the sum over active bands of (band display color * band intensity *
    # band histogram count), scaled by the brightness factor b. Inactive bands
    # (intensity 0) are skipped, so a color only contributes the spectral bands
    # it actually contains. Alpha is always fully opaque.
    i = 0
    j = 0
    nb = bands.length
    n = 0
    if arrays.length > 0
        n = arrays[0].length
    loop
        r = 0
        g = 0
        bl = 0
        for k in [0...nb]
            band = bands[k]
            v = arrays[k][j] * band.intensity * b
            if v != 0
                cr = band.color[0]
                cg = band.color[1]
                cb = band.color[2]
                r += v * cr
                g += v * cg
                bl += v * cb
        j++
        d[i++] = r
        d[i++] = g
        d[i++] = bl
        d[i++] = 0xFF
        return if j >= n


@trace = (msg) ->
    # Raytracing loop! Traces a scene with multi-band spectral dispersion,
    # passes back the per-band histogram arrays afterward. Returns an object
    # {counts, bands, width, height}.

    width = msg.width
    height = msg.height
    lightX = msg.lightX
    lightY = msg.lightY
    segments = msg.segments
    lenses = msg.lenses or []
    numRays = msg.numRays

    sqrt = Math.sqrt
    random = Math.random
    sin = Math.sin
    cos = Math.cos

    ################################################################
    # Multi-band spectral dispersion setup
    #
    # Decompose the light's RGB color into per-band intensities using the
    # PRODUCT scheme documented above (BAND_NEEDS). A band is active only
    # when all its required primaries are present, so a color can never
    # yield a spectral band it does not contain (yellow -> no blue/cyan;
    # white -> all six bands; pure red -> red+orange only).

    lightColor = msg.lightColor or [1.0, 1.0, 1.0]
    dispersion = msg.dispersion

    lr = lightColor[0] or 0.0
    lg = lightColor[1] or 0.0
    lb = lightColor[2] or 0.0
    if lr < 0
        lr = 0
    else if lr > 1
        lr = 1
    if lg < 0
        lg = 0
    else if lg > 1
        lg = 1
    if lb < 0
        lb = 0
    else if lb > 1
        lb = 1

    activeBands = []
    if dispersion
        # Dispersion ON: decompose the light color into spectral bands (product
        # scheme). Each band is traced independently and refracts at its own
        # wavelength-dependent IOR, so the bands spread into a rainbow through
        # refractive surfaces. A color only yields the bands it contains.
        for k in [0...NUM_BANDS]
            needs = BAND_NEEDS[k]
            intensity = 1.0
            if needs[0]
                intensity *= lr
            if needs[1]
                intensity *= lg
            if needs[2]
                intensity *= lb
            if intensity <= 0
                continue
            # Shorter wavelengths (blue) get a larger IOR offset and refract
            # more than longer (red).
            offset = DISPERSION_COEFF * (LAMBDA_RED - BAND_WAVELENGTHS[k])
            activeBands.push({
                idx: k,
                intensity: intensity,
                offset: offset,
                color: BAND_COLORS[k],
                counts: new Uint32Array(width * height),
            })
    else
        # Dispersion OFF: a single band whose display color IS the light color,
        # with no IOR offset. One path is traced (shared base IOR) and colored
        # by the light color, so light still refracts/bends but does not split
        # into a spectrum -- the chosen color is preserved exactly.
        activeBands.push({
            idx: 0,
            intensity: 1.0,
            offset: 0.0,
            color: [lr, lg, lb],
            counts: new Uint32Array(width * height),
        })

    if dispersion
        # Normalize band colors so the aggregate (undisplaced) rendered color
        # matches the light's RGB channel-for-channel, not just its total
        # luminance. Each channel c is scaled independently:
        #   scale_c = lightColor[c] / sum(intensity * bandColor[c])
        # so the sum over active bands of (intensity * bandColor[c] * scale_c)
        # equals lightColor[c]. This preserves the chosen color exactly (before
        # display clipping), whereas a single scalar luminance normalization
        # only matches R+G+B and lets the channel balance drift (e.g. pure red
        # reconstructed to an orange tint because the orange band carried a
        # green component). Band hues are preserved; only per-channel
        # magnitudes are adjusted.
        sumR = 0.0
        sumG = 0.0
        sumB = 0.0
        for band in activeBands
            sumR += band.intensity * band.color[0]
            sumG += band.intensity * band.color[1]
            sumB += band.intensity * band.color[2]
        scaleR = if sumR > 0.0 then lr / sumR else 1.0
        scaleG = if sumG > 0.0 then lg / sumG else 1.0
        scaleB = if sumB > 0.0 then lb / sumB else 1.0
        for band in activeBands
            band.color[0] *= scaleR
            band.color[1] *= scaleG
            band.color[2] *= scaleB

    if activeBands.length == 0
        # Black light: nothing to trace. Return empty band set.
        return {counts: [], bands: [], width: width, height: height}

    ################################################################
    # Prepare scene

    for s in segments
        dx = s.x1 - s.x0
        dy = s.y1 - s.y0

        # Calculate normal
        len = Math.sqrt(dx*dx + dy*dy)
        s.xn = -dy / len
        s.yn = dx / len

        # Calculate ray probabilities
        s.d1 = s.diffuse
        s.r2 = s.d1 + s.reflective
        s.t3 = s.r2 + s.transmissive
        # Index of refraction for this line. Only used on the transmissive
        # branch; a value of 1.0 (or a non-transmissive line) means no bending.
        # Default 1.5 matches the renderer's Segment class and the IOR slider's
        # midpoint, so a renderer-created Segment and an equivalent plain object
        # sent to trace() behave identically when the IOR field is omitted.
        # Clamped to the UI's valid range [1.0, 2.0] to guard against NaN or
        # out-of-range values from malformed input.
        s.ior = s.ior or 1.5
        if s.ior != s.ior or s.ior < 1.0
            s.ior = 1.0
        else if s.ior > 2.0
            s.ior = 2.0

    # Prepare lenses: each lens has its own material (diffuse/reflective/
    # transmissive) which decides what happens when a ray hits its surface.
    # A lens with no material fields defaults to fully transmissive (plain
    # refracting glass), preserving the original lens behavior.
    #
    # A lens is a real lens shape defined by a drag axis from (x0,y0) to
    # (x1,y1) -- exactly like a line segment. The lens body is two circular
    # arcs (the two optical surfaces) meeting at the two drag endpoints, so
    # light refracts through the actual lens shape rather than a sphere. We
    # precompute the geometry (center, axis angle, arc circles) once here so
    # the per-ray intersection loop stays cheap.
    for lens in lenses
        lens.diffuse ?= 0.0
        lens.reflective ?= 0.0
        lens.transmissive ?= 1.0
        # Lens IOR: default to 1.5 (glass) and clamp to the UI's valid range
        # [1.0, 2.0]. Without this, a lens object without an ior field would
        # leave lens.ior undefined, making (lens.ior - 1.0) evaluate to NaN and
        # poison the thin-lens bend (and thus the ray direction) with NaN.
        lens.ior = lens.ior or 1.5
        if lens.ior != lens.ior or lens.ior < 1.0
            lens.ior = 1.0
        else if lens.ior > 2.0
            lens.ior = 2.0
        lens.d1 = lens.diffuse
        lens.r2 = lens.d1 + lens.reflective
        lens.t3 = lens.r2 + lens.transmissive

        dx = lens.x1 - lens.x0
        dy = lens.y1 - lens.y0
        lens._L = Math.sqrt(dx*dx + dy*dy)
        if lens._L <= 0
            lens._invalid = true
            continue

        # Lens center and axis direction. The aperture (diameter) lies ALONG
        # the drag; the optical axis is PERPENDICULAR to the aperture (and so
        # to the drag). The local frame is x = optical axis, y = aperture, so
        # the optical-axis unit vector is the drag direction rotated -90° and
        # the aperture direction is the drag direction itself. (For a symmetric
        # biconvex/biconcave lens the +90°/-90° choice is optically equivalent,
        # so this convention is arbitrary.)
        lens._cx = (lens.x0 + lens.x1) / 2.0
        lens._cy = (lens.y0 + lens.y1) / 2.0
        lens._cos = dy / lens._L
        lens._sin = -dx / lens._L

        # Lens geometry: a biconvex/biconcave body with front and back
        # spherical surfaces ALONG the optical axis. The aperture (diameter)
        # lies ALONG the drag; the optical axis (and the thickness) is
        # PERPENDICULAR to the aperture. Light traveling along the axis hits
        # the front surface (entry), refracts into the glass via Snell's law,
        # and exits through the back surface. The surface shape (sag) + IOR
        # determine the lens's optical power; there is NO separate lens
        # physics -- the curved surfaces and Snell's law do the bending.
        #
        # Aperture half-width a: the lens is ~L wide (along the drag, i.e.
        # along the aperture), so the drag length is the lens's diameter (r is
        # a minimum fallback so a tiny drag still gives a visible lens). Sag tt
        # (half-thickness along the optical axis) grows with |f|, capped at a
        # (a hemisphere) so the lens stays well-formed. f=0 -> tt=0 -> flat
        # lens (flat surfaces, no optical power, light passes straight
        # through).
        r = lens.r or 12
        f = lens.f or 0
        lens._convex = f >= 0
        a = Math.max(lens._L * 0.5, r)
        lens._a = a
        tt = a * Math.min(1.0, Math.abs(f) / 2500.0)
        if tt > a
            tt = a
        lens._tt = tt

        # Spherical surfaces along the optical axis. Each surface is a
        # circular arc; the two surfaces are the entry (front) and exit (back)
        # boundaries of the glass.
        #
        # Convex: the two surfaces meet at the rim (x=0, y=±a) and bulge
        # outward -- thick in the middle. Front surface is the LEFT arc
        # (sag at (-tt,0)), back the RIGHT arc (sag at (+tt,0)). Circle
        # through (0,±a) and (±tt,0): centre (±c0,0), R = (a^2+tt^2)/(2tt),
        # c0 = (a^2-tt^2)/(2tt). Front centre is at +c0 (inside the glass);
        # the front arc is the part with x <= 0.
        #
        # Concave: the surfaces curve inward -- thin in the middle, with an
        # edge thickness et = 2*tt + ct (ct a small min centre thickness).
        # Front surface passes through rim (-et/2, ±a) and centre (-ct/2, 0);
        # its circle centre is in the air (cxF < 0). Back is the mirror.
        # Front arc is the part with x >= -et/2.
        #
        # A lens with sag tt below FLAT_TT is treated as flat: the curved-
        # surface circle math (R, c0 ~ a^2/(2tt)) becomes numerically unreliable
        # as tt -> 0 (the quadratic intersection roots suffer catastrophic
        # cancellation), and a nearly flat lens has negligible optical power
        # anyway. f=0 (tt=0) is exactly flat: two parallel planes with zero
        # optical power, so axis-parallel light passes straight through. Near-
        # zero tt uses the same plane approximation for numerical stability.
        lens._flat = tt < 0.5
        if lens._flat
            # Flat slab: front plane at x = -h, back at x = +h (local). The
            # two planes are parallel, so entry/exit refraction cancels
            # direction-wise -- zero optical power. h is a small half-thickness
            # (optically irrelevant; it only separates the entry/exit surfaces
            # so the ray tracer sees two distinct hits).
            h = 0.5
            lens._flatH = h
            lens._frontX = -h
            lens._backX = h
            lens._R = 0.0
            lens._frontCx = 0.0
            lens._backCx = 0.0
            lens._rimX = 0.0
            lens._edgeT = 1.0
        else if lens._convex
            R = (a*a + tt*tt) / (2.0 * tt)
            c0 = (a*a - tt*tt) / (2.0 * tt)
            lens._R = R
            lens._frontCx = c0
            lens._backCx = -c0
            lens._rimX = 0
        else
            ct = Math.max(1.0, a * 0.05)
            et = 2.0 * tt + ct
            lens._edgeT = et
            # Front surface circle through (-et/2, a), (-et/2, -a), (-ct/2, 0).
            # Centre (cxF, 0): (cxF+ct/2)^2 = (cxF+et/2)^2 + a^2.
            #   cxF*(ct-et) = (et^2-ct^2)/4 + a^2  =>  cxF = [a^2 + (et^2-ct^2)/4] / (ct-et)
            cxF = (a*a + (et*et - ct*ct) / 4.0) / (ct - et)
            R = Math.abs(cxF + ct / 2.0)
            lens._R = R
            lens._frontCx = cxF
            lens._backCx = -cxF
            lens._rimX = et / 2.0

    # Per-band ray tracer. All bands share the same emitted ray (direction +
    # origin): dispersion only separates wavelengths at refractive surfaces,
    # never in free space. Each band refracts at its own wavelength-dependent
    # IOR (base + bandOffset) and accumulates hits into its own histogram
    # (bandCounts), so the final image is a sum of colored per-band images.
    traceBand = (dirX, dirY, origX, origY, bandOffset, bandCounts) ->
        rayDirX = dirX
        rayDirY = dirY
        rayOriginX = origX
        rayOriginY = origY
        lastSeg = null
        insideLens = null
        currentMedium = 1.0   # refractive index of the medium the ray travels through
        lensNormalX = 0
        lensNormalY = 0
        lensLocalX = 0
        lensLocalY = 0

        bounces = 1000
        while bounces--
            closestDist = 1e38
            closestSeg = null

            for s in segments
                if s == lastSeg
                    continue

                ########################################################
                # Ray to Segment Intersection

                # Ray equation: [rayOrigin + rayDirection * M], 0 <= M
                # Segment equation: [p1 + (p2-p1) * N], 0 <= N <= 1
                # Returns true with dist=M if we find an intersection.
                #
                # Solving O + t*D = A + u*(B-A) as a 2x2 linear system via
                # Cramer's rule (rather than dividing by a single ray component)
                # keeps the math well-defined for vertical/near-vertical rays:
                # rayDirX == 0 made the old slope-based form produce Infinity/NaN,
                # so valid intersections were missed and light energy vanished.

                s1x = s.x0
                s1y = s.y0
                sDx = s.x1 - s1x
                sDy = s.y1 - s1y

                # Determinant of the system (cross product of the ray direction
                # and the segment direction). Near zero => parallel, no hit.
                det = sDx * rayDirY - sDy * rayDirX
                if Math.abs(det) < 1e-12
                    continue

                # Cramer's rule: t is the ray distance (M), u the segment
                # parameter (N).
                cox = s1x - rayOriginX
                coy = s1y - rayOriginY
                t = (sDx * coy - sDy * cox) / det
                u = (rayDirX * coy - cox * rayDirY) / det

                if u < 0 or u > 1
                    continue
                if t < 0
                    continue

                # It's an intersection! Store it, and keep track of the closest one.
                if t < closestDist
                    closestDist = t
                    closestSeg = s

            # Find the closest lens intersection. When the ray is outside a
            # lens we look for an entry (first positive root); when inside a
            # lens we look for that lens's exit (positive root). The epsilon
            # skips the origin point so a ray just entering/exiting doesn't
            # immediately re-detect the same surface.
            closestLensDist = 1e38
            closestLens = null
            lensIsEntry = false

            # Each lens is a rotated biconvex/biconcave body with two arc surfaces
            # and (for concave lenses) a pair of flat aperture caps. We transform
            # the ray into the lens's local frame (origin at the lens centre, x
            # axis along the optical axis -- PERPENDICULAR to the drag, y axis
            # along the aperture -- i.e. along the drag), solve the quadratic for
            # each arc surface, and transform the hit point and normal back to
            # world coords.
            for lens in lenses
                continue if lens._invalid
                # Ray in lens-local coordinates.
                ox = (rayOriginX - lens._cx)*lens._cos + (rayOriginY - lens._cy)*lens._sin
                oy = -(rayOriginX - lens._cx)*lens._sin + (rayOriginY - lens._cy)*lens._cos
                dx = rayDirX*lens._cos + rayDirY*lens._sin
                dy = -rayDirX*lens._sin + rayDirY*lens._cos

                # Two spherical surfaces along the optical axis: the front
                # (entry) and back (exit). Both are circles of radius _R with
                # centres on the x-axis (local). Convex: front centre (+c,0),
                # back (-c,0) -- centres inside the glass, surfaces bulge
                # outward. Concave: front (-c,0), back (+c,0) -- centres in the
                # air, surfaces bulge inward (outward normal is -radial). Each
                # surface's arc spans the aperture |y| <= _a and faces the glass.
                surfaces = [
                    { cx: lens._frontCx, cy: 0, isFront: true },
                    { cx: lens._backCx, cy: 0, isFront: false }
                ]
                for surf in surfaces
                    if lens._flat
                        # Flat slab: the surface is a plane at local x = ±h
                        # (front -h, back +h). Intersect the ray with the
                        # vertical plane x = surfX; the hit is valid only if
                        # |py| <= _a (within the aperture). The plane's outward
                        # normal is (-1,0) for the front, (+1,0) for the back.
                        surfX = if surf.isFront then lens._frontX else lens._backX
                        if Math.abs(dx) < 1e-12
                            continue
                        t = (surfX - ox) / dx
                        if t <= 1e-6 or t >= closestLensDist
                            continue
                        px = ox + t*dx; py = oy + t*dy
                        if py > lens._a or py < -lens._a
                            continue
                        # Plane outward normal (local): front (-1,0), back (+1,0).
                        nx = if surf.isFront then -1.0 else 1.0
                        ny = 0.0
                        # Transform the normal back to world coordinates.
                        wnx = nx*lens._cos - ny*lens._sin
                        wny = nx*lens._sin + ny*lens._cos
                        if rayDirX*wnx + rayDirY*wny < 0
                            lensIsEntry = true
                        else
                            lensIsEntry = false
                        closestLensDist = t
                        closestLens = lens
                        lensNormalX = wnx
                        lensNormalY = wny
                        lensLocalX = px
                        lensLocalY = py
                        continue

                    ocx = ox - surf.cx; ocy = oy - surf.cy; cr = lens._R
                    b = ocx*dx + ocy*dy
                    c = ocx*ocx + ocy*ocy - cr*cr
                    disc = b*b - c
                    continue if disc < 0
                    roots = [-b - sqrt(disc), -b + sqrt(disc)]
                    for t in roots
                        if t > 1e-6 and t < closestLensDist
                            px = ox + t*dx; py = oy + t*dy
                            # Arc validity: within the aperture |y| <= _a, and
                            # on the correct side of the rim plane (the arc
                            # facing the glass). The rim plane is at x = 0 for
                            # convex (rimX=0, surfaces meet at the rim) and at
                            # x = ±_rimX for concave (the edge-thickness rims).
                            #   Front surface: convex left arc (x <= rimX),
                            #     concave right arc (x >= -rimX).
                            #   Back surface: convex right arc (x >= rimX),
                            #     concave left arc (x <= rimX).
                            if py > lens._a or py < -lens._a
                                continue
                            if surf.isFront
                                if lens._convex
                                    continue if px > lens._rimX
                                else
                                    continue if px < -lens._rimX
                            else
                                if lens._convex
                                    continue if px < lens._rimX
                                else
                                    continue if px > lens._rimX
                            # Radial unit vector (local). Convex: outward normal
                            # +radial (glass inside the circle). Concave: outward
                            # normal -radial (glass outside the circle).
                            nx = (px - surf.cx) / cr
                            ny = (py - surf.cy) / cr
                            if !lens._convex
                                nx = -nx; ny = -ny
                            # Transform the normal back to world coordinates.
                            wnx = nx*lens._cos - ny*lens._sin
                            wny = nx*lens._sin + ny*lens._cos
                            # Entering when the ray points against the outward normal.
                            if rayDirX*wnx + rayDirY*wny < 0
                                lensIsEntry = true
                            else
                                lensIsEntry = false
                            closestLensDist = t
                            closestLens = lens
                            lensNormalX = wnx
                            lensNormalY = wny
                            lensLocalX = px
                            lensLocalY = py

                # Concave lens rim caps: the two flat vertical edges at
                # x = ±_rimX (local), spanning the aperture |y| <= _a. These
                # are the edge-thickness boundaries drawn by the renderer; a
                # ray can enter or exit the glass through them. (Convex lenses
                # have rimX=0, so the two caps coincide at the rim point and
                # are skipped. Flat lenses are planes and have no caps.)
                if !lens._flat and !lens._convex
                    caps = [
                        { capX: -lens._rimX, isFront: true },
                        { capX:  lens._rimX, isFront: false }
                    ]
                    for cap in caps
                        if Math.abs(dx) < 1e-12
                            continue
                        t = (cap.capX - ox) / dx
                        if t <= 1e-6 or t >= closestLensDist
                            continue
                        px = ox + t*dx; py = oy + t*dy
                        if py > lens._a or py < -lens._a
                            continue
                        # The cap is a vertical plane; its outward normal is
                        # (-1,0) for the front cap (x=-rimX), (+1,0) for the
                        # back cap (x=+rimX).
                        nx = if cap.isFront then -1.0 else 1.0
                        ny = 0.0
                        wnx = nx*lens._cos - ny*lens._sin
                        wny = nx*lens._sin + ny*lens._cos
                        if rayDirX*wnx + rayDirY*wny < 0
                            lensIsEntry = true
                        else
                            lensIsEntry = false
                        closestLensDist = t
                        closestLens = lens
                        lensNormalX = wnx
                        lensNormalY = wny
                        lensLocalX = px
                        lensLocalY = py

            # Choose the closer hit: a lens surface or a wall segment.
            if closestLens and (!closestSeg or closestLensDist < closestDist)
                hitDist = closestLensDist
                isLens = true
            else
                if !closestSeg
                    # Escaped from the scene? This may happen due to math inaccuracies.
                    break
                hitDist = closestDist
                isLens = false

            # Locate the intersection point
            intX = rayOriginX + hitDist * rayDirX
            intY = rayOriginY + hitDist * rayDirY

            ################################################################
            # Draw one ray segment on the histogram, from (x0,y0) to (y0,y1)
            
            x0 = rayOriginX
            y0 = rayOriginY
            x1 = intX
            y1 = intY
            
            # Modified version of Xiaolin Wu's antialiased line algorithm:
            # http://en.wikipedia.org/wiki/Xiaolin_Wu%27s_line_algorithm
            #
            # Brightness compensation:
            #   The total brightness of the line should be proportional to its
            #   length, but with Wu's algorithm it's proportional to dx.
            #   We scale the brightness of each pixel to compensate.

            dx = x1 - x0
            dy = y1 - y0
            dx = -dx if dx < 0
            dy = -dy if dy < 0

            if dy > dx
                # Swap X and Y axes
                t = x0
                x0 = y0
                y0 = t
                t = x1
                x1 = y1
                y1 = t
                hX = width
                hY = 1
            else
                hX = 1
                hY = width

            if x0 > x1
                t = x0
                x0 = x1
                x1 = t
                t = y0
                y0 = y1
                y1 = t

            dx = x1 - x0
            dy = y1 - y0
            gradient = dy / dx
            br = 128 * sqrt(dx*dx + dy*dy) / dx

            # First endpoint
            x05 = x0 + 0.5
            xend = x05|0
            yend = y0 + gradient * (xend - x0)
            xgap = br * (1 - x05 + xend)
            xpxl1 = xend + 1
            ypxl1 = yend|0
            i = hX * xend + hY * ypxl1
            bandCounts[i] += xgap * (1 - yend + ypxl1)
            bandCounts[i + hY] += xgap * (yend - ypxl1)
            intery = yend + gradient

            # Second endpoint
            x15 = x1 + 0.5
            xpxl2 = x15|0
            yend = y1 + gradient * (xpxl2- x1)
            xgap = br * (x15 - xpxl2)
            ypxl2 = yend|0
            i = hX * xpxl2 + hY * ypxl2
            bandCounts[i] += xgap * (1 - yend + ypxl2)
            bandCounts[i + hY] += xgap * (yend - ypxl2)

            lineLoop(bandCounts, hX * xpxl1, hX * xpxl2, br, intery, gradient, hX, hY)

            ################################################################
            # What happens to the ray now?

            if isLens
                # A lens has its own material (diffuse/reflective/transmissive),
                # exactly like a line. When a ray hits the lens surface we roll
                # that material to decide what happens: scatter (diffuse),
                # mirror (reflective), or transmit through the glass (transmissive).
                # Only transmissive rays enter the glass; they are refracted by
                # Snell's law at BOTH the entry and exit surfaces (not a thin-lens
                # bending kick). A fully reflective lens is therefore a mirror; a
                # fully transmissive lens is plain curved glass.
                lens = closestLens
                if lensIsEntry
                    # Hitting the outer surface. Roll the lens material.
                    r = random()
                    if r < lens.d1
                        # Diffuse: scatter off the surface in a random direction.
                        t = random() * 6.283185307179586
                        rayDirX = sin(t)
                        rayDirY = cos(t)
                        insideLens = null
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else if r < lens.r2
                        # Glossy reflection: mirror off the surface normal
                        # (precomputed during intersection).
                        nx = lensNormalX
                        ny = lensNormalY
                        d = 2 * (rayDirX*nx + rayDirY*ny)
                        rayDirX -= d * nx
                        rayDirY -= d * ny
                        insideLens = null
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else if r < lens.t3
                        # Transmissive: enter the glass and refract via Snell's
                        # law at the surface. This is the SAME vector Snell
                        # refraction used for transmissive segments -- the lens
                        # surface normal (precomputed during intersection) and the
                        # lens IOR do the bending. There is no separate lens
                        # physics: the curved surface shape + IOR determine the
                        # optical power, and the light does the rest.
                        #
                        # Entry: the ray is in air (n1 = 1.0) and enters glass
                        # (n2 = lens.ior), so eta = n1/n2 = 1.0 / ior. The
                        # surface normal (lensNormalX/Y) is the outward normal
                        # (glass -> air); orient it against the incoming ray so
                        # cosI = -dot is positive, then refract. Total internal
                        # reflection cannot occur entering (n1 < n2), but the
                        # sin2T > 1 branch is kept as a guard.
                        nx = lensNormalX
                        ny = lensNormalY
                        dot = rayDirX*nx + rayDirY*ny
                        if dot > 0
                            nx = -nx; ny = -ny
                            dot = -dot
                        cosI = -dot
                        eta = 1.0 / (lens.ior + bandOffset)
                        sin2T = eta*eta * (1.0 - cosI*cosI)
                        if sin2T > 1.0
                            # Guard: reflect (cannot happen entering, but keep
                            # the ray well-defined if it ever does).
                            rayDirX -= 2*dot*nx
                            rayDirY -= 2*dot*ny
                        else
                            cosT = sqrt(1.0 - sin2T)
                            rayDirX = eta*rayDirX + (eta*cosI - cosT)*nx
                            rayDirY = eta*rayDirY + (eta*cosI - cosT)*ny
                        mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                        if mag > 0
                            rayDirX /= mag
                            rayDirY /= mag
                        insideLens = lens
                        currentMedium = lens.ior + bandOffset
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else
                        # Absorbed
                        break

                # Exiting the lens: the transmissive ray is now in glass
                # (n1 = lens.ior) and exits into air (n2 = 1.0), so
                # eta = n1/n2 = ior. Refract via Snell's law at the back
                # surface. Unlike entry, TIR IS possible here (n1 > n2): if
                # the exit angle is steep enough (sin2T > 1), the ray reflects
                # back into the glass instead of exiting. This is real total
                # internal reflection, reachable because the ray is genuinely
                # going from a higher index to a lower one.
                nx = lensNormalX
                ny = lensNormalY
                dot = rayDirX*nx + rayDirY*ny
                if dot > 0
                    nx = -nx; ny = -ny
                    dot = -dot
                cosI = -dot
                eta = (lens.ior + bandOffset) / 1.0
                sin2T = eta*eta * (1.0 - cosI*cosI)
                if sin2T > 1.0
                    # Total internal reflection: bounce back into the glass.
                    rayDirX -= 2*dot*nx
                    rayDirY -= 2*dot*ny
                    # Stay inside the glass; the ray continues in the new
                    # (reflected) direction and will hit a surface again.
                else
                    cosT = sqrt(1.0 - sin2T)
                    rayDirX = eta*rayDirX + (eta*cosI - cosT)*nx
                    rayDirY = eta*rayDirY + (eta*cosI - cosT)*ny
                    mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                    if mag > 0
                        rayDirX /= mag
                        rayDirY /= mag
                    insideLens = null
                    currentMedium = 1.0
                rayOriginX = intX
                rayOriginY = intY
                continue

            r = random()
            rayOriginX = intX
            rayOriginY = intY
            lastSeg = closestSeg
        
            if r < closestSeg.d1
                # Diffuse reflection. Angle randomized.
                t = random() * 6.283185307179586
                rayDirX = sin(t)
                rayDirY = cos(t)

            else if r < closestSeg.r2
                # Glossy reflection. Angle reflected.
                xn = closestSeg.xn
                yn = closestSeg.yn
                d = 2 * (xn * rayDirX + yn * rayDirY)
                rayDirX -= d * xn
                rayDirY -= d * yn

            else if r < closestSeg.t3
                # Transmissive: light passes through the line, refracted by
                # Snell's law using the line's index of refraction. The IOR only
                # has an optical effect here -- on transmissive lines. A line
                # with no transmissive value never reaches this branch, so its
                # IOR is irrelevant (the ray is instead reflected or absorbed).
                #
                # The ray's current medium is tracked (currentMedium, starting
                # at 1.0 for air). At each transmissive crossing the segment's
                # IOR is n2 and the ray's current medium is n1, so the
                # interface is RECIPROCAL: entering glass (air->glass) and
                # exiting glass (glass->air) use the correct n1/n2 ratio. This
                # makes transmissive segments proper two-sided material
                # interfaces -- a glass slab (two lines with the same IOR)
                # refracts correctly at both surfaces, and total internal
                # reflection is modeled at glass->air transitions (n1 > n2).
                ior = closestSeg.ior
                n2 = ior + bandOffset
                if n2 != currentMedium
                    xn = closestSeg.xn
                    yn = closestSeg.yn
                    # Make sure the normal faces against the incoming ray.
                    dot = rayDirX * xn + rayDirY * yn
                    if dot > 0
                        xn = -xn
                        yn = -yn
                        dot = -dot
                    cosI = -dot
                    n1 = currentMedium
                    eta = n1 / n2
                    sin2T = eta * eta * (1.0 - cosI * cosI)
                    if sin2T > 1.0
                        # Total internal reflection: bounce back off the line.
                        # The ray stays in the current medium.
                        rayDirX -= 2 * dot * xn
                        rayDirY -= 2 * dot * yn
                    else
                        cosT = sqrt(1.0 - sin2T)
                        rayDirX = eta * rayDirX + (eta * cosI - cosT) * xn
                        rayDirY = eta * rayDirY + (eta * cosI - cosT) * yn
                        # The ray has crossed into the segment's medium.
                        currentMedium = n2
                    # Renormalize (refraction/reflection preserve length; guard
                    # float error).
                    mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                    if mag > 0
                        rayDirX /= mag
                        rayDirY /= mag

            else
                # Absorbed
                break

        return

    while numRays--
        t = random() * 6.283185307179586
        rayOriginX = lightX
        rayOriginY = lightY
        rayDirX = sin(t)
        rayDirY = cos(t)

        for band in activeBands
            traceBand(rayDirX, rayDirY, rayOriginX, rayOriginY, band.offset, band.counts)

    return {
        counts: (band.counts for band in activeBands),
        bands: activeBands,
        width: width,
        height: height,
    }

@job_trace = (msg) ->
    # Trace rays, and send back the per-band histogram buffers.

    c = @trace(msg)
    transfer = (band.buffer for band in c.counts)
    @postMessage({
        'job': msg.job,
        'cookie': msg.cookie,
        'numRays': msg.numRays,
        'counts': transfer,
        'bands': c.bands,
        'width': c.width,
        'height': c.height,
    }, transfer)


@job_accumulate = (msg) ->
    # Accumulate per-band samples from another thread's raytracing. No response.

    srcs = msg.counts

    if msg.cookie > @cookie
        # Newer cookie; start over. Rebuild the per-band accumulators from
        # the incoming band buffers and remember the band metadata + size.

        @accumulator = (new Uint32Array(b) for b in srcs)
        @bandInfo = msg.bands
        @width = msg.width or @width
        @height = msg.height or @height
        @raysTraced = msg.numRays
        @cookie = msg.cookie

    else if msg.cookie == @cookie
        # Accumulator matches; accumulate each band.
        # Use our saturation-robust accumulator loop only if enough rays
        # have been cast such that saturation is a concern.

        @raysTraced += msg.numRays
        if @raysTraced >= 0xffffff
            for k in [0...@accumulator.length]
                accumLoopSat(new Uint32Array(srcs[k]), @accumulator[k])
        else
            for k in [0...@accumulator.length]
                accumLoop(new Uint32Array(srcs[k]), @accumulator[k])


@job_render = (msg) ->
    # Using the current per-band accumulator state, render a colored RGBA
    # image by summing each band's histogram multiplied by its color.

    n = 0
    if @accumulator.length > 0
        n = @accumulator[0].length
    else
        n = ((@width or 0) * (@height or 0))
    pix = new Uint8ClampedArray(4 * n)
    br = Math.exp(1 + 10 * msg.exposure) / @raysTraced
    renderLoopColor(@accumulator, @bandInfo or [], pix, br)

    @postMessage({
        'job': msg.job,
        'cookie': @cookie,
        'raysTraced': @raysTraced,
        'pixels': pix.buffer,
    }, [pix.buffer])


@job_firstTrace = (msg) ->
    # Trace rays, replace the entire per-band accumulator with the new counts,
    # and return a rendered image. This is the fastest way to initialize the
    # accumulator with data from a modified scene, so this is what we use during
    # interactive rendering.

    c = @trace(msg)
    @accumulator = c.counts
    @bandInfo = c.bands
    @width = c.width
    @height = c.height
    @raysTraced = msg.numRays
    @cookie = msg.cookie
    @job_render(msg)


@onmessage = (event) =>
    msg = event.data
    this['job_' + msg.job](msg)
