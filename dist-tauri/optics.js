// Photon Lab — shared optical geometry, spectral utilities,
// deterministic Ray Inspector tracer, and state serialization.

export const LAMBDA_RED = 700;
export const LAMBDA_VIOLET = 400;
export const MAX_BANDS = 12;

export const MATERIAL_PRESETS = [
  { id: 'air', label: 'Air', ior: 1.0, abbe: 0, dispersion: 0.0 },
  { id: 'water', label: 'Water', ior: 1.333, abbe: 55.8, dispersion: 0.42 },
  { id: 'crown', label: 'Crown', ior: 1.517, abbe: 64.2, dispersion: 0.52 },
  { id: 'flint', label: 'Flint', ior: 1.785, abbe: 25.8, dispersion: 1.25 },
  { id: 'sapphire', label: 'Sapphire', ior: 1.768, abbe: 72.2, dispersion: 0.58 },
  { id: 'diamond', label: 'Diamond', ior: 2.417, abbe: 55.3, dispersion: 1.4 },
];

export function clamp(v, lo, hi) {
  if (v !== v) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(rgb) {
  const r = Math.round(clamp(rgb?.[0] ?? 1, 0, 1) * 255);
  const g = Math.round(clamp(rgb?.[1] ?? 1, 0, 1) * 255);
  const b = Math.round(clamp(rgb?.[2] ?? 1, 0, 1) * 255);
  return (
    '#' +
    r.toString(16).padStart(2, '0') +
    g.toString(16).padStart(2, '0') +
    b.toString(16).padStart(2, '0')
  );
}

// CIE-inspired spectral wavelength (nm) -> RGB [0,1]
export function wavelengthToRGB(w) {
  let r = 0, g = 0, b = 0;
  if (w >= 380 && w < 440) {
    r = -(w - 440) / 60;
    b = 1;
  } else if (w >= 440 && w < 490) {
    g = (w - 440) / 50;
    b = 1;
  } else if (w >= 490 && w < 510) {
    g = 1;
    b = -(w - 510) / 20;
  } else if (w >= 510 && w < 580) {
    r = (w - 510) / 70;
    g = 1;
  } else if (w >= 580 && w < 645) {
    r = 1;
    g = -(w - 645) / 65;
  } else if (w >= 645 && w <= 700) {
    r = 1;
  }
  let factor = 1;
  if (w >= 380 && w < 420) {
    factor = 0.3 + (0.7 * (w - 380)) / 40;
  } else if (w > 700 && w <= 780) {
    factor = 0.3 + (0.7 * (780 - w)) / 80;
  }
  return [r * factor, g * factor, b * factor];
}

// Average RGB integral of wavelengthToRGB across [LAMBDA_VIOLET, LAMBDA_RED]
// so continuous spectral sampling reconstructs neutral white light exactly.
export const SPECTRUM_NORM = (() => {
  let sr = 0, sg = 0, sb = 0;
  const N = 600;
  for (let i = 0; i < N; i++) {
    const lam = LAMBDA_VIOLET + ((i + 0.5) / N) * (LAMBDA_RED - LAMBDA_VIOLET);
    const c = wavelengthToRGB(lam);
    sr += c[0];
    sg += c[1];
    sb += c[2];
  }
  return [sr / N, sg / N, sb / N];
})();

export function evenlySpacedWavelengths(n) {
  if (n <= 1) return [550];
  const out = [];
  const span = LAMBDA_RED - LAMBDA_VIOLET;
  for (let i = 0; i < n; i++) {
    out.push(Math.round(LAMBDA_RED - (i * span) / (n - 1)));
  }
  return out;
}

// Cauchy-inspired offset: shorter wavelengths (violet) refract more than red.
export function dispersionOffset(lambda, strength = 1.0) {
  if (strength <= 0) return 0;
  const invLam = 1 / (lambda * lambda);
  const invRed = 1 / (LAMBDA_RED * LAMBDA_RED);
  const invVio = 1 / (LAMBDA_VIOLET * LAMBDA_VIOLET);
  const t = clamp((invLam - invRed) / (invVio - invRed), 0, 1);
  return t * 0.14 * strength;
}

export function buildBands(bandCount, dispersionStrength, accurateDispersion) {
  const n = clamp(Math.round(bandCount || 1), 1, MAX_BANDS);
  const bands = [];
  if (n === 1) {
    bands.push({ idx: 0, lambda: 550, offset: 0, color: [1, 1, 1] });
    return bands;
  }
  const wavelengths = evenlySpacedWavelengths(n);
  for (let i = 0; i < n; i++) {
    const lambda = wavelengths[i];
    bands.push({
      idx: i,
      lambda,
      offset: dispersionOffset(lambda, dispersionStrength),
      color: wavelengthToRGB(lambda),
    });
  }
  // Smooth color overlap across neighboring bands for seamless spectra
  if (accurateDispersion && bands.length > 1) {
    const raw = bands.map((b) => b.color.slice());
    for (let k = 0; k < bands.length; k++) {
      let r = 0, g = 0, b = 0, wSum = 0;
      for (let d = -2; d <= 2; d++) {
        const j = k + d;
        if (j < 0 || j >= bands.length) continue;
        const w = 1 - Math.abs(d) * 0.42;
        if (w <= 0) continue;
        r += w * raw[j][0];
        g += w * raw[j][1];
        b += w * raw[j][2];
        wSum += w;
      }
      if (wSum > 0) {
        bands[k].color = [r / wSum, g / wSum, b / wSum];
      }
    }
  }
  // Normalize band colors channel-by-channel so white reconstructs to white
  let sumR = 0, sumG = 0, sumB = 0;
  for (const b of bands) {
    sumR += b.color[0];
    sumG += b.color[1];
    sumB += b.color[2];
  }
  for (const b of bands) {
    b.color[0] = sumR > 0 ? b.color[0] / sumR : 1 / bands.length;
    b.color[1] = sumG > 0 ? b.color[1] / sumG : 1 / bands.length;
    b.color[2] = sumB > 0 ? b.color[2] / sumB : 1 / bands.length;
  }
  return bands;
}

// Compute triangle vertices of an equilateral prism defined by drag axis (x0,y0)->(x1,y1)
export function prismVertices(p) {
  const dx = p.x1 - p.x0;
  const dy = p.y1 - p.y0;
  const L = Math.hypot(dx, dy);
  if (L < 1) return null;
  const cx = (p.x0 + p.x1) * 0.5;
  const cy = (p.y0 + p.y1) * 0.5;
  const h = L * Math.sqrt(3) * 0.5;
  // Perpendicular unit vector pointing upward for left-to-right drag
  const nx = dy / L;
  const ny = -dx / L;
  // Apex at +2/3 height, base vertices at -1/3 height
  return [
    { x: cx + nx * (h * (2 / 3)), y: cy + ny * (h * (2 / 3)) },
    { x: p.x0 - nx * (h * (1 / 3)), y: p.y0 - ny * (h * (1 / 3)) },
    { x: p.x1 - nx * (h * (1 / 3)), y: p.y1 - ny * (h * (1 / 3)) },
  ];
}

// Compute polyline vertices approximating a parabolic mirror defined by endpoints + curvature (f)
export function parabolicMirrorPoints(m, steps = 64) {
  const dx = m.x1 - m.x0;
  const dy = m.y1 - m.y0;
  const L = Math.hypot(dx, dy);
  if (L < 1) return null;
  const cx = (m.x0 + m.x1) * 0.5;
  const cy = (m.y0 + m.y1) * 0.5;
  const tx = dx / L;
  const ty = dy / L;
  const nx = -ty;
  const ny = tx;
  const a = L * 0.5;
  // Signed sag: positive curves in +normal, negative in -normal
  const sag = clamp((m.f ?? 600) / 2500, -1, 1) * a * 0.65;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const u = (i / steps) * 2 - 1; // -1..1
    const y = u * a;
    const x = sag * (1 - u * u);
    pts.push({
      x: cx + tx * y + nx * x,
      y: cy + ty * y + ny * x,
    });
  }
  return pts;
}

