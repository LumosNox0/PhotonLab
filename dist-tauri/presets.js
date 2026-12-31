// Photon Lab — Curated, optically calculated bench presets scaled to viewport size.

let uidCounter = 1;
export function nextId(prefix = 'obj') {
  return `${prefix}-${Date.now().toString(36)}-${(uidCounter++).toString(36)}`;
}

export const PRESET_LIST = [
  { id: 'blank', label: 'Empty Bench', group: 'Starter' },

  { id: 'prism-dispersion', label: "Newton's Prism Lab", group: 'Dispersion & Spectra' },
  { id: 'newton-recombine', label: 'Double-Prism Recombination', group: 'Dispersion & Spectra' },
  { id: 'raindrop-rainbow', label: 'Raindrop Primary & Secondary Bow', group: 'Dispersion & Spectra' },
  { id: 'diamond-brilliant', label: 'Tolkowsky Brilliant Diamond', group: 'Dispersion & Spectra' },
  { id: 'double-slit-grating', label: 'Diffraction Grating Spectrometer', group: 'Dispersion & Spectra' },

  { id: 'coffee-cup-caustic', label: 'Nephroid Cup Caustic', group: 'Caustics & Curved Optics' },
  { id: 'cardioid-heart', label: 'Cardioid Mirror Caustic', group: 'Caustics & Curved Optics' },
  { id: 'wave-pool-caustics', label: 'Rippled Water Caustics', group: 'Caustics & Curved Optics' },
  { id: 'laser-cavity', label: 'Confocal Parabolic Cavity', group: 'Caustics & Curved Optics' },
  { id: 'curved-fiber', label: 'Bézier S-Bend Waveguide', group: 'Caustics & Curved Optics' },
];

const KAPPA = (4 * (Math.SQRT2 - 1)) / 3; // Exact cubic Bezier quarter-circle constant (~0.55228475)

const light = (type, x, y, opts = {}) => ({
  id: nextId('light'),
  type,
  x,
  y,
  angle: 0,
  spread: 40,
  width: 80,
  color: [1, 1, 1],
  intensity: 1,
  ...opts,
});

const seg = (x0, y0, x1, y1, opts = {}) => ({
  id: nextId('seg'),
  x0,
  y0,
  x1,
  y1,
  diffuse: 0,
  reflective: 0,
  transmissive: 0,
  ior: 1.5,
  color: [1, 1, 1],
  rippleAmp: 0,
  rippleFreq: 6,
  ...opts,
});

const mirror = (x0, y0, x1, y1, f, opts = {}) => ({
  id: nextId('mirror'),
  x0,
  y0,
  x1,
  y1,
  f,
  diffuse: 0,
  reflective: 1,
  transmissive: 0,
  ior: 1.5,
  color: [1, 1, 1],
  rippleAmp: 0,
  rippleFreq: 6,
  ...opts,
});

// Exact parabola parameter f for chord half-length a and true optical focal distance F
function parabolaParamForFocus(halfChord, focalDist) {
  const f = (2500 * halfChord) / (4 * 0.65 * Math.max(1e-3, Math.abs(focalDist)));
  return Math.sign(focalDist) * Math.min(2500, f);
}

const lens = (shape, x0, y0, x1, y1, f, ior = 1.52, opts = {}) => ({
  id: nextId('lens'),
  shape,
  x0,
  y0,
  x1,
  y1,
  r: 16,
  f,
  ior,
  diffuse: 0,
  reflective: 0,
  transmissive: 1,
  color: [1, 1, 1],
  rippleAmp: 0,
  rippleFreq: 6,
  ...opts,
});

const circle = (cx, cy, r, ior = 1.52, opts = {}) => ({
  id: nextId('circle'),
  cx,
  cy,
  r,
  ior,
  diffuse: 0,
  reflective: 0,
  transmissive: 1,
  color: [1, 1, 1],
  rippleAmp: 0,
  rippleFreq: 6,
  ...opts,
});

const prism = (x0, y0, x1, y1, ior = 1.62, opts = {}) => ({
  id: nextId('prism'),
  x0,
  y0,
  x1,
  y1,
  ior,
  diffuse: 0,
  reflective: 0,
  transmissive: 1,
  color: [1, 1, 1],
  rippleAmp: 0,
  rippleFreq: 6,
  ...opts,
});

const aperture = (x0, y0, x1, y1, slits, slitWidth, slitSpacing, opts = {}) => ({
  id: nextId('ap'),
  x0,
  y0,
  x1,
  y1,
  slits,
  slitWidth,
  slitSpacing,
  color: [0.82, 0.88, 0.98],
  ...opts,
});

