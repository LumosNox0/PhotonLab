// E2E simulation of the production fill-in pipeline:
//  batch worker traces -> renderer forwards accumulate -> interactive worker
//  accumulates -> renderer posts render -> pixels returned.
// Verifies the counts actually accumulate across multiple batches (the
// progressive "fill-in" behavior the user reports broken).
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
const WALLS = [
    { x0: 0, y0: 0, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: W - 1, y1: 0, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
    { x0: W - 1, y0: H - 1, x1: 0, y1: H - 1, diffuse: 0, reflective: 0, transmissive: 0, ior: 1.5 },
];
function scene(dispersion, cookie, job) {
    return {
        job: job,
        width: W, height: H, lightX: 100, lightY: 75, exposure: 0.5,
        lightColor: [1.0, 1.0, 1.0], bandCount: dispersion ? 6 : 1,
        segments: WALLS, lenses: [], numRays: 4000, cookie: cookie,
    };
}

function lum(pixels) {
    let total = 0;
    for (let i = 0; i < pixels.length; i += 4) total += pixels[i] + pixels[i + 1] + pixels[i + 2];
    return total;
}

let failures = 0;
function check(name, cond, detail) {
    if (cond) {
        console.log(`  PASS  ${name}`);
    } else {
        failures++;
        console.log(`  FAIL  ${name}  ${detail || ''}`);
    }
}

for (const dispersion of [false, true]) {
    console.log(`\n=== Dispersion ${dispersion ? 'ON' : 'OFF'} ===`);
    // Interactive worker (accumulator + renderer)
    const interactive = makeWorker(11);
    // Batch worker (trace only)
    const batch = makeWorker(22);

    const mode = dispersion ? 'dispersion' : 'single-band';

    // 1) firstTrace -- initializes accumulator, renders first image
    let firstMsg = null;
    interactive.postMessage = (m) => { if (m.job === 'render' || m.job === 'firstTrace') firstMsg = m; };
    interactive.job_firstTrace(scene(dispersion, 1, 'firstTrace'));
    check('firstTrace produces pixels', firstMsg && firstMsg.pixels && firstMsg.pixels.byteLength > 0,
        'no pixel buffer');
    const lum1 = firstMsg ? lum(new Uint8ClampedArray(firstMsg.pixels)) : 0;
    console.log(`  firstTrace luminance: ${lum1}`);

    // 2) Five batch traces, each forwarded to the interactive worker's
    //    accumulate -- exactly what the renderer does on 'trace' messages.
    let prevLum = lum1;
    let grew = false;
    for (let i = 0; i < 5; i++) {
        let traceMsg = null;
        batch.postMessage = (m) => { if (m.job === 'trace') traceMsg = m; };
        batch.job_trace(scene(dispersion, 1, 'trace'));
        check(`batch ${i} trace returns counts`, traceMsg && traceMsg.counts,
            'no counts in trace message');
        if (!traceMsg) break;

        // Renderer forwards with job: 'accumulate', transfer list = counts
        interactive.job_accumulate(Object.assign({}, traceMsg, { job: 'accumulate' }));

        // Renderer then asks for an async render
        let renderMsg = null;
        interactive.postMessage = (m) => { if (m.job === 'render') renderMsg = m; };
        interactive.job_render(scene(dispersion, 1, 'render'));
        const l = renderMsg ? lum(new Uint8ClampedArray(renderMsg.pixels)) : 0;
        console.log(`  after batch ${i}: luminance ${l} (was ${prevLum}), raysTraced=${interactive.raysTraced}`);
        if (l > prevLum + 1) grew = true;
        prevLum = l;
    }
    check('fill-in: luminance grows across batches', grew,
        'luminance did not increase after accumulating more rays');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
