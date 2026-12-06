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


@trace = (msg) ->
    # Raytracing loop! Traces a scene, passes back the histogram array afterward.
    # Returns a buffer object.

    width = msg.width
    height = msg.height
    lightX = msg.lightX
    lightY = msg.lightY
    segments = msg.segments
    lenses = msg.lenses or []
    numRays = msg.numRays

    counts = new Uint32Array(width * height)

    sqrt = Math.sqrt
    random = Math.random
    sin = Math.sin
    cos = Math.cos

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

        # Lens center and axis direction (optical axis along the drag).
        lens._cx = (lens.x0 + lens.x1) / 2.0
        lens._cy = (lens.y0 + lens.y1) / 2.0
        lens._cos = dx / lens._L
        lens._sin = dy / lens._L

        # Half-width r is the lens's extent perpendicular to the axis (the
        # half-thickness for convex, the half-aperture for concave). Curvature
        # f scales the shape: t grows with |f| (capped at 5 so very strong
        # curvature stays well-defined instead of collapsing the arcs).
        r = lens.r or 12
        f = lens.f or 0
        t = Math.min(5.0, Math.abs(f) / 500.0)
        lens._curv = t
        lens._convex = f >= 0

        if lens._convex
            # Biconvex: half-thickness (bulge) grows with |f|. A minimum
            # thickness keeps the arcs well-defined even at f~0 (flat lens).
            # The bulge is capped at the half-drag-length h so a very strong
            # curve stays a well-formed lens instead of growing past the drag
            # extent (which would encompass the light source).
            h = lens._L / 2.0
            lens._h = h
            tt = Math.min(r * t, h)
            if tt < 0.5
                tt = 0.5
            lens._t = tt
            # Circle through (-h,0), (h,0), (0,tt): center (0,c), radius R.
            lens._c = (tt*tt - h*h) / (2.0 * tt)
            lens._R = (tt*tt + h*h) / (2.0 * tt)
            lens._flat = false
        else
            # Biconcave: aperture half-width grows with |f|; inward sagitta is
            # half the aperture so the surfaces never cross. The aperture is
            # capped at the half-drag-length h so a very strong curve stays a
            # well-formed lens.
            h = lens._L / 2.0
            lens._h = h
            a = Math.min(r * t, h)
            if a < 1.0
                a = 1.0
            s = a * 0.5
            lens._a = a
            lens._s = s
            # Circle through (-h,a), (h,a), (0,a-s): center (0,c), radius R.
            d = (s*s - h*h) / (2.0 * s)
            lens._R = (s*s + h*h) / (2.0 * s)
            lens._c = a - d
            lens._flat = false

    while numRays--

        ################################################################
        # Start a new ray, at the light source

        t = random() * 6.283185307179586
        rayOriginX = lightX
        rayOriginY = lightY
        rayDirX = sin(t)
        rayDirY = cos(t)
        lastSeg = null
        insideLens = null
        lensNormalX = 0
        lensNormalY = 0
        lensLocalX = 0
        lensLocalY = 0

        ################################################################
        # Cast until the ray is absorbed or we hit our bounce limit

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
            # axis along the drag direction), solve the quadratic for each arc
            # surface, and transform the hit point and normal back to world coords.
            for lens in lenses
                continue if lens._invalid
                # Ray in lens-local coordinates.
                ox = (rayOriginX - lens._cx)*lens._cos + (rayOriginY - lens._cy)*lens._sin
                oy = -(rayOriginX - lens._cx)*lens._sin + (rayOriginY - lens._cy)*lens._cos
                dx = rayDirX*lens._cos + rayDirY*lens._sin
                dy = -rayDirX*lens._sin + rayDirY*lens._cos

                # Surface A is the "upper" arc, surface B the "lower" arc. Both are
                # circles of radius _R; their centres sit on the lens's y axis.
                #   Convex:  centres at (0, +_c) and (0, -_c); arcs bulge outward.
                #   Concave: centres at (0, +_c) and (0, -_c); arcs bulge inward
                #            (the glass lies outside the circles, on the far side
                #            from each centre, so the outward normal is -radial).
                cAx = 0; cAy = lens._c; cAR = lens._R
                cBx = 0; cBy = -lens._c; cBR = lens._R

                for surf in ['A', 'B']
                    if surf == 'A'
                        ocx = ox - cAx; ocy = oy - cAy; cr = cAR
                    else
                        ocx = ox - cBx; ocy = oy - cBy; cr = cBR
                    b = ocx*dx + ocy*dy
                    c = ocx*ocx + ocy*ocy - cr*cr
                    disc = b*b - c
                    continue if disc < 0
                    roots = [-b - sqrt(disc), -b + sqrt(disc)]
                    for t in roots
                        if t > 1e-6 and t < closestLensDist
                            px = ox + t*dx; py = oy + t*dy
                            # The physical surface only spans the lens body:
                            # between the two rims at x = ±_h. Surface A is the
                            # upper arc (y >= 0), surface B the lower arc (y <= 0).
                            # Concave lenses additionally stop at the cap planes
                            # y = ±_a (the aperture is open beyond them).
                            if px > lens._h or px < -lens._h
                                continue
                            if surf == 'A' and py < 0
                                continue
                            if surf == 'B' and py > 0
                                continue
                            if !lens._convex and (py > lens._a or py < -lens._a)
                                continue
                            # Radial unit vector (local). For a convex surface the
                            # glass is inside the circle, so the outward normal
                            # is +radial; for a concave surface the glass is
                            # outside the circle, so the outward normal is -radial.
                            if surf == 'A'
                                rx = cAx; ry = cAy
                            else
                                rx = cBx; ry = cBy
                            nx = (px - rx) / cr
                            ny = (py - ry) / cr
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

                # Thin-lens midpoint plane. The two arc surfaces of a concave
                # lens sag inward, leaving a gap across the middle of the
                # aperture through which a straight ray would pass without
                # ever hitting a surface -- so a surface-only bending kick
                # would leave that middle un-bent (a concave lens would look
                # flat). Detect the ray's crossing of the lens's midpoint plane
                # (local x = 0, the plane perpendicular to the optical axis at
                # the drag's centre) and treat it as a thin-lens interaction,
                # so the bending kick still applies by the ray's height
                # (local y at the crossing). For convex lenses the arc surface
                # is always closer, so the plane never wins there; for concave
                # it catches the middle gap. Only considered when the ray is
                # outside this lens (not already inside its glass), so it never
                # double-applies.
                if !lens._convex and insideLens != lens
                    continue if dx == 0
                    tp = -ox / dx
                    if tp > 1e-6 and tp < closestLensDist
                        pyp = oy + tp*dy
                        if pyp > -lens._a and pyp < lens._a
                            # Midpoint plane normal is +local x, transformed to
                            # world: (_cos, _sin). The ray is outside the glass,
                            # so crossing the centre plane is always an entry.
                            nnx = lens._cos
                            nny = lens._sin
                            lensIsEntry = true
                            closestLensDist = tp
                            closestLens = lens
                            lensNormalX = nnx
                            lensNormalY = nny
                            lensLocalX = 0
                            lensLocalY = pyp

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
            counts[i] += xgap * (1 - yend + ypxl1)
            counts[i + hY] += xgap * (yend - ypxl1)
            intery = yend + gradient

            # Second endpoint
            x15 = x1 + 0.5
            xpxl2 = x15|0
            yend = y1 + gradient * (xpxl2- x1)
            xgap = br * (x15 - xpxl2)
            ypxl2 = yend|0
            i = hX * xpxl2 + hY * ypxl2
            counts[i] += xgap * (1 - yend + ypxl2)
            counts[i + hY] += xgap * (yend - ypxl2)

            lineLoop(counts, hX * xpxl1, hX * xpxl2, br, intery, gradient, hX, hY)

            ################################################################
            # What happens to the ray now?

            if isLens
                # A lens has its own material (diffuse/reflective/transmissive),
                # exactly like a line. When a ray hits the lens surface we roll
                # that material to decide what happens: scatter (diffuse),
                # mirror (reflective), or transmit through the glass (transmissive).
                # Only transmissive rays enter the glass; the thin-lens bending
                # kick is applied as they leave. A fully reflective lens is
                # therefore a mirror; a fully transmissive lens is plain glass.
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
                        # Transmissive: enter the glass. Apply the thin-lens
                        # bending kick here, on entry, so it fires for every
                        # transmissive ray regardless of how the ray later
                        # exits the lens. (Concave lenses let a ray enter one
                        # arc and escape through the side aperture without
                        # crossing the second arc, so an exit-only kick would
                        # silently do nothing for them.)
                        #
                        # Paraxial thin-lens rule: the kick is the ray's height
                        # from the optical axis (lensLocalY, the coordinate
                        # PERPENDICULAR to the drag, i.e. across the lens)
                        # times the lens power, directed perpendicular to the
                        # drag axis -- toward the axis (convex, converging) or
                        # away from it (concave, diverging). The perpendicular
                        # to the drag direction (_cos,_sin) is (-_sin,_cos).
                        # Deflecting perpendicular to the axis (not along it)
                        # is what actually bends light sideways; deflecting along
                        # the drag would just change the along-travel component
                        # and, for light already traveling along the drag, would
                        # normalize away to no deflection at all. The strength
                        # scales with the curve strength t (grows with |f|,
                        # capped at 5); tanh keeps it bounded. Sign comes from
                        # f. The kick is expressed in world space and is
                        # independent of the ray's travel direction -- which is
                        # exactly what makes it RECIPROCAL. "Toward the axis"
                        # is a geometric direction, not a travel-direction one:
                        # a ray above the axis bends downward (toward the axis)
                        # whether it travels left-to-right or right-to-left, so
                        # a convex lens converges from both sides and a concave
                        # lens diverges from both sides (verified by the
                        # reverse-direction reciprocity test in test-optics.js).
                        # Reversing the kick for reverse propagation would BREAK
                        # reciprocity, not restore it.
                        if lens.f != 0
                            sign = 1.0
                            if lens.f < 0
                                sign = -1.0
                            # Paraxial thin-lens power. The divisor sets the focal
                            # length: f_lens ~ divisor / ((ior-1) * tanh(_curv)).
                            # At full curvature (tanh~1, ior 1.5) the divisor 15
                            # gave f_lens ~ 30px -- far shorter than the lens
                            # body, so rays bent non-paraxially (up to ~75deg),
                            # focusing at the lens tips and (for concave lenses
                            # oriented along the light) reversing ray direction,
                            # which looked like reflection. A divisor of 100
                            # gives f_lens ~ 200px at full curvature: bends stay
                            # paraxial (<~17deg at r=60), the focus lands well
                            # past the lens body, and concave lenses diverge
                            # without reversing any ray.
                            power = (lens.ior - 1.0) * sign * Math.tanh(lens._curv) / 100.0
                            bend = -lensLocalY * power
                            rayDirX += bend * (-lens._sin)
                            rayDirY += bend * lens._cos
                            mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                            if mag > 0
                                rayDirX /= mag
                                rayDirY /= mag
                        insideLens = lens
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else
                        # Absorbed
                        break

                # Exiting the lens: a transmissive ray that entered the glass
                # has already had its thin-lens bending kick applied on entry,
                # so on exit we simply leave the ray traveling in its new
                # direction. A lens with f == 0 (flat) never bent, so it is
                # left straight.
                insideLens = null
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
                # NOTE: this is a ONE-SIDED optical interface model (air ->
                # glass), not a material slab. eta = 1.0 / ior is applied on
                # every transmissive crossing, regardless of which side the ray
                # approaches from. The ray's medium is not tracked, so a ray
                # that crosses the same refractive line a second time (from the
                # other side) is refracted as air -> glass again rather than
                # glass -> air. Full slab refraction and total internal
                # reflection are therefore NOT modeled: TIR requires a
                # high-index -> low-index transition, but lines with ior 1.0
                # are skipped (no bending), so no crossing ever goes from a
                # higher index to a lower one. This is a deliberate toy
                # simplification; the lens path (a separate heuristic thin-lens
                # kick) is likewise not full surface Snell refraction.
                ior = closestSeg.ior
                if ior != 1.0
                    xn = closestSeg.xn
                    yn = closestSeg.yn
                    # Make sure the normal faces against the incoming ray.
                    dot = rayDirX * xn + rayDirY * yn
                    if dot > 0
                        xn = -xn
                        yn = -yn
                        dot = -dot
                    cosI = -dot
                    eta = 1.0 / ior
                    sin2T = eta * eta * (1.0 - cosI * cosI)
                    if sin2T > 1.0
                        # Total internal reflection: bounce back off the line.
                        rayDirX -= 2 * dot * xn
                        rayDirY -= 2 * dot * yn
                    else
                        cosT = sqrt(1.0 - sin2T)
                        rayDirX = eta * rayDirX + (eta * cosI - cosT) * xn
                        rayDirY = eta * rayDirY + (eta * cosI - cosT) * yn
                    # Renormalize (refraction preserves length; guard float error).
                    mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                    if mag > 0
                        rayDirX /= mag
                        rayDirY /= mag

            else
                # Absorbed
                break

    return counts


