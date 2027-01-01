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

export function finiteNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return n === Infinity ? hi : lo;
  return n < lo ? lo : n > hi ? hi : n;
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
  // without inventing green energy when only extreme bands (e.g. N=2 red+violet) are present.
  let sumR = 0, sumG = 0, sumB = 0;
  for (const b of bands) {
    sumR += b.color[0];
    sumG += b.color[1];
    sumB += b.color[2];
  }
  const hasG = sumG > 1e-4;
  for (const b of bands) {
    b.color[0] = sumR > 1e-4 ? b.color[0] / sumR : 0;
    b.color[1] = hasG ? b.color[1] / sumG : 0;
    b.color[2] = sumB > 1e-4 ? b.color[2] / sumB : 0;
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

const RIPPLE_MAX_WORLD_AMP = 18;
const RIPPLE_TWO_PI_OVER_100 = (Math.PI * 2) / 100;
const RIPPLE_SAMPLES_PER_CYCLE = 24;

export function rippleWorldAmp(rippleAmp, maxScale = RIPPLE_MAX_WORLD_AMP) {
  const a = clamp(rippleAmp ?? 0, 0, 1);
  return a > 0.005 ? a * maxScale : 0;
}

// Smooth C1 corner envelope for polygonal edges (e.g. prisms) so tall ripples
// taper cleanly to 0 at vertices and never crisscross across adjacent 60° corners.
export function waveTaperDist(amp, len) {
  return amp > 0 && len > 0 ? Math.min(len * 0.35, Math.max(amp * 2.6, 1)) : 0;
}

function evalWaveEdgeV(u, len, amp, omega, td) {
  if (td <= 0) return amp * Math.sin(omega * u);
  const dEnd = u < len - u ? u : len - u;
  if (dEnd <= 0) return 0;
  const sn = Math.sin(omega * u);
  if (dEnd >= td) return amp * sn;
  const s = dEnd / td;
  return amp * (s * s * (3 - 2 * s)) * sn;
}

function evalWaveEdgeSlope(u, len, amp, omega, td) {
  if (td <= 0) return amp * omega * Math.cos(omega * u);
  const dEnd = u < len - u ? u : len - u;
  if (dEnd <= 0) return 0;
  if (dEnd >= td) return amp * omega * Math.cos(omega * u);
  const ph = omega * u;
  const sn = Math.sin(ph);
  const cs = Math.cos(ph);
  const s = dEnd / td;
  const env = s * s * (3 - 2 * s);
  const sgn = u < len - u ? 1 : -1;
  const dEnv = (sgn * 6 * s * (1 - s)) / td;
  return amp * (dEnv * sn + env * omega * cs);
}

function polySignedArea(pts) {
  let area = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function buildSegmentsFromPoly(poly, closed, useSmoothNormals = true) {
  const n = poly.length;
  if (n < 2) return [];
  const segCount = closed ? n : n - 1;
  // Ensure closed polygon outward winding sign for normals
  const flipSign = closed && polySignedArea(poly) > 0 ? -1 : 1;

  const edgeNormals = new Array(segCount);
  for (let i = 0; i < segCount; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    edgeNormals[i] = { x: (-dy / len) * flipSign, y: (dx / len) * flipSign };
  }

  let vertNormals = null;
  if (useSmoothNormals) {
    vertNormals = new Array(n);
    for (let i = 0; i < n; i++) {
      const prevIdx = closed ? (i - 1 + segCount) % segCount : Math.max(0, i - 1);
      const nextIdx = closed ? i % segCount : Math.min(segCount - 1, i);
      let nx = edgeNormals[prevIdx].x + edgeNormals[nextIdx].x;
      let ny = edgeNormals[prevIdx].y + edgeNormals[nextIdx].y;
      const l = Math.hypot(nx, ny);
      if (l < 1e-5) { nx = edgeNormals[nextIdx].x; ny = edgeNormals[nextIdx].y; }
      else { nx /= l; ny /= l; }
      vertNormals[i] = { x: nx, y: ny };
    }
  }

  const out = new Array(segCount);
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const a = poly[i];
    const b = poly[j];
    const en = edgeNormals[i];
    const n0 = vertNormals ? vertNormals[i] : en;
    const n1 = vertNormals ? vertNormals[j] : en;
    out[i] = {
      x0: a.x, y0: a.y, x1: b.x, y1: b.y,
      xn: en.x, yn: en.y,
      nx0: n0.x, ny0: n0.y,
      nx1: n1.x, ny1: n1.y,
      smoothN: useSmoothNormals,
    };
  }
  return out;
}

// Single-source-of-truth geometric rippling: resamples any open or closed polyline
// uniformly by arc length and displaces vertices along smoothed local normals.
export function sampleWavyPolyline(basePts, {
  closed = false,
  rippleAmp = 0,
  rippleFreq = 6,
  maxAmp = RIPPLE_MAX_WORLD_AMP,
  maxSegs = 2400,
} = {}) {
  const srcN = basePts ? basePts.length : 0;
  if (srcN < 2) return { poly: basePts || [], segments: [] };
  const amp = rippleWorldAmp(rippleAmp, maxAmp);
  if (amp <= 0.05) {
    return { poly: basePts, segments: buildSegmentsFromPoly(basePts, closed, false) };
  }
  const freq = clamp(rippleFreq ?? 6, 0.01, 25);
  const edgeCount = closed ? srcN : srcN - 1;
  const cum = [0];
  let totalLen = 0;
  for (let i = 0; i < edgeCount; i++) {
    const a = basePts[i];
    const b = basePts[(i + 1) % srcN];
    totalLen += Math.hypot(b.x - a.x, b.y - a.y);
    cum.push(totalLen);
  }
  if (totalLen < 2) {
    return { poly: basePts, segments: buildSegmentsFromPoly(basePts, closed, false) };
  }

  const cycles = closed ? Math.max(1, Math.round((totalLen * freq) / 100)) : (totalLen * freq) / 100;
  const desiredSegs = Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE);
  const segCount = clamp(Math.max(desiredSegs, closed ? Math.max(srcN, 36) : 24), 16, Math.max(24, maxSegs));
  const ptCount = closed ? segCount : segCount + 1;
  const flipSign = closed && polySignedArea(basePts) > 0 ? -1 : 1;

  // Resample base curve uniformly by arc length
  const resampled = new Array(ptCount);
  let ei = 0;
  for (let i = 0; i < ptCount; i++) {
    const s = closed ? (i / segCount) * totalLen : (i / segCount) * totalLen;
    while (ei < edgeCount - 1 && cum[ei + 1] < s) ei++;
    const segStart = cum[ei];
    const segLen = Math.max(1e-6, cum[ei + 1] - segStart);
    const t = clamp((s - segStart) / segLen, 0, 1);
    const a = basePts[ei];
    const b = basePts[(ei + 1) % srcN];
    resampled[i] = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, s };
  }

  // Smooth vertex normals before displacement so sharp corners never create self-crossing spikes
  const rEdgeNormals = new Array(segCount);
  for (let i = 0; i < segCount; i++) {
    const a = resampled[i];
    const b = resampled[(i + 1) % ptCount];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    rEdgeNormals[i] = { x: (-dy / len) * flipSign, y: (dx / len) * flipSign };
  }

  // Small 3-tap normal smoothing around corners keeps displacement clean
  const smoothN = new Array(ptCount);
  for (let i = 0; i < ptCount; i++) {
    let nx = 0, ny = 0;
    for (let k = -2; k <= 2; k++) {
      let idx = i + k;
      if (closed) idx = (idx + segCount) % segCount;
      else idx = clamp(idx, 0, segCount - 1);
      const w = 3 - Math.abs(k);
      nx += rEdgeNormals[idx].x * w;
      ny += rEdgeNormals[idx].y * w;
    }
    const l = Math.hypot(nx, ny) || 1;
    smoothN[i] = { x: nx / l, y: ny / l };
  }

  // Cap wave amplitude gently against tiny lengths so narrow shapes never fold over
  const safeAmp = Math.min(amp, closed ? totalLen * 0.045 : totalLen * 0.18);
  const poly = new Array(ptCount);
  for (let i = 0; i < ptCount; i++) {
    const p = resampled[i];
    const phase = closed
      ? (p.s / totalLen) * cycles * Math.PI * 2
      : p.s * freq * RIPPLE_TWO_PI_OVER_100;
    const disp = safeAmp * Math.sin(phase);
    poly[i] = {
      x: p.x + smoothN[i].x * disp,
      y: p.y + smoothN[i].y * disp,
    };
  }

  return { poly, segments: buildSegmentsFromPoly(poly, closed, true) };
}

export function circlePerimeterPoints(c, steps = 96, maxSegs = 2400) {
  const r0 = Math.max(2, c.r ?? 40);
  const rAmp = clamp(c.rippleAmp ?? 0, 0, 1);
  const rFreq = clamp(c.rippleFreq ?? 6, 0.01, 25);
  const amp = rAmp > 0.005 ? Math.min(rippleWorldAmp(rAmp), r0 * 0.35) : 0;
  const cycles = amp > 0 ? Math.max(1, Math.round((Math.PI * 2 * r0 * rFreq) / 100)) : 0;
  const n = amp > 0 ? clamp(Math.max(steps, cycles * RIPPLE_SAMPLES_PER_CYCLE), 48, Math.max(48, maxSegs)) : steps;
  const pts = new Array(n);
  for (let i = 0; i < n; i++) {
    const th = (i / n) * Math.PI * 2;
    const r = amp > 0 ? r0 + amp * Math.sin(th * cycles) : r0;
    pts[i] = { x: c.cx + Math.cos(th) * r, y: c.cy + Math.sin(th) * r };
  }
  return pts;
}

