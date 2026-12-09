// Integration test: replicate the EXACT render pipeline (firstTrace ->
// renderLoopColor with br = exp(1+10*exposure)/raysTraced) and compare
// dispersion ON vs OFF for total luminance and color. This is what the user
// actually sees, including the brightness normalization that keeps ON and OFF
// comparably bright regardless of how many rays are cast.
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

const W = 200, H = 150, N = PIXELS(W, H);
function PIXELS(w, h) { return w * h; }
const WALLS = [
    { x0: 0, y0: 0, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: W - 1, y1: 0, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
];
function scene(lightColor, dispersion, numRays) {
    return {
        width: W, height: H, lightX: 100, lightY: 75, exposure: 0.5,
        lightColor: lightColor, bandCount: dispersion ? 6 : 1,
        segments: WALLS, lenses: [], numRays: numRays, cookie: 1,
    };
}

// Replicate job_firstTrace + job_render exactly. renderLoopColor is internal
// to the minified worker, so inline its logic here.
function renderLoopColor(arrays, bands, d, b) {
    let i = 0, j = 0;
    const nb = bands.length;
    const n = arrays.length > 0 ? arrays[0].length : 0;
    while (j < n) {
        let r = 0, g = 0, bl = 0;
        for (let k = 0; k < nb; k++) {
            const band = bands[k];
            const v = arrays[k][j] * band.intensity * b;
            if (v !== 0) {
                r += v * band.color[0];
                g += v * band.color[1];
                bl += v * band.color[2];
            }
        }
        j++;
        d[i++] = r; d[i++] = g; d[i++] = bl; d[i++] = 0xFF;
    }
}
function renderOnce(wk, msg) {
    const c = wk.trace(msg);
    const accumulator = c.counts;
    const bands = c.bands;
    const raysTraced = msg.numRays;
    const pix = new Uint8ClampedArray(4 * N);
    const br = Math.exp(1 + 10 * msg.exposure) / raysTraced;
    renderLoopColor(accumulator, bands || [], pix, br);
    return pix;
}

function lum(pix) {
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < pix.length; i += 4) { r += pix[i]; g += pix[i+1]; b += pix[i+2]; }
    return { r, g, b, total: r + g + b };
}

let failures = 0;
function check(name, cond, detail) {
    console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? '  [' + detail + ']' : ''));
    if (!cond) failures++;
}

// ---- Brightness: ON vs OFF, SAME numRays (no multiplier) ----
const baseRays = 6000;
const colors = [
    { name: 'white', c: [1, 1, 1] },
    { name: 'red', c: [1, 0, 0] },
    { name: 'yellow', c: [1, 1, 0] },
];
for (const tc of colors) {
    const wkOn = makeWorker(999);
    const wkOff = makeWorker(999);
    const on = lum(renderOnce(wkOn, scene(tc.c, true, baseRays)));
    const off = lum(renderOnce(wkOff, scene(tc.c, false, baseRays)));
    const ratio = on.total / off.total;
    check('brightness ' + tc.name + ' ON~OFF (same rays)', Math.abs(ratio - 1) < 0.05,
        'on=' + on.total + ' off=' + off.total + ' ratio=' + ratio.toFixed(4));
}

// ---- Brightness: luminance normalization conserves brightness regardless
// of ray count. This is the property that makes it safe for the renderer to
// NOT multiply numRays by the band count: the worker normalizes total
// luminance, so casting more or fewer rays changes density, not brightness.
// (The removed Fix-3 multiplier inflated ON's ray count; the normalization
// keeps ON/OFF comparably bright even when ray counts differ.)
for (const tc of colors) {
    const wkOn = makeWorker(999);
    const wkOff = makeWorker(999);
    const on = lum(renderOnce(wkOn, scene(tc.c, true, baseRays * 6)));
    const off = lum(renderOnce(wkOff, scene(tc.c, false, baseRays)));
    const ratio = on.total / off.total;
    check('brightness ' + tc.name + ' ON~OFF (ray counts differ, normalized)', Math.abs(ratio - 1) < 0.05,
        'on=' + on.total + ' off=' + off.total + ' ratio=' + ratio.toFixed(4));
}

// ---- Color: dispersed white should be near-white, not green ----
{
    const wk = makeWorker(999);
    const on = lum(renderOnce(wk, scene([1, 1, 1], true, baseRays * 6)));
    // Normalize to fractions of total
    const f = on.total > 0 ? on.total : 1;
    const rN = on.r / f, gN = on.g / f, bN = on.b / f;
    console.log('  dispersed-white channel fractions: R=' + rN.toFixed(3) + ' G=' + gN.toFixed(3) + ' B=' + bN.toFixed(3));
    // Green should not dominate: max-min across channels should be small.
    const spread = Math.max(rN, gN, bN) - Math.min(rN, gN, bN);
    check('dispersed white is not strongly green (channel spread small)', spread < 0.25,
        'spread=' + spread.toFixed(3));
}

console.log('\n' + (failures === 0 ? 'ALL INTEGRATION CHECKS PASSED' : failures + ' CHECK(S) FAILED'));
process.exit(failures === 0 ? 0 : 1);