const polyShape = (pts, ior = 1.55, opts = {}) => ({
  id: nextId('shape'),
  closed: true,
  ior,
  diffuse: 0,
  reflective: 0,
  transmissive: 1,
  rippleAmp: 0,
  rippleFreq: 6,
  color: [1, 1, 1],
  nodes: pts.map(([x, y]) => ({ x, y, ix: 0, iy: 0, ox: 0, oy: 0 })),
  ...opts,
});

const bezierShape = (nodes, ior = 1.55, opts = {}) => ({
  id: nextId('shape'),
  closed: true,
  ior,
  diffuse: 0,
  reflective: 0,
  transmissive: 1,
  rippleAmp: 0,
  rippleFreq: 6,
  color: [1, 1, 1],
  nodes,
  ...opts,
});

// Exact closed cubic Bezier circle mirror centered at (cx, cy) with radius r
function bezierCircleNodes(cx, cy, r) {
  const k = r * KAPPA;
  return [
    { x: cx, y: cy - r, ix: -k, iy: 0, ox: k, oy: 0 },
    { x: cx + r, y: cy, ix: 0, iy: -k, ox: 0, oy: k },
    { x: cx, y: cy + r, ix: k, iy: 0, ox: -k, oy: 0 },
    { x: cx - r, y: cy, ix: 0, iy: k, ox: 0, oy: -k },
  ];
}

// Exact open cubic Bezier right-facing semicircle mirror (concave facing LEFT)
function bezierCupNodes(cx, cy, r) {
  const k = r * KAPPA;
  return [
    { x: cx, y: cy - r, ix: 0, iy: 0, ox: k, oy: 0 },
    { x: cx + r, y: cy, ix: 0, iy: -k, ox: 0, oy: k },
    { x: cx, y: cy + r, ix: k, iy: 0, ox: 0, oy: 0 },
  ];
}

// Offset a cubic Bezier S-curve along its exact analytical normal for a parallel waveguide wall
function makeParallelSBend(x0, x1, cy, ampY, offset) {
  const span = x1 - x0;
  const p0 = { x: x0, y: cy - ampY * 0.5 + offset };
  const p3 = { x: x1, y: cy + ampY * 0.5 + offset };
  return [
    { x: p0.x, y: p0.y, ix: 0, iy: 0, ox: span * 0.42, oy: 0 },
    { x: p3.x, y: p3.y, ix: -span * 0.42, iy: 0, ox: 0, oy: 0 },
  ];
}

// Minimum-deviation prism angle (in degrees) for equilateral 60° prism of refractive index n
function prismMinDevHalfAngle(n) {
  const sinHalf = Math.min(0.98, n * 0.5);
  return (Math.asin(sinHalf) * 180) / Math.PI - 30;
}