@job_trace = (msg) ->
    # Trace rays, and send back the buffer.

    c = @trace(msg)
    @postMessage({
        'job': msg.job,
        'cookie': msg.cookie,
        'numRays': msg.numRays,
        'counts': c.buffer,
    }, [c.buffer])


@job_accumulate = (msg) ->
    # Accumulate samples from another thread's raytracing. No response.

    src = new Uint32Array(msg.counts)

    if msg.cookie > @cookie
        # Newer cookie; start over

        @accumulator = src
        @raysTraced = msg.numRays
        @cookie = msg.cookie

    else if msg.cookie == @cookie
        # Accumulator matches.
        # Use our saturation-robust accumulator loop only if enough rays
        # have been cast such that saturation is a concern.

        @raysTraced += msg.numRays
        if @raysTraced >= 0xffffff
            accumLoopSat(src, @accumulator)
        else
            accumLoop(src, @accumulator)


@job_render = (msg) ->
    # Using the current accumulator state, render an RGBA image.

    pix = new Uint8ClampedArray(4 * @accumulator.length)
    br = Math.exp(1 + 10 * msg.exposure) / @raysTraced
    renderLoop(@accumulator, pix, br)

    @postMessage({
        'job': msg.job,
        'cookie': @cookie,
        'raysTraced': @raysTraced,
        'pixels': pix.buffer,
    }, [pix.buffer])


@job_firstTrace = (msg) ->
    # Trace rays, replace the entire accumulator buffer with the new counts,
    # and return a rendered image. This is the fastest way to initialize the
    # accumulator with data from a modified scene, so this is what we use during
    # interactive rendering.

    @accumulator = @trace(msg)
    @raysTraced = msg.numRays
    @cookie = msg.cookie
    @job_render(msg)


@onmessage = (event) =>
    msg = event.data
    this['job_' + msg.job](msg)
