// Headless init test for the Renderer initialization flow.
//
// Loads the compiled zen-renderer.coffee (bare, no jQuery bundle) into a VM
// sandbox with mocked browser globals and drives the exact sequence that
// previously broke: clear()/firstTrace()/asyncRender() called before resize()
// had set up @walls. Those used to throw inside sceneMessage() (@walls
// undefined) AFTER incrementing the interactive worker's _numPending, stranding
// it at 1 and blocking all later rendering (no light, no drawing, no sliders).
//
// This test verifies that:
//   1. clear()/firstTrace()/asyncRender() before resize() (no walls) are safe
//      no-ops: _numPending stays 0 and no message is posted.
//   2. After resize() sets up walls, clear() sends a firstTrace and the worker
//      replies, leaving _numPending back at 0.
//   3. Slider-driven setExposure()/asyncRender() works after init.
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const coffee = require(path.join(__dirname, 'node_modules', 'coffee-script'));
const SRC = path.join(__dirname, 'app-patches', 'src', 'zen-renderer.coffee');
const code = coffee.compile(fs.readFileSync(SRC, 'utf8'), { bare: true });

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log('PASS - ' + name + (detail ? '  [' + detail + ']' : '')); }
    else { fail++; console.log('FAIL - ' + name + (detail ? '  [' + detail + ']' : '')); }
}

// Minimal jQuery: the Renderer only uses $.extend (in sceneMessage).
function makeJQuery() {
    function $() { return { css: function () { return this; } }; }
    $.extend = function (target, src) {
        if (src && typeof src === 'object') {
            for (const k in src) target[k] = src[k];
        }
        return target;
    };
    $.fn = {};
    return $;
}

// Mock 2D canvas context.
function makeCtx() {
    return {
        putImageData: function () {},
        getImageData: function (x, y, w, h) {
            return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
        },
        beginPath: function () {}, moveTo: function () {}, lineTo: function () {},
        arc: function () {}, stroke: function () {}, setLineDash: function () {},
        strokeStyle: '', lineWidth: 0, globalAlpha: 1,
    };
}

// Mock canvas element. A real display:none canvas reports clientWidth/Height
// of 0, which is what triggers the resize() guard; model that faithfully.
function makeCanvas(w, h, hidden) {
    const cv = {
        clientWidth: hidden ? 0 : w,
        clientHeight: hidden ? 0 : h,
        width: 0, height: 0,
        style: { display: hidden ? 'none' : 'block' },
        addEventListener: function () {},
        getContext: function () { return makeCtx(); },
    };
    cv.setHidden = function (h2) {
        cv.style.display = h2 ? 'none' : 'block';
        cv.clientWidth = h2 ? 0 : w;
        cv.clientHeight = h2 ? 0 : h;
    };
    return cv;
}

// Mock Worker: records posted messages and replies asynchronously so the
// renderer's message handler runs end-to-end.
function makeWorker() {
    const w = {
        _numPending: 0,
        _cookie: 0,
        posted: [],
        _listeners: [],
        _reachedZero: false,
        addEventListener: function (ev, fn) { if (ev === 'message') this._listeners.push(fn); },
        postMessage: function (msg, transfer) {
            this.posted.push(msg);
            const self = this;
            setTimeout(function () {
                if (msg.job === 'firstTrace' || msg.job === 'render' || msg.job === 'trace') {
                    const reply = {
                        job: msg.job,
                        cookie: msg.cookie,
                        raysTraced: msg.numRays || 1000,
                        pixels: new Uint8ClampedArray(msg.width * msg.height * 4).buffer,
                        counts: new Uint32Array(msg.width * msg.height).buffer,
                    };
                    for (const fn of self._listeners) fn({ target: self, data: reply });
                    if (self._numPending === 0) self._reachedZero = true;
                }
            }, 0);
        },
    };
    return w;
}

