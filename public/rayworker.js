// Photon Lab — Modernized ES Module Web Worker Raytracer
// Features:
//  - Single lean Float32 RGB accumulation buffer (zero truncation in Xiaolin Wu AA)
//  - Camera-aware pannable & zoomable world space with Liang-Barsky screen clipping
//  - Continuous wavelength sampling (400-700nm, band-free spectra) + discrete band mode
//  - Analytic parabolic mirrors (zero faceting / zero reflection banding)
//  - Thick lens rim edge caps + Beer-Lambert volumetric thickness absorption
//  - Physically weighted diffraction grating orders (m = -2..2)
//  - Live Sensor Screen RGB spectrum binning (64 bins per sensor segment)
//  - Isotropic 2D 3x3 smoothing (discrete mode) + separable optical bloom
//  - Linear / Reinhard / ACES Filmic tone mapping + gamma

import {
  LAMBDA_RED,
  LAMBDA_VIOLET,
  SPECTRUM_NORM,
  wavelengthToRGB,
  dispersionOffset,
  compileScenePrimitives,
  pointInLens,
  pointInCircle,
  findContainingPrism,
  intersectRayBezier,
  intersectRayWavySeg,
  intersectRayWavyParabola,
  intersectRayWavyCircle,
  intersectRayWavyLens,
  schlickFresnel,
  clamp,
} from './optics.js';

const SENSOR_BINS = 64;

let accumulator = null; // Float32Array[width * height * 3]
let sensorAccum = new Map(); // segId -> Float32Array[SENSOR_BINS * 3]
let accumWidth = 0;
let accumHeight = 0;
let raysTraced = 0;
let currentCookie = 0;
let currentZoom = 1;
let scratchWork = null;
let scratchBloom = null;

// Fast Liang-Barsky clip to viewport [0, w-1] x [0, h-1] before Wu pixel stepping
function wuLineRGB(buf, width, height, x0, y0, x1, y1, rr, rg, rb, extDR = 0, extDG = 0, extDB = 0) {
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
  if (!Number.isFinite(rr) || !Number.isFinite(rg) || !Number.isFinite(rb)) return;
  rr = rr > 0 ? Math.min(rr, 1e6) : 0;
  rg = rg > 0 ? Math.min(rg, 1e6) : 0;
  rb = rb > 0 ? Math.min(rb, 1e6) : 0;
  extDR = Number.isFinite(extDR) && extDR > 0 ? Math.min(extDR, 40) : 0;
  extDG = Number.isFinite(extDG) && extDG > 0 ? Math.min(extDG, 40) : 0;
  extDB = Number.isFinite(extDB) && extDB > 0 ? Math.min(extDB, 40) : 0;
  if (rr === 0 && rg === 0 && rb === 0) return;
  const maxW = width - 1;
  const maxH = height - 1;
  const ddx = x1 - x0;
  const ddy = y1 - y0;
  let t0 = 0, t1 = 1;
  const p = [-ddx, ddx, -ddy, ddy];
  const q = [x0, maxW - x0, y0, maxH - y0];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > t1) return;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return;
        if (t < t1) t1 = t;
      }
    }
  }
  if (t0 > 0 || t1 < 1) {
    const cx0 = x0 + t0 * ddx;
    const cy0 = y0 + t0 * ddy;
    const cx1 = x0 + t1 * ddx;
    const cy1 = y0 + t1 * ddy;
    x0 = cx0; y0 = cy0; x1 = cx1; y1 = cy1;
  }

  const adx = Math.abs(x1 - x0);
  const ady = Math.abs(y1 - y0);
  if (adx < 1e-4 && ady < 1e-4) return;

  let hX = 1, hY = width;
  let maxX = width - 2, maxY = height - 2;
  if (ady > adx) {
    let t = x0; x0 = y0; y0 = t;
    t = x1; x1 = y1; y1 = t;
    hX = width; hY = 1;
    maxX = height - 2; maxY = width - 2;
  }
  if (x0 > x1) {
    let t = x0; x0 = x1; x1 = t;
    t = y0; y0 = y1; y1 = t;
    const tt = t0; t0 = t1; t1 = tt;
  }

  const dx = x1 - x0;
  if (dx < 1e-5) return;
  const dy = y1 - y0;
  const gradient = dy / dx;
  const invLen = Math.hypot(dx, dy) / dx;
  let brR = rr * invLen;
  let brG = rg * invLen;
  let brB = rb * invLen;

  const size = width * height;
  const xStart = Math.max(0, Math.round(x0));
  const xEnd = Math.min(maxX + 1, Math.round(x1));
  let y = y0 + gradient * (xStart - x0);

  const hasExt = extDR > 0 || extDG > 0 || extDB > 0;
  let useStepExp = false;
  let dt = 0;
  let stepR = 1, stepG = 1, stepB = 1;
  const origR = brR, origG = brG, origB = brB;
  if (hasExt) {
    dt = (t1 - t0) / dx;
    const maxStepExp = Math.max(extDR, extDG, extDB) * Math.abs(dt);
    // Avoid exp(+large) overflow to Infinity on clipped 1-2px reversed segments
    if (dx >= 0.5 && maxStepExp <= 10) {
      useStepExp = true;
      const ts = clamp(t0 + (xStart - x0) * dt, 0, 1);
      if (extDR > 0) { brR *= exp(-extDR * ts); stepR = exp(-extDR * dt); }
      if (extDG > 0) { brG *= exp(-extDG * ts); stepG = exp(-extDG * dt); }
      if (extDB > 0) { brB *= exp(-extDB * ts); stepB = exp(-extDB * dt); }
    }
  }

  for (let ix = xStart; ix <= xEnd; ix++) {
    let curR = brR, curG = brG, curB = brB;
    if (hasExt && !useStepExp) {
      const ts = clamp(t0 + (ix - x0) * dt, 0, 1);
      curR = extDR > 0 ? origR * exp(-extDR * ts) : origR;
      curG = extDG > 0 ? origG * exp(-extDG * ts) : origG;
      curB = extDB > 0 ? origB * exp(-extDB * ts) : origB;
    }
    const iy = Math.floor(y);
    if (iy >= 0 && iy <= maxY) {
      const f = y - iy;
      const w0 = 1 - f;
      const p0 = ix * hX + iy * hY;
      const p1 = p0 + hY;
      if (!Number.isFinite(curR)) curR = 0; else if (curR > 1e6) curR = 1e6;
      if (!Number.isFinite(curG)) curG = 0; else if (curG > 1e6) curG = 1e6;
      if (!Number.isFinite(curB)) curB = 0; else if (curB > 1e6) curB = 1e6;
      if (p0 >= 0 && p0 < size) {
        const o0 = p0 * 3;
        buf[o0] += curR * w0;
        buf[o0 + 1] += curG * w0;
        buf[o0 + 2] += curB * w0;
      }
      if (p1 >= 0 && p1 < size) {
        const o1 = p1 * 3;
        buf[o1] += curR * f;
        buf[o1 + 1] += curG * f;
        buf[o1 + 2] += curB * f;
      }
    }
    if (useStepExp) {
      brR *= stepR;
      brG *= stepG;
      brB *= stepB;
    }
    y += gradient;
  }
}