// Expand high-level scene objects into a unified list of trace primitives
// (precomputed segments for walls/prisms/parabolic mirrors + analytic lenses & circles).
export function compileScenePrimitives(scene, width, height, bounds = null) {
  const segments = [];
  const lenses = [];
  const circles = [];
  const parabolas = [];

  // Outer absorbing scene boundary walls (supports pannable/zoomable world bounds)
  const minX = bounds ? bounds.minX : 0;
  const minY = bounds ? bounds.minY : 0;
  const maxX = bounds ? bounds.maxX : width - 1;
  const maxY = bounds ? bounds.maxY : height - 1;
  const addWall = (x0, y0, x1, y1) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return;
    segments.push({
      x0, y0, x1, y1,
      xn: -dy / len, yn: dx / len,
      d1: 0, r2: 0, t3: 0,
      ior: 1.0,
      cr: 1, cg: 1, cb: 1,
      grating: false,
      gratingLines: 0,
      isBoundary: true,
    });
  };
  addWall(minX, minY, maxX, minY);
  addWall(minX, minY, minX, maxY);
  addWall(maxX, maxY, maxX, minY);
  addWall(maxX, maxY, minX, maxY);

  // User segments & diffraction gratings
  for (const s of scene.segments || []) {
    const dx = s.x1 - s.x0;
    const dy = s.y1 - s.y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) continue;
    const d = clamp(s.diffuse ?? 0, 0, 1);
    const r = clamp(s.reflective ?? 0, 0, 1);
    const t = clamp(s.transmissive ?? 0, 0, 1);
    const col = s.color || [1, 1, 1];
    segments.push({
      x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1,
      xn: -dy / len, yn: dx / len,
      d1: d, r2: d + r, t3: d + r + t,
      ior: clamp(s.ior ?? 1.5, 1.0, 2.5),
      cr: col[0], cg: col[1], cb: col[2],
      grating: !!s.grating,
      gratingLines: s.gratingLines ?? 600,
      sensor: !!s.sensor,
      isInterface: false,
      srcId: s.id,
    });
  }

  // Parabolic mirrors -> exact analytic curves (zero faceting / zero reflection banding)
  for (const m of scene.mirrors || []) {
    const dx = m.x1 - m.x0;
    const dy = m.y1 - m.y0;
    const L = Math.hypot(dx, dy);
    if (L < 1) continue;
    const d = clamp(m.diffuse ?? 0, 0, 1);
    const r = clamp(m.reflective ?? 1, 0, 1);
    const t = clamp(m.transmissive ?? 0, 0, 1);
    const col = m.color || [1, 1, 1];
    const tx = dx / L;
    const ty = dy / L;
    const nx = -ty;
    const ny = tx;
    const a = L * 0.5;
    const sag = clamp((m.f ?? 600) / 2500, -1, 1) * a * 0.65;
    parabolas.push({
      cx: (m.x0 + m.x1) * 0.5,
      cy: (m.y0 + m.y1) * 0.5,
      tx, ty, nx, ny,
      a, sag,
      k: sag / (a * a),
      d1: d, r2: d + r, t3: d + r + t,
      ior: clamp(m.ior ?? 1.5, 1.0, 2.5),
      cr: col[0], cg: col[1], cb: col[2],
      srcId: m.id,
    });
  }

  // Glass prisms -> 3 closed edges with true medium entry/exit tracking
  const prisms = [];
  for (const p of scene.prisms || []) {
    const verts = prismVertices(p);
    if (!verts) continue;
    const d = clamp(p.diffuse ?? 0, 0, 1);
    const r = clamp(p.reflective ?? 0, 0, 1);
    const t = clamp(p.transmissive ?? 1, 0, 1);
    const col = p.color || [1, 1, 1];
    const ior = clamp(p.ior ?? 1.62, 1.0, 2.5);
    const pid = prisms.length;
    prisms.push({ verts, ior, d1: d, r2: d + r, t3: d + r + t, cr: col[0], cg: col[1], cb: col[2], srcId: p.id });
    for (let i = 0; i < 3; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % 3];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      // Outward normal: check against centroid
      const cx = (verts[0].x + verts[1].x + verts[2].x) / 3;
      const cy = (verts[0].y + verts[1].y + verts[2].y) / 3;
      let xn = -dy / len, yn = dx / len;
      const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
      if (xn * (mx - cx) + yn * (my - cy) < 0) { xn = -xn; yn = -yn; }
      segments.push({
        x0: a.x, y0: a.y, x1: b.x, y1: b.y,
        xn, yn,
        d1: d, r2: d + r, t3: d + r + t,
        ior,
        cr: col[0], cg: col[1], cb: col[2],
        grating: false,
        gratingLines: 0,
        bodyType: 'prism',
        bodyId: pid,
        srcId: p.id,
      });
    }
  }

  // Multi-slit aperture blockers -> exact opaque segments leaving centered slit openings
  for (const ap of scene.apertures || []) {
    const pieces = compileApertureSegments(ap);
    const d = clamp(ap.diffuse ?? 0.08, 0, 1);
    const r = clamp(ap.reflective ?? 0, 0, 1);
    const t = clamp(ap.transmissive ?? 0, 0, 1);
    const col = ap.color || [1, 1, 1];
    for (const seg of pieces) {
      segments.push({
        x0: seg.x0, y0: seg.y0, x1: seg.x1, y1: seg.y1,
        xn: seg.xn, yn: seg.yn,
        d1: d, r2: d + r, t3: d + r + t,
        ior: 1.0,
        cr: col[0], cg: col[1], cb: col[2],
        grating: false,
        gratingLines: 0,
        srcId: ap.id,
      });
    }
  }

  // Custom Bezier glass / mirror / filter shapes (with analytical smooth endpoint normals)
  for (const sh of scene.shapes || []) {
    const { poly, segments: shSegs, isClosed } = compileShapeSegments(sh);
    if (!poly || poly.length < 2 || !shSegs.length) continue;
    const d = clamp(sh.diffuse ?? 0, 0, 1);
    const r = clamp(sh.reflective ?? 0, 0, 1);
    const t = clamp(sh.transmissive ?? 1, 0, 1);
    const col = sh.color || [1, 1, 1];
    const ior = clamp(sh.ior ?? 1.517, 1.0, 2.5);
    const bodyId = isClosed ? prisms.length : -1;
    if (isClosed) {
      prisms.push({ verts: poly, ior, d1: d, r2: d + r, t3: d + r + t, cr: col[0], cg: col[1], cb: col[2], srcId: sh.id });
    }
    for (const seg of shSegs) {
      segments.push({
        x0: seg.x0, y0: seg.y0, x1: seg.x1, y1: seg.y1,
        xn: seg.xn, yn: seg.yn,
        nx0: seg.nx0, ny0: seg.ny0,
        nx1: seg.nx1, ny1: seg.ny1,
        smoothN: seg.smoothN,
        d1: d, r2: d + r, t3: d + r + t,
        ior,
        cr: col[0], cg: col[1], cb: col[2],
        grating: false,
        gratingLines: 0,
        bodyType: isClosed ? 'prism' : undefined,
        bodyId: isClosed ? bodyId : undefined,
        srcId: sh.id,
      });
    }
  }

  // Analytic biconvex / biconcave / plano-convex / plano-concave lenses
  for (const l of scene.lenses || []) {
    const dx = l.x1 - l.x0;
    const dy = l.y1 - l.y0;
    const L = Math.hypot(dx, dy);
    if (L <= 0.5) continue;
    const d = clamp(l.diffuse ?? 0, 0, 1);
    const r = clamp(l.reflective ?? 0, 0, 1);
    const t = clamp(l.transmissive ?? 1, 0, 1);
    const col = l.color || [1, 1, 1];
    const ior = clamp(l.ior ?? 1.52, 1.0, 2.5);
    const f = l.f ?? 800;
    const minR = l.r ?? 12;
    const a = Math.max(L * 0.5, minR);
    const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
    const isPlano = l.shape === 'plano';
    const convex = f >= 0;
    const flat = tt < 0.5;

    const entry = {
      cx: (l.x0 + l.x1) * 0.5,
      cy: (l.y0 + l.y1) * 0.5,
      cos: dy / L,
      sin: -dx / L,
      L, a, tt, convex, isPlano, flat,
      ior, d1: d, r2: d + r, t3: d + r + t,
      cr: col[0], cg: col[1], cb: col[2],
      frontFlat: false,
      backFlat: isPlano,
      frontX: -0.5,
      backX: 0.5,
      R: 0, frontCx: 0, backCx: 0, rimX: 0, edgeT: 1,
      srcId: l.id,
    };

    if (flat) {
      entry.frontFlat = true;
      entry.backFlat = true;
      entry.frontX = -0.5;
      entry.backX = 0.5;
    } else if (convex) {
      const R = (a * a + tt * tt) / (2 * tt);
      const c0 = (a * a - tt * tt) / (2 * tt);
      entry.R = R;
      entry.frontCx = c0;
      entry.backCx = isPlano ? 0 : -c0;
      entry.rimX = 0;
      entry.backX = isPlano ? 0 : 0;
    } else {
      const ct = Math.max(1.5, a * 0.06);
      const et = 2 * tt + ct;
      const cxF = (a * a + (et * et - ct * ct) / 4) / (ct - et);
      const R = Math.abs(cxF + ct / 2);
      entry.R = R;
      entry.edgeT = et;
      entry.frontCx = cxF;
      entry.backCx = -cxF;
      entry.rimX = isPlano ? ct * 0.5 : et * 0.5;
      entry.frontRimX = et * 0.5;
      entry.backX = ct * 0.5;
    }
    lenses.push(entry);
  }

  // Glass circles / bubbles
  for (const c of scene.circles || []) {
    const r = Math.max(2, c.r ?? 40);
    const d = clamp(c.diffuse ?? 0, 0, 1);
    const ref = clamp(c.reflective ?? 0, 0, 1);
    const t = clamp(c.transmissive ?? 1, 0, 1);
    const col = c.color || [1, 1, 1];
    circles.push({
      cx: c.cx, cy: c.cy, r, r2sq: r * r,
      ior: clamp(c.ior ?? 1.5, 1.0, 2.5),
      d1: d, r2: d + ref, t3: d + ref + t,
      cr: col[0], cg: col[1], cb: col[2],
      srcId: c.id,
    });
  }

  return { segments, lenses, circles, prisms, parabolas };
}

