// Focused tests for the 6-finding optics/math audit fixes.
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const WORKER = path.join(__dirname, 'app-content', 'rayworker.js');
const code = fs.readFileSync(WORKER, 'utf8');
function makeRng(seed) { let s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeWorker(seed) { const sandbox = {}; const M = Object.create(Math); M.random = makeRng(seed); sandbox.Math = M; vm.createContext(sandbox); vm.runInNewContext(code, sandbox); return sandbox; }
function combine(result) {
    if (result && result.counts && Array.isArray(result.counts)) {
        const n = result.counts.length; if (n === 0) return new Uint32Array(0);
        const arr = new Uint32Array(result.counts[0].length);
        for (let b = 0; b < n; b++) { const band = result.counts[b]; for (let i = 0; i < arr.length; i++) arr[i] += band[i]; }
        return arr;
    }
    return result;
}
function trace(wk, msg) { return combine(wk.trace(msg)); }
function stats(counts, width, x0, x1) {
    let total = 0, sumY = 0, sumY2 = 0;
    for (let x = x0; x <= x1; x++) {
        for (let y = 0; y < counts.length / width; y++) {
            const v = counts[y * width + x];
            if (v > 0) { total += v; sumY += v * y; sumY2 += v * y * y; }
        }
    }
    const mean = total > 0 ? sumY / total : 0;
    const varr = total > 0 ? sumY2 / total - mean * mean : 0;
    return { total, mean, varr };
}
// Fraction of light in |y - axisY| <= band, over x-range [x0,x1].
function concentration(counts, width, x0, x1, axisY, band) {
    let near = 0, all = 0;
    for (let x = x0; x <= x1; x++) {
        for (let y = 0; y < counts.length / width; y++) {
            const v = counts[y * width + x];
            if (v > 0) { all += v; if (Math.abs(y - axisY) <= band) near += v; }
        }
    }
    return all > 0 ? near / all : 0;
}
function makeSeg(x0, y0, x1, y1, diffuse, reflective, transmissive, ior) {
    return { x0, y0, x1, y1, diffuse, reflective, transmissive, ior };
}
function walls(w, h) {
    return [
        makeSeg(0, 0, w - 1, 0, 0, 0, 0, 1.0),
        makeSeg(0, 0, 0, h - 1, 0, 0, 0, 1.0),
        makeSeg(w - 1, h - 1, w - 1, 0, 0, 0, 0, 1.0),
        makeSeg(w - 1, h - 1, 0, h - 1, 0, 0, 0, 1.0),
    ];
}
let failures = 0;
function check(name, cond, detail) {
    console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? '  [' + detail + ']' : ''));
    if (!cond) failures++;
}
const W = 400, H = 400;
const LIGHT = { x: 60, y: 200 };
const NUM_RAYS = 200000;
const SEED = 12345;

// --- Finding 1: segment medium tracking (reciprocal slab) ---
{
    const wkBase = makeWorker(SEED);
    const cBase = trace(wkBase, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
    const sBase = stats(cBase, W, 250, W - 1);
    const wk = makeWorker(SEED);
    const slab = [
        makeSeg(180, 0, 180, H - 1, 0, 0, 1.0, 1.5),
        makeSeg(220, 0, 220, H - 1, 0, 0, 1.0, 1.5),
    ];
    const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat(slab), lenses: [], numRays: NUM_RAYS });
    const s = stats(c, W, 250, W - 1);
    check('Finding1: glass slab transmits light through both surfaces', s.total > 1000, 'total=' + s.total.toFixed(0));
    const varrRatio = sBase.varr > 0 ? s.varr / sBase.varr : 0;
    check('Finding1: parallel slab preserves collimation (varr ~ baseline)', varrRatio > 0.7 && varrRatio < 1.4,
        'slab=' + s.varr.toFixed(1) + ' base=' + sBase.varr.toFixed(1) + ' ratio=' + varrRatio.toFixed(3));
}

// --- Finding 3: f=0 is exactly flat (no optical power) ---
{
    const wkBase = makeWorker(SEED);
    const cBase = trace(wkBase, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
    const sBase = stats(cBase, W, 250, W - 1);
    const concBase = concentration(cBase, W, 250, 300, 200, 25);

    const wkFlat = makeWorker(SEED);
    const flatLens = { x0: 180, y0: 200, x1: 220, y1: 200, r: 20, f: 0, ior: 1.5, diffuse: 0, reflective: 0, transmissive: 1.0 };
    const cFlat = trace(wkFlat, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [flatLens], numRays: NUM_RAYS });
    const sFlat = stats(cFlat, W, 250, W - 1);
    const concFlat = concentration(cFlat, W, 250, 300, 200, 25);

    const wkConv = makeWorker(SEED);
    const convLens = { x0: 180, y0: 200, x1: 220, y1: 200, r: 20, f: 2500, ior: 1.5, diffuse: 0, reflective: 0, transmissive: 1.0 };
    const cConv = trace(wkConv, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [convLens], numRays: NUM_RAYS });
    const concConv = concentration(cConv, W, 250, 300, 200, 25);

    check('Finding3: flat lens transmits light through', sFlat.total > 500, 'flat total=' + sFlat.total.toFixed(0));
    const flatVarrRatio = sBase.varr > 0 ? sFlat.varr / sBase.varr : 0;
    check('Finding3: flat lens matches no-lens baseline (no power)', flatVarrRatio > 0.7 && flatVarrRatio < 1.4,
        'flat=' + sFlat.varr.toFixed(1) + ' base=' + sBase.varr.toFixed(1) + ' ratio=' + flatVarrRatio.toFixed(3));
    // A converging lens bends light, so its distribution differs from the
    // flat lens (which equals the no-lens baseline). Since flat==baseline is
    // already verified, convex != flat proves the lens has optical power.
    check('Finding3: convex lens differs from flat lens (has power)', Math.abs(concConv - concFlat) > 0.01,
        'conv=' + concConv.toFixed(3) + ' flat=' + concFlat.toFixed(3));
    // Flat lens should NOT concentrate more than baseline.
    check('Finding3: flat lens does not concentrate (no power)', Math.abs(concFlat - concBase) < 0.02,
        'flat=' + concFlat.toFixed(3) + ' base=' + concBase.toFixed(3));
}

// --- Finding 5: concave rim caps are intersected ---
{
    const wk = makeWorker(SEED);
    const concLens = { x0: 180, y0: 200, x1: 220, y1: 200, r: 20, f: -1500, ior: 1.5, diffuse: 0, reflective: 0, transmissive: 1.0 };
    const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [concLens], numRays: NUM_RAYS });
    const s = stats(c, W, 250, W - 1);
    check('Finding5: concave lens transmits light through (caps + surfaces)', s.total > 300, 'total=' + s.total.toFixed(0));
}

console.log(failures === 0 ? '\nALL AUDIT-FIX TESTS PASSED' : '\n' + failures + ' CHECK(S) FAILED');
process.exit(failures === 0 ? 0 : 1);