// Weighted diffraction order m in {-2, -1, 0, +1, +2}: realistic energy rolloff
function sampleGratingOrder(r) {
  if (r < 0.06) return -2;
  if (r < 0.30) return -1;
  if (r < 0.70) return 0;
  if (r < 0.94) return 1;
  return 2;
}

function traceScene(msg) {
  const { width, height, scene, numRays, view, bounds } = msg;
  const vx = view ? view.x : 0;
  const vy = view ? view.y : 0;
  const vz = view ? view.zoom : 1;
  const vRot = view && view.rot ? view.rot : 0;
  const vCos = Math.cos(vRot);
  const vSin = Math.sin(vRot);
  const hw = width * 0.5;
  const hh = height * 0.5;
  const wcx = vx + hw / vz;
  const wcy = vy + hh / vz;
  const sensorOnly = !!msg.sensorOnly;
  const safePixels = width * height;
  if (!Number.isFinite(safePixels) || safePixels <= 0 || safePixels > 16_777_216) return;
  const rgbBuf = sensorOnly ? null : new Float32Array(safePixels * 3);
  const lights = scene.lights && scene.lights.length ? scene.lights : [];

  const sensorOut = new Map();
  for (const s of scene.segments || []) {
    if (s.sensor) sensorOut.set(s.id, new Float32Array(SENSOR_BINS * 3));
  }

  if (!lights.length || numRays <= 0) {
    return { rgbBuf, sensorOut, width, height, zoom: vz };
  }

  const { segments, lenses, circles, parabolas, prisms, beziers } = compileScenePrimitives(scene, width, height, bounds);
  const colorSplitting = scene.colorSplitting !== undefined ? !!scene.colorSplitting : (scene.bandCount ?? 1) > 1;
  const dispersionStrength = colorSplitting ? (scene.dispersionStrength ?? 0.65) : 0;
  const bgIor = clamp(scene.bgIor ?? 1.0, 1.0, 2.5);
  const bgDispersion = colorSplitting ? clamp(scene.bgDispersion ?? 0.0, 0.0, 2.0) : 0;
  const useFresnel = !!scene.fresnel;
  const normR = SPECTRUM_NORM[0] || 0.33;
  const normG = SPECTRUM_NORM[1] || 0.33;
  const normB = SPECTRUM_NORM[2] || 0.33;

  // Beer-Lambert volumetric extinction coefficients for tinted volumetric glass bodies
  const INV_BEER_DIST = 1 / 72;
  for (const l of lenses) {
    l.extR = l.cr < 0.999 ? -Math.log(Math.max(0.02, l.cr)) * INV_BEER_DIST : 0;
    l.extG = l.cg < 0.999 ? -Math.log(Math.max(0.02, l.cg)) * INV_BEER_DIST : 0;
    l.extB = l.cb < 0.999 ? -Math.log(Math.max(0.02, l.cb)) * INV_BEER_DIST : 0;
    l.hasExt = l.extR > 0 || l.extG > 0 || l.extB > 0;
  }
  for (const c of circles) {
    c.extR = c.cr < 0.999 ? -Math.log(Math.max(0.02, c.cr)) * INV_BEER_DIST : 0;
    c.extG = c.cg < 0.999 ? -Math.log(Math.max(0.02, c.cg)) * INV_BEER_DIST : 0;
    c.extB = c.cb < 0.999 ? -Math.log(Math.max(0.02, c.cb)) * INV_BEER_DIST : 0;
    c.hasExt = c.extR > 0 || c.extG > 0 || c.extB > 0;
  }
  const prismExt = prisms.map((p) => {
    const cr = p.cr ?? p.color?.[0] ?? 1;
    const cg = p.cg ?? p.color?.[1] ?? 1;
    const cb = p.cb ?? p.color?.[2] ?? 1;
    const er = cr < 0.999 ? -Math.log(Math.max(0.02, cr)) * INV_BEER_DIST : 0;
    const eg = cg < 0.999 ? -Math.log(Math.max(0.02, cg)) * INV_BEER_DIST : 0;
    const eb = cb < 0.999 ? -Math.log(Math.max(0.02, cb)) * INV_BEER_DIST : 0;
    return er > 0 || eg > 0 || eb > 0 ? [er, eg, eb] : null;
  });

  let totalWeight = 0;
  for (const l of lights) totalWeight += Math.max(0.05, l.intensity ?? 1);

  const segLen = segments.length;
  const lensLen = lenses.length;
  const circLen = circles.length;
  const paraLen = parabolas.length;
  const bezLen = beziers.length;
  const rand = Math.random;
  const sqrt = Math.sqrt;
  const sin = Math.sin;
  const cos = Math.cos;
  const exp = Math.exp;

  for (let li = 0; li < lights.length; li++) {
    const light = lights[li];
    const lWeight = Math.max(0.05, light.intensity ?? 1);
    const lRays = Math.max(1, Math.round((numRays * lWeight) / totalWeight));
    const lCol = light.color || [1, 1, 1];
    // Rays are already importance-sampled by lWeight/totalWeight, so scale energy by totalWeight (matches GPU)
    const lr = clamp(lCol[0], 0, 1) * totalWeight;
    const lg = clamp(lCol[1], 0, 1) * totalWeight;
    const lb = clamp(lCol[2], 0, 1) * totalWeight;
    if (lr <= 0 && lg <= 0 && lb <= 0) continue;

    const angRad = ((light.angle ?? 0) * Math.PI) / 180;
    const dirX0 = cos(angRad);
    const dirY0 = sin(angRad);
    const perpX = -dirY0;
    const perpY = dirX0;
    const spreadRad = ((light.spread ?? 40) * Math.PI) / 180;
    const beamW = light.width ?? 100;
    const lType = light.type || 'point';
    const phiOffset = rand();

    for (let ri = 0; ri < lRays; ri++) {
      let emitX = light.x;
      let emitY = light.y;
      let emitDX = dirX0;
      let emitDY = dirY0;

      if (lType === 'beam') {
        const off = (rand() - 0.5) * beamW;
        emitX += perpX * off;
        emitY += perpY * off;
      } else if (lType === 'spot') {
        const a = angRad + (rand() - 0.5) * spreadRad;
        emitDX = cos(a);
        emitDY = sin(a);
      } else {
        const a = rand() * 6.283185307179586;
        emitDX = sin(a);
        emitDY = cos(a);
      }

      let initLens = null;
      let initCircle = null;
      for (let k = 0; k < lensLen; k++) {
        if (pointInLens(emitX, emitY, lenses[k])) {
          initLens = lenses[k];
          break;
        }
      }
      if (!initLens) {
        for (let k = 0; k < circLen; k++) {
          const c = circles[k];
          if (pointInCircle(emitX, emitY, c)) {
            initCircle = c;
            break;
          }
        }
      }

      let initPrismId = -1;
      if (!initLens && !initCircle) {
        initPrismId = findContainingPrism(emitX, emitY, prisms, beziers, segments);
      }

      let lambda = 550;
      let bOffset = 0;
      let rayR = lr;
      let rayG = lg;
      let rayB = lb;
      if (colorSplitting) {
        const u = (phiOffset + ri * 0.6180339887498949) % 1;
        lambda = LAMBDA_VIOLET + u * (LAMBDA_RED - LAMBDA_VIOLET);
        bOffset = dispersionOffset(lambda, dispersionStrength);
        const sc = wavelengthToRGB(lambda);
        rayR = lr * (sc[0] / normR);
        rayG = lg * (sc[1] / normG);
        rayB = lb * (sc[2] / normB);
      }
      if (rayR + rayG + rayB < 1e-4) continue;

      const bgN = bgIor + (colorSplitting ? dispersionOffset(lambda, bgDispersion) : 0);
        let rx = emitX;
        let ry = emitY;
        let rdx = emitDX;
        let rdy = emitDY;
        let lastSeg = null;
        let lastParabola = null;
        let lastBezier = null;
        let insideLens = initLens;
        let insideCircle = initCircle;
        let insidePrismId = initPrismId;
        let currentMedium = initLens
          ? initLens.ior + bOffset
          : initCircle
          ? initCircle.ior + bOffset
          : initPrismId >= 0
          ? prisms[initPrismId].ior + bOffset
          : bgN;

        let bounces = clamp(Math.round(scene.maxBounces ?? 64), 8, 128);
        while (bounces-- > 0) {
          let bestDist = 1e30;
          let bestType = 0; // 1 = seg, 2 = lens, 3 = circle, 4 = parabola, 5 = bezier
          let bestObj = null;
          let bestNX = 0;
          let bestNY = 0;
          let bestU = 0;

          // Segments (straight or exact equation-driven sine-wave)
          for (let si = 0; si < segLen; si++) {
            const s = segments[si];
            if (s.waveAmp > 0) {
              const hit = intersectRayWavySeg(rx, ry, rdx, rdy, s, s === lastSeg ? 0.02 : 1e-4, bestDist);
              if (hit) {
                bestDist = hit.t;
                bestType = 1;
                bestObj = s;
                bestNX = hit.nx;
                bestNY = hit.ny;
                bestU = 0;
              }
              continue;
            }
            if (s === lastSeg) continue;
            const sdx = s.sdx;
            const sdy = s.sdy;
            const det = sdx * rdy - sdy * rdx;
            if (det > -1e-12 && det < 1e-12) continue;
            const cox = s.x0 - rx;
            const coy = s.y0 - ry;
            const t = (sdx * coy - sdy * cox) / det;
            if (t <= 1e-4 || t >= bestDist) continue;
            const u = (rdx * coy - cox * rdy) / det;
            if (u < 0 || u > 1) continue;
            bestDist = t;
            bestType = 1;
            bestObj = s;
            if (s.smoothN) {
              const ix = s.nx0 + (s.nx1 - s.nx0) * u;
              const iy = s.ny0 + (s.ny1 - s.ny0) * u;
              const invL = 1 / (sqrt(ix * ix + iy * iy) || 1);
              bestNX = ix * invL;
              bestNY = iy * invL;
            } else {
              bestNX = s.xn;
              bestNY = s.yn;
            }
            bestU = u;
          }

          // Exact cubic & rippled Bezier curves
          for (let bi = 0; bi < bezLen; bi++) {
            const bz = beziers[bi];
            const hit = intersectRayBezier(rx, ry, rdx, rdy, bz, bz === lastBezier ? 0.05 : 1e-3, bestDist);
            if (hit) {
              bestDist = hit.t;
              bestType = 5;
              bestObj = bz;
              bestNX = hit.nx;
              bestNY = hit.ny;
              bestU = hit.u;
            }
          }

          // Lenses + thick concave rim caps (exact analytic or sine-wave equation)
          for (let lk = 0; lk < lensLen; lk++) {
            const l = lenses[lk];
            if (l.waveAmp > 0) {
              const hit = intersectRayWavyLens(rx, ry, rdx, rdy, l, 0.02, bestDist);
              if (hit) {
                bestDist = hit.t;
                bestType = 2;
                bestObj = l;
                bestNX = hit.nx;
                bestNY = hit.ny;
              }
              continue;
            }
            const ox = (rx - l.cx) * l.cos + (ry - l.cy) * l.sin;
            const oy = -(rx - l.cx) * l.sin + (ry - l.cy) * l.cos;
            const dx = rdx * l.cos + rdy * l.sin;
            const dy = -rdx * l.sin + rdy * l.cos;
            const a = l.a;
            const R2 = l.R2 !== undefined ? l.R2 : l.R * l.R;
            const invR = l.invR !== undefined ? l.invR : (l.R > 0 ? 1 / l.R : 0);

            for (let sf = 0; sf < 2; sf++) {
              const isFront = sf === 0;
              const isFlatFace = isFront ? l.frontFlat : l.backFlat;
              if (isFlatFace) {
                if (dx > -1e-12 && dx < 1e-12) continue;
                const surfX = isFront ? l.frontX : l.backX;
                const t = (surfX - ox) / dx;
                if (t <= 1e-5 || t >= bestDist) continue;
                const py = oy + t * dy;
                if (py > a || py < -a) continue;
                const lnx = isFront ? -1 : 1;
                const wnx = lnx * l.cos;
                const wny = lnx * l.sin;
                bestDist = t;
                bestType = 2;
                bestObj = l;
                bestNX = wnx;
                bestNY = wny;
                continue;
              }
              const scx = isFront ? l.frontCx : l.backCx;
              const ocx = ox - scx;
              const bv = ocx * dx + oy * dy;
              const cv = ocx * ocx + oy * oy - R2;
              const disc = bv * bv - cv;
              if (disc < 0) continue;
              const sd = sqrt(disc);
              for (let rIdx = 0; rIdx < 2; rIdx++) {
                const t = rIdx === 0 ? -bv - sd : -bv + sd;
                if (t <= 1e-5 || t >= bestDist) continue;
                const px = ox + t * dx;
                const py = oy + t * dy;
                if (py > a || py < -a) continue;
                if (isFront) {
                  if (l.convex ? px > l.rimX : px < -(l.frontRimX ?? l.rimX)) continue;
                } else {
                  if (l.convex ? px < l.rimX : px > l.rimX) continue;
                }
                let lnx = (px - scx) * invR;
                let lny = py * invR;
                if (!l.convex) { lnx = -lnx; lny = -lny; }
                const wnx = lnx * l.cos - lny * l.sin;
                const wny = lnx * l.sin + lny * l.cos;
                bestDist = t;
                bestType = 2;
                bestObj = l;
                bestNX = wnx;
                bestNY = wny;
              }
            }
            if (!l.convex && !l.flat && (dy > 1e-12 || dy < -1e-12)) {
              const capMinX = -(l.frontRimX ?? l.rimX);
              const capMaxX = l.isPlano ? l.backX : l.rimX;
              for (let sgn = -1; sgn <= 1; sgn += 2) {
                const t = (sgn * a - oy) / dy;
                if (t <= 1e-5 || t >= bestDist) continue;
                const px = ox + t * dx;
                if (px < capMinX || px > capMaxX) continue;
                const wnx = -sgn * l.sin;
                const wny = sgn * l.cos;
                bestDist = t;
                bestType = 2;
                bestObj = l;
                bestNX = wnx;
                bestNY = wny;
              }
            }
          }

          // Circles (exact analytic or polar sine-wave equation)
          for (let ck = 0; ck < circLen; ck++) {
            const c = circles[ck];
            if (c.waveAmp > 0) {
              const hit = intersectRayWavyCircle(rx, ry, rdx, rdy, c, 0.02, bestDist);
              if (hit) {
                bestDist = hit.t;
                bestType = 3;
                bestObj = c;
                bestNX = hit.nx;
                bestNY = hit.ny;
              }
              continue;
            }
            const ocx = rx - c.cx;
            const ocy = ry - c.cy;
            const bv = ocx * rdx + ocy * rdy;
            const cv = ocx * ocx + ocy * ocy - c.r2sq;
            const disc = bv * bv - cv;
            if (disc < 0) continue;
            const sd = sqrt(disc);
            const invCR = c.invR !== undefined ? c.invR : (c.r > 0 ? 1 / c.r : 0);
            for (let rIdx = 0; rIdx < 2; rIdx++) {
              const t = rIdx === 0 ? -bv - sd : -bv + sd;
              if (t <= 1e-5 || t >= bestDist) continue;
              const hx = rx + t * rdx;
              const hy = ry + t * rdy;
              bestDist = t;
              bestType = 3;
              bestObj = c;
              bestNX = (hx - c.cx) * invCR;
              bestNY = (hy - c.cy) * invCR;
            }
          }

          // Analytic parabolic mirrors (exact quadratic or sine-wave equation)
          for (let pk = 0; pk < paraLen; pk++) {
            const pm = parabolas[pk];
            const minT = pm === lastParabola ? 0.02 : 1e-4;
            if (pm.waveAmp > 0) {
              const hit = intersectRayWavyParabola(rx, ry, rdx, rdy, pm, minT, bestDist);
              if (hit) {
                bestDist = hit.t;
                bestType = 4;
                bestObj = pm;
                bestNX = hit.nx;
                bestNY = hit.ny;
              }
              continue;
            }
            const ox = rx - pm.cx;
            const oy = ry - pm.cy;
            const u0 = ox * pm.tx + oy * pm.ty;
            const v0 = ox * pm.nx + oy * pm.ny;
            const du = rdx * pm.tx + rdy * pm.ty;
            const dv = rdx * pm.nx + rdy * pm.ny;
            const k = pm.k;
            const A = k * du * du;
            const B = 2 * k * u0 * du + dv;
            const C = k * u0 * u0 + v0 - pm.sag;
            if (A > -1e-12 && A < 1e-12) {
              if (B > -1e-12 && B < 1e-12) continue;
              const t = -C / B;
              if (t > minT && t < bestDist) {
                const hu = u0 + t * du;
                if (hu >= -pm.a && hu <= pm.a) {
                  const lnu = 2 * k * hu;
                  const invN = 1 / sqrt(lnu * lnu + 1);
                  bestDist = t;
                  bestType = 4;
                  bestObj = pm;
                  bestNX = (lnu * pm.tx + pm.nx) * invN;
                  bestNY = (lnu * pm.ty + pm.ny) * invN;
                }
              }
            } else {
              const disc = B * B - 4 * A * C;
              if (disc < 0) continue;
              const sd = sqrt(disc);
              const q = -0.5 * (B + (B >= 0 ? sd : -sd));
              for (let rIdx = 0; rIdx < 2; rIdx++) {
                const t = rIdx === 0 ? q / A : q !== 0 ? C / q : -1;
                if (t > minT && t < bestDist) {
                  const hu = u0 + t * du;
                  if (hu >= -pm.a && hu <= pm.a) {
                    const lnu = 2 * k * hu;
                    const invN = 1 / sqrt(lnu * lnu + 1);
                    bestDist = t;
                    bestType = 4;
                    bestObj = pm;
                    bestNX = (lnu * pm.tx + pm.nx) * invN;
                    bestNY = (lnu * pm.ty + pm.ny) * invN;
                  }
                }
              }
            }
          }

          if (bestType === 0) break;

          const hx = rx + bestDist * rdx;
          const hy = ry + bestDist * rdy;

          // Beer-Lambert volumetric thickness absorption inside tinted glass bodies
          let extDR = 0, extDG = 0, extDB = 0;
          if (insideLens) {
            if (insideLens.hasExt) {
              extDR = insideLens.extR * bestDist;
              extDG = insideLens.extG * bestDist;
              extDB = insideLens.extB * bestDist;
            }
          } else if (insideCircle) {
            if (insideCircle.hasExt) {
              extDR = insideCircle.extR * bestDist;
              extDG = insideCircle.extG * bestDist;
              extDB = insideCircle.extB * bestDist;
            }
          } else if (insidePrismId >= 0) {
            const ex = prismExt[insidePrismId];
            if (ex) {
              extDR = ex[0] * bestDist;
              extDG = ex[1] * bestDist;
              extDB = ex[2] * bestDist;
            }
          }

          if (!sensorOnly) {
            let sx0, sy0, sx1, sy1;
            if (vRot === 0) {
              sx0 = (rx - vx) * vz;
              sy0 = (ry - vy) * vz;
              sx1 = (hx - vx) * vz;
              sy1 = (hy - vy) * vz;
            } else {
              const d0x = (rx - wcx) * vz;
              const d0y = (ry - wcy) * vz;
              sx0 = hw + d0x * vCos - d0y * vSin;
              sy0 = hh + d0x * vSin + d0y * vCos;
              const d1x = (hx - wcx) * vz;
              const d1y = (hy - wcy) * vz;
              sx1 = hw + d1x * vCos - d1y * vSin;
              sy1 = hh + d1x * vSin + d1y * vCos;
            }
            wuLineRGB(rgbBuf, width, height, sx0, sy0, sx1, sy1, rayR, rayG, rayB, extDR, extDG, extDB);
          }

          if (extDR > 0) rayR *= exp(-extDR);
          if (extDG > 0) rayG *= exp(-extDG);
          if (extDB > 0) rayB *= exp(-extDB);

          if (bestType === 2 || bestType === 3) {
            const obj = bestObj;
            const isLens = bestType === 2;
            let nx = bestNX, ny = bestNY;
            let dot = rdx * nx + rdy * ny;
            if (dot > 0) { nx = -nx; ny = -ny; dot = -dot; }
            const cosI = clamp(-dot, 0, 1);

            const rRoll = rand();
            if (rRoll < obj.d1) {
              // Diffuse Lambertian reflection along the hemisphere facing the incoming ray
              const a = Math.acos(clamp(1 - 2 * rand(), -1, 1)) - Math.PI * 0.5;
              const s = sin(a), c = cos(a);
              rdx = nx * c - ny * s;
              rdy = nx * s + ny * c;
              rayR *= obj.cr; rayG *= obj.cg; rayB *= obj.cb;
            } else if (rRoll < obj.r2) {
              rdx -= 2 * dot * nx;
              rdy -= 2 * dot * ny;
              rayR *= obj.cr; rayG *= obj.cg; rayB *= obj.cb;
            } else if (rRoll < obj.t3) {
              const isExit = isLens ? insideLens === obj : insideCircle === obj;
              const n1 = isExit ? obj.ior + bOffset : currentMedium;
              const n2 = isExit ? bgN : obj.ior + bOffset;
              const reflProb = useFresnel ? schlickFresnel(cosI, n1, n2) : 0;
              if (useFresnel && rand() < reflProb) {
                rdx -= 2 * dot * nx;
                rdy -= 2 * dot * ny;
              } else {
                const eta = n1 / n2;
                const sin2T = eta * eta * (1 - cosI * cosI);
                if (sin2T > 1) {
                  rdx -= 2 * dot * nx;
                  rdy -= 2 * dot * ny;
                } else {
                  const cosT = sqrt(1 - sin2T);
                  rdx = eta * rdx + (eta * cosI - cosT) * nx;
                  rdy = eta * rdy + (eta * cosI - cosT) * ny;
                  const mag = sqrt(rdx * rdx + rdy * rdy);
                  if (mag > 0) { rdx /= mag; rdy /= mag; }
                  if (isExit) {
                    if (isLens) insideLens = null; else insideCircle = null;
                    currentMedium = bgN;
                  } else {
                    if (isLens) insideLens = obj; else insideCircle = obj;
                    currentMedium = n2;
                  }
                }
              }
            } else {
              break;
            }
            rx = hx; ry = hy;
            lastSeg = null;
            lastParabola = null;
            lastBezier = null;
          } else if (bestType === 4) {
            const pm = bestObj;
            rx = hx; ry = hy;
            lastSeg = null;
            lastParabola = pm;
            lastBezier = null;
            const rRoll = rand();
            if (rRoll < pm.d1) {
              let nx = bestNX, ny = bestNY;
              if (rdx * nx + rdy * ny > 0) { nx = -nx; ny = -ny; }
              const a = Math.acos(clamp(1 - 2 * rand(), -1, 1)) - Math.PI * 0.5;
              const s = sin(a), c = cos(a);
              rdx = nx * c - ny * s;
              rdy = nx * s + ny * c;
              rayR *= pm.cr; rayG *= pm.cg; rayB *= pm.cb;
            } else if (rRoll < pm.r2) {
              const d2 = 2 * (bestNX * rdx + bestNY * rdy);
              rdx -= d2 * bestNX;
              rdy -= d2 * bestNY;
              rayR *= pm.cr; rayG *= pm.cg; rayB *= pm.cb;
            } else if (rRoll < pm.t3) {
              let nx = bestNX, ny = bestNY;
              let dot = rdx * nx + rdy * ny;
              if (dot > 0) { nx = -nx; ny = -ny; dot = -dot; }
              const cosI = clamp(-dot, 0, 1);
              const n1 = currentMedium;
              let n2 = pm.ior + bOffset;
              if (Math.abs(n2 - currentMedium) < 1e-4) n2 = bgN;
              const reflProb = useFresnel ? schlickFresnel(cosI, n1, n2) : 0;
              if (useFresnel && rand() < reflProb) {
                rdx -= 2 * dot * nx;
                rdy -= 2 * dot * ny;
              } else {
                const eta = n1 / n2;
                const sin2T = eta * eta * (1 - cosI * cosI);
                if (sin2T > 1) {
                  rdx -= 2 * dot * nx;
                  rdy -= 2 * dot * ny;
                } else {
                  const cosT = sqrt(1 - sin2T);
                  rdx = eta * rdx + (eta * cosI - cosT) * nx;
                  rdy = eta * rdy + (eta * cosI - cosT) * ny;
                  const mag = sqrt(rdx * rdx + rdy * rdy);
                  if (mag > 0) { rdx /= mag; rdy /= mag; }
                  currentMedium = n2;
                  rayR *= pm.cr; rayG *= pm.cg; rayB *= pm.cb;
                }
              }
            } else {
              break;
            }
          } else {
            const s = bestObj;
            if (bestType === 1 && s.isBoundary) break;

            if (bestType === 1 && s.sensor) {
              const sBuf = sensorOut.get(s.srcId);
              if (sBuf) {
                const biIdx = Math.min(SENSOR_BINS - 1, Math.max(0, Math.floor(bestU * SENSOR_BINS))) * 3;
                sBuf[biIdx] += rayR;
                sBuf[biIdx + 1] += rayG;
                sBuf[biIdx + 2] += rayB;
              }
            }

            rx = hx; ry = hy;
            lastSeg = bestType === 1 ? s : null;
            lastBezier = bestType === 5 ? s : null;
            lastParabola = null;

            if (bestType === 1 && s.grating) {
              let nx = bestNX, ny = bestNY;
              let dot = rdx * nx + rdy * ny;
              if (dot > 0) { nx = -nx; ny = -ny; dot = -dot; }
              const tx = -ny, ty = nx;
              const sinI = rdx * tx + rdy * ty;
              const m = sampleGratingOrder(rand());
              const dNm = 1e6 / Math.max(50, s.gratingLines || 600);
              const sinO = sinI + (m * lambda) / dNm;
              if (Math.abs(sinO) <= 0.99) {
                const cosO = sqrt(1 - sinO * sinO);
                const sign = s.t3 > s.r2 ? -1 : 1;
                rdx = sinO * tx + sign * cosO * nx;
                rdy = sinO * ty + sign * cosO * ny;
                rayR *= s.cr; rayG *= s.cg; rayB *= s.cb;
              } else {
                break;
              }
              continue;
            }

            const rRoll = rand();
            if (rRoll < s.d1) {
              let nx = bestNX, ny = bestNY;
              if (rdx * nx + rdy * ny > 0) { nx = -nx; ny = -ny; }
              const a = Math.acos(clamp(1 - 2 * rand(), -1, 1)) - Math.PI * 0.5;
              const sn = sin(a), cs = cos(a);
              rdx = nx * cs - ny * sn;
              rdy = nx * sn + ny * cs;
              rayR *= s.cr; rayG *= s.cg; rayB *= s.cb;
            } else if (rRoll < s.r2) {
              const nx = bestNX, ny = bestNY;
              const d2 = 2 * (nx * rdx + ny * rdy);
              rdx -= d2 * nx;
              rdy -= d2 * ny;
              rayR *= s.cr; rayG *= s.cg; rayB *= s.cb;
            } else if (rRoll < s.t3) {
              let nx = bestNX, ny = bestNY;
              let dot = rdx * nx + rdy * ny;
              if (dot > 0) { nx = -nx; ny = -ny; dot = -dot; }
              const cosI = clamp(-dot, 0, 1);
              let n1 = currentMedium;
              let n2;
              if (s.bodyType === 'prism') {
                if (insidePrismId === s.bodyId) {
                  n1 = s.ior + bOffset;
                  n2 = bgN;
                } else {
                  n1 = bgN;
                  n2 = s.ior + bOffset;
                }
              } else {
                n2 = s.ior + bOffset;
                if (Math.abs(n2 - currentMedium) < 1e-4) n2 = bgN;
              }

              const reflProb = useFresnel ? schlickFresnel(cosI, n1, n2) : 0;
              if (useFresnel && rand() < reflProb) {
                rdx -= 2 * dot * nx;
                rdy -= 2 * dot * ny;
              } else {
                const eta = n1 / n2;
                const sin2T = eta * eta * (1 - cosI * cosI);
                if (sin2T > 1) {
                  rdx -= 2 * dot * nx;
                  rdy -= 2 * dot * ny;
                } else {
                  const cosT = sqrt(1 - sin2T);
                  rdx = eta * rdx + (eta * cosI - cosT) * nx;
                  rdy = eta * rdy + (eta * cosI - cosT) * ny;
                  const mag = sqrt(rdx * rdx + rdy * rdy);
                  if (mag > 0) { rdx /= mag; rdy /= mag; }
                  if (s.bodyType === 'prism') {
                    insidePrismId = insidePrismId === s.bodyId ? -1 : s.bodyId;
                  } else {
                    rayR *= s.cr; rayG *= s.cg; rayB *= s.cb;
                  }
                  currentMedium = n2;
                }
              }
            } else {
              break;
            }
          }

          if (rayR + rayG + rayB < 1e-4) break;
        }
    }
  }

  return { rgbBuf, sensorOut, width, height, zoom: vz };
}