export function pointInLens(px, py, lens) {
  const lox = (px - lens.cx) * lens.cos + (py - lens.cy) * lens.sin;
  const loy = -(px - lens.cx) * lens.sin + (py - lens.cy) * lens.cos;
  if (Math.abs(loy) > lens.a) return false;
  if (lens.flat) {
    return lox > lens.frontX && lox < lens.backX;
  }
  if (lens.convex) {
    const oc1x = lox - lens.frontCx;
    if (oc1x * oc1x + loy * loy > lens.R * lens.R) return false;
    if (lens.isPlano) return lox <= 0;
    const oc2x = lox - lens.backCx;
    return oc2x * oc2x + loy * loy <= lens.R * lens.R;
  } else {
    const minX = -(lens.frontRimX ?? lens.rimX);
    const maxX = lens.isPlano ? lens.backX : lens.rimX;
    if (lox < minX || lox > maxX) return false;
    const oc1x = lox - lens.frontCx;
    if (oc1x * oc1x + loy * loy < lens.R * lens.R) return false;
    if (lens.isPlano) return true;
    const oc2x = lox - lens.backCx;
    return oc2x * oc2x + loy * loy >= lens.R * lens.R;
  }
}

// Ray-casting even-odd point-in-polygon test
export function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const hit = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

export function findContainingPrism(px, py, prisms) {
  if (!prisms || !prisms.length) return -1;
  for (let i = 0; i < prisms.length; i++) {
    const v = prisms[i].verts;
    if (v && v.length >= 3 && pointInPoly(px, py, v)) return i;
  }
  return -1;
}

// Schlick's Fresnel reflectance
export function schlickFresnel(cosI, n1, n2) {
  let r0 = (n1 - n2) / (n1 + n2);
  r0 = r0 * r0;
  const x = 1 - cosI;
  const x2 = x * x;
  return r0 + (1 - r0) * x2 * x2 * x;
}