export function lensPerimeterPoints(l, arcSteps = 28) {
  const dx = l.x1 - l.x0;
  const dy = l.y1 - l.y0;
  const L = Math.hypot(dx, dy);
  if (L <= 0.5) return null;
  const cx = (l.x0 + l.x1) * 0.5;
  const cy = (l.y0 + l.y1) * 0.5;
  const cs = dy / L;
  const sn = -dx / L;
  const a = Math.max(L * 0.5, l.r ?? 12);
  const f = l.f ?? 800;
  const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
  const isPlano = l.shape === 'plano';
  const toW = (lx, ly) => ({ x: cx + lx * cs - ly * sn, y: cy + lx * sn + ly * cs });

  const pts = [];
  if (tt < 0.5) {
    // Subdivide flat slab edges cleanly so rippling affects the whole face
    for (let i = 0; i < arcSteps; i++) pts.push(toW(-0.5, -a + (2 * a * i) / arcSteps));
    pts.push(toW(-0.5, a));
    for (let i = 0; i < arcSteps; i++) pts.push(toW(0.5, a - (2 * a * i) / arcSteps));
    pts.push(toW(0.5, -a));
  } else if (f >= 0) {
    const R = (a * a + tt * tt) / (2 * tt);
    const c0 = (a * a - tt * tt) / (2 * tt);
    for (let i = 0; i <= arcSteps; i++) {
      const ly = -a + (2 * a * i) / arcSteps;
      pts.push(toW(c0 - Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
    }
    if (isPlano) {
      for (let i = 1; i < arcSteps; i++) pts.push(toW(0, a - (2 * a * i) / arcSteps));
    } else {
      for (let i = arcSteps - 1; i >= 1; i--) {
        const ly = -a + (2 * a * i) / arcSteps;
        pts.push(toW(-c0 + Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
      }
    }
  } else {
    const ct = Math.max(1.5, a * 0.06);
    const et = 2 * tt + ct;
    const rimX = et * 0.5;
    const cxF = (a * a + (et * et - ct * ct) / 4) / (ct - et);
    const R = Math.abs(cxF + ct / 2);
    for (let i = 0; i <= arcSteps; i++) {
      const ly = -a + (2 * a * i) / arcSteps;
      pts.push(toW(cxF + Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
    }
    if (isPlano) {
      for (let i = 1; i < arcSteps; i++) pts.push(toW(ct * 0.5, a - (2 * a * i) / arcSteps));
    } else {
      pts.push(toW(rimX, a));
      for (let i = arcSteps - 1; i >= 1; i--) {
        const ly = -a + (2 * a * i) / arcSteps;
        pts.push(toW(-cxF - Math.sqrt(Math.max(0, R * R - ly * ly)), ly));
      }
      pts.push(toW(-rimX, -a));
    }
  }
  return pts;
}

// Exact real root solver for a*u^3 + b*u^2 + c*u + d = 0 (Cardano / trigonometric + Newton polish)
export function solveCubicRoots(a, b, c, d) {
  const maxC = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (maxC < 1e-12) return [];
  const polish = (u) => {
    for (let k = 0; k < 2; k++) {
      const f = ((a * u + b) * u + c) * u + d;
      const df = (3 * a * u + 2 * b) * u + c;
      if (Math.abs(df) < 1e-12) break;
      u -= f / df;
    }
    return u;
  };
  if (Math.abs(a) <= 1e-9 * maxC) {
    if (Math.abs(b) <= 1e-9 * maxC) {
      if (Math.abs(c) <= 1e-12 * maxC) return [];
      return [polish(-d / c)];
    }
    const disc = c * c - 4 * b * d;
    if (disc < 0) return [];
    const sq = Math.sqrt(disc);
    const q = -0.5 * (c + (c >= 0 ? sq : -sq));
    const out = [polish(q / b)];
    if (Math.abs(q) > 1e-12) out.push(polish(d / q));
    return out;
  }
  const A = b / a;
  const B = c / a;
  const C = d / a;
  const p = B - (A * A) / 3;
  const q = (2 * A * A * A) / 27 - (A * B) / 3 + C;
  const halfQ = q * 0.5;
  const disc = halfQ * halfQ + (p * p * p) / 27;
  const shift = A / 3;
  const roots = [];
  if (disc > 1e-18) {
    const sq = Math.sqrt(disc);
    roots.push(polish(Math.cbrt(-halfQ + sq) + Math.cbrt(-halfQ - sq) - shift));
  } else if (disc < -1e-18 && p < 0) {
    const r = 2 * Math.sqrt(-p / 3);
    const cosArg = clamp(((3 * q) / (2 * p)) * Math.sqrt(-3 / p), -1, 1);
    const phi = Math.acos(cosArg) / 3;
    const TWO_PI_3 = (Math.PI * 2) / 3;
    roots.push(polish(r * Math.cos(phi) - shift));
    roots.push(polish(r * Math.cos(phi + TWO_PI_3) - shift));
    roots.push(polish(r * Math.cos(phi + 2 * TWO_PI_3) - shift));
  } else {
    const s = Math.cbrt(-halfQ);
    roots.push(polish(2 * s - shift));
    roots.push(polish(-s - shift));
  }
  return roots;
}

export function evalBezierPt(b, u) {
  const mu = 1 - u;
  const mu2 = mu * mu, u2 = u * u;
  return {
    x: mu2 * mu * b.p0x + 3 * mu2 * u * b.p1x + 3 * mu * u2 * b.p2x + u2 * u * b.p3x,
    y: mu2 * mu * b.p0y + 3 * mu2 * u * b.p1y + 3 * mu * u2 * b.p2y + u2 * u * b.p3y,
  };
}

export function evalBezierDeriv(b, u) {
  const mu = 1 - u;
  return {
    x: 3 * mu * mu * (b.p1x - b.p0x) + 6 * mu * u * (b.p2x - b.p1x) + 3 * u * u * (b.p3x - b.p2x),
    y: 3 * mu * mu * (b.p1y - b.p0y) + 6 * mu * u * (b.p2y - b.p1y) + 3 * u * u * (b.p3y - b.p2y),
  };
}

export function evalBezierNormal(b, u) {
  let d = evalBezierDeriv(b, u);
  let len = Math.hypot(d.x, d.y);
  if (len < 1e-5) {
    d = evalBezierDeriv(b, u <= 0.5 ? Math.min(1, u + 0.02) : Math.max(0, u - 0.02));
    len = Math.hypot(d.x, d.y);
  }
  if (len < 1e-5) {
    d = { x: b.p3x - b.p0x, y: b.p3y - b.p0y };
    len = Math.hypot(d.x, d.y) || 1;
  }
  const s = b.windSign ?? 1;
  return { x: (-d.y / len) * s, y: (d.x / len) * s };
}

export function evalBezierWavePt(b, u) {
  const p = evalBezierPt(b, u);
  if (!b.waveAmp || b.waveAmp <= 0) return p;
  const n = evalBezierNormal(b, u);
  const w = b.waveAmp * Math.sin(b.waveOmega * u);
  return { x: p.x + n.x * w, y: p.y + n.y * w };
}

// Zero-allocation scalar Bezier wave evaluator writing into module scalars _bwx/_bwy
let _bwx = 0;
let _bwy = 0;
function evalBezWaveXY(b, u) {
  const mu = 1 - u;
  const mu2 = mu * mu;
  const u2 = u * u;
  const px = mu2 * mu * b.p0x + 3 * mu2 * u * b.p1x + 3 * mu * u2 * b.p2x + u2 * u * b.p3x;
  const py = mu2 * mu * b.p0y + 3 * mu2 * u * b.p1y + 3 * mu * u2 * b.p2y + u2 * u * b.p3y;
  const amp = b.waveAmp;
  if (!amp || amp <= 0) {
    _bwx = px;
    _bwy = py;
    return;
  }
  let dx = 3 * mu2 * (b.p1x - b.p0x) + 6 * mu * u * (b.p2x - b.p1x) + 3 * u2 * (b.p3x - b.p2x);
  let dy = 3 * mu2 * (b.p1y - b.p0y) + 6 * mu * u * (b.p2y - b.p1y) + 3 * u2 * (b.p3y - b.p2y);
  let len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1e-5) {
    const u2p = u <= 0.5 ? Math.min(1, u + 0.02) : Math.max(0, u - 0.02);
    const m2 = 1 - u2p;
    dx = 3 * m2 * m2 * (b.p1x - b.p0x) + 6 * m2 * u2p * (b.p2x - b.p1x) + 3 * u2p * u2p * (b.p3x - b.p2x);
    dy = 3 * m2 * m2 * (b.p1y - b.p0y) + 6 * m2 * u2p * (b.p2y - b.p1y) + 3 * u2p * u2p * (b.p3y - b.p2y);
    len = Math.sqrt(dx * dx + dy * dy);
  }
  if (len < 1e-5) {
    dx = b.p3x - b.p0x;
    dy = b.p3y - b.p0y;
    len = Math.sqrt(dx * dx + dy * dy) || 1;
  }
  const s = b.windSign ?? 1;
  const ws = (amp * Math.sin(b.waveOmega * u) * s) / len;
  _bwx = px - dy * ws;
  _bwy = py + dx * ws;
}

function evalBezierWaveNormal(b, u) {
  if (!b.waveAmp || b.waveAmp <= 0) return evalBezierNormal(b, u);
  const eps = 1e-4;
  evalBezWaveXY(b, u > eps ? u - eps : 0);
  const x0 = _bwx, y0 = _bwy;
  evalBezWaveXY(b, u < 1 - eps ? u + eps : 1);
  const dx = _bwx - x0, dy = _bwy - y0;
  const len = Math.sqrt(dx * dx + dy * dy) || 1;
  const s = (b.windSign ?? 1) / len;
  return { x: -dy * s, y: dx * s };
}

// Zero-allocation AABB slab clip writing into module scalars _clipT0/_clipT1
let _clipT0 = 0;
let _clipT1 = 0;
function clipRayAABB(ox, oy, dx, dy, minX, minY, maxX, maxY) {
  let t0 = -1e30, t1 = 1e30;
  if (dx > -1e-12 && dx < 1e-12) {
    if (ox < minX || ox > maxX) return false;
  } else {
    const inv = 1 / dx;
    let a = (minX - ox) * inv;
    let b = (maxX - ox) * inv;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  if (dy > -1e-12 && dy < 1e-12) {
    if (oy < minY || oy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let a = (minY - oy) * inv;
    let b = (maxY - oy) * inv;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  _clipT0 = t0;
  _clipT1 = t1;
  return true;
}

// Exact equation-driven ray-cubic Bezier intersection (supports optional normal sine wave)
export function intersectRayBezier(rx, ry, rdx, rdy, b, minT, maxT) {
  if (!clipRayAABB(rx, ry, rdx, rdy, b.minX, b.minY, b.maxX, b.maxY) || _clipT1 < minT || _clipT0 > maxT) return null;
  const nxP = -rdy, nyP = rdx;

  if (!b.waveAmp || b.waveAmp <= 0) {
    const q0 = (b.p0x - rx) * nxP + (b.p0y - ry) * nyP;
    const q1 = (b.p1x - rx) * nxP + (b.p1y - ry) * nyP;
    const q2 = (b.p2x - rx) * nxP + (b.p2y - ry) * nyP;
    const q3 = (b.p3x - rx) * nxP + (b.p3y - ry) * nyP;
    const ca = -q0 + 3 * q1 - 3 * q2 + q3;
    const cb = 3 * (q0 - 2 * q1 + q2);
    const cc = 3 * (q1 - q0);
    const roots = solveCubicRoots(ca, cb, cc, q0);
    let bestT = maxT, bestU = -1;
    for (let i = 0; i < roots.length; i++) {
      const u = roots[i];
      if (u < -1e-4 || u > 1.0001) continue;
      const cu = clamp(u, 0, 1);
      const pt = evalBezierPt(b, cu);
      const t = (pt.x - rx) * rdx + (pt.y - ry) * rdy;
      if (t > minT && t < bestT) {
        bestT = t;
        bestU = cu;
      }
    }
    if (bestU < 0) return null;
    const n = evalBezierNormal(b, bestU);
    return { t: bestT, u: bestU, nx: n.x, ny: n.y };
  }

  // Rippled Bezier: zero-GC scalar stepping + bisection
  const cycles = b.waveOmega / (Math.PI * 2);
  const steps = clamp(Math.ceil(cycles * 20), 32, 384);
  let bestT = maxT, bestU = -1;
  let uPrev = 0;
  evalBezWaveXY(b, 0);
  let fPrev = (_bwx - rx) * nxP + (_bwy - ry) * nyP;
  for (let i = 1; i <= steps; i++) {
    const uCur = i / steps;
    evalBezWaveXY(b, uCur);
    const fCur = (_bwx - rx) * nxP + (_bwy - ry) * nyP;
    if ((fPrev <= 0 && fCur >= 0) || (fPrev >= 0 && fCur <= 0)) {
      let lo = uPrev, hi = uCur, fLo = fPrev;
      for (let it = 0; it < 8; it++) {
        const mid = (lo + hi) * 0.5;
        evalBezWaveXY(b, mid);
        const fMid = (_bwx - rx) * nxP + (_bwy - ry) * nyP;
        if ((fLo <= 0 && fMid >= 0) || (fLo >= 0 && fMid <= 0)) {
          hi = mid;
        } else {
          lo = mid;
          fLo = fMid;
        }
      }
      const uHit = (lo + hi) * 0.5;
      evalBezWaveXY(b, uHit);
      const t = (_bwx - rx) * rdx + (_bwy - ry) * rdy;
      if (t > minT && t < bestT) {
        bestT = t;
        bestU = uHit;
      }
    }
    uPrev = uCur;
    fPrev = fCur;
  }
  if (bestU < 0) return null;
  const n = evalBezierWaveNormal(b, bestU);
  return { t: bestT, u: bestU, nx: n.x, ny: n.y };
}

export function bezierHorizontalCrossings(px, py, b) {
  const pyT = py + 1.2345e-4;
  if (pyT < b.minY || pyT > b.maxY || px > b.maxX) return 0;
  let count = 0;
  if (!b.waveAmp || b.waveAmp <= 0) {
    const q0 = b.p0y - pyT;
    const q1 = b.p1y - pyT;
    const q2 = b.p2y - pyT;
    const q3 = b.p3y - pyT;
    const ca = -q0 + 3 * q1 - 3 * q2 + q3;
    const cb = 3 * (q0 - 2 * q1 + q2);
    const cc = 3 * (q1 - q0);
    const roots = solveCubicRoots(ca, cb, cc, q0);
    for (let i = 0; i < roots.length; i++) {
      const u = roots[i];
      if (u <= 0 || u >= 1) continue;
      const dy = evalBezierDeriv(b, u).y;
      if (Math.abs(dy) < 1e-7) continue;
      const x = evalBezierPt(b, u).x;
      if (x > px) count++;
    }
    return count;
  }
  const cycles = b.waveOmega / (Math.PI * 2);
  const steps = clamp(Math.ceil(cycles * 20), 32, 384);
  let uPrev = 0;
  evalBezWaveXY(b, 0);
  let fPrev = _bwy - pyT;
  for (let i = 1; i <= steps; i++) {
    const uCur = i / steps;
    evalBezWaveXY(b, uCur);
    const fCur = _bwy - pyT;
    if ((fPrev < 0 && fCur >= 0) || (fPrev >= 0 && fCur < 0)) {
      let lo = uPrev, hi = uCur, fLo = fPrev;
      for (let it = 0; it < 7; it++) {
        const mid = (lo + hi) * 0.5;
        evalBezWaveXY(b, mid);
        const fMid = _bwy - pyT;
        if ((fLo < 0 && fMid >= 0) || (fLo >= 0 && fMid < 0)) hi = mid;
        else { lo = mid; fLo = fMid; }
      }
      evalBezWaveXY(b, (lo + hi) * 0.5);
      if (_bwx > px) count++;
    }
    uPrev = uCur;
    fPrev = fCur;
  }
  return count;
}

// Exact equation-driven ray vs sine-wave segment: v(u) = A * env(u) * sin(omega * u), u in [0, L]
export function intersectRayWavySeg(rx, ry, rdx, rdy, s, minT, maxT) {
  const L = s.segLen;
  const tx = s.tx !== undefined ? s.tx : (s.x1 - s.x0) / L;
  const ty = s.ty !== undefined ? s.ty : (s.y1 - s.y0) / L;
  const nxB = s.xn, nyB = s.yn;
  const ox = rx - s.x0, oy = ry - s.y0;
  const u0 = ox * tx + oy * ty;
  const v0 = ox * nxB + oy * nyB;
  const du = rdx * tx + rdy * ty;
  const dv = rdx * nxB + rdy * nyB;
  const amp = s.waveAmp;
  const omega = s.waveOmega;
  const td = s.waveTaper || 0;
  if (!clipRayAABB(u0, v0, du, dv, 0, -amp - 0.1, L, amp + 0.1)) return null;
  const tLo = Math.max(minT, _clipT0);
  const tHi = Math.min(maxT, _clipT1);
  if (tLo >= tHi) return null;
  const span = tHi - tLo;
  const absDu = du < 0 ? -du : du;
  const phaseStep = absDu > 1e-5 ? (Math.PI * 0.32) / (omega * absDu) : span;
  const dt = phaseStep < span * 0.125 ? phaseStep : span * 0.125;
  const steps = Math.max(8, Math.min(512, Math.ceil(span / (dt > 1e-4 ? dt : 1e-4))));

  let tPrev = tLo;
  let gPrev = (v0 + dv * tLo) - evalWaveEdgeV(u0 + du * tLo, L, amp, omega, td);
  for (let i = 1; i <= steps; i++) {
    const tCur = tLo + (span * i) / steps;
    const gCur = (v0 + dv * tCur) - evalWaveEdgeV(u0 + du * tCur, L, amp, omega, td);
    if ((gPrev <= 0 && gCur >= 0) || (gPrev >= 0 && gCur <= 0)) {
      let lo = tPrev, hi = tCur, gLo = gPrev;
      for (let it = 0; it < 8; it++) {
        const mid = (lo + hi) * 0.5;
        const gMid = (v0 + dv * mid) - evalWaveEdgeV(u0 + du * mid, L, amp, omega, td);
        if ((gLo <= 0 && gMid >= 0) || (gLo >= 0 && gMid <= 0)) hi = mid;
        else { lo = mid; gLo = gMid; }
      }
      const tHit = (lo + hi) * 0.5;
      const uh = u0 + du * tHit;
      if (tHit > minT && tHit < maxT && uh >= -1e-3 && uh <= L + 1e-3) {
        const slope = evalWaveEdgeSlope(uh < 0 ? 0 : uh > L ? L : uh, L, amp, omega, td);
        const inv = 1 / Math.sqrt(slope * slope + 1);
        const lnx = -slope * inv, lny = inv;
        return {
          t: tHit,
          nx: tx * lnx + nxB * lny,
          ny: ty * lnx + nyB * lny,
        };
      }
    }
    tPrev = tCur;
    gPrev = gCur;
  }
  return null;
}

export function wavySegHorizontalCrossings(px, py, s) {
  const pyT = py + 1.2345e-4;
  const L = s.segLen;
  const tx = s.tx !== undefined ? s.tx : (s.x1 - s.x0) / L;
  const ty = s.ty !== undefined ? s.ty : (s.y1 - s.y0) / L;
  const nxB = s.xn, nyB = s.yn;
  const ox = px - s.x0, oy = pyT - s.y0;
  const u0 = ox * tx + oy * ty;
  const v0 = ox * nxB + oy * nyB;
  const du = tx;
  const dv = nxB;
  const amp = s.waveAmp;
  const omega = s.waveOmega;
  const td = s.waveTaper || 0;
  if (!clipRayAABB(u0, v0, du, dv, 0, -amp - 0.1, L, amp + 0.1) || _clipT1 <= 0) return 0;
  const tLo = _clipT0 > 0 ? _clipT0 : 0;
  const tHi = _clipT1;
  const span = tHi - tLo;
  if (span <= 0) return 0;
  const absDu = du < 0 ? -du : du;
  const phaseStep = absDu > 1e-5 ? (Math.PI * 0.32) / (omega * absDu) : span;
  const dt = phaseStep < span * 0.125 ? phaseStep : span * 0.125;
  const steps = Math.max(8, Math.min(512, Math.ceil(span / (dt > 1e-4 ? dt : 1e-4))));
  let count = 0, tPrev = tLo;
  let gPrev = (v0 + dv * tLo) - evalWaveEdgeV(u0 + du * tLo, L, amp, omega, td);
  for (let i = 1; i <= steps; i++) {
    const tCur = tLo + (span * i) / steps;
    const gCur = (v0 + dv * tCur) - evalWaveEdgeV(u0 + du * tCur, L, amp, omega, td);
    if ((gPrev < 0 && gCur >= 0) || (gPrev >= 0 && gCur < 0)) {
      let lo = tPrev, hi = tCur, gLo = gPrev;
      for (let it = 0; it < 7; it++) {
        const mid = (lo + hi) * 0.5;
        const gMid = (v0 + dv * mid) - evalWaveEdgeV(u0 + du * mid, L, amp, omega, td);
        if ((gLo < 0 && gMid >= 0) || (gLo >= 0 && gMid < 0)) hi = mid;
        else { lo = mid; gLo = gMid; }
      }
      const uh = u0 + du * ((lo + hi) * 0.5);
      if (uh >= 0 && uh <= L) count++;
    }
    tPrev = tCur;
    gPrev = gCur;
  }
  return count;
}

// Exact equation-driven ray vs rippled parabolic mirror: v(u) = sag - k*u^2 + A*sin(omega*(u+a))
export function intersectRayWavyParabola(rx, ry, rdx, rdy, pm, minT, maxT) {
  const ox = rx - pm.cx, oy = ry - pm.cy;
  const u0 = ox * pm.tx + oy * pm.ty;
  const v0 = ox * pm.nx + oy * pm.ny;
  const du = rdx * pm.tx + rdy * pm.ty;
  const dv = rdx * pm.nx + rdy * pm.ny;
  const a = pm.a, sag = pm.sag, k = pm.k;
  const amp = pm.waveAmp, omega = pm.waveOmega;
  const vMin = Math.min(0, sag) - amp - 0.1;
  const vMax = Math.max(0, sag) + amp + 0.1;
  if (!clipRayAABB(u0, v0, du, dv, -a, vMin, a, vMax)) return null;
  const tLo = Math.max(minT, _clipT0);
  const tHi = Math.min(maxT, _clipT1);
  if (tLo >= tHi) return null;
  const span = tHi - tLo;
  const absDu = du < 0 ? -du : du;
  const phaseStep = absDu > 1e-5 ? (Math.PI * 0.32) / (omega * absDu) : span;
  const dt = Math.min(phaseStep, span / 12);
  const steps = Math.max(12, Math.min(512, Math.ceil(span / Math.max(1e-4, dt))));
  const uStart = u0 + du * tLo;
  let tPrev = tLo;
  let gPrev = (v0 + dv * tLo) - (sag - k * uStart * uStart + amp * Math.sin(omega * (uStart + a)));
  for (let i = 1; i <= steps; i++) {
    const tCur = tLo + (span * i) / steps;
    const uCur = u0 + du * tCur;
    const gCur = (v0 + dv * tCur) - (sag - k * uCur * uCur + amp * Math.sin(omega * (uCur + a)));
    if ((gPrev <= 0 && gCur >= 0) || (gPrev >= 0 && gCur <= 0)) {
      let lo = tPrev, hi = tCur, gLo = gPrev;
      for (let it = 0; it < 8; it++) {
        const mid = (lo + hi) * 0.5;
        const uMid = u0 + du * mid;
        const gMid = (v0 + dv * mid) - (sag - k * uMid * uMid + amp * Math.sin(omega * (uMid + a)));
        if ((gLo <= 0 && gMid >= 0) || (gLo >= 0 && gMid <= 0)) hi = mid;
        else { lo = mid; gLo = gMid; }
      }
      const tHit = (lo + hi) * 0.5;
      const uh = u0 + du * tHit;
      if (tHit > minT && tHit < maxT && uh >= -a && uh <= a) {
        const slope = -2 * k * uh + amp * omega * Math.cos(omega * (uh + a));
        const inv = 1 / Math.hypot(slope, 1);
        const lnx = -slope * inv, lny = inv;
        return {
          t: tHit,
          nx: pm.tx * lnx + pm.nx * lny,
          ny: pm.ty * lnx + pm.ny * lny,
        };
      }
    }
    tPrev = tCur;
    gPrev = gCur;
  }
  return null;
}

// Exact polar implicit rippled circle: r(theta) = r0 + A*sin(cycles * theta)
export function pointInCircle(px, py, c) {
  const dx = px - c.cx, dy = py - c.cy;
  if (!c.waveAmp || c.waveAmp <= 0) return dx * dx + dy * dy < c.r2sq;
  const dist = Math.hypot(dx, dy);
  const th = Math.atan2(dy, dx);
  return dist < c.r + c.waveAmp * Math.sin(c.waveCycles * th);
}

export function intersectRayWavyCircle(rx, ry, rdx, rdy, c, minT, maxT) {
  const ocx = rx - c.cx, ocy = ry - c.cy;
  const r0 = c.r, amp = c.waveAmp, cycles = c.waveCycles;
  const rMax = r0 + amp + 0.1;
  const rMin = Math.max(0.5, r0 - amp - 0.1);
  const b = ocx * rdx + ocy * rdy;
  const cOut = ocx * ocx + ocy * ocy - rMax * rMax;
  const dOut = b * b - cOut;
  if (dOut < 0) return null;
  const sqOut = Math.sqrt(dOut);
  const tOut0 = -b - sqOut, tOut1 = -b + sqOut;
  if (tOut1 < minT || tOut0 > maxT) return null;

  const intervals = [];
  const cIn = ocx * ocx + ocy * ocy - rMin * rMin;
  const dIn = b * b - cIn;
  if (dIn > 0) {
    const sqIn = Math.sqrt(dIn);
    const tIn0 = -b - sqIn, tIn1 = -b + sqIn;
    if (tOut0 < tIn0) intervals.push([Math.max(minT, tOut0), Math.min(maxT, tIn0)]);
    if (tIn1 < tOut1) intervals.push([Math.max(minT, tIn1), Math.min(maxT, tOut1)]);
  } else {
    intervals.push([Math.max(minT, tOut0), Math.min(maxT, tOut1)]);
  }

  const fn = (t) => {
    const px = ocx + rdx * t;
    const py = ocy + rdy * t;
    const dist = Math.hypot(px, py);
    return dist - (r0 + amp * Math.sin(cycles * Math.atan2(py, px)));
  };

  const arcStep = (Math.PI * 0.28 * rMin) / Math.max(1, cycles);
  for (const [loI, hiI] of intervals) {
    if (loI >= hiI) continue;
    const span = hiI - loI;
    const steps = Math.max(12, Math.min(256, Math.ceil(span / Math.max(0.5, arcStep))));
    let tPrev = loI, fPrev = fn(loI);
    for (let i = 1; i <= steps; i++) {
      const tCur = loI + (span * i) / steps;
      const fCur = fn(tCur);
      if ((fPrev <= 0 && fCur >= 0) || (fPrev >= 0 && fCur <= 0)) {
        let lo = tPrev, hi = tCur, fLo = fPrev;
        for (let it = 0; it < 8; it++) {
          const mid = (lo + hi) * 0.5;
          const fMid = fn(mid);
          if ((fLo <= 0 && fMid >= 0) || (fLo >= 0 && fMid <= 0)) hi = mid;
          else { lo = mid; fLo = fMid; }
        }
        const tHit = (lo + hi) * 0.5;
        if (tHit > minT && tHit < maxT) {
          const px = ocx + rdx * tHit;
          const py = ocy + rdy * tHit;
          const th = Math.atan2(py, px);
          const cs = Math.cos(th), sn = Math.sin(th);
          const rad = Math.max(0.5, r0 + amp * Math.sin(cycles * th));
          const drdth = amp * cycles * Math.cos(cycles * th);
          const coef = drdth / rad;
          const gx = cs + coef * sn;
          const gy = sn - coef * cs;
          const inv = 1 / (Math.hypot(gx, gy) || 1);
          return { t: tHit, nx: gx * inv, ny: gy * inv };
        }
      }
      tPrev = tCur;
      fPrev = fCur;
    }
  }
  return null;
}

// Exact wavy lens face x(y) and derivative x'(y) with thickness-aware C1 taper
// so thin lenses never fold their front and back faces across each other near the rim.
function lensBaseFaceXAndSlope(l, isFront, y) {
  const isFlat = isFront ? l.frontFlat : l.backFlat;
  if (isFlat) {
    const bx = l.flat ? (isFront ? l.frontX : l.backX) : (l.convex ? 0 : l.backX);
    return { x: bx, dxdy: 0 };
  }
  const scx = isFront ? l.frontCx : l.backCx;
  const s = Math.sqrt(Math.max(1e-6, l.R * l.R - y * y));
  const sign = isFront ? (l.convex ? -1 : 1) : (l.convex ? 1 : -1);
  return { x: scx + sign * s, dxdy: (-sign * y) / s };
}

export function lensFaceXAndSlope(l, isFront, y) {
  const base = lensBaseFaceXAndSlope(l, isFront, y);
  const amp = l.waveAmp || 0;
  if (amp <= 0) return base;
  const omega = l.waveOmega || 0;
  const other = lensBaseFaceXAndSlope(l, !isFront, y);
  const thick = isFront ? (other.x - base.x) : (base.x - other.x);
  const dThick = isFront ? (other.dxdy - base.dxdy) : (base.dxdy - other.dxdy);
  const thresh = Math.max(1e-4, amp * 2.5);
  const s = clamp(thick / thresh, 0, 1);
  const env = s * s * (3 - 2 * s);
  const dEnv = s > 0 && s < 1 ? (6 * s * (1 - s) * dThick) / thresh : 0;
  const phase = omega * (y + l.a);
  const sn = Math.sin(phase);
  const cs = Math.cos(phase);
  const wSign = isFront ? -1 : 1;
  return {
    x: base.x + wSign * amp * env * sn,
    dxdy: base.dxdy + wSign * amp * (dEnv * sn + env * omega * cs),
  };
}

// Zero-allocation scalar lens face position x(y) with thickness-aware C1 taper
function lensBaseFaceX(l, isFront, y) {
  if (isFront ? l.frontFlat : l.backFlat) {
    return l.flat ? (isFront ? l.frontX : l.backX) : (l.convex ? 0 : l.backX);
  }
  const scx = isFront ? l.frontCx : l.backCx;
  const R2 = l.R2 !== undefined ? l.R2 : l.R * l.R;
  const d2 = R2 - y * y;
  const s = Math.sqrt(d2 > 1e-6 ? d2 : 1e-6);
  return scx + (isFront ? (l.convex ? -s : s) : (l.convex ? s : -s));
}

function lensFaceX(l, isFront, y) {
  const bx = lensBaseFaceX(l, isFront, y);
  const amp = l.waveAmp || 0;
  if (amp <= 0) return bx;
  const ox = lensBaseFaceX(l, !isFront, y);
  const thick = isFront ? (ox - bx) : (bx - ox);
  const invThresh = l.invWaveThresh !== undefined ? l.invWaveThresh : 1 / Math.max(1e-4, amp * 2.5);
  let s = thick * invThresh;
  if (s <= 0) return bx;
  if (s > 1) s = 1;
  const env = s * s * (3 - 2 * s);
  const sn = Math.sin(l.waveOmega * (y + l.a));
  return bx + (isFront ? -1 : 1) * amp * env * sn;
}

export function intersectRayWavyLens(rx, ry, rdx, rdy, l, minT, maxT) {
  const oxW = rx - l.cx, oyW = ry - l.cy;
  const lox = oxW * l.cos + oyW * l.sin;
  const loy = -oxW * l.sin + oyW * l.cos;
  const ldx = rdx * l.cos + rdy * l.sin;
  const ldy = -rdx * l.sin + rdy * l.cos;
  const a = l.a;
  const amp = l.waveAmp;
  const omega = l.waveOmega;
  const xMin = l.xMin !== undefined ? l.xMin : (l.flat ? l.frontX : l.convex ? (l.frontCx - l.R) : -(l.frontRimX ?? l.rimX));
  const xMax = l.xMax !== undefined ? l.xMax : (l.flat ? l.backX : l.convex ? (l.isPlano ? 0 : l.backCx + l.R) : (l.isPlano ? l.backX : l.rimX));
  if (!clipRayAABB(lox, loy, ldx, ldy, xMin - amp - 0.1, -a, xMax + amp + 0.1, a)) return null;
  const tLo = Math.max(minT, _clipT0);
  const tHi = Math.min(maxT, _clipT1);
  if (tLo >= tHi) return null;
  const span = tHi - tLo;
  const absLdy = ldy < 0 ? -ldy : ldy;
  const phaseStep = absLdy > 1e-5 ? (Math.PI * 0.32) / (omega * absLdy) : span;
  const dt = Math.min(phaseStep, span * 0.1);
  const steps = Math.max(10, Math.min(512, Math.ceil(span / (dt > 1e-4 ? dt : 1e-4))));

  let bestT = maxT, bestNX = 0, bestNY = 1, found = false;
  for (let sf = 0; sf < 2; sf++) {
    const isFront = sf === 0;
    const y0 = loy + ldy * tLo;
    let tPrev = tLo;
    let fPrev = (lox + ldx * tLo) - lensFaceX(l, isFront, y0 < -a ? -a : y0 > a ? a : y0);
    for (let i = 1; i <= steps; i++) {
      const tCur = tLo + (span * i) / steps;
      const yc = loy + ldy * tCur;
      const fCur = (lox + ldx * tCur) - lensFaceX(l, isFront, yc < -a ? -a : yc > a ? a : yc);
      if ((fPrev <= 0 && fCur >= 0) || (fPrev >= 0 && fCur <= 0)) {
        let lo = tPrev, hi = tCur, fLo = fPrev;
        for (let it = 0; it < 8; it++) {
          const mid = (lo + hi) * 0.5;
          const ym = loy + ldy * mid;
          const fMid = (lox + ldx * mid) - lensFaceX(l, isFront, ym < -a ? -a : ym > a ? a : ym);
          if ((fLo <= 0 && fMid >= 0) || (fLo >= 0 && fMid <= 0)) hi = mid;
          else { lo = mid; fLo = fMid; }
        }
        const tHit = (lo + hi) * 0.5;
        const hy = loy + ldy * tHit;
        if (tHit > minT && tHit < bestT && hy >= -a - 1e-3 && hy <= a + 1e-3) {
          const { dxdy } = lensFaceXAndSlope(l, isFront, hy < -a ? -a : hy > a ? a : hy);
          const lnx = isFront ? -1 : 1;
          const lny = isFront ? dxdy : -dxdy;
          const inv = 1 / Math.sqrt(lnx * lnx + lny * lny);
          const nxL = lnx * inv, nyL = lny * inv;
          bestT = tHit;
          bestNX = nxL * l.cos - nyL * l.sin;
          bestNY = nxL * l.sin + nyL * l.cos;
          found = true;
        }
      }
      tPrev = tCur;
      fPrev = fCur;
    }
  }
  // Concave rim edge caps at y = ±a (wave is identically 0 at y = ±a!)
  if (!l.convex && !l.flat && Math.abs(ldy) > 1e-12) {
    const capMinX = -(l.frontRimX ?? l.rimX);
    const capMaxX = l.isPlano ? l.backX : l.rimX;
    for (let sgn = -1; sgn <= 1; sgn += 2) {
      const t = (sgn * a - loy) / ldy;
      if (t > minT && t < bestT) {
        const px = lox + t * ldx;
        if (px >= capMinX - 1e-3 && px <= capMaxX + 1e-3) {
          bestT = t;
          bestNX = -sgn * l.sin;
          bestNY = sgn * l.cos;
          found = true;
        }
      }
    }
  }
  return found ? { t: bestT, nx: bestNX, ny: bestNY } : null;
}

export function lensWavyPoints(l, arcSteps = 48, maxSegs = 2400) {
  const dx = l.x1 - l.x0, dy = l.y1 - l.y0;
  const L = Math.hypot(dx, dy);
  if (L <= 0.5) return null;
  const rAmp = clamp(l.rippleAmp ?? 0, 0, 1);
  if (rAmp <= 0.005) return lensPerimeterPoints(l, arcSteps);
  const cx = (l.x0 + l.x1) * 0.5, cy = (l.y0 + l.y1) * 0.5;
  const cs = dy / L, sn = -dx / L;
  const a = Math.max(L * 0.5, l.r ?? 12);
  const f = l.f ?? 800;
  const tt = Math.min(a, a * Math.min(1, Math.abs(f) / 2500));
  const isPlano = l.shape === 'plano';
  const convex = f >= 0;
  const flat = tt < 0.5;
  const rFreq = clamp(l.rippleFreq ?? 6, 0.01, 25);
  const safeMax = Math.min(RIPPLE_MAX_WORLD_AMP, Math.max(2, Math.min(a * 0.18, Math.max(tt * 0.45, 5))));
  const amp = rippleWorldAmp(rAmp, safeMax);
  const cycles = Math.max(1, Math.round((2 * a * rFreq) / 100));
  const omega = (Math.PI * cycles) / a;
  const tmp = { a, flat, convex, isPlano, frontFlat: flat, backFlat: flat || isPlano, frontX: -0.5, backX: 0.5, R: 0, frontCx: 0, backCx: 0, waveAmp: amp, waveOmega: omega };
  if (!flat && convex) {
    tmp.R = (a * a + tt * tt) / (2 * tt);
    const c0 = (a * a - tt * tt) / (2 * tt);
    tmp.frontCx = c0; tmp.backCx = isPlano ? 0 : -c0; tmp.backX = 0;
  } else if (!flat) {
    const ct = Math.max(1.5, a * 0.06), et = 2 * tt + ct;
    const cxF = (a * a + (et * et - ct * ct) / 4) / (ct - et);
    tmp.R = Math.abs(cxF + ct / 2);
    tmp.frontCx = cxF; tmp.backCx = -cxF; tmp.backX = ct * 0.5;
  }
  const steps = clamp(Math.max(arcSteps, cycles * RIPPLE_SAMPLES_PER_CYCLE), arcSteps, Math.max(arcSteps, maxSegs));
  const toW = (lx, ly) => ({ x: cx + lx * cs - ly * sn, y: cy + lx * sn + ly * cs });
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const y = -a + (2 * a * i) / steps;
    pts.push(toW(lensFaceXAndSlope(tmp, true, y).x, y));
  }
  for (let i = steps - 1; i >= 1; i--) {
    const y = -a + (2 * a * i) / steps;
    pts.push(toW(lensFaceXAndSlope(tmp, false, y).x, y));
  }
  return pts;
}

export function segmentWavyPoints(s, maxSegs = 2400) {
  if (!s || s.grating || s.sensor || (s.rippleAmp ?? 0) <= 0.005) {
    return [{ x: s.x0, y: s.y0 }, { x: s.x1, y: s.y1 }];
  }
  const dx = s.x1 - s.x0, dy = s.y1 - s.y0;
  const L = Math.hypot(dx, dy);
  if (L < 0.5) return [{ x: s.x0, y: s.y0 }, { x: s.x1, y: s.y1 }];
  const tx = dx / L, ty = dy / L, nx = -ty, ny = tx;
  const amp = Math.min(rippleWorldAmp(s.rippleAmp), L * 0.18);
  const freq = clamp(s.rippleFreq ?? 6, 0.01, 25);
  const omega = freq * RIPPLE_TWO_PI_OVER_100;
  const cycles = (L * freq) / 100;
  const steps = clamp(Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE), 24, Math.max(24, maxSegs));
  const pts = new Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    const u = (L * i) / steps;
    const v = amp * Math.sin(omega * u);
    pts[i] = { x: s.x0 + tx * u + nx * v, y: s.y0 + ty * u + ny * v };
  }
  return pts;
}

export function mirrorWavyPoints(m, steps = 64, maxSegs = 2400) {
  const dx = m.x1 - m.x0, dy = m.y1 - m.y0;
  const L = Math.hypot(dx, dy);
  if (L < 1) return null;
  if ((m.rippleAmp ?? 0) <= 0.005) return parabolicMirrorPoints(m, steps);
  const cx = (m.x0 + m.x1) * 0.5, cy = (m.y0 + m.y1) * 0.5;
  const tx = dx / L, ty = dy / L, nx = -ty, ny = tx;
  const a = L * 0.5;
  const sag = clamp((m.f ?? 600) / 2500, -1, 1) * a * 0.65;
  const k = sag / (a * a);
  const amp = Math.min(rippleWorldAmp(m.rippleAmp), L * 0.18);
  const freq = clamp(m.rippleFreq ?? 6, 0.01, 25);
  const omega = freq * RIPPLE_TWO_PI_OVER_100;
  const cycles = (L * freq) / 100;
  const n = clamp(Math.max(steps, Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE)), 24, Math.max(24, maxSegs));
  const pts = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const u = -a + (2 * a * i) / n;
    const v = sag - k * u * u + amp * Math.sin(omega * (u + a));
    pts[i] = { x: cx + tx * u + nx * v, y: cy + ty * u + ny * v };
  }
  return pts;
}

export function prismWavyPoints(p, maxSegs = 3600) {
  const v = prismVertices(p);
  if (!v || (p.rippleAmp ?? 0) <= 0.005) return v;
  const side = Math.hypot(p.x1 - p.x0, p.y1 - p.y0);
  const amp = Math.min(rippleWorldAmp(p.rippleAmp, Math.min(RIPPLE_MAX_WORLD_AMP, Math.max(2, side * 0.14))), side * 0.14);
  const freq = clamp(p.rippleFreq ?? 6, 0.01, 25);
  const cx = (v[0].x + v[1].x + v[2].x) / 3;
  const cy = (v[0].y + v[1].y + v[2].y) / 3;
  const perEdgeMax = Math.max(64, Math.floor(maxSegs / 3));
  const pts = [];
  for (let i = 0; i < 3; i++) {
    const a = v[i], b = v[(i + 1) % 3];
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    let nx = -dy / len, ny = dx / len;
    const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
    if (nx * (mx - cx) + ny * (my - cy) < 0) { nx = -nx; ny = -ny; }
    const cycles = Math.max(1, Math.round((len * freq) / 100));
    const omega = (Math.PI * 2 * cycles) / len;
    const td = waveTaperDist(amp, len);
    const steps = clamp(Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE), 24, perEdgeMax);
    for (let s = 0; s < steps; s++) {
      const u = (len * s) / steps;
      const w = evalWaveEdgeV(u, len, amp, omega, td);
      pts.push({ x: a.x + (dx / len) * u + nx * w, y: a.y + (dy / len) * u + ny * w });
    }
  }
  return pts;
}

// Compute exact Bezier & straight span display data (matches equation raytracing exactly)
export function shapeWavyData(sh, maxSegs = 2400) {
  const nodes = sh && Array.isArray(sh.nodes) ? sh.nodes : [];
  if (nodes.length < 2) return { poly: [], segments: [], isClosed: false };
  const rAmp = clamp(sh.rippleAmp ?? 0, 0, 1);
  if (rAmp <= 0.005) return compileShapeSegments(sh, 36);
  const rFreq = clamp(sh.rippleFreq ?? 6, 0.01, 25);
  const base = compileShapeSegments(sh, 36);
  const windSign = base.isClosed && polySignedArea(base.poly) > 0 ? -1 : 1;
  const amp = rippleWorldAmp(rAmp);
  const canClose = base.isClosed;
  const spanCount = canClose ? nodes.length : nodes.length - 1;
  const poly = [];
  for (let i = 0; i < spanCount; i++) {
    const a = nodes[i], b = nodes[(i + 1) % nodes.length];
    if (!spanHasCurve(a, b)) {
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
      if (len < 1e-3) continue;
      const nx = (-dy / len) * windSign, ny = (dx / len) * windSign;
      const cycles = Math.max(1, Math.round((len * rFreq) / 100));
      const omega = (Math.PI * 2 * cycles) / len;
      const eAmp = Math.min(amp, len * 0.16);
      const steps = clamp(Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE), 24, Math.max(24, maxSegs));
      for (let s = 0; s < steps; s++) {
        const u = (len * s) / steps;
        const w = eAmp * Math.sin(omega * u);
        poly.push({ x: a.x + (dx / len) * u + nx * w, y: a.y + (dy / len) * u + ny * w });
      }
    } else {
      const c1x = a.x + (a.ox || 0), c1y = a.y + (a.oy || 0);
      const c2x = b.x + (b.ix || 0), c2y = b.y + (b.iy || 0);
      const approxLen = Math.hypot(c1x - a.x, c1y - a.y) + Math.hypot(c2x - c1x, c2y - c1y) + Math.hypot(b.x - c2x, b.y - c2y);
      const cycles = Math.max(1, Math.round((approxLen * rFreq) / 100));
      const omega = Math.PI * 2 * cycles;
      const eAmp = Math.min(amp, approxLen * 0.16);
      const bez = { p0x: a.x, p0y: a.y, p1x: c1x, p1y: c1y, p2x: c2x, p2y: c2y, p3x: b.x, p3y: b.y, windSign, waveAmp: eAmp, waveOmega: omega };
      const steps = clamp(Math.ceil(cycles * RIPPLE_SAMPLES_PER_CYCLE), 32, Math.max(32, maxSegs));
      for (let s = 0; s < steps; s++) poly.push(evalBezierWavePt(bez, s / steps));
    }
  }
  if (!canClose) {
    const last = nodes[nodes.length - 1];
    poly.push({ x: last.x, y: last.y });
  }
  return { poly, segments: buildSegmentsFromPoly(poly, canClose, true), isClosed: canClose };
}

// Expand high-level scene objects into exact analytic/equation primitives:
// segments (flat or exact sine-wave), parabolic mirrors (flat or exact sine-wave),
// lenses (flat/spherical or exact sine-wave), circles (flat or exact polar sine-wave),
// and cubic Bezier spans (exact closed-form cubic or exact normal sine-wave).
export function compileScenePrimitives(scene, width, height, bounds = null) {
  const segments = [];
  const lenses = [];
  const circles = [];
  const parabolas = [];
  const beziers = [];
  const prisms = [];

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
      waveAmp: 0, waveOmega: 0, segLen: len,
    });
  };
  addWall(minX, minY, maxX, minY);
  addWall(minX, minY, minX, maxY);
  addWall(maxX, maxY, maxX, minY);
  addWall(maxX, maxY, minX, maxY);

  // User segments & diffraction gratings (1 equation primitive even when rippled!)
  for (const s of scene.segments || []) {
    const dx = s.x1 - s.x0;
    const dy = s.y1 - s.y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) continue;
    const d = clamp(s.diffuse ?? 0, 0, 1);
    const r = clamp(s.reflective ?? 0, 0, 1);
    const t = clamp(s.transmissive ?? 0, 0, 1);
    const col = s.color || [1, 1, 1];
    const rAmp = clamp(s.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(s.rippleFreq ?? 6, 0.01, 25);
    const isWave = !s.grating && !s.sensor && rAmp > 0.005;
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
      waveAmp: isWave ? Math.min(rippleWorldAmp(rAmp), len * 0.18) : 0,
      waveOmega: isWave ? rFreq * RIPPLE_TWO_PI_OVER_100 : 0,
      segLen: len,
    });
  }

  // Parabolic mirrors -> 1 exact analytic curve (flat or sine-wave equation)
  for (const m of scene.mirrors || []) {
    const dx = m.x1 - m.x0;
    const dy = m.y1 - m.y0;
    const L = Math.hypot(dx, dy);
    if (L < 1) continue;
    const d = clamp(m.diffuse ?? 0, 0, 1);
    const r = clamp(m.reflective ?? 1, 0, 1);
    const t = clamp(m.transmissive ?? 0, 0, 1);
    const col = m.color || [1, 1, 1];
    const rAmp = clamp(m.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(m.rippleFreq ?? 6, 0.01, 25);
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
      waveAmp: rAmp > 0.005 ? Math.min(rippleWorldAmp(rAmp), L * 0.18) : 0,
      waveOmega: rAmp > 0.005 ? rFreq * RIPPLE_TWO_PI_OVER_100 : 0,
      srcId: m.id,
    });
  }

  // Glass prisms -> 3 exact edges (with integer wave cycles when rippled so corners stay watertight!)
  for (const p of scene.prisms || []) {
    const verts = prismVertices(p);
    if (!verts) continue;
    const d = clamp(p.diffuse ?? 0, 0, 1);
    const r = clamp(p.reflective ?? 0, 0, 1);
    const t = clamp(p.transmissive ?? 1, 0, 1);
    const col = p.color || [1, 1, 1];
    const ior = clamp(p.ior ?? 1.62, 1.0, 2.5);
    const pid = prisms.length;
    const rAmp = clamp(p.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(p.rippleFreq ?? 6, 0.01, 25);
    const side = Math.hypot(p.x1 - p.x0, p.y1 - p.y0);
    const baseAmp = rAmp > 0.005 ? Math.min(rippleWorldAmp(rAmp, Math.min(RIPPLE_MAX_WORLD_AMP, Math.max(2, side * 0.14))), side * 0.14) : 0;
    prisms.push({ verts, ior, d1: d, r2: d + r, t3: d + r + t, cr: col[0], cg: col[1], cb: col[2], srcId: p.id });
    const cx = (verts[0].x + verts[1].x + verts[2].x) / 3;
    const cy = (verts[0].y + verts[1].y + verts[2].y) / 3;
    for (let i = 0; i < 3; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % 3];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      let xn = -dy / len, yn = dx / len;
      const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
      if (xn * (mx - cx) + yn * (my - cy) < 0) { xn = -xn; yn = -yn; }
      const cycles = baseAmp > 0 ? Math.max(1, Math.round((len * rFreq) / 100)) : 0;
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
        waveAmp: baseAmp,
        waveOmega: baseAmp > 0 ? (Math.PI * 2 * cycles) / len : 0,
        waveTaper: baseAmp > 0 ? waveTaperDist(baseAmp, len) : 0,
        segLen: len,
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
      const len = Math.hypot(seg.x1 - seg.x0, seg.y1 - seg.y0) || 1;
      segments.push({
        x0: seg.x0, y0: seg.y0, x1: seg.x1, y1: seg.y1,
        xn: seg.xn, yn: seg.yn,
        d1: d, r2: d + r, t3: d + r + t,
        ior: 1.0,
        cr: col[0], cg: col[1], cb: col[2],
        grating: false,
        gratingLines: 0,
        srcId: ap.id,
        waveAmp: 0, waveOmega: 0, segLen: len,
      });
    }
  }

  // Custom Bezier glass / mirror / filter shapes -> exact cubic Bezier spans + straight edges
  for (const sh of scene.shapes || []) {
    const nodes = sh && Array.isArray(sh.nodes) ? sh.nodes : [];
    if (nodes.length < 2) continue;
    const canClose = !!sh.closed && (nodes.length >= 3 || (nodes.length === 2 && (spanHasCurve(nodes[0], nodes[1]) || spanHasCurve(nodes[1], nodes[0]))));
    const baseCompiled = compileShapeSegments(sh, 36);
    if (!baseCompiled.poly || baseCompiled.poly.length < 2) continue;
    const isClosed = canClose && baseCompiled.poly.length >= 3;
    const windSign = isClosed && polySignedArea(baseCompiled.poly) > 0 ? -1 : 1;
    const d = clamp(sh.diffuse ?? 0, 0, 1);
    const r = clamp(sh.reflective ?? 0, 0, 1);
    const t = clamp(sh.transmissive ?? 1, 0, 1);
    const col = sh.color || [1, 1, 1];
    const ior = clamp(sh.ior ?? 1.517, 1.0, 2.5);
    const rAmp = clamp(sh.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(sh.rippleFreq ?? 6, 0.01, 25);
    const amp = rAmp > 0.005 ? rippleWorldAmp(rAmp) : 0;
    const bodyId = isClosed ? prisms.length : -1;
    if (isClosed) {
      prisms.push({ verts: null, isBezierBody: true, ior, d1: d, r2: d + r, t3: d + r + t, cr: col[0], cg: col[1], cb: col[2], srcId: sh.id });
    }
    const spanCount = canClose ? nodes.length : nodes.length - 1;
    for (let i = 0; i < spanCount; i++) {
      const a = nodes[i], b = nodes[(i + 1) % nodes.length];
      if (!spanHasCurve(a, b)) {
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
        if (len < 1e-3) continue;
        const eAmp = amp > 0 ? Math.min(amp, len * 0.16) : 0;
        const cycles = eAmp > 0 ? Math.max(1, Math.round((len * rFreq) / 100)) : 0;
        segments.push({
          x0: a.x, y0: a.y, x1: b.x, y1: b.y,
          xn: (-dy / len) * windSign, yn: (dx / len) * windSign,
          d1: d, r2: d + r, t3: d + r + t,
          ior, cr: col[0], cg: col[1], cb: col[2],
          grating: false, gratingLines: 0,
          bodyType: isClosed ? 'prism' : undefined,
          bodyId: isClosed ? bodyId : undefined,
          srcId: sh.id,
          waveAmp: eAmp,
          waveOmega: eAmp > 0 ? (Math.PI * 2 * cycles) / len : 0,
          segLen: len,
        });
      } else {
        const p1x = a.x + (a.ox || 0), p1y = a.y + (a.oy || 0);
        const p2x = b.x + (b.ix || 0), p2y = b.y + (b.iy || 0);
        const approxLen = Math.hypot(p1x - a.x, p1y - a.y) + Math.hypot(p2x - p1x, p2y - p1y) + Math.hypot(b.x - p2x, b.y - p2y);
        const eAmp = amp > 0 ? Math.min(amp, approxLen * 0.16) : 0;
        const cycles = eAmp > 0 ? Math.max(1, Math.round((approxLen * rFreq) / 100)) : 0;
        const pad = eAmp + 0.5;
        beziers.push({
          p0x: a.x, p0y: a.y, p1x, p1y, p2x, p2y, p3x: b.x, p3y: b.y,
          minX: Math.min(a.x, p1x, p2x, b.x) - pad,
          minY: Math.min(a.y, p1y, p2y, b.y) - pad,
          maxX: Math.max(a.x, p1x, p2x, b.x) + pad,
          maxY: Math.max(a.y, p1y, p2y, b.y) + pad,
          windSign,
          waveAmp: eAmp,
          waveOmega: eAmp > 0 ? Math.PI * 2 * cycles : 0,
          approxLen,
          ior, d1: d, r2: d + r, t3: d + r + t,
          cr: col[0], cg: col[1], cb: col[2],
          bodyType: isClosed ? 'prism' : undefined,
          bodyId: isClosed ? bodyId : -1,
          srcId: sh.id,
        });
      }
    }
  }

  // Lenses: exact analytic spherical arcs (or exact sine-wave displaced arcs when rippled!)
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
    const rAmp = clamp(l.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(l.rippleFreq ?? 6, 0.01, 25);
    const safeMax = Math.min(RIPPLE_MAX_WORLD_AMP, Math.max(2, Math.min(a * 0.18, Math.max(tt * 0.45, 5))));
    const waveAmp = rAmp > 0.005 ? rippleWorldAmp(rAmp, safeMax) : 0;
    const waveCycles = waveAmp > 0 ? Math.max(1, Math.round((2 * a * rFreq) / 100)) : 0;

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
      waveAmp,
      waveOmega: waveAmp > 0 ? (Math.PI * waveCycles) / a : 0,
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
      entry.backX = 0;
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

  // Glass circles / bubbles -> exact analytic circle (or exact polar implicit sine-wave!)
  for (const c of scene.circles || []) {
    const r = Math.max(2, c.r ?? 40);
    const d = clamp(c.diffuse ?? 0, 0, 1);
    const ref = clamp(c.reflective ?? 0, 0, 1);
    const t = clamp(c.transmissive ?? 1, 0, 1);
    const col = c.color || [1, 1, 1];
    const ior = clamp(c.ior ?? 1.5, 1.0, 2.5);
    const rAmp = clamp(c.rippleAmp ?? 0, 0, 1);
    const rFreq = clamp(c.rippleFreq ?? 6, 0.01, 25);
    const waveAmp = rAmp > 0.005 ? Math.min(rippleWorldAmp(rAmp), r * 0.35) : 0;
    const waveCycles = waveAmp > 0 ? Math.max(1, Math.round((Math.PI * 2 * r * rFreq) / 100)) : 0;
    circles.push({
      cx: c.cx, cy: c.cy, r, r2sq: r * r,
      ior,
      d1: d, r2: d + ref, t3: d + ref + t,
      cr: col[0], cg: col[1], cb: col[2],
      waveAmp,
      waveCycles,
      srcId: c.id,
    });
  }

  // Precompute hot-loop segment deltas/tangents and lens local X bounds once per compile
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const sdx = s.x1 - s.x0;
    const sdy = s.y1 - s.y0;
    s.sdx = sdx;
    s.sdy = sdy;
    const inv = s.segLen > 1e-9 ? 1 / s.segLen : 0;
    s.tx = sdx * inv;
    s.ty = sdy * inv;
  }
  for (let i = 0; i < lenses.length; i++) {
    const l = lenses[i];
    l.R2 = l.R * l.R;
    l.invR = l.R > 0 ? 1 / l.R : 0;
    l.invWaveThresh = l.waveAmp > 0 ? 1 / Math.max(1e-4, l.waveAmp * 2.5) : 0;
    l.xMin = l.flat ? l.frontX : l.convex ? (l.frontCx - l.R) : -(l.frontRimX ?? l.rimX);
    l.xMax = l.flat ? l.backX : l.convex ? (l.isPlano ? 0 : l.backCx + l.R) : (l.isPlano ? l.backX : l.rimX);
  }
  for (let i = 0; i < circles.length; i++) {
    const c = circles[i];
    c.invR = c.r > 0 ? 1 / c.r : 0;
  }

  return { segments, lenses, circles, prisms, parabolas, beziers };
}