function toneMapChannel(x, mode) {
  if (x <= 0) return 0;
  if (mode === 'aces') {
    const num = x * (2.51 * x + 0.03);
    const den = x * (2.43 * x + 0.59) + 0.14;
    return clamp(num / den, 0, 1);
  }
  if (mode === 'reinhard') {
    return x / (1 + x);
  }
  return clamp(x, 0, 1);
}

function smoothIsotropic3x3(src, dst, width, height) {
  const w3 = width * 3;
  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : y;
    const yp = y < height - 1 ? y + 1 : y;
    const row = y * w3;
    const rowM = ym * w3;
    const rowP = yp * w3;
    for (let x = 0; x < width; x++) {
      const i = row + x * 3;
      const l = x * 3 - (x > 0 ? 3 : 0);
      const r = x * 3 + (x < width - 1 ? 3 : 0);
      for (let c = 0; c < 3; c++) {
        dst[i + c] =
          (src[row + x * 3 + c] * 4 +
            src[row + l + c] * 2 +
            src[row + r + c] * 2 +
            src[rowM + x * 3 + c] * 2 +
            src[rowP + x * 3 + c] * 2 +
            src[rowM + l + c] +
            src[rowM + r + c] +
            src[rowP + l + c] +
            src[rowP + r + c]) *
          (1 / 16);
      }
    }
  }
}