// Deterministic Ray Inspector: returns array of crisp ray polylines + hit annotations
export function traceInspectorRays(scene, width, height, rayCount = 16, bounds = null) {
  const { segments, lenses, circles, prisms, parabolas } = compileScenePrimitives(scene, width, height, bounds);
  const lights = scene.lights && scene.lights.length ? scene.lights : [
    { type: 'point', x: width * 0.5, y: height * 0.5, angle: 0, spread: 45, width: 100, color: [1, 1, 1], intensity: 1 }
  ];
  const bands = buildBands(Math.min(scene.bandCount || 1, 3), scene.dispersionStrength ?? 0.65, scene.accurateDispersion);
  const useBands = (scene.bandCount || 1) > 1 ? [bands[0], bands[Math.floor(bands.length / 2)], bands[bands.length - 1]] : [bands[0]];

  const bgIor = clamp(scene.bgIor ?? 1.0, 1.0, 2.5);
  const bgDispersion = clamp(scene.bgDispersion ?? 0.0, 0.0, 2.0);
  const raysOut = [];
  const hitsOut = [];
  const perLight = Math.max(3, Math.round(rayCount / lights.length));

  for (const light of lights) {
    const lCol = light.color || [1, 1, 1];
    const angRad = ((light.angle ?? 0) * Math.PI) / 180;
    const dirX0 = Math.cos(angRad);
    const dirY0 = Math.sin(angRad);
    const perpX = -dirY0;
    const perpY = dirX0;

    for (let i = 0; i < perLight; i++) {
      const f = perLight === 1 ? 0.5 : i / (perLight - 1);
      let ox = light.x, oy = light.y, dx = dirX0, dy = dirY0;
      if (light.type === 'beam') {
        const bw = light.width ?? 100;
        const off = (f - 0.5) * bw;
        ox += perpX * off;
        oy += perpY * off;
      } else if (light.type === 'spot') {
        const spreadRad = ((light.spread ?? 40) * Math.PI) / 180;
        const a = angRad + (f - 0.5) * spreadRad;
        dx = Math.cos(a);
        dy = Math.sin(a);
      } else {
        const a = (i / perLight) * Math.PI * 2;
        dx = Math.cos(a);
        dy = Math.sin(a);
      }

      for (const band of useBands) {
        const bgN = bgIor + dispersionOffset(band.lambda, bgDispersion);
        let rx = ox, ry = oy, rdx = dx, rdy = dy;
        let currentMedium = bgN;
        let lastSeg = null;
        let lastParabola = null;
        let insideLens = null;
        let insideCircle = null;
        let lastBodyId = -1;

        for (const l of lenses) {
          if (pointInLens(rx, ry, l)) {
            insideLens = l;
            currentMedium = l.ior + band.offset;
            break;
          }
        }
        if (!insideLens) {
          for (const c of circles) {
            const cx = rx - c.cx, cy = ry - c.cy;
            if (cx * cx + cy * cy < c.r2sq) {
              insideCircle = c;
              currentMedium = c.ior + band.offset;
              break;
            }
          }
        }
        if (!insideLens && !insideCircle) {
          const pid = findContainingPrism(rx, ry, prisms);
          if (pid >= 0) {
            lastBodyId = pid;
            currentMedium = prisms[pid].ior + band.offset;
          }
        }

        const pts = [{ x: rx, y: ry }];
        for (let b = 0; b < 14; b++) {
          let bestT = 1e30, bestType = null, bestObj = null, nx = 0, ny = 0, isEntry = true;

          // Segments & prisms & parabolic mirrors
          for (const s of segments) {
            if (s === lastSeg) continue;
            const sdx = s.x1 - s.x0, sdy = s.y1 - s.y0;
            const det = sdx * rdy - sdy * rdx;
            if (Math.abs(det) < 1e-12) continue;
            const cox = s.x0 - rx, coy = s.y0 - ry;
            const t = (sdx * coy - sdy * cox) / det;
            const u = (rdx * coy - cox * rdy) / det;
            if (u >= 0 && u <= 1 && t > 1e-4 && t < bestT) {
              bestT = t;
              bestType = 'seg';
              bestObj = s;
              if (s.smoothN) {
                const ix = s.nx0 + (s.nx1 - s.nx0) * u;
                const iy = s.ny0 + (s.ny1 - s.ny0) * u;
                const il = Math.hypot(ix, iy) || 1;
                nx = ix / il;
                ny = iy / il;
              } else {
                nx = s.xn;
                ny = s.yn;
              }
              isEntry = rdx * nx + rdy * ny < 0;
            }
          }

          // Lenses (reuse local variables, zero alloc)
          for (const l of lenses) {
            const lox = (rx - l.cx) * l.cos + (ry - l.cy) * l.sin;
            const loy = -(rx - l.cx) * l.sin + (ry - l.cy) * l.cos;
            const ldx = rdx * l.cos + rdy * l.sin;
            const ldy = -rdx * l.sin + rdy * l.cos;
            for (let si = 0; si < 2; si++) {
              const isFront = si === 0;
              const isFlatFace = isFront ? l.frontFlat : l.backFlat;
              if (isFlatFace) {
                if (Math.abs(ldx) < 1e-12) continue;
                const surfX = isFront ? l.frontX : l.backX;
                const t = (surfX - lox) / ldx;
                if (t <= 1e-4 || t >= bestT) continue;
                const py = loy + t * ldy;
                if (py < -l.a || py > l.a) continue;
                const lnx = isFront ? -1 : 1;
                bestT = t; bestType = 'lens'; bestObj = l;
                nx = lnx * l.cos; ny = lnx * l.sin;
                isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
                continue;
              }
              const scx = isFront ? l.frontCx : l.backCx;
              const ocx = lox - scx, ocy = loy;
              const bv = ocx * ldx + ocy * ldy;
              const cv = ocx * ocx + ocy * ocy - l.R * l.R;
              const disc = bv * bv - cv;
              if (disc < 0) continue;
              const sd = Math.sqrt(disc);
              for (let ri = 0; ri < 2; ri++) {
                const t = ri === 0 ? -bv - sd : -bv + sd;
                if (t <= 1e-4 || t >= bestT) continue;
                const px = lox + t * ldx, py = loy + t * ldy;
                if (py < -l.a || py > l.a) continue;
                if (isFront) {
                  if (l.convex ? px > l.rimX : px < -(l.frontRimX ?? l.rimX)) continue;
                } else {
                  if (l.convex ? px < l.rimX : px > l.rimX) continue;
                }
                let lnx = (px - scx) / l.R, lny = py / l.R;
                if (!l.convex) { lnx = -lnx; lny = -lny; }
                bestT = t; bestType = 'lens'; bestObj = l;
                nx = lnx * l.cos - lny * l.sin;
                ny = lnx * l.sin + lny * l.cos;
                isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
              }
            }
            // Thick lens rim edge caps at y = ±a (prevents oblique rays leaking out)
            if (!l.convex && !l.flat && Math.abs(ldy) > 1e-12) {
              const capMinX = -(l.frontRimX ?? l.rimX);
              const capMaxX = l.isPlano ? l.backX : l.rimX;
              for (let sgn = -1; sgn <= 1; sgn += 2) {
                const t = (sgn * l.a - loy) / ldy;
                if (t <= 1e-4 || t >= bestT) continue;
                const px = lox + t * ldx;
                if (px < capMinX || px > capMaxX) continue;
                bestT = t; bestType = 'lens'; bestObj = l;
                nx = -sgn * l.sin;
                ny = sgn * l.cos;
                isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
              }
            }
          }

          // Circles
          for (const c of circles) {
            const ocx = rx - c.cx, ocy = ry - c.cy;
            const bv = ocx * rdx + ocy * rdy;
            const cv = ocx * ocx + ocy * ocy - c.r2sq;
            const disc = bv * bv - cv;
            if (disc < 0) continue;
            const sd = Math.sqrt(disc);
            for (let ri = 0; ri < 2; ri++) {
              const t = ri === 0 ? -bv - sd : -bv + sd;
              if (t <= 1e-4 || t >= bestT) continue;
              const hx = rx + t * rdx, hy = ry + t * rdy;
              bestT = t; bestType = 'circle'; bestObj = c;
              nx = (hx - c.cx) / c.r;
              ny = (hy - c.cy) / c.r;
              isEntry = insideCircle === c ? false : rdx * nx + rdy * ny < 0;
            }
          }

          // Analytic parabolic mirrors (v = sag - k * u^2, |u| <= a)
          for (const pm of parabolas) {
            const ox = rx - pm.cx, oy = ry - pm.cy;
            const u0 = ox * pm.tx + oy * pm.ty;
            const v0 = ox * pm.nx + oy * pm.ny;
            const du = rdx * pm.tx + rdy * pm.ty;
            const dv = rdx * pm.nx + rdy * pm.ny;
            const k = pm.k;
            const A = k * du * du;
            const B = 2 * k * u0 * du + dv;
            const C = k * u0 * u0 + v0 - pm.sag;
            const minT = pm === lastParabola ? 1e-2 : 1e-4;
            if (Math.abs(A) < 1e-12) {
              if (Math.abs(B) < 1e-12) continue;
              const t = -C / B;
              if (t > minT && t < bestT) {
                const hu = u0 + t * du;
                if (hu >= -pm.a && hu <= pm.a) {
                  const lnu = 2 * k * hu;
                  const nLen = Math.hypot(lnu, 1);
                  bestT = t; bestType = 'parabola'; bestObj = pm;
                  nx = (lnu * pm.tx + pm.nx) / nLen;
                  ny = (lnu * pm.ty + pm.ny) / nLen;
                  isEntry = rdx * nx + rdy * ny < 0;
                }
              }
            } else {
              const disc = B * B - 4 * A * C;
              if (disc < 0) continue;
              const sd = Math.sqrt(disc);
              const q = -0.5 * (B + (B >= 0 ? sd : -sd));
              for (let ri = 0; ri < 2; ri++) {
                const t = ri === 0 ? q / A : Math.abs(q) > 1e-12 ? C / q : -1;
                if (t > minT && t < bestT) {
                  const hu = u0 + t * du;
                  if (hu >= -pm.a && hu <= pm.a) {
                    const lnu = 2 * k * hu;
                    const nLen = Math.hypot(lnu, 1);
                    bestT = t; bestType = 'parabola'; bestObj = pm;
                    nx = (lnu * pm.tx + pm.nx) / nLen;
                    ny = (lnu * pm.ty + pm.ny) / nLen;
                    isEntry = rdx * nx + rdy * ny < 0;
                  }
                }
              }
            }
          }

          if (!bestType) break;
          const hx = rx + bestT * rdx;
          const hy = ry + bestT * rdy;
          pts.push({ x: hx, y: hy });

          let onx = nx, ony = ny;
          let dot = rdx * onx + rdy * ony;
          if (dot > 0) { onx = -onx; ony = -ony; dot = -dot; }
          const cosI = clamp(-dot, 0, 1);
          const angleDeg = (Math.acos(cosI) * 180) / Math.PI;

          if (bestType === 'seg' && bestObj.isBoundary) break;

          let n1 = currentMedium, n2 = bgN, kind = 'absorb';
          if (bestType === 'lens' || bestType === 'circle') {
            if (isEntry) {
              if (bestObj.t3 > bestObj.r2) {
                n1 = bgN; n2 = bestObj.ior + band.offset;
                kind = 'refract';
              } else if (bestObj.r2 > bestObj.d1) {
                kind = 'reflect';
              }
            } else {
              n1 = bestObj.ior + band.offset; n2 = bgN;
              kind = 'refract';
            }
          } else {
            if (bestObj.grating) {
              kind = 'reflect';
            } else if (bestObj.t3 > bestObj.r2) {
              kind = 'refract';
              if (bestObj.bodyType === 'prism') {
                if (lastBodyId === bestObj.bodyId) {
                  n1 = bestObj.ior + band.offset; n2 = bgN;
                } else {
                  n1 = bgN; n2 = bestObj.ior + band.offset;
                }
              } else {
                n2 = bestObj.ior + band.offset;
                if (Math.abs(n2 - currentMedium) < 1e-4) n2 = bgN;
              }
            } else if (bestObj.r2 > bestObj.d1) {
              kind = 'reflect';
            } else if (bestObj.d1 > 0) {
              kind = 'diffuse';
            }
          }

          if (hitsOut.length < 240) {
            hitsOut.push({
              x: hx, y: hy, nx: onx, ny: ony,
              angleDeg, n1, n2, kind,
              tir: false,
            });
          }

          rx = hx; ry = hy;
          if (kind === 'absorb' || kind === 'diffuse') break;
          if (kind === 'reflect') {
            rdx -= 2 * dot * onx;
            rdy -= 2 * dot * ony;
            lastSeg = bestType === 'seg' ? bestObj : null;
            lastParabola = bestType === 'parabola' ? bestObj : null;
          } else if (kind === 'refract') {
            const eta = n1 / n2;
            const sin2T = eta * eta * (1 - cosI * cosI);
            if (sin2T > 1) {
              // Total internal reflection
              rdx -= 2 * dot * onx;
              rdy -= 2 * dot * ony;
              if (hitsOut.length) hitsOut[hitsOut.length - 1].tir = true;
              lastSeg = bestType === 'seg' ? bestObj : null;
              lastParabola = bestType === 'parabola' ? bestObj : null;
            } else {
              const cosT = Math.sqrt(1 - sin2T);
              rdx = eta * rdx + (eta * cosI - cosT) * onx;
              rdy = eta * rdy + (eta * cosI - cosT) * ony;
              const mag = Math.hypot(rdx, rdy);
              if (mag > 0) { rdx /= mag; rdy /= mag; }
              if (bestType === 'lens') {
                insideLens = isEntry ? bestObj : null;
                currentMedium = isEntry ? n2 : bgN;
                lastSeg = null;
                lastParabola = null;
              } else if (bestType === 'circle') {
                insideCircle = isEntry ? bestObj : null;
                currentMedium = isEntry ? n2 : bgN;
                lastSeg = null;
                lastParabola = null;
              } else if (bestType === 'parabola') {
                lastSeg = null;
                lastParabola = bestObj;
                currentMedium = n2;
              } else if (bestType === 'seg') {
                lastSeg = bestObj;
                lastParabola = null;
                if (bestObj.bodyType === 'prism') {
                  lastBodyId = lastBodyId === bestObj.bodyId ? -1 : bestObj.bodyId;
                  currentMedium = n2;
                } else {
                  currentMedium = n2;
                }
              }
            }
          }
        }

        const rCol = (useBands.length > 1 ? band.color : [1, 1, 1]);
        raysOut.push({
          pts,
          color: [
            clamp(rCol[0] * lCol[0] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
            clamp(rCol[1] * lCol[1] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
            clamp(rCol[2] * lCol[2] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
          ],
        });
      }
    }
  }
  return { rays: raysOut, hits: hitsOut };
}

// Compile multi-slit aperture blocker into solid wall segments
export function compileApertureSegments(ap) {
  const dx = ap.x1 - ap.x0;
  const dy = ap.y1 - ap.y0;
  const L = Math.hypot(dx, dy);
  if (L < 2) return [];
  const ux = dx / L, uy = dy / L;
  const xn = -uy, yn = ux;
  const slits = clamp(Math.round(ap.slits ?? 2), 1, 12);
  const slitW = clamp(ap.slitWidth ?? 18, 2, L);
  const spacing = clamp(ap.slitSpacing ?? 48, slitW + 2, 600);
  const center = L * 0.5;
  const firstC = center - ((slits - 1) * spacing) * 0.5;

  const gaps = [];
  for (let i = 0; i < slits; i++) {
    const c = firstC + i * spacing;
    const g0 = clamp(c - slitW * 0.5, 0, L);
    const g1 = clamp(c + slitW * 0.5, 0, L);
    if (g1 - g0 > 0.5) gaps.push([g0, g1]);
  }
  gaps.sort((a, b) => a[0] - b[0]);

  const out = [];
  let cursor = 0;
  for (const [g0, g1] of gaps) {
    if (g0 - cursor > 0.5) {
      out.push({
        x0: ap.x0 + ux * cursor, y0: ap.y0 + uy * cursor,
        x1: ap.x0 + ux * g0, y1: ap.y0 + uy * g0,
        xn, yn,
      });
    }
    cursor = Math.max(cursor, g1);
  }
  if (L - cursor > 0.5) {
    out.push({
      x0: ap.x0 + ux * cursor, y0: ap.y0 + uy * cursor,
      x1: ap.x1, y1: ap.y1,
      xn, yn,
    });
  }
  return out;
}

function evalCubicPt(a, c1x, c1y, c2x, c2y, b, t) {
  const u = 1 - t;
  const u2 = u * u, t2 = t * t;
  return {
    x: u2 * u * a.x + 3 * u2 * t * c1x + 3 * u * t2 * c2x + t2 * t * b.x,
    y: u2 * u * a.y + 3 * u2 * t * c1y + 3 * u * t2 * c2y + t2 * t * b.y,
  };
}

function evalCubicNormal(a, c1x, c1y, c2x, c2y, b, t) {
  const sample = (tt) => {
    const u = 1 - tt;
    const dx = 3 * u * u * (c1x - a.x) + 6 * u * tt * (c2x - c1x) + 3 * tt * tt * (b.x - c2x);
    const dy = 3 * u * u * (c1y - a.y) + 6 * u * tt * (c2y - c1y) + 3 * tt * tt * (b.y - c2y);
    return [dx, dy, Math.hypot(dx, dy)];
  };
  let [dx, dy, len] = sample(t);
  if (len < 1e-5) {
    // At a cusp/zero-handle endpoint, step slightly inward along the curve to get the true limiting tangent
    const epsT = t <= 0.5 ? Math.min(1, t + 0.02) : Math.max(0, t - 0.02);
    [dx, dy, len] = sample(epsT);
  }
  if (len < 1e-5) {
    dx = b.x - a.x;
    dy = b.y - a.y;
    len = Math.hypot(dx, dy) || 1;
  }
  return { x: -dy / len, y: dx / len };
}

function spanHasCurve(a, b) {
  return Math.hypot(a.ox || 0, a.oy || 0) >= 0.25 || Math.hypot(b.ix || 0, b.iy || 0) >= 0.25;
}

// Compile cubic Bezier shape into curvature-adaptive segments with exact analytical smooth normals
export function compileShapeSegments(sh, maxSegsPerSpan = 36) {
  const nodes = sh && Array.isArray(sh.nodes) ? sh.nodes : [];
  if (nodes.length < 2) return { poly: [], segments: [], isClosed: false };
  const canClose = !!sh.closed && (nodes.length >= 3 || (nodes.length === 2 && (spanHasCurve(nodes[0], nodes[1]) || spanHasCurve(nodes[1], nodes[0]))));
  const spanCount = canClose ? nodes.length : nodes.length - 1;
  const poly = [];
  const rawSegs = [];

  for (let i = 0; i < spanCount; i++) {
    const a = nodes[i];
    const b = nodes[(i + 1) % nodes.length];
    const c1x = a.x + (a.ox || 0), c1y = a.y + (a.oy || 0);
    const c2x = b.x + (b.ix || 0), c2y = b.y + (b.iy || 0);
    if (!spanHasCurve(a, b)) {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-3) continue;
      const xn = -dy / len, yn = dx / len;
      poly.push({ x: a.x, y: a.y });
      rawSegs.push({ x0: a.x, y0: a.y, x1: b.x, y1: b.y, xn, yn, nx0: xn, ny0: yn, nx1: xn, ny1: yn, smoothN: false });
      continue;
    }

    // Measure control polygon length AND total turning angle for adaptive subdivision
    const approxLen =
      Math.hypot(c1x - a.x, c1y - a.y) +
      Math.hypot(c2x - c1x, c2y - c1y) +
      Math.hypot(b.x - c2x, b.y - c2y);
    let turn = 0;
    let prevN = evalCubicNormal(a, c1x, c1y, c2x, c2y, b, 0);
    for (let k = 1; k <= 8; k++) {
      const curN = evalCubicNormal(a, c1x, c1y, c2x, c2y, b, k / 8);
      const dot = clamp(prevN.x * curN.x + prevN.y * curN.y, -1, 1);
      turn += Math.acos(dot);
      prevN = curN;
    }
    const lenSteps = Math.round(approxLen / 10);
    const turnSteps = Math.ceil((turn * 180) / Math.PI / 4.5); // <= ~4.5° normal turn per segment
    const steps = clamp(Math.max(lenSteps, turnSteps), 8, maxSegsPerSpan);

    let p0 = { x: a.x, y: a.y };
    let n0 = evalCubicNormal(a, c1x, c1y, c2x, c2y, b, 0);
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const p1 = s === steps ? { x: b.x, y: b.y } : evalCubicPt(a, c1x, c1y, c2x, c2y, b, t);
      const n1 = evalCubicNormal(a, c1x, c1y, c2x, c2y, b, t);
      const dx = p1.x - p0.x, dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy);
      if (len >= 1e-3) {
        let xn = -dy / len, yn = dx / len;
        // Align endpoint normals to the chord normal only if degenerate flipped
        if (n0.x * xn + n0.y * yn < -0.5) { n0 = { x: -n0.x, y: -n0.y }; }
        let nn1 = n1;
        if (nn1.x * xn + nn1.y * yn < -0.5) { nn1 = { x: -nn1.x, y: -nn1.y }; }
        poly.push(p0);
        rawSegs.push({
          x0: p0.x, y0: p0.y, x1: p1.x, y1: p1.y,
          xn, yn,
          nx0: n0.x, ny0: n0.y,
          nx1: nn1.x, ny1: nn1.y,
          smoothN: true,
        });
      }
      p0 = p1;
      n0 = n1;
    }
  }

  if (!canClose) {
    const last = nodes[nodes.length - 1];
    poly.push({ x: last.x, y: last.y });
  }

  const isClosed = canClose && poly.length >= 3;
  if (isClosed) {
    let signArea = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      signArea += a.x * b.y - b.x * a.y;
    }
    if (signArea > 0) {
      for (const s of rawSegs) {
        s.xn = -s.xn; s.yn = -s.yn;
        s.nx0 = -s.nx0; s.ny0 = -s.ny0;
        s.nx1 = -s.nx1; s.ny1 = -s.ny1;
      }
    }
  }

  return { poly, segments: rawSegs, isClosed };
}