function buildSandbox(canvas) {
    const $ = makeJQuery();
    const sandbox = {
        document: {
            getElementById: function () { return canvas; },
            createElement: function () { return { style: {} }; },
            addEventListener: function () {},
        },
        window: { addEventListener: function () {} },
        requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
        $: $,
        jQuery: $,
        Worker: function () { return makeWorker(); },
        Uint8ClampedArray: Uint8ClampedArray,
        Uint32Array: Uint32Array,
        Math: Math,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        console: console,
    };
    vm.createContext(sandbox);
    vm.runInNewContext(code, sandbox);
    return sandbox;
}

// --- Test 1: pre-resize calls are safe no-ops ---
(function () {
    const canvas = makeCanvas(300, 200, true); // hidden -> resize() is a no-op
    const { Renderer } = buildSandbox(canvas);
    const r = new Renderer('histogramImage');

    check('hidden canvas -> resize() skipped (no walls)', r.walls === undefined);

    r.clear();
    check('clear() before walls: no-op, _numPending stays 0',
        r.interactive._numPending === 0, '_numPending=' + r.interactive._numPending);

    r.firstTrace();
    check('firstTrace() before walls: no-op, _numPending stays 0',
        r.interactive._numPending === 0, '_numPending=' + r.interactive._numPending);

    r.asyncRender();
    check('asyncRender() before walls: no-op, _numPending stays 0',
        r.interactive._numPending === 0, '_numPending=' + r.interactive._numPending);

    check('no messages posted before walls exist',
        r.interactive.posted.length === 0, 'posted=' + r.interactive.posted.length);

    // redraw() and toDataURL() touch @ctx/@pixelImage, which only exist after
    // resize() runs. They must be safe no-ops before that, not throw.
    let redrawThrew = false, toDataURLThrew = false;
    try { r.redraw(); } catch (e) { redrawThrew = true; }
    try { r.toDataURL('image/png'); } catch (e) { toDataURLThrew = true; }
    check('redraw() before resize: safe no-op, does not throw', !redrawThrew);
    check('toDataURL() before resize: safe no-op, does not throw', !toDataURLThrew);
})();

// --- Test 2: after resize(), clear() renders and _numPending returns to 0 ---
(function () {
    const canvas = makeCanvas(300, 200, true);
    const { Renderer } = buildSandbox(canvas);
    const r = new Renderer('histogramImage');

    // Reveal the canvas (simulate fadeIn) so resize() sets up the scene.
    canvas.style.display = 'block';
    canvas.clientWidth = 300; canvas.clientHeight = 200;
    r.resize();

    check('resize() with visible canvas sets up walls', !!r.walls, 'walls=' + (r.walls && r.walls.length + ' segs'));
    check('resize() sets up pixelImage', !!r.pixelImage);
    check('resize() centers the light source', r.lightX === 150 && r.lightY === 100, 'light=' + r.lightX + ',' + r.lightY);
    check('resize() creates 4 default border walls', r.walls && r.walls.length === 4, 'walls=' + (r.walls && r.walls.length));

    r.clear();
    check('clear() after walls posts a firstTrace',
        r.interactive.posted.some(m => m.job === 'firstTrace'),
        'posted=' + JSON.stringify(r.interactive.posted.map(m => m.job)));

    setTimeout(function () {
        check('after worker reply, _numPending returned to 0 at least once (not stuck)',
            r.interactive._reachedZero === true, '_numPending=' + r.interactive._numPending);
        check('after worker reply, raysTraced is set',
            typeof r.raysTraced === 'number' && r.raysTraced > 0, 'raysTraced=' + r.raysTraced);

        // Test 3: slider-driven setExposure posts an async render.
        r.setExposure(0.7);
        check('setExposure (slider) posts an async render after init',
            r.interactive.posted.some(m => m.job === 'render'),
            'posted=' + JSON.stringify(r.interactive.posted.map(m => m.job)));

        finish();
    }, 50);
})();

function finish() {
    console.log('');
    if (fail === 0) {
        console.log('ALL INIT TESTS PASSED');
        process.exit(0);
    } else {
        console.log(fail + ' INIT TEST(S) FAILED');
        process.exit(1);
    }
}
