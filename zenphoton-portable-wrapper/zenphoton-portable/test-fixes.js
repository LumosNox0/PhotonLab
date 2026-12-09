// Verification for the three fixes:
//   Fix 1: dispersion ON luminance matches OFF (color not "turned off").
//   Fix 3: each ray traces bandCount bands (per-ray work scales with band
//          count), and the worker normalizes luminance so the renderer does
//           NOT need to multiply numRays by bandCount. Multiplying would make
//           each batch bandCount^2 x the work and stall progressive fill-in.
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const WORKER = path.join(__dirname, 'app-content', 'rayworker.js');
const code = fs.readFileSync(WORKER, 'utf8');

function makeRng(seed) {
    let s = seed >>> 0;
    return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function makeWorker(seed) {
    const sandbox = {};
    const M = Object.create(Math);
    M.random = makeRng(seed);
    sandbox.Math = M;
    vm.createContext(sandbox);
    vm.runInNewContext(code, sandbox);
    return sandbox;
}

const W = 200, H = 150;
// Border walls (open top, like the app's default scene) so rays terminate and
// produce non-zero histogram counts. Absorbed at the first hit (all materials 0).
const WALLS = [
    { x0: 0, y0: 0, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: W - 1, y1: 0, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
];
function scene(lightColor, dispersion) {
    return {
        width: W, height: H, lightX: 100, lightY: 75, exposure: 0.5,
        lightColor: lightColor, bandCount: dispersion ? 6 : 1,
        segments: WALLS, lenses: [], numRays: 4000, cookie: 1,
    };
}

// Render total luminance from a trace() result the way renderLoopColor does:
// pixel = sum over bands of (count * intensity * bandColor), alpha opaque.
function renderLum(result) {
    let total = 0;
    const nb = result.bands.length;
    const n = result.bands[0].counts.length;
    for (let i = 0; i < n; i++) {
        let r = 0, g = 0, b = 0;
        for (let k = 0; k < nb; k++) {
            const band = result.bands[k];
            const v = result.counts[k][i] * band.intensity;
            r += v * band.color[0];
            g += v * band.color[1];
            b += v * band.color[2];
        }
        total += r + g + b;
    }
    return total;
}

let failures = 0;
function check(name, cond, detail) {
    console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? '  [' + detail + ']' : ''));
    if (!cond) failures++;
}

// ---- Fix 1: luminance normalization (ON matches OFF) ----
// The normalization scales each ON band's intensity so that
// sum(intensity * bandLum) == offLum (lr+lg+lb). Verify that deterministically
// from the trace() band metadata (no RNG noise). (A tracing-based luminance
// comparison is also kept as a loose sanity check; per-band RNG divergence
// makes it ~2% noisy, so only a wide tolerance is used there.)
const cases = [
    { name: 'white', c: [1, 1, 1] },
    { name: 'red', c: [1, 0, 0] },
    { name: 'yellow', c: [1, 1, 0] },
    { name: 'cyan', c: [0, 1, 1] },
];
for (const tc of cases) {
    const wk = makeWorker(12345);
    const on = wk.trace(scene(tc.c, true));
    const offLum = tc.c[0] + tc.c[1] + tc.c[2];
    let onLum = 0;
    for (const band of on.bands) {
        const bl = band.color[0] + band.color[1] + band.color[2];
        onLum += band.intensity * bl;
    }
    check('Fix1 ' + tc.name + ': sum(intensity*bandLum) == lightLum',
        Math.abs(onLum - offLum) < 1e-9,
        'onLum=' + onLum.toFixed(6) + ' offLum=' + offLum.toFixed(6));

    // Loose tracing-based sanity: ON rendered luminance within 5% of OFF.
    const off = wk.trace(scene(tc.c, false));
    const lumOn = renderLum(on);
    const lumOff = renderLum(off);
    const ratio = lumOn / lumOff;
    check('Fix1 ' + tc.name + ': rendered ON luminance ~= OFF (sanity)',
        Math.abs(ratio - 1) < 0.05,
        'ratio=' + ratio.toFixed(4));
}

// ---- Fix 1b: OFF preserves the exact chosen color ----
{
    const wk = makeWorker(12345);
    const off = wk.trace(scene([1, 0, 0], false));
    const band = off.bands[0];
    check('Fix1b OFF band color = light color',
        band.color[0] === 1 && band.color[1] === 0 && band.color[2] === 0,
        'color=' + band.color.join(','));
}

// ---- Fix 3: per-ray work scales by band count ----
// Each ray traces one path per active band, so the total histogram mass for
// dispersion ON is ~bandCount x the OFF single-band mass (same numRays).
// This per-ray work scaling is why the worker's luminance normalization is
// essential: it keeps ON and OFF comparably bright WITHOUT the renderer
// multiplying numRays by bandCount (which would stall fill-in).
{
    const wk = makeWorker(12345);
    const on = wk.trace(scene([1, 1, 1], true));      // white -> 6 bands
    const off = wk.trace(scene([1, 1, 1], false));     // 1 band
    const sumOn = on.bands.reduce((s, b) => s + b.intensity, 0); // not used for mass
    let massOn = 0, massOff = 0;
    for (let k = 0; k < on.counts.length; k++)
        for (let i = 0; i < on.counts[k].length; i++) massOn += on.counts[k][i];
    for (let i = 0; i < off.counts[0].length; i++) massOff += off.counts[0][i];
    // 6 bands each get the full numRays -> ~6x the mass of one band.
    check('Fix3 white ON has 6 bands (per-ray work = 6x)', on.bands.length === 6,
        'bands=' + on.bands.length);
    check('Fix3 ON total histogram mass ~6x OFF', Math.abs(massOn / massOff - 6) < 0.2,
        'massOn=' + massOn + ' massOff=' + massOff + ' ratio=' + (massOn / massOff).toFixed(3));

    const onRed = wk.trace(scene([1, 0, 0], true));    // red -> 2 bands
    check('Fix3 red ON has 2 bands (per-ray work = 2x)', onRed.bands.length === 2,
        'bands=' + onRed.bands.length);
}

console.log('\n' + (failures === 0 ? 'ALL VERIFICATION CHECKS PASSED' : failures + ' CHECK(S) FAILED'));
process.exit(failures === 0 ? 0 : 1);