// Flatten cubic Bezier shape nodes into a smooth polyline for hit testing & SVG export
export function flattenShapePolyline(sh, maxSegsPerSpan = 36) {
  return compileShapeSegments(sh, maxSegsPerSpan).poly;
}

// Deterministic single-ray Laser Probe tracer with exact angles, IORs & intensity attenuation
export function traceSingleProbeRay(scene, width, height, bounds = null) {
  const probe = scene?.probe;
  if (!probe || !probe.enabled) return null;
  const { segments, lenses, circles, prisms, parabolas } = compileScenePrimitives(scene, width, height, bounds);
  const bgIor = clamp(scene.bgIor ?? 1.0, 1.0, 2.5);
  const bgDisp = clamp(scene.bgDispersion ?? 0.0, 0.0, 2.0);
  const lambda = clamp(probe.lambda ?? 550, LAMBDA_VIOLET, LAMBDA_RED);
  const dispOff = dispersionOffset(lambda, scene.dispersionStrength ?? 0.65);
  const bgN = bgIor + dispersionOffset(lambda, bgDisp);
  const useFresnel = !!scene.fresnel;

  const rad = ((probe.angle ?? 0) * Math.PI) / 180;
  let rx = probe.x, ry = probe.y;
  let rdx = Math.cos(rad), rdy = Math.sin(rad);
  let currentMedium = bgN;
  let insideLens = null, insideCircle = null, lastSeg = null, lastParabola = null, lastBodyId = -1;
  let intensity = 1.0;
  let totalLen = 0;

  for (const l of lenses) {
    if (pointInLens(rx, ry, l)) { insideLens = l; currentMedium = l.ior + dispOff; break; }
  }
  if (!insideLens) {
    for (const c of circles) {
      if ((rx - c.cx) ** 2 + (ry - c.cy) ** 2 < c.r2sq) { insideCircle = c; currentMedium = c.ior + dispOff; break; }
    }
  }
  if (!insideLens && !insideCircle) {
    const pid = findContainingPrism(rx, ry, prisms);
    if (pid >= 0) { lastBodyId = pid; currentMedium = prisms[pid].ior + dispOff; }
  }

  const pts = [{ x: rx, y: ry }];
  const hits = [];

  for (let b = 0; b < 24; b++) {
    let bestT = 1e30, bestType = null, bestObj = null, nx = 0, ny = 0, isEntry = true;
    for (const s of segments) {
      if (s === lastSeg) continue;
      const sdx = s.x1 - s.x0, sdy = s.y1 - s.y0;
      const det = sdx * rdy - sdy * rdx;
      if (Math.abs(det) < 1e-12) continue;
      const cox = s.x0 - rx, coy = s.y0 - ry;
      const t = (sdx * coy - sdy * cox) / det;
      const u = (rdx * coy - cox * rdy) / det;
      if (u >= 0 && u <= 1 && t > 1e-3 && t < bestT) {
        bestT = t; bestType = 'seg'; bestObj = s;
        if (s.smoothN) {
          const ix = s.nx0 + (s.nx1 - s.nx0) * u;
          const iy = s.ny0 + (s.ny1 - s.ny0) * u;
          const il = Math.hypot(ix, iy) || 1;
          nx = ix / il; ny = iy / il;
        } else {
          nx = s.xn; ny = s.yn;
        }
        isEntry = rdx * nx + rdy * ny < 0;
      }
    }
    for (const l of lenses) {
      const lox = (rx - l.cx) * l.cos + (ry - l.cy) * l.sin;
      const loy = -(rx - l.cx) * l.sin + (ry - l.cy) * l.cos;
      const ldx = rdx * l.cos + rdy * l.sin;
      const ldy = -rdx * l.sin + rdy * l.cos;
      for (let si = 0; si < 2; si++) {
        const isFront = si === 0;
        const isFlat = isFront ? l.frontFlat : l.backFlat;
        if (isFlat) {
          if (Math.abs(ldx) < 1e-12) continue;
          const surfX = isFront ? l.frontX : l.backX;
          const t = (surfX - lox) / ldx;
          if (t <= 1e-3 || t >= bestT) continue;
          const py = loy + t * ldy;
          if (Math.abs(py) > l.a) continue;
          const lnx = isFront ? -1 : 1;
          bestT = t; bestType = 'lens'; bestObj = l;
          nx = lnx * l.cos; ny = lnx * l.sin;
          isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
          continue;
        }
        const scx = isFront ? l.frontCx : l.backCx;
        const ocx = lox - scx, ocy = loy;
        const bv = ocx * ldx + ocy * ldy;
        const cv = ocx * ocx + ocy * ocy - l.R * l.R;
        const disc = bv * bv - cv;
        if (disc < 0) continue;
        const sd = Math.sqrt(disc);
        for (let ri = 0; ri < 2; ri++) {
          const t = ri === 0 ? -bv - sd : -bv + sd;
          if (t <= 1e-3 || t >= bestT) continue;
          const px = lox + t * ldx, py = loy + t * ldy;
          if (Math.abs(py) > l.a) continue;
          if (isFront ? (l.convex ? px > l.rimX : px < -(l.frontRimX ?? l.rimX)) : (l.convex ? px < l.rimX : px > l.rimX)) continue;
          let lnx = (px - scx) / l.R, lny = py / l.R;
          if (!l.convex) { lnx = -lnx; lny = -lny; }
          bestT = t; bestType = 'lens'; bestObj = l;
          nx = lnx * l.cos - lny * l.sin; ny = lnx * l.sin + lny * l.cos;
          isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
        }
      }
      if (!l.convex && !l.flat && Math.abs(ldy) > 1e-12) {
        const capMinX = -(l.frontRimX ?? l.rimX);
        const capMaxX = l.isPlano ? l.backX : l.rimX;
        for (let sgn = -1; sgn <= 1; sgn += 2) {
          const t = (sgn * l.a - loy) / ldy;
          if (t <= 1e-3 || t >= bestT) continue;
          const px = lox + t * ldx;
          if (px < capMinX || px > capMaxX) continue;
          bestT = t; bestType = 'lens'; bestObj = l;
          nx = -sgn * l.sin; ny = sgn * l.cos;
          isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
        }
      }
    }
    for (const c of circles) {
      const ocx = rx - c.cx, ocy = ry - c.cy;
      const bv = ocx * rdx + ocy * rdy;
      const disc = bv * bv - (ocx * ocx + ocy * ocy - c.r2sq);
      if (disc < 0) continue;
      const sd = Math.sqrt(disc);
      for (let ri = 0; ri < 2; ri++) {
        const t = ri === 0 ? -bv - sd : -bv + sd;
        if (t <= 1e-3 || t >= bestT) continue;
        bestT = t; bestType = 'circle'; bestObj = c;
        nx = (rx + t * rdx - c.cx) / c.r; ny = (ry + t * rdy - c.cy) / c.r;
        isEntry = insideCircle === c ? false : rdx * nx + rdy * ny < 0;
      }
    }
    for (const pm of parabolas) {
      const ox = rx - pm.cx, oy = ry - pm.cy;
      const u0 = ox * pm.tx + oy * pm.ty, v0 = ox * pm.nx + oy * pm.ny;
      const du = rdx * pm.tx + rdy * pm.ty, dv = rdx * pm.nx + rdy * pm.ny;
      const A = pm.k * du * du, B = 2 * pm.k * u0 * du + dv, C = pm.k * u0 * u0 + v0 - pm.sag;
      const minT = pm === lastParabola ? 1e-2 : 1e-3;
      const checkT = (t) => {
        if (t > minT && t < bestT) {
          const hu = u0 + t * du;
          if (Math.abs(hu) <= pm.a) {
            const lnu = 2 * pm.k * hu, nLen = Math.hypot(lnu, 1);
            bestT = t; bestType = 'parabola'; bestObj = pm;
            nx = (lnu * pm.tx + pm.nx) / nLen; ny = (lnu * pm.ty + pm.ny) / nLen;
            isEntry = rdx * nx + rdy * ny < 0;
          }
        }
      };
      if (Math.abs(A) < 1e-12) { if (Math.abs(B) > 1e-12) checkT(-C / B); }
      else {
        const disc = B * B - 4 * A * C;
        if (disc >= 0) {
          const sd = Math.sqrt(disc);
          const q = -0.5 * (B + (B >= 0 ? sd : -sd));
          checkT(q / A);
          if (Math.abs(q) > 1e-12) checkT(C / q);
        }
      }
    }

    if (!bestType) break;
    const hx = rx + bestT * rdx, hy = ry + bestT * rdy;
    totalLen += bestT;
    pts.push({ x: hx, y: hy });

    let onx = nx, ony = ny;
    let dot = rdx * onx + rdy * ony;
    if (dot > 0) { onx = -onx; ony = -ony; dot = -dot; }
    const cosI = clamp(-dot, 0, 1);
    const angleDeg = (Math.acos(cosI) * 180) / Math.PI;
    if (bestType === 'seg' && bestObj.isBoundary) break;

    let n1 = currentMedium, n2 = bgN, kind = 'absorb', fres = 0, tir = false;
    if (bestType === 'lens' || bestType === 'circle') {
      if (isEntry) {
        if (bestObj.t3 > bestObj.r2) { n1 = bgN; n2 = bestObj.ior + dispOff; kind = 'refract'; fres = useFresnel ? schlickFresnel(cosI, n1, n2) : 0; }
        else if (bestObj.r2 > bestObj.d1) kind = 'reflect';
      } else {
        n1 = bestObj.ior + dispOff; n2 = bgN; kind = 'refract'; fres = useFresnel ? schlickFresnel(cosI, n1, n2) : 0;
      }
    } else if (bestObj.grating) {
      kind = 'diffract';
    } else if (bestObj.t3 > bestObj.r2) {
      kind = 'refract';
      if (bestObj.bodyType === 'prism') {
        if (lastBodyId === bestObj.bodyId) { n1 = bestObj.ior + dispOff; n2 = bgN; }
        else { n1 = bgN; n2 = bestObj.ior + dispOff; }
      } else {
        n2 = bestObj.ior + dispOff;
        if (Math.abs(n2 - currentMedium) < 1e-4) n2 = bgN;
      }
      fres = useFresnel ? schlickFresnel(cosI, n1, n2) : 0;
    } else if (bestObj.r2 > bestObj.d1) {
      kind = 'reflect';
    } else if (bestObj.d1 > 0) {
      kind = 'diffuse';
    }

    let outAngleDeg = angleDeg;
    if (kind === 'refract') {
      const eta = n1 / n2;
      const sin2T = eta * eta * (1 - cosI * cosI);
      if (sin2T > 1) {
        tir = true;
        rdx -= 2 * dot * onx; rdy -= 2 * dot * ony;
        lastSeg = bestType === 'seg' ? bestObj : null;
        lastParabola = bestType === 'parabola' ? bestObj : null;
      } else {
        const cosT = Math.sqrt(1 - sin2T);
        outAngleDeg = (Math.acos(clamp(cosT, 0, 1)) * 180) / Math.PI;
        intensity *= (1 - fres);
        rdx = eta * rdx + (eta * cosI - cosT) * onx;
        rdy = eta * rdy + (eta * cosI - cosT) * ony;
        const mag = Math.hypot(rdx, rdy);
        if (mag > 0) { rdx /= mag; rdy /= mag; }
        if (bestType === 'lens') { insideLens = isEntry ? bestObj : null; currentMedium = isEntry ? n2 : bgN; lastSeg = null; lastParabola = null; }
        else if (bestType === 'circle') { insideCircle = isEntry ? bestObj : null; currentMedium = isEntry ? n2 : bgN; lastSeg = null; lastParabola = null; }
        else if (bestType === 'parabola') { lastSeg = null; lastParabola = bestObj; currentMedium = n2; }
        else { lastSeg = bestObj; lastParabola = null; if (bestObj.bodyType === 'prism') lastBodyId = lastBodyId === bestObj.bodyId ? -1 : bestObj.bodyId; currentMedium = n2; }
      }
    } else if (kind === 'reflect') {
      rdx -= 2 * dot * onx; rdy -= 2 * dot * ony;
      const avg = (bestObj.cr + bestObj.cg + bestObj.cb) / 3;
      intensity *= clamp(avg, 0, 1);
      lastSeg = bestType === 'seg' ? bestObj : null;
      lastParabola = bestType === 'parabola' ? bestObj : null;
    }

    hits.push({
      index: b + 1, x: hx, y: hy, nx: onx, ny: ony,
      angleDeg, outAngleDeg, n1, n2, kind, tir, fresnel: fres,
      intensity: Math.max(0, intensity),
    });
    rx = hx + rdx * 0.01; ry = hy + rdy * 0.01;
    if (kind === 'absorb' || kind === 'diffuse' || kind === 'diffract' || intensity < 1e-3) break;
  }

  return { pts, hits, bounces: hits.length, totalLen, lambda, color: wavelengthToRGB(lambda) };
}