export function pointInLens(px, py, lens) {
  const lox = (px - lens.cx) * lens.cos + (py - lens.cy) * lens.sin;
  const loy = -(px - lens.cx) * lens.sin + (py - lens.cy) * lens.cos;
  if (Math.abs(loy) > lens.a) return false;
  if (lens.waveAmp > 0) {
    const xf = lensFaceX(lens, true, loy);
    const xb = lensFaceX(lens, false, loy);
    return lox > xf && lox < xb;
  }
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

export function findContainingPrism(px, py, prisms, beziers = null, segments = null) {
  if (!prisms || !prisms.length) return -1;
  // Exact equation parity when segments/beziers are supplied
  if (segments || beziers) {
    const counts = new Int32Array(prisms.length);
    if (segments) {
      const pyT = py + 1.2345e-4;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        if (s.bodyType !== 'prism' || s.bodyId < 0 || s.bodyId >= prisms.length) continue;
        if (s.waveAmp > 0) {
          counts[s.bodyId] += wavySegHorizontalCrossings(px, py, s);
        } else {
          const above0 = s.y0 > pyT;
          const above1 = s.y1 > pyT;
          if (above0 === above1) continue;
          const dy = s.y1 - s.y0;
          if (Math.abs(dy) < 1e-12) continue;
          const xHit = s.x0 + ((s.x1 - s.x0) * (pyT - s.y0)) / dy;
          if (px < xHit) counts[s.bodyId]++;
        }
      }
    }
    if (beziers) {
      for (let i = 0; i < beziers.length; i++) {
        const b = beziers[i];
        if (b.bodyId < 0 || b.bodyId >= prisms.length) continue;
        counts[b.bodyId] += bezierHorizontalCrossings(px, py, b);
      }
    }
    for (let i = 0; i < prisms.length; i++) {
      if ((counts[i] & 1) === 1) return i;
    }
    return -1;
  }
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
export function traceInspectorRays(scene, width, height, rayCount = 16, bounds = null, opts = {}) {
  const multiOrder = !!opts?.multiOrder;
  const MAX_INSPECTOR_RAYS = 420;
  const MAX_INSPECTOR_HITS = 480;
  const { segments, lenses, circles, prisms, parabolas, beziers } = compileScenePrimitives(scene, width, height, bounds);
  const lights = scene.lights && scene.lights.length ? scene.lights : [
    { type: 'point', x: width * 0.5, y: height * 0.5, angle: 0, spread: 45, width: 100, color: [1, 1, 1], intensity: 1 }
  ];
  const colorSplit = scene.colorSplitting !== undefined ? !!scene.colorSplitting : (scene.bandCount ?? 1) > 1;
  const useBands = buildBands(colorSplit ? 7 : 1, colorSplit ? (scene.dispersionStrength ?? 0.65) : 0, (scene.spectrumBlend ?? 0.5) > 0.05);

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
        let lastBezier = null;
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
            if (pointInCircle(rx, ry, c)) {
              insideCircle = c;
              currentMedium = c.ior + band.offset;
              break;
            }
          }
        }
        if (!insideLens && !insideCircle) {
          const pid = findContainingPrism(rx, ry, prisms, beziers, segments);
          if (pid >= 0) {
            lastBodyId = pid;
            currentMedium = prisms[pid].ior + band.offset;
          }
        }

        const initRCol = (useBands.length > 1 ? band.color : [1, 1, 1]);
        const baseColor = [
          clamp(initRCol[0] * lCol[0] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
          clamp(initRCol[1] * lCol[1] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
          clamp(initRCol[2] * lCol[2] * (useBands.length > 1 ? 2.4 : 1), 0.15, 1),
        ];
        const queue = [{
          rx, ry, rdx, rdy,
          currentMedium,
          lastSeg, lastParabola, lastBezier,
          insideLens, insideCircle, lastBodyId,
          bouncesLeft: clamp(Math.round(scene.maxBounces ?? 64), 8, 128),
          order: null,
          weight: 1,
          pts: [{ x: rx, y: ry }],
        }];

        while (queue.length > 0 && raysOut.length < MAX_INSPECTOR_RAYS) {
          const state = queue.shift();
          let {
            rx, ry, rdx, rdy,
            currentMedium,
            lastSeg, lastParabola, lastBezier,
            insideLens, insideCircle, lastBodyId,
            bouncesLeft, order, weight, pts,
          } = state;
          let branched = false;
          for (let b = 0; b < bouncesLeft; b++) {
          let bestT = 1e30, bestType = null, bestObj = null, nx = 0, ny = 0, isEntry = true;

          // Segments (flat or exact sine-wave equation)
          for (const s of segments) {
            if (s.waveAmp > 0) {
              const hit = intersectRayWavySeg(rx, ry, rdx, rdy, s, s === lastSeg ? 0.02 : 1e-4, bestT);
              if (hit) {
                bestT = hit.t;
                bestType = 'seg';
                bestObj = s;
                nx = hit.nx;
                ny = hit.ny;
                isEntry = rdx * nx + rdy * ny < 0;
              }
              continue;
            }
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

          // Exact cubic Bezier spans (closed-form cubic or exact sine-wave normal equation)
          for (const bz of beziers) {
            const hit = intersectRayBezier(rx, ry, rdx, rdy, bz, bz === lastBezier ? 0.05 : 1e-3, bestT);
            if (hit) {
              bestT = hit.t;
              bestType = 'seg';
              bestObj = bz;
              nx = hit.nx;
              ny = hit.ny;
              isEntry = rdx * nx + rdy * ny < 0;
            }
          }

          // Lenses (exact spherical arcs or exact sine-wave equation)
          for (const l of lenses) {
            if (l.waveAmp > 0) {
              const hit = intersectRayWavyLens(rx, ry, rdx, rdy, l, 0.02, bestT);
              if (hit) {
                bestT = hit.t; bestType = 'lens'; bestObj = l;
                nx = hit.nx; ny = hit.ny;
                isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
              }
              continue;
            }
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

          // Circles (exact circle or exact polar sine-wave equation)
          for (const c of circles) {
            if (c.waveAmp > 0) {
              const hit = intersectRayWavyCircle(rx, ry, rdx, rdy, c, 0.02, bestT);
              if (hit) {
                bestT = hit.t; bestType = 'circle'; bestObj = c;
                nx = hit.nx; ny = hit.ny;
                isEntry = insideCircle === c ? false : rdx * nx + rdy * ny < 0;
              }
              continue;
            }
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

          // Analytic parabolic mirrors (v = sag - k * u^2, or exact wavy parabola)
          for (const pm of parabolas) {
            const minT = pm === lastParabola ? 0.02 : 1e-4;
            if (pm.waveAmp > 0) {
              const hit = intersectRayWavyParabola(rx, ry, rdx, rdy, pm, minT, bestT);
              if (hit) {
                bestT = hit.t; bestType = 'parabola'; bestObj = pm;
                nx = hit.nx; ny = hit.ny;
                isEntry = rdx * nx + rdy * ny < 0;
              }
              continue;
            }
            const ox = rx - pm.cx, oy = ry - pm.cy;
            const u0 = ox * pm.tx + oy * pm.ty;
            const v0 = ox * pm.nx + oy * pm.ny;
            const du = rdx * pm.tx + rdy * pm.ty;
            const dv = rdx * pm.nx + rdy * pm.ny;
            const k = pm.k;
            const A = k * du * du;
            const B = 2 * k * u0 * du + dv;
            const C = k * u0 * u0 + v0 - pm.sag;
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
              kind = 'diffract';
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

          const hitOrder = kind === 'diffract' ? (multiOrder ? 0 : (useBands.length > 1 ? ((i % 3) - 1) : 0)) : null;
          if (hitsOut.length < MAX_INSPECTOR_HITS) {
            hitsOut.push({
              x: hx, y: hy, nx: onx, ny: ony,
              angleDeg, n1, n2, kind,
              tir: false,
              order: hitOrder,
              gratingLines: bestObj.grating ? (bestObj.gratingLines || 600) : null,
            });
          }

          rx = hx; ry = hy;
          if (kind === 'absorb' || kind === 'diffuse') break;
          if (kind === 'diffract') {
            const tx = -ony, ty = onx;
            const sinI = rdx * tx + rdy * ty;
            const dNm = 1e6 / Math.max(50, bestObj.gratingLines || 600);
            const lam = Number.isFinite(band.lambda) ? band.lambda : 550;
            const sign = bestObj.t3 > bestObj.r2 ? -1 : 1;
            const isBez = bestType === 'seg' && 'p0x' in bestObj;
            const nextLastSeg = bestType === 'seg' && !isBez ? bestObj : null;
            const nextLastBez = isBez ? bestObj : null;
            const nextLastPara = bestType === 'parabola' ? bestObj : null;
            const remBounces = bouncesLeft - b - 1;

            if (multiOrder) {
              // Emit current ray segment up to the grating, then fork into simultaneous -1, 0, +1 orders
              if (pts.length >= 2 && raysOut.length < MAX_INSPECTOR_RAYS) {
                raysOut.push({
                  pts,
                  intensity: Math.max(0.05, light.intensity ?? 1) * weight,
                  color: baseColor,
                  order,
                });
              }
              if (remBounces > 0 && (raysOut.length + queue.length) < MAX_INSPECTOR_RAYS) {
                const orders = [-1, 0, 1];
                for (const m of orders) {
                  const sinO = sinI + (m * lam) / dNm;
                  if (Math.abs(sinO) > 0.99) continue;
                  const cosO = Math.sqrt(Math.max(0, 1 - sinO * sinO));
                  let ndx = sinO * tx + sign * cosO * onx;
                  let ndy = sinO * ty + sign * cosO * ony;
                  const mag = Math.hypot(ndx, ndy);
                  if (mag <= 0) continue;
                  ndx /= mag; ndy /= mag;
                  if ((raysOut.length + queue.length) >= MAX_INSPECTOR_RAYS) break;
                  queue.push({
                    rx: hx, ry: hy,
                    rdx: ndx, rdy: ndy,
                    currentMedium,
                    lastSeg: nextLastSeg,
                    lastBezier: nextLastBez,
                    lastParabola: nextLastPara,
                    insideLens, insideCircle, lastBodyId,
                    bouncesLeft: remBounces,
                    order: m,
                    weight: m === 0 ? weight : weight * 0.78,
                    pts: [{ x: hx, y: hy }],
                  });
                }
              }
              branched = true;
              break;
            }

            const preferredM = useBands.length > 1 ? ((i % 3) - 1) : 0;
            let sinO = sinI + (preferredM * lam) / dNm;
            let usedM = preferredM;
            if (Math.abs(sinO) > 0.99) { sinO = sinI; usedM = 0; }
            if (Math.abs(sinO) > 0.99) break;
            if (hitsOut.length && hitsOut[hitsOut.length - 1].kind === 'diffract') {
              hitsOut[hitsOut.length - 1].order = usedM;
            }
            const cosO = Math.sqrt(Math.max(0, 1 - sinO * sinO));
            rdx = sinO * tx + sign * cosO * onx;
            rdy = sinO * ty + sign * cosO * ony;
            const mag = Math.hypot(rdx, rdy);
            if (mag > 0) { rdx /= mag; rdy /= mag; }
            lastSeg = nextLastSeg;
            lastBezier = nextLastBez;
            lastParabola = nextLastPara;
            order = usedM;
          } else if (kind === 'reflect') {
            rdx -= 2 * dot * onx;
            rdy -= 2 * dot * ony;
            const isBez = bestType === 'seg' && 'p0x' in bestObj;
            lastSeg = bestType === 'seg' && !isBez ? bestObj : null;
            lastBezier = isBez ? bestObj : null;
            lastParabola = bestType === 'parabola' ? bestObj : null;
          } else if (kind === 'refract') {
            const eta = n1 / n2;
            const sin2T = eta * eta * (1 - cosI * cosI);
            if (sin2T > 1) {
              // Total internal reflection
              rdx -= 2 * dot * onx;
              rdy -= 2 * dot * ony;
              if (hitsOut.length) hitsOut[hitsOut.length - 1].tir = true;
              const isBez = bestType === 'seg' && 'p0x' in bestObj;
              lastSeg = bestType === 'seg' && !isBez ? bestObj : null;
              lastBezier = isBez ? bestObj : null;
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
                lastBezier = null;
              } else if (bestType === 'circle') {
                insideCircle = isEntry ? bestObj : null;
                currentMedium = isEntry ? n2 : bgN;
                lastSeg = null;
                lastParabola = null;
                lastBezier = null;
              } else if (bestType === 'parabola') {
                lastSeg = null;
                lastParabola = bestObj;
                lastBezier = null;
                currentMedium = n2;
              } else if (bestType === 'seg') {
                const isBez = 'p0x' in bestObj;
                lastSeg = isBez ? null : bestObj;
                lastBezier = isBez ? bestObj : null;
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

          if (!branched && pts.length >= 2 && raysOut.length < MAX_INSPECTOR_RAYS) {
            raysOut.push({
              pts,
              intensity: Math.max(0.05, light.intensity ?? 1) * weight,
              color: baseColor,
              order,
            });
          }
        }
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
  const { segments, lenses, circles, prisms, parabolas, beziers } = compileScenePrimitives(scene, width, height, bounds);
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
  let insideLens = null, insideCircle = null, lastSeg = null, lastParabola = null, lastBezier = null, lastBodyId = -1;
  let intensity = 1.0;
  let totalLen = 0;

  for (const l of lenses) {
    if (pointInLens(rx, ry, l)) { insideLens = l; currentMedium = l.ior + dispOff; break; }
  }
  if (!insideLens) {
    for (const c of circles) {
      if (pointInCircle(rx, ry, c)) { insideCircle = c; currentMedium = c.ior + dispOff; break; }
    }
  }
  if (!insideLens && !insideCircle) {
    const pid = findContainingPrism(rx, ry, prisms, beziers, segments);
    if (pid >= 0) { lastBodyId = pid; currentMedium = prisms[pid].ior + dispOff; }
  }

  const pts = [{ x: rx, y: ry }];
  const hits = [];

  const maxBounces = clamp(Math.round(scene.maxBounces ?? 64), 8, 128);
  for (let b = 0; b < maxBounces; b++) {
    let bestT = 1e30, bestType = null, bestObj = null, nx = 0, ny = 0, isEntry = true;
    for (const s of segments) {
      if (s.waveAmp > 0) {
        const hit = intersectRayWavySeg(rx, ry, rdx, rdy, s, s === lastSeg ? 0.02 : 1e-3, bestT);
        if (hit) {
          bestT = hit.t; bestType = 'seg'; bestObj = s;
          nx = hit.nx; ny = hit.ny;
          isEntry = rdx * nx + rdy * ny < 0;
        }
        continue;
      }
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
    for (const bz of beziers) {
      const hit = intersectRayBezier(rx, ry, rdx, rdy, bz, bz === lastBezier ? 0.05 : 1e-3, bestT);
      if (hit) {
        bestT = hit.t; bestType = 'seg'; bestObj = bz;
        nx = hit.nx; ny = hit.ny;
        isEntry = rdx * nx + rdy * ny < 0;
      }
    }
    for (const l of lenses) {
      if (l.waveAmp > 0) {
        const hit = intersectRayWavyLens(rx, ry, rdx, rdy, l, 0.02, bestT);
        if (hit) {
          bestT = hit.t; bestType = 'lens'; bestObj = l;
          nx = hit.nx; ny = hit.ny;
          isEntry = insideLens === l ? false : rdx * nx + rdy * ny < 0;
        }
        continue;
      }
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
      if (c.waveAmp > 0) {
        const hit = intersectRayWavyCircle(rx, ry, rdx, rdy, c, 0.02, bestT);
        if (hit) {
          bestT = hit.t; bestType = 'circle'; bestObj = c;
          nx = hit.nx; ny = hit.ny;
          isEntry = insideCircle === c ? false : rdx * nx + rdy * ny < 0;
        }
        continue;
      }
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
      const minT = pm === lastParabola ? 0.02 : 1e-3;
      if (pm.waveAmp > 0) {
        const hit = intersectRayWavyParabola(rx, ry, rdx, rdy, pm, minT, bestT);
        if (hit) {
          bestT = hit.t; bestType = 'parabola'; bestObj = pm;
          nx = hit.nx; ny = hit.ny;
          isEntry = rdx * nx + rdy * ny < 0;
        }
        continue;
      }
      const ox = rx - pm.cx, oy = ry - pm.cy;
      const u0 = ox * pm.tx + oy * pm.ty, v0 = ox * pm.nx + oy * pm.ny;
      const du = rdx * pm.tx + rdy * pm.ty, dv = rdx * pm.nx + rdy * pm.ny;
      const A = pm.k * du * du, B = 2 * pm.k * u0 * du + dv, C = pm.k * u0 * u0 + v0 - pm.sag;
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
        const isBez = bestType === 'seg' && 'p0x' in bestObj;
        lastSeg = bestType === 'seg' && !isBez ? bestObj : null;
        lastBezier = isBez ? bestObj : null;
        lastParabola = bestType === 'parabola' ? bestObj : null;
      } else {
        const cosT = Math.sqrt(1 - sin2T);
        outAngleDeg = (Math.acos(clamp(cosT, 0, 1)) * 180) / Math.PI;
        intensity *= (1 - fres);
        rdx = eta * rdx + (eta * cosI - cosT) * onx;
        rdy = eta * rdy + (eta * cosI - cosT) * ony;
        const mag = Math.hypot(rdx, rdy);
        if (mag > 0) { rdx /= mag; rdy /= mag; }
        if (bestType === 'lens') { insideLens = isEntry ? bestObj : null; currentMedium = isEntry ? n2 : bgN; lastSeg = null; lastBezier = null; lastParabola = null; }
        else if (bestType === 'circle') { insideCircle = isEntry ? bestObj : null; currentMedium = isEntry ? n2 : bgN; lastSeg = null; lastBezier = null; lastParabola = null; }
        else if (bestType === 'parabola') { lastSeg = null; lastBezier = null; lastParabola = bestObj; currentMedium = n2; }
        else { const isBez = 'p0x' in bestObj; lastSeg = isBez ? null : bestObj; lastBezier = isBez ? bestObj : null; lastParabola = null; if (bestObj.bodyType === 'prism') lastBodyId = lastBodyId === bestObj.bodyId ? -1 : bestObj.bodyId; currentMedium = n2; }
      }
    } else if (kind === 'reflect') {
      rdx -= 2 * dot * onx; rdy -= 2 * dot * ony;
      const avg = (bestObj.cr + bestObj.cg + bestObj.cb) / 3;
      intensity *= clamp(avg, 0, 1);
      const isBez = bestType === 'seg' && 'p0x' in bestObj;
      lastSeg = bestType === 'seg' && !isBez ? bestObj : null;
      lastBezier = isBez ? bestObj : null;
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

// Serialize scene to compact base64 JSON hash string (returns '' if oversized)
export function encodeSceneHash(scene) {
  try {
    const payload = { v: 10, s: scene };
    const json = JSON.stringify(payload);
    if (json.length > 13500) return '';
    const bytes = new TextEncoder().encode(json);
    if (bytes.length > 13500) return '';
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'pl:' + btoa(bin);
  } catch {
    return '';
  }
}

// Decode Photon Lab JSON hash OR legacy zenphoton v0-v6 binary hash
export function decodeSceneHash(hashStr) {
  if (!hashStr || typeof hashStr !== 'string') return null;
  const raw = hashStr.replace(/^#/, '');
  if (!raw || raw.length > 120000) return null;
  if (raw.startsWith('pl:')) {
    try {
      const bin = atob(raw.slice(3));
      if (bin.length > 90000) return null;
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const json = new TextDecoder().decode(bytes);
      const parsed = JSON.parse(json);
      if (parsed && parsed.v >= 10 && parsed.s && typeof parsed.s === 'object') return parsed.s;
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
  const numSegs = clamp(decode16(s, 10), 0, 2000);
  let o = 12;
  const segStride = ver >= 2 ? 12 : 11;
  const segments = [];
  for (let i = 0; i < numSegs; i++) {
    if (o + segStride > s.length) break;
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
    const numLenses = clamp(decode16(s, o), 0, 64);
    const lensStride = ver >= 3 ? 16 : 10;
    o += 2;
    for (let i = 0; i < numLenses; i++) {
      if (o + lensStride > s.length) break;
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
      }
      o += lensStride;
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
    exposure, bgIor: 1.0, bgDispersion: 0.0,
    colorSplitting: bandCount > 1,
    dispersionStrength: 0.65,
    spectrumBlend: accurateDispersion ? 0.5 : 0.0,
    fresnel: false, toneMap: 'aces', gamma: 2.2, bloom: 0.15, quality, maxRays: 0,
  };
}