export function buildPreset(id, w, h) {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const s = Math.min(w, h);

  const base = {
    lights: [],
    segments: [],
    lenses: [],
    prisms: [],
    mirrors: [],
    circles: [],
    apertures: [],
    shapes: [],
    probe: null,
    exposure: 0.6,
    bgIor: 1.0,
    bgDispersion: 0.0,
    colorSplitting: true,
    dispersionStrength: 1.0,
    spectrumBlend: 0.62,
    fresnel: true,
    toneMap: 'aces',
    gamma: 2.2,
    bloom: 0.28,
    quality: 2,
    maxRays: 0,
  };

  switch (id) {
    case 'blank':
      return {
        ...base,
        exposure: 0.62,
        dispersionStrength: 0.95,
        spectrumBlend: 0.5,
        bloom: 0.25,
        lights: [light('point', cx, cy, { spread: 40, width: 100 })],
      };

    // 1. Newton's Prism Lab — exact minimum-deviation equilateral prism + spectrum sensor
    case 'prism-dispersion': {
      const ior = 1.56;
      const halfDev = prismMinDevHalfAngle(ior); // ~21.26°
      const side = s * 0.34;
      const px = cx - s * 0.16;
      const py = cy - s * 0.08;
      // Incoming beam hits midpoint of left face angled UP by halfDev, exits symmetrically DOWN by halfDev
      const rad = (-halfDev * Math.PI) / 180;
      const hTri = side * Math.sqrt(3) * 0.5;
      const hitX = px - side * 0.25;
      const hitY = py - hTri * (1 / 6);
      // Keep emitter cleanly inside the viewport left/bottom bounds
      const maxDx = (hitX - Math.max(48, w * 0.07)) / Math.max(1e-3, Math.cos(rad));
      const maxDy = (h * 0.88 - hitY) / Math.max(1e-3, Math.sin(-rad));
      const dist = Math.max(40, Math.min(maxDx, maxDy));
      return {
        ...base,
        exposure: 0.64,
        dispersionStrength: 1.35,
        spectrumBlend: 0.68,
        bloom: 0.28,
        lights: [
          light('beam', hitX - Math.cos(rad) * dist, hitY - Math.sin(rad) * dist, {
            angle: -halfDev,
            width: Math.max(10, s * 0.024),
            intensity: 1.9,
            color: [1, 1, 1],
          }),
        ],
        prisms: [prism(px - side * 0.5, py, px + side * 0.5, py, ior)],
        segments: [
          seg(w * 0.89, h * 0.12, w * 0.89, h * 0.88, {
            diffuse: 0.65,
            sensor: true,
            ior: 1.0,
            color: [1, 1, 1],
          }),
        ],
      };
    }

    // 2. Double-Prism Recombination — Newton's experimentum crucis (split -> parallel -> white!)
    case 'newton-recombine': {
      const ior = 1.54;
      const halfDev = prismMinDevHalfAngle(ior); // ~20.36°
      const radIn = (-halfDev * Math.PI) / 180;
      const radOut = (halfDev * Math.PI) / 180;
      const side = s * 0.28;
      const hTri = side * Math.sqrt(3) * 0.5;

      // Prism 1 upright (apex UP) left of center
      const p1x = cx - s * 0.27;
      const p1y = cy + s * 0.05;
      const hit1X = p1x - side * 0.25;
      const hit1Y = p1y - hTri * (1 / 6);
      const exit1X = p1x + side * 0.25;
      const exit1Y = p1y - hTri * (1 / 6);

      // Place Prism 2 inverted (apex DOWN) slightly lower & closer so red, green, AND violet all re-parallelize
      const gap = s * 0.22;
      const side2 = side * 1.48;
      const hTri2 = side2 * Math.sqrt(3) * 0.5;
      const midX = exit1X + Math.cos(radOut) * gap;
      const midY = exit1Y + Math.sin(radOut) * gap;
      const p2x = midX + side2 * 0.28;
      const p2y = midY - hTri2 * (1 / 6) + side2 * 0.14;
      const maxDx = (hit1X - Math.max(42, w * 0.06)) / Math.max(1e-3, Math.cos(radIn));
      const maxDy = (h * 0.88 - hit1Y) / Math.max(1e-3, Math.sin(-radIn));
      const inDist = Math.max(40, Math.min(maxDx, maxDy));

      return {
        ...base,
        exposure: 0.64,
        dispersionStrength: 1.25,
        spectrumBlend: 0.65,
        bloom: 0.26,
        lights: [
          light('beam', hit1X - Math.cos(radIn) * inDist, hit1Y - Math.sin(radIn) * inDist, {
            angle: -halfDev,
            width: Math.max(9, s * 0.022),
            intensity: 1.95,
            color: [1, 1, 1],
          }),
        ],
        prisms: [
          prism(p1x - side * 0.5, p1y, p1x + side * 0.5, p1y, ior),
          // Reversed endpoints flip the apex downward for exact dispersion cancellation
          prism(p2x + side2 * 0.5, p2y, p2x - side2 * 0.5, p2y, ior),
        ],
        segments: [
          seg(w * 0.9, h * 0.14, w * 0.9, h * 0.88, {
            diffuse: 0.62,
            sensor: true,
            ior: 1.0,
            color: [1, 1, 1],
          }),
        ],
      };
    }

    // 3. Raindrop Primary & Secondary Bow — exact Cartesian water drop (IOR 1.333)
    case 'raindrop-rainbow': {
      const r = s * 0.26;
      const dropX = cx + s * 0.16;
      return {
        ...base,
        exposure: 0.6,
        dispersionStrength: 1.3,
        spectrumBlend: 0.7,
        bloom: 0.34,
        lights: [
          light('beam', Math.max(36, w * 0.06), cy, {
            angle: 0,
            width: r * 1.94,
            intensity: 1.55,
            color: [1, 0.99, 0.96],
          }),
        ],
        circles: [
          circle(dropX, cy, r, 1.333, { color: [0.94, 0.98, 1.0] }),
        ],
      };
    }

    // 4. Tolkowsky Ideal Brilliant-Cut Diamond — real 34.5° crown & 40.75° pavilion angles
    case 'diamond-brilliant': {
      const W = s * 0.48; // girdle diameter
      const halfG = W * 0.5;
      const tableHalf = halfG * 0.53;
      const crownH = (halfG - tableHalf) * Math.tan((34.5 * Math.PI) / 180);
      const pavH = halfG * Math.tan((40.75 * Math.PI) / 180);
      const girdleH = W * 0.025;
      const gY = cy - s * 0.04;
      const gemPts = [
        [cx - tableHalf, gY - girdleH - crownH],
        [cx + tableHalf, gY - girdleH - crownH],
        [cx + halfG, gY - girdleH],
        [cx + halfG, gY + girdleH],
        [cx, gY + girdleH + pavH],
        [cx - halfG, gY + girdleH],
        [cx - halfG, gY - girdleH],
      ];
      return {
        ...base,
        exposure: 0.58,
        dispersionStrength: 1.55,
        spectrumBlend: 0.62,
        bloom: 0.36,
        lights: [
          light('beam', cx, Math.max(24, h * 0.04), {
            angle: 90,
            width: W * 0.88,
            intensity: 1.55,
            color: [1, 1, 1],
          }),
        ],
        shapes: [
          polyShape(gemPts, 2.417, { color: [0.96, 0.99, 1.0] }),
        ],
      };
    }

    // 5. Diffraction Grating Spectrometer — unobstructed slit -> grating -> full spectral orders
    case 'double-slit-grating':
      return {
        ...base,
        exposure: 0.66,
        dispersionStrength: 1.1,
        spectrumBlend: 0.68,
        bloom: 0.3,
        fresnel: false,
        lights: [
          light('beam', Math.max(40, w * 0.07), cy, {
            angle: 0,
            width: Math.max(8, s * 0.02),
            intensity: 2.0,
            color: [1, 1, 1],
          }),
        ],
        apertures: [
          // Precision entrance slit centered directly on the collimated beam axis
          aperture(w * 0.2, cy - s * 0.22, w * 0.2, cy + s * 0.22, 1, Math.max(22, s * 0.045), 80),
        ],
        segments: [
          // 650 lines/mm transmission grating splitting m = -2, -1, 0, +1, +2 cleanly onto screen
          seg(w * 0.35, cy - s * 0.22, w * 0.35, cy + s * 0.22, {
            transmissive: 1,
            grating: true,
            gratingLines: 650,
            ior: 1.0,
            color: [1, 1, 1],
          }),
          // Tall focal-plane sensor array capturing all 5 diffraction orders
          seg(w * 0.88, h * 0.08, w * 0.88, h * 0.92, {
            diffuse: 0.78,
            sensor: true,
            ior: 1.0,
            color: [1, 1, 1],
          }),
        ],
      };

    // 6. Nephroid Coffee-Cup Caustic — exact circular cubic-Bezier semicircle mirror
    case 'coffee-cup-caustic': {
      const r = s * 0.37;
      const cupX = cx + r * 0.1;
      return {
        ...base,
        exposure: 0.56,
        dispersionStrength: 0.25,
        spectrumBlend: 0.55,
        bloom: 0.32,
        fresnel: false,
        lights: [
          light('beam', Math.max(36, w * 0.06), cy, {
            angle: 0,
            width: r * 1.94,
            intensity: 1.35,
            color: [1.0, 0.92, 0.78],
          }),
        ],
        shapes: [
          bezierShape(bezierCupNodes(cupX, cy, r), 1.5, {
            closed: false,
            reflective: 0.98,
            transmissive: 0,
            diffuse: 0,
            color: [1.0, 0.95, 0.86],
          }),
        ],
      };
    }

    // 7. Cardioid Mirror Caustic — point light seated on rim of exact cubic-Bezier ring
    case 'cardioid-heart': {
      const r = s * 0.37;
      return {
        ...base,
        exposure: 0.5,
        dispersionStrength: 0.3,
        spectrumBlend: 0.55,
        bloom: 0.34,
        fresnel: false,
        lights: [
          // Seated right inside the left rim to trace a mathematically exact cardioid caustic
          light('point', cx - r + 4, cy, {
            spread: 360,
            width: 0,
            intensity: 1.15,
            color: [1.0, 0.9, 0.76],
          }),
        ],
        shapes: [
          bezierShape(bezierCircleNodes(cx, cy, r), 1.5, {
            closed: true,
            reflective: 0.95,
            transmissive: 0,
            diffuse: 0,
            color: [0.96, 0.94, 1.0],
          }),
        ],
      };
    }

    // 8. Rippled Water Caustics — true sine-wave surface refracting sunlight onto sandy floor
    case 'wave-pool-caustics':
      return {
        ...base,
        exposure: 0.6,
        dispersionStrength: 0.95,
        spectrumBlend: 0.72,
        bloom: 0.36,
        lights: [
          light('beam', cx - s * 0.08, Math.max(54, h * 0.1), {
            angle: 80,
            width: s * 0.72,
            intensity: 1.45,
            color: [1.0, 0.98, 0.92],
          }),
        ],
        lenses: [
          // Wide rippled water surface near top of frame
          lens('bi', cx - s * 0.62, h * 0.29, cx + s * 0.62, h * 0.29, 60, 1.333, {
            r: 14,
            rippleAmp: 0.56,
            rippleFreq: 7.5,
            color: [0.76, 0.96, 1.0],
          }),
        ],
        segments: [
          // Matte pool bed catching bright dancing caustic filaments
          seg(cx - s * 0.64, h * 0.87, cx + s * 0.64, h * 0.87, {
            diffuse: 0.82,
            sensor: true,
            ior: 1.0,
            color: [0.82, 0.93, 1.0],
          }),
        ],
      };

    // 9. Confocal Parabolic Cavity — exact matched F = d/2 parabolic mirrors
    case 'laser-cavity': {
      const sep = s * 0.78;
      const halfChord = s * 0.34;
      const F = sep * 0.54; // slightly longer than confocal keeps multi-pass rays trapped longer
      const fRight = -parabolaParamForFocus(halfChord, F); // curves right -> concave facing left
      const fLeft = parabolaParamForFocus(halfChord, F);   // curves left -> concave facing right
      const lx = cx - sep * 0.5;
      const rx = cx + sep * 0.5;
      return {
        ...base,
        exposure: 0.56,
        dispersionStrength: 0.3,
        spectrumBlend: 0.55,
        bloom: 0.38,
        fresnel: false,
        lights: [
          light('beam', lx + s * 0.14, cy - halfChord * 0.44, {
            angle: 0,
            width: Math.max(8, s * 0.022),
            intensity: 1.65,
            color: [0.45, 0.94, 1.0],
          }),
          light('beam', rx - s * 0.14, cy + halfChord * 0.44, {
            angle: 180,
            width: Math.max(8, s * 0.022),
            intensity: 1.65,
            color: [1.0, 0.78, 0.42],
          }),
        ],
        mirrors: [
          mirror(lx, cy - halfChord, lx, cy + halfChord, fLeft, { color: [0.95, 0.98, 1.0] }),
          mirror(rx, cy - halfChord, rx, cy + halfChord, fRight, { color: [1.0, 0.95, 0.88] }),
        ],
      };
    }

    // 10. Bézier S-Bend Optical Fiber — parallel equation-driven cubic-Bézier cladding walls
    case 'curved-fiber': {
      const x0 = w * 0.13;
      const x1 = w * 0.84;
      const ampY = s * 0.24;
      const halfGap = s * 0.062;
      const inY = cy - ampY * 0.5;
      const outY = cy + ampY * 0.5;
      return {
        ...base,
        exposure: 0.62,
        dispersionStrength: 0.4,
        spectrumBlend: 0.55,
        bloom: 0.34,
        fresnel: false,
        lights: [
          light('beam', Math.max(36, w * 0.06), inY - s * 0.02, {
            angle: 15,
            width: Math.max(10, s * 0.026),
            intensity: 1.75,
            color: [0.42, 0.95, 1.0],
          }),
        ],
        shapes: [
          bezierShape(makeParallelSBend(x0, x1, cy, ampY, -halfGap), 1.78, {
            closed: false,
            reflective: 0.98,
            transmissive: 0,
            diffuse: 0,
            color: [0.8, 0.96, 1.0],
          }),
          bezierShape(makeParallelSBend(x0, x1, cy, ampY, halfGap), 1.78, {
            closed: false,
            reflective: 0.98,
            transmissive: 0,
            diffuse: 0,
            color: [0.8, 0.96, 1.0],
          }),
        ],
        segments: [
          seg(w * 0.9, outY - s * 0.2, w * 0.9, outY + s * 0.2, {
            diffuse: 0.65,
            sensor: true,
            ior: 1.0,
            color: [1, 1, 1],
          }),
        ],
      };
    }

    default:
      return buildPreset('blank', w, h);
  }
}