function applyBloom(rgb, width, height, strength) {
  const size = width * height * 3;
  if (!scratchBloom || scratchBloom.length !== size) {
    scratchBloom = new Float32Array(size);
  }
  const tmp = scratchBloom;
  const radius = 3;
  const w3 = width * 3;
  for (let y = 0; y < height; y++) {
    const row = y * w3;
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, wSum = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k;
        if (xx < 0 || xx >= width) continue;
        const w = radius + 1 - Math.abs(k);
        const idx = row + xx * 3;
        const pr = rgb[idx], pg = rgb[idx + 1], pb = rgb[idx + 2];
        const lum = Math.max(pr, pg, pb);
        if (lum > 0.35) {
          const boost = Math.min(4, lum - 0.35) / lum;
          r += pr * boost * w;
          g += pg * boost * w;
          b += pb * boost * w;
        }
        wSum += w;
      }
      const o = row + x * 3;
      tmp[o] = r / wSum;
      tmp[o + 1] = g / wSum;
      tmp[o + 2] = b / wSum;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, wSum = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k;
        if (yy < 0 || yy >= height) continue;
        const w = radius + 1 - Math.abs(k);
        const idx = (yy * width + x) * 3;
        r += tmp[idx] * w;
        g += tmp[idx + 1] * w;
        b += tmp[idx + 2] * w;
        wSum += w;
      }
      const o = (y * width + x) * 3;
      rgb[o] += (r / wSum) * strength;
      rgb[o + 1] += (g / wSum) * strength;
      rgb[o + 2] += (b / wSum) * strength;
    }
  }
}

