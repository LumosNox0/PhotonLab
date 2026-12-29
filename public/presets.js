// Photon Lab — Curated optical bench presets scaled dynamically to viewport size.

let uidCounter = 1;
export function nextId(prefix = 'obj') {
  return `${prefix}-${Date.now().toString(36)}-${(uidCounter++).toString(36)}`;
}

export const PRESET_LIST = [
  { id: 'blank', label: 'Empty Bench' },
  { id: 'prism-rainbow', label: 'Prism Rainbow' },
  { id: 'convex-magnifier', label: 'Convex Magnifier' },
  { id: 'concave-diverger', label: 'Concave Diverger' },
  { id: 'parabolic-focus', label: 'Parabolic Focus' },
  { id: 'cassegrain-reflector', label: 'Cassegrain Reflector' },
  { id: 'galilean-telescope', label: 'Galilean Telescope' },
  { id: 'fiber-waveguide', label: 'Fiber Waveguide' },
  { id: 'chromatic-bubble', label: 'Chromatic Bubble' },
  { id: 'rgb-filters', label: 'RGB Color Filters' },
  { id: 'diffraction-grating', label: 'Diffraction Grating' },
  { id: 'mirror-hall', label: 'Mirror Hall' },
];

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
    exposure: 0.62,
    bgIor: 1.0,
    bgDispersion: 0.0,
    bandCount: 10,
    continuousSpectrum: true,
    dispersionStrength: 0.95,
    accurateDispersion: true,
    fresnel: true,
    toneMap: 'aces',
    gamma: 2.2,
    bloom: 0.25,
    quality: 2,
    maxRays: 0,
  };

  switch (id) {
    case 'blank':
      return {
        ...base,
        lights: [
          {
            id: nextId('light'),
            type: 'point',
            x: cx,
            y: cy,
            angle: 0,
            spread: 40,
            width: 100,
            color: [1, 1, 1],
            intensity: 1,
          },
        ],
      };

    case 'prism-rainbow':
      return {
        ...base,
        exposure: 0.64,
        bandCount: 12,
        dispersionStrength: 1.15,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: Math.max(48, w * 0.12),
            y: cy + s * 0.04,
            angle: -8,
            spread: 20,
            width: Math.max(12, s * 0.032),
            color: [1, 1, 1],
            intensity: 1.5,
          },
        ],
        prisms: [
          {
            id: nextId('prism'),
            x0: cx - s * 0.18,
            y0: cy + s * 0.06,
            x1: cx + s * 0.16,
            y1: cy + s * 0.06,
            ior: 1.62,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
        ],
        segments: [
          // Sensor screen on right to catch & plot the continuous spectrum
          {
            id: nextId('seg'),
            x0: w * 0.87,
            y0: h * 0.14,
            x1: w * 0.87,
            y1: h * 0.86,
            diffuse: 0.32,
            reflective: 0,
            transmissive: 0,
            ior: 1.0,
            sensor: true,
            color: [1, 1, 1],
          },
        ],
      };

    case 'convex-magnifier':
      return {
        ...base,
        exposure: 0.62,
        bandCount: 8,
        dispersionStrength: 0.75,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: Math.max(48, w * 0.1),
            y: cy,
            angle: 0,
            spread: 30,
            width: s * 0.38,
            color: [1, 0.98, 0.93],
            intensity: 1.2,
          },
        ],
        lenses: [
          {
            id: nextId('lens'),
            shape: 'bi',
            x0: w * 0.36,
            y0: cy - s * 0.28,
            x1: w * 0.36,
            y1: cy + s * 0.28,
            r: 18,
            f: 950,
            ior: 1.54,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
        ],
      };

    case 'concave-diverger':
      return {
        ...base,
        exposure: 0.6,
        bandCount: 8,
        dispersionStrength: 0.8,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.1,
            y: cy,
            angle: 0,
            spread: 30,
            width: s * 0.36,
            color: [0.85, 0.95, 1.0],
            intensity: 1.2,
          },
        ],
        lenses: [
          {
            id: nextId('lens'),
            shape: 'bi',
            x0: w * 0.4,
            y0: cy - s * 0.26,
            x1: w * 0.4,
            y1: cy + s * 0.26,
            r: 18,
            f: -900,
            ior: 1.58,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
        ],
      };

    case 'parabolic-focus':
      return {
        ...base,
        exposure: 0.62,
        bandCount: 1,
        dispersionStrength: 0.0,
        fresnel: false,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.12,
            y: cy,
            angle: 0,
            spread: 30,
            width: s * 0.46,
            color: [1.0, 0.88, 0.65],
            intensity: 1.25,
          },
        ],
        mirrors: [
          {
            id: nextId('mirror'),
            x0: w * 0.72,
            y0: cy - s * 0.34,
            x1: w * 0.72,
            y1: cy + s * 0.34,
            f: -950,
            ior: 1.5,
            diffuse: 0,
            reflective: 1,
            transmissive: 0,
            color: [1.0, 0.96, 0.88],
          },
        ],
      };

    case 'chromatic-bubble':
      return {
        ...base,
        exposure: 0.62,
        bandCount: 10,
        dispersionStrength: 1.1,
        fresnel: true,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.1,
            y: cy - s * 0.06,
            angle: 4,
            spread: 20,
            width: s * 0.24,
            color: [1, 1, 1],
            intensity: 1.3,
          },
        ],
        circles: [
          {
            id: nextId('circle'),
            cx: cx,
            cy: cy,
            r: s * 0.22,
            ior: 1.52,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
          {
            id: nextId('circle'),
            cx: cx + s * 0.32,
            cy: cy - s * 0.14,
            r: s * 0.1,
            ior: 1.77,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [0.92, 0.98, 1],
          },
        ],
      };

    case 'rgb-filters':
      return {
        ...base,
        exposure: 0.66,
        bandCount: 6,
        dispersionStrength: 0.35,
        fresnel: false,
        lights: [
          {
            id: nextId('light'),
            type: 'spot',
            x: w * 0.14,
            y: cy - s * 0.18,
            angle: 12,
            spread: 42,
            width: 80,
            color: [1, 1, 1],
            intensity: 1.1,
          },
          {
            id: nextId('light'),
            type: 'spot',
            x: w * 0.14,
            y: cy + s * 0.18,
            angle: -12,
            spread: 42,
            width: 80,
            color: [1, 1, 1],
            intensity: 1.1,
          },
        ],
        segments: [
          { id: nextId('seg'), x0: w * 0.38, y0: cy - s * 0.32, x1: w * 0.38, y1: cy - s * 0.05, diffuse: 0, reflective: 0, transmissive: 1, ior: 1.05, color: [1.0, 0.2, 0.25] },
          { id: nextId('seg'), x0: w * 0.38, y0: cy + s * 0.05, x1: w * 0.38, y1: cy + s * 0.32, diffuse: 0, reflective: 0, transmissive: 1, ior: 1.05, color: [0.15, 0.85, 1.0] },
          { id: nextId('seg'), x0: w * 0.62, y0: cy - s * 0.14, x1: w * 0.62, y1: cy + s * 0.14, diffuse: 0, reflective: 0, transmissive: 1, ior: 1.05, color: [0.3, 1.0, 0.35] },
          { id: nextId('seg'), x0: w * 0.86, y0: h * 0.12, x1: w * 0.86, y1: h * 0.88, diffuse: 0.9, reflective: 0, transmissive: 0, ior: 1.0, color: [1, 1, 1] },
        ],
      };

    case 'diffraction-grating':
      return {
        ...base,
        exposure: 0.66,
        bandCount: 12,
        dispersionStrength: 0.9,
        fresnel: false,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.12,
            y: cy,
            angle: 0,
            spread: 15,
            width: Math.max(10, s * 0.025),
            color: [1, 1, 1],
            intensity: 1.5,
          },
        ],
        segments: [
          {
            id: nextId('seg'),
            x0: w * 0.42,
            y0: cy - s * 0.24,
            x1: w * 0.42,
            y1: cy + s * 0.24,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            ior: 1.0,
            grating: true,
            gratingLines: 750,
            color: [1, 1, 1],
          },
          {
            id: nextId('seg'),
            x0: w * 0.85,
            y0: h * 0.1,
            x1: w * 0.85,
            y1: h * 0.9,
            diffuse: 0.9,
            reflective: 0,
            transmissive: 0,
            ior: 1.0,
            sensor: true,
            color: [1, 1, 1],
          },
        ],
      };

    case 'mirror-hall':
      return {
        ...base,
        exposure: 0.56,
        bandCount: 6,
        dispersionStrength: 0.6,
        fresnel: true,
        lights: [
          {
            id: nextId('light'),
            type: 'point',
            x: cx,
            y: cy,
            angle: 0,
            spread: 360,
            width: 0,
            color: [1.0, 0.94, 0.84],
            intensity: 1.0,
          },
        ],
        segments: [
          { id: nextId('seg'), x0: cx - s * 0.34, y0: cy - s * 0.24, x1: cx + s * 0.34, y1: cy - s * 0.24, diffuse: 0.05, reflective: 0.92, transmissive: 0, ior: 1.5, color: [0.92, 0.96, 1.0] },
          { id: nextId('seg'), x0: cx - s * 0.34, y0: cy + s * 0.24, x1: cx + s * 0.34, y1: cy + s * 0.24, diffuse: 0.05, reflective: 0.92, transmissive: 0, ior: 1.5, color: [1.0, 0.9, 0.82] },
          { id: nextId('seg'), x0: cx - s * 0.34, y0: cy - s * 0.24, x1: cx - s * 0.34, y1: cy + s * 0.24, diffuse: 0.05, reflective: 0.92, transmissive: 0, ior: 1.5, color: [0.85, 0.95, 1.0] },
        ],
        lenses: [
          {
            id: nextId('lens'),
            shape: 'plano',
            x0: cx + s * 0.14,
            y0: cy - s * 0.2,
            x1: cx + s * 0.14,
            y1: cy + s * 0.2,
            r: 14,
            f: 900,
            ior: 1.62,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
        ],
      };

    case 'cassegrain-reflector':
      return {
        ...base,
        exposure: 0.62,
        bandCount: 1,
        continuousSpectrum: false,
        dispersionStrength: 0,
        fresnel: false,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.1,
            y: cy,
            angle: 0,
            spread: 20,
            width: s * 0.56,
            color: [0.95, 0.96, 1.0],
            intensity: 1.35,
          },
        ],
        mirrors: [
          // Split primary concave dish angled gently toward the central secondary mirror
          {
            id: nextId('mirror'),
            x0: w * 0.67,
            y0: cy - s * 0.36,
            x1: w * 0.71,
            y1: cy - s * 0.1,
            f: -480,
            ior: 1.5,
            diffuse: 0,
            reflective: 1,
            transmissive: 0,
            color: [1.0, 0.97, 0.9],
          },
          {
            id: nextId('mirror'),
            x0: w * 0.71,
            y0: cy + s * 0.1,
            x1: w * 0.67,
            y1: cy + s * 0.36,
            f: -480,
            ior: 1.5,
            diffuse: 0,
            reflective: 1,
            transmissive: 0,
            color: [1.0, 0.97, 0.9],
          },
          // Convex secondary mirror bouncing beam through the central primary gap
          {
            id: nextId('mirror'),
            x0: w * 0.34,
            y0: cy - s * 0.11,
            x1: w * 0.34,
            y1: cy + s * 0.11,
            f: 80,
            ior: 1.5,
            diffuse: 0,
            reflective: 1,
            transmissive: 0,
            color: [1.0, 0.9, 0.72],
          },
        ],
        segments: [
          {
            id: nextId('seg'),
            x0: w * 0.86,
            y0: cy - s * 0.2,
            x1: w * 0.86,
            y1: cy + s * 0.2,
            diffuse: 0.45,
            reflective: 0,
            transmissive: 0,
            ior: 1.0,
            sensor: true,
            color: [1, 1, 1],
          },
        ],
      };

    case 'galilean-telescope':
      return {
        ...base,
        exposure: 0.62,
        bandCount: 1,
        continuousSpectrum: false,
        dispersionStrength: 0.35,
        fresnel: false,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.09,
            y: cy,
            angle: 0,
            spread: 20,
            width: s * 0.36,
            color: [0.9, 0.97, 1.0],
            intensity: 1.25,
          },
        ],
        lenses: [
          // Large convex objective
          {
            id: nextId('lens'),
            shape: 'bi',
            x0: w * 0.32,
            y0: cy - s * 0.29,
            x1: w * 0.32,
            y1: cy + s * 0.29,
            r: 18,
            f: 680,
            ior: 1.52,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
          // Compact concave eyepiece positioned inside the objective focus for collimated output
          {
            id: nextId('lens'),
            shape: 'bi',
            x0: w * 0.54,
            y0: cy - s * 0.16,
            x1: w * 0.54,
            y1: cy + s * 0.16,
            r: 14,
            f: -600,
            ior: 1.58,
            diffuse: 0,
            reflective: 0,
            transmissive: 1,
            color: [1, 1, 1],
          },
        ],
      };

    case 'fiber-waveguide':
      return {
        ...base,
        exposure: 0.64,
        bandCount: 1,
        continuousSpectrum: true,
        dispersionStrength: 0.45,
        fresnel: true,
        lights: [
          {
            id: nextId('light'),
            type: 'beam',
            x: w * 0.1,
            y: cy,
            angle: 22,
            spread: 18,
            width: Math.max(12, s * 0.03),
            color: [0.45, 0.92, 1.0],
            intensity: 1.6,
          },
        ],
        segments: [
          // Upper & lower total-internal-reflection waveguide walls
          { id: nextId('seg'), x0: w * 0.18, y0: cy - s * 0.12, x1: w * 0.84, y1: cy - s * 0.12, diffuse: 0, reflective: 0.98, transmissive: 0, ior: 1.78, color: [0.78, 0.95, 1.0] },
          { id: nextId('seg'), x0: w * 0.18, y0: cy + s * 0.12, x1: w * 0.84, y1: cy + s * 0.12, diffuse: 0, reflective: 0.98, transmissive: 0, ior: 1.78, color: [0.78, 0.95, 1.0] },
          {
            id: nextId('seg'),
            x0: w * 0.88,
            y0: cy - s * 0.24,
            x1: w * 0.88,
            y1: cy + s * 0.24,
            diffuse: 0.6,
            reflective: 0,
            transmissive: 0,
            ior: 1.0,
            sensor: true,
            color: [1, 1, 1],
          },
        ],
      };

    default:
      return buildPreset('blank', w, h);
  }
}
