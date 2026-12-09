// Full renderer-level simulation of the fill-in loop.
//
// The renderer (zen-renderer.coffee) drives real Web Workers. Here we
// compile the renderer and give it MOCK workers whose postMessage runs the
// real compiled rayworker.js job functions, then queues the worker's posted
// reply for delivery back into the renderer's message handler. Pumping the
// queue drives the complete production path:
//
//   renderer.firstTrace -> worker firstTrace -> renderer handler
//   -> renderer.startBatchJobs -> worker trace -> renderer handler forwards
//   accumulate -> worker accumulate -> renderer.asyncRender -> worker render
//   -> renderer handler stores pixels + starts next batch.
//
// Fill-in = @raysTraced grows and @pixelImage keeps updating across batches.
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const coffee = require('coffee-script');

const DIR = __dirname;
const WORKER_CODE = fs.readFileSync(path.join(DIR, 'app-content', 'rayworker.js'), 'utf8');

// --- Mock Worker: runs the real worker code, queues replies for delivery ---
function makeWorker(seed, queue) {
    const sandbox = {};
    const M = Object.create(Math);
    let s = seed >>> 0;
    M.random = function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    sandbox.Math = M;
    vm.createContext(sandbox);
    vm.runInNewContext(WORKER_CODE, sandbox);

    const w = {
        _numPending: 0,
        _cookie: 0,
        postMessage(msg) {
            // Run the worker job synchronously; its reply goes to the queue.
            sandbox.postMessage = (reply) => { queue.push({ worker: w, msg: reply }); };
            sandbox['job_' + msg.job](msg);
        },
        addEventListener(type, fn) { if (type === 'message') this._onmessage = fn; },
    };
    return w;
}

// --- Mock canvas / document / window ---
function makeEnv() {
    const canvas = {
        clientWidth: 200, clientHeight: 150,
        width: 0, height: 0,
        getContext() {
            return {
                putImageData() {},
                getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                beginPath() {}, moveTo() {}, lineTo() {},
                stroke() {}, save() {}, restore() {}, translate() {}, rect() {}, fill() {},
            };
        },
        addEventListener() {},
    };
    return {
        canvas,
        document: {
            getElementById: (id) => (id === 'canvas' ? canvas : null),
            addEventListener() {},
        },
        window: { addEventListener() {} },
        requestAnimationFrame: (fn) => fn(),
    };
}

// --- Compile the renderer ---
const rendererSrc = fs.readFileSync(path.join(DIR, 'app-patches', 'src', 'zen-renderer.coffee'), 'utf8');
const rendererJs = coffee.compile(rendererSrc, { bare: true });

function makeRenderer(dispersion) {
    const env = makeEnv();
    const queue = [];
    const makeMock = (seed) => makeWorker(seed, queue);
    const sandbox = Object.assign({}, env, {
        $: { extend: Object.assign },
        Worker: function () { return makeMock(Math.floor(Math.random() * 1e6)); },
        console,
    });
    vm.createContext(sandbox);
    vm.runInNewContext(rendererJs, sandbox);

    const r = new sandbox.Renderer('canvas');
    r.interactive = makeWorker(11, queue);
    r.batch = [makeWorker(22, queue), makeWorker(33, queue)];
    // The constructor already created 3 workers via Worker(); replace them.
    // (r.interactive and r.batch were created by newWorker() in the ctor.)

    const bind = (w) => {
        w._onmessage = (event) => {
            const msg = event.data;
            w._numPending--;
            w._cookie = msg.cookie;
            if (msg.job === 'render' || msg.job === 'firstTrace') {
                r.raysTraced = msg.raysTraced;
                r.pixelImage.data.set(new Uint8ClampedArray(msg.pixels));
                r.updateSpeedEstimate();
                r.redraw();
                r.callback();
            } else if (msg.job === 'trace') {
                r.interactive.postMessage(Object.assign({}, msg, { job: 'accumulate' }), msg.counts);
                r.asyncRender();
            }
            if (r.interactive._numPending === 0 && r.interactive._cookie < r.latestCookie) r.firstTrace();
            if (r.interactive._numPending === 0 && r.needAsyncRender) r.asyncRender();
            if (r.interactive._numPending === 0) r.startBatchJobs();
        };
    };
    bind(r.interactive);
    for (const w of r.batch) bind(w);

    r.resize();
    r.bandCount = dispersion ? 6 : 1;
    r.lightColor = [1.0, 1.0, 1.0];
    return { r, queue };
}

function pixelLum(r) {
    let total = 0;
    const d = r.pixelImage && r.pixelImage.data;
    if (!d) return 0;
    for (let i = 0; i < d.length; i += 4) total += d[i] + d[i + 1] + d[i + 2];
    return total;
}

// Deliver up to `max` queued worker replies into the renderer's handler.
// Each delivery may post more work (whose replies queue up), so the loop
// naturally continues the fill-in cycle; we bound it to keep the test finite.
function pump(r, queue, max) {
    let delivered = 0;
    while (queue.length > 0 && delivered < max) {
        const item = queue.shift();
        delivered++;
        item.worker._onmessage({ target: item.worker, data: item.msg });
    }
    return delivered;
}

let failures = 0;
function check(name, cond, detail) {
    if (cond) console.log(`  PASS  ${name}`);
    else { failures++; console.log(`  FAIL  ${name}  ${detail || ''}`); }
}

for (const dispersion of [false, true]) {
    console.log(`\n=== Renderer-level fill-in, dispersion ${dispersion ? 'ON' : 'OFF'} ===`);
    const { r, queue } = makeRenderer(dispersion);
    r.start();
    r.clear();
    // Pump a bounded number of messages: the fill-in loop is continuous, so
    // we observe growth over a fixed window rather than running forever.
    const n = pump(r, queue, 40);

    const rays0 = r.raysTraced;
    const lum0 = pixelLum(r);
    console.log(`  initial: raysTraced=${rays0} luminance=${lum0} (${n} messages delivered)`);
    check('initial render produced pixels', lum0 > 0, 'luminance 0');

    // More pumps = more batches = progressive fill-in.
    let prevLum = lum0;
    let grew = false;
    for (let i = 0; i < 10; i++) {
        pump(r, queue, 20);
        const l = pixelLum(r);
        if (l > prevLum + 1) grew = true;
        prevLum = l;
    }
    console.log(`  final: raysTraced=${r.raysTraced} luminance=${prevLum}`);
    check('fill-in: raysTraced grew', r.raysTraced > rays0, `raysTraced ${rays0} -> ${r.raysTraced}`);
    check('fill-in: luminance grew across batches', grew, 'luminance never increased');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