function packSensorData() {
  if (!sensorAccum.size) return null;
  const out = {};
  for (const [id, buf] of sensorAccum.entries()) out[id] = Array.from(buf);
  return out;
}

function renderBuffer(msg) {
  const w = accumWidth;
  const h = accumHeight;
  const n = w * h;
  const n3 = n * 3;
  if (msg.rawHDR) {
    if (!accumulator || raysTraced <= 0 || n === 0) {
      self.postMessage({ job: msg.job, cookie: currentCookie, raysTraced, rawHDR: true, rgbBuf: null, sensors: null, zoom: currentZoom });
      return;
    }
    const copy = new Float32Array(accumulator);
    self.postMessage(
      { job: msg.job, cookie: currentCookie, raysTraced, rawHDR: true, rgbBuf: copy.buffer, sensors: packSensorData(), zoom: currentZoom },
      [copy.buffer]
    );
    return;
  }
  const pix = new Uint8ClampedArray(n * 4);
  if (!accumulator || raysTraced <= 0 || n === 0) {
    self.postMessage({ job: msg.job, cookie: currentCookie, raysTraced, pixels: pix.buffer, sensors: null }, [pix.buffer]);
    return;
  }

  const scene = msg.scene || {};
  const exposure = clamp(scene.exposure ?? 0.56, 0, 1);
  // Subtle zoom compensation so beams stay well-exposed when zooming in or out
  const zoomComp = Math.sqrt(clamp(currentZoom || 1, 0.25, 6));
  const scale = (Math.exp(-1.8 + 8.4 * exposure) * zoomComp) / raysTraced;
  const toneMap = scene.toneMap || 'aces';
  const gamma = clamp(scene.gamma ?? 2.2, 0.8, 3.2);
  const invGamma = 1 / gamma;
  const bloom = clamp(scene.bloom ?? 0.15, 0, 1.5);
  const colorSplit = scene.colorSplitting !== undefined ? !!scene.colorSplitting : (scene.bandCount ?? 1) > 1;
  const blend = colorSplit ? clamp(scene.spectrumBlend ?? 0.5, 0, 1) : 0;

  let src = accumulator;
  let mul = scale;
  if (blend > 0.005 || bloom > 0.01) {
    if (!scratchWork || scratchWork.length !== n3) {
      scratchWork = new Float32Array(n3);
    }
    if (blend > 0.005) {
      // Two separable 3x3 binomial passes == true 5x5 binomial Gaussian, blended continuously with sharp HDR
      if (!scratchBloom || scratchBloom.length !== n3) {
        scratchBloom = new Float32Array(n3);
      }
      smoothIsotropic3x3(accumulator, scratchBloom, w, h);
      smoothIsotropic3x3(scratchBloom, scratchWork, w, h);
      const invBlend = 1 - blend;
      for (let i = 0; i < n3; i++) {
        scratchWork[i] = (accumulator[i] * invBlend + scratchWork[i] * blend) * scale;
      }
    } else {
      for (let i = 0; i < n3; i++) scratchWork[i] = accumulator[i] * scale;
    }
    if (bloom > 0.01) {
      applyBloom(scratchWork, w, h, bloom * 1.8);
    }
    src = scratchWork;
    mul = 1;
  }

  const useGamma = Math.abs(invGamma - 1) > 0.02;
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const sr = Number.isFinite(src[p]) ? Math.max(0, src[p] * mul) : 0;
    const sg = Number.isFinite(src[p + 1]) ? Math.max(0, src[p + 1] * mul) : 0;
    const sb = Number.isFinite(src[p + 2]) ? Math.max(0, src[p + 2] * mul) : 0;
    let r = toneMapChannel(sr, toneMap);
    let g = toneMapChannel(sg, toneMap);
    let b = toneMapChannel(sb, toneMap);
    if (useGamma) {
      r = Math.pow(r, invGamma);
      g = Math.pow(g, invGamma);
      b = Math.pow(b, invGamma);
    }
    const o = i * 4;
    pix[o] = r * 255;
    pix[o + 1] = g * 255;
    pix[o + 2] = b * 255;
    pix[o + 3] = 255;
  }

  self.postMessage(
    { job: msg.job, cookie: currentCookie, raysTraced, pixels: pix.buffer, sensors: packSensorData() },
    [pix.buffer]
  );
}

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.job === 'trace') {
      const res = traceScene(msg);
      const transfers = [res.rgbBuf.buffer];
      const sensorArr = [];
      for (const [id, buf] of res.sensorOut.entries()) {
        sensorArr.push({ id, buf: buf.buffer });
        transfers.push(buf.buffer);
      }
      self.postMessage(
        {
          job: 'trace',
          cookie: msg.cookie,
          numRays: msg.numRays,
          rgbBuf: res.rgbBuf.buffer,
          sensorArr,
          width: res.width,
          height: res.height,
          zoom: res.zoom,
        },
        transfers
      );
    } else if (msg.job === 'firstTrace') {
      const res = traceScene(msg);
      accumulator = res.rgbBuf;
      sensorAccum = res.sensorOut;
      accumWidth = res.width;
      accumHeight = res.height;
      raysTraced = msg.numRays;
      currentCookie = msg.cookie;
      currentZoom = res.zoom;
      renderBuffer(msg);
    } else if (msg.job === 'accumulate') {
      const incoming = new Float32Array(msg.rgbBuf);
      if (msg.cookie > currentCookie) {
        accumulator = incoming;
        sensorAccum = new Map();
        for (const item of msg.sensorArr || []) sensorAccum.set(item.id, new Float32Array(item.buf));
        accumWidth = msg.width;
        accumHeight = msg.height;
        raysTraced = msg.numRays;
        currentCookie = msg.cookie;
        currentZoom = msg.zoom || 1;
      } else if (msg.cookie === currentCookie && accumulator && incoming.length === accumulator.length) {
        raysTraced += msg.numRays;
        for (let i = 0; i < accumulator.length; i++) accumulator[i] += incoming[i];
        for (const item of msg.sensorArr || []) {
          const dst = sensorAccum.get(item.id);
          const src = new Float32Array(item.buf);
          if (dst && dst.length === src.length) {
            for (let i = 0; i < dst.length; i++) dst[i] += src[i];
          } else {
            sensorAccum.set(item.id, src);
          }
        }
      }
    } else if (msg.job === 'render') {
      renderBuffer(msg);
    } else if (msg.job === 'sensorOnly') {
      const res = traceScene({ ...msg, sensorOnly: true });
      const out = {};
      for (const [id, buf] of res.sensorOut.entries()) out[id] = Array.from(buf);
      self.postMessage({ job: 'sensorOnly', cookie: msg.cookie, sensors: res.sensorOut.size ? out : null });
    }
  } catch (err) {
    self.postMessage({ job: 'error', error: err.message || String(err), stack: err.stack || '' });
  }
};