// Serialize scene to compact base64 JSON hash string
export function encodeSceneHash(scene) {
  const payload = { v: 10, s: scene };
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'pl:' + btoa(bin);
}

// Decode Photon Lab JSON hash OR legacy zenphoton v0-v6 binary hash
export function decodeSceneHash(hashStr) {
  if (!hashStr) return null;
  const raw = hashStr.replace(/^#/, '');
  if (!raw) return null;
  if (raw.startsWith('pl:')) {
    try {
      const bin = atob(raw.slice(3));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const json = new TextDecoder().decode(bytes);
      const parsed = JSON.parse(json);
      if (parsed && parsed.v >= 10 && parsed.s) return parsed.s;
    } catch {
      return null;
    }
  }
  // Legacy zenphoton binary blob fallback (v0-v6)
  try {
    return decodeLegacyZenBlob(atob(raw));
  } catch {
    return null;
  }
}

function decode16(s, n) {
  let v = (s.charCodeAt(n) << 8) | s.charCodeAt(n + 1);
  if (v & 0x8000) v -= 0x10000;
  return v;
}
function decode8F(s, n) {
  return s.charCodeAt(n) / 255.0;
}

function decodeLegacyZenBlob(s) {
  if (!s || s.length < 12) return null;
  const ver = s.charCodeAt(0);
  if (ver < 0 || ver > 6) return null;
  const lightX = decode16(s, 5);
  const lightY = decode16(s, 7);
  const exposure = decode8F(s, 9);
  const numSegs = decode16(s, 10);
  let o = 12;
  const segStride = ver >= 2 ? 12 : 11;
  const segments = [];
  for (let i = 0; i < numSegs; i++) {
    segments.push({
      id: 'seg-' + i,
      x0: decode16(s, o),
      y0: decode16(s, o + 2),
      x1: decode16(s, o + 4),
      y1: decode16(s, o + 6),
      diffuse: decode8F(s, o + 8),
      reflective: decode8F(s, o + 9),
      transmissive: decode8F(s, o + 10),
      ior: ver >= 2 ? 1.0 + decode8F(s, o + 11) : 1.5,
      color: [1, 1, 1],
    });
    o += segStride;
  }
  const lenses = [];
  if (ver >= 1 && o + 2 <= s.length) {
    const numLenses = decode16(s, o);
    o += 2;
    for (let i = 0; i < numLenses; i++) {
      if (ver >= 3) {
        lenses.push({
          id: 'lens-' + i,
          shape: 'bi',
          x0: decode16(s, o),
          y0: decode16(s, o + 2),
          x1: decode16(s, o + 4),
          y1: decode16(s, o + 6),
          r: decode16(s, o + 8),
          f: decode16(s, o + 10),
          ior: 1.0 + decode8F(s, o + 12),
          diffuse: decode8F(s, o + 13),
          reflective: decode8F(s, o + 14),
          transmissive: decode8F(s, o + 15),
          color: [1, 1, 1],
        });
        o += 16;
      } else {
        const cx = decode16(s, o), cy = decode16(s, o + 2), r = decode16(s, o + 4);
        lenses.push({
          id: 'lens-' + i,
          shape: 'bi',
          x0: cx - r, y0: cy, x1: cx + r, y1: cy,
          r, f: decode16(s, o + 6),
          ior: 1.0 + decode8F(s, o + 8),
          diffuse: 0, reflective: 0, transmissive: 1,
          color: [1, 1, 1],
        });
        o += 10;
      }
    }
  }
  let lightColor = [1, 1, 1], bandCount = 1, accurateDispersion = true, quality = 2;
  if (ver >= 4 && o + 4 <= s.length) {
    lightColor = [decode8F(s, o), decode8F(s, o + 1), decode8F(s, o + 2)];
    const bc = s.charCodeAt(o + 3);
    bandCount = bc >= 1 && bc <= MAX_BANDS ? bc : 1;
    if (ver >= 5 && o + 5 <= s.length) accurateDispersion = s.charCodeAt(o + 4) !== 0;
    if (ver >= 6 && o + 6 <= s.length) {
      const q = s.charCodeAt(o + 5);
      quality = q >= 1 && q <= 3 ? q : 2;
    }
  }
  return {
    lights: [{ id: 'light-0', type: 'point', x: lightX, y: lightY, angle: 0, spread: 45, width: 100, color: lightColor, intensity: 1 }],
    segments, lenses, prisms: [], mirrors: [], circles: [],
    exposure, bgIor: 1.0, bgDispersion: 0.0, bandCount, continuousSpectrum: true, dispersionStrength: 0.65, accurateDispersion,
    fresnel: false, toneMap: 'aces', gamma: 2.2, bloom: 0.15, quality, maxRays: 0,
  };
}
