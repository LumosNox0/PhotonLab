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
        s.ior = s.ior or 1.0

    # Prepare lenses: each lens has its own material (diffuse/reflective/
    # transmissive) which decides what happens when a ray hits its surface.
    # A lens with no material fields defaults to fully transmissive (plain
    # refracting glass), preserving the original lens behavior.
    for lens in lenses
        lens.diffuse ?= 0.0
        lens.reflective ?= 0.0
        lens.transmissive ?= 1.0
        lens.d1 = lens.diffuse
        lens.r2 = lens.d1 + lens.reflective
        lens.t3 = lens.r2 + lens.transmissive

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

            for lens in lenses
                ocx = rayOriginX - lens.x
                ocy = rayOriginY - lens.y
                b = ocx*rayDirX + ocy*rayDirY
                c = ocx*ocx + ocy*ocy - lens.r*lens.r
                disc = b*b - c
                continue if disc < 0
                if insideLens == lens
                    # Exit: the positive root (t0 is negative from inside).
                    t = -b + sqrt(disc)
                    if t > 1e-6 and t < closestLensDist
                        closestLensDist = t
                        closestLens = lens
                        lensIsEntry = false
                else
                    # Entry: the first positive root.
                    t = -b - sqrt(disc)
                    if t > 1e-6 and t < closestLensDist
                        closestLensDist = t
                        closestLens = lens
                        lensIsEntry = true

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
                        # Glossy reflection: mirror off the surface normal. The
                        # normal at a point on the circle is the radial direction
                        # from the lens center to the hit point.
                        nx = intX - lens.x
                        ny = intY - lens.y
                        nl = sqrt(nx*nx + ny*ny)
                        if nl > 0
                            nx /= nl
                            ny /= nl
                            d = 2 * (rayDirX*nx + rayDirY*ny)
                            rayDirX -= d * nx
                            rayDirY -= d * ny
                        insideLens = null
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else if r < lens.t3
                        # Transmissive: enter the glass. Light travels straight
                        # through the (uniform) glass, so the internal entry->exit
                        # path is a straight line. The bending is modeled as a
                        # single transverse kick as the ray leaves the lens.
                        insideLens = lens
                        rayOriginX = intX
                        rayOriginY = intY
                        continue

                    else
                        # Absorbed
                        break

                # Exiting the lens: only transmissive rays get here (they
                # entered at the surface). Apply the thin-lens bending kick. A
                # lens with f == 0 has no focusing power (flat), so leave the
                # ray straight. The strength scales with (ior - 1) and
                # inversely with |f|, so both the ior slider and the focal
                # length independently control how strongly light bends. Sign
                # of f sets converge vs diverge.
                if lens.f != 0
                    h = intY - lens.y
                    power = (lens.ior - 1.0) / lens.f
                    rayDirY = rayDirY - h * power * rayDirX
                mag = sqrt(rayDirX*rayDirX + rayDirY*rayDirY)
                if mag > 0
                    rayDirX /= mag
                    rayDirY /= mag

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
