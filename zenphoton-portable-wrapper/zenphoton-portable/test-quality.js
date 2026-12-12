// test-quality.js
// Verifies Phase 1 quality/stats/error-reporting features:
//   1. setQuality() clamps to [1,3] and calls clear().
//   2. kQualityFactors are defined and applied in firstTrace/startBatchJobs.
//   3. getStats() returns correct counts (segments, lenses, quality, rays, fps).
//   4. getState() returns 9 elements with quality at index 8.
//   5. setState() accepts 9 elements and sets quality.
//   6. Blob v6 encodes and decodes quality.
//   7. Worker error message handler decrements _numPending.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const coffee = require(path.join(__dirname, 'node_modules', 'coffee-script'));
const js = coffee.compile(
    fs.readFileSync(path.join(__dirname, 'app-patches', 'src', 'zen-renderer.coffee'), 'utf8'),
    { bare: true }
);

const sandbox = {
    document: { getElementById: () => null },
    Worker: function () { return { addEventListener: () => {}, postMessage: () => {} }; },
    Uint8ClampedArray, Uint32Array, Uint8Array,
    Math, Date, console,
    $: function () { return { extend: (a, b) => Object.assign(a, b), bind: () => {}, click: () => {}, hotkey: () => {}, button: () => { return { click: () => {} }; } }; },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInNewContext(js, sandbox);

const { Renderer, Segment } = sandbox;
let pass = 0, fail = 0;
function check(name, cond, detail) {
    console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? '  [' + detail + ']' : ''));
    if (cond) pass++; else fail++;
}

function makeRenderer(segments, lenses, w, h, lightX, lightY, exposure) {
    const r = Object.create(Renderer.prototype);
    r.segments = segments || [];
    r.lenses = lenses || [];
    r.width = w; r.height = h;
    r.lightX = lightX; r.lightY = lightY;
    r.exposure = exposure || 0.5;
    r.lightColor = [1.0, 1.0, 1.0];
    r.bandCount = 6;
    r.accurateDispersion = true;
    r.lightIntensity = 1.0;
    r.histogram = new Float32Array(w * h * 3);
    r.imgData = { data: new Uint8ClampedArray(w * h * 4) };
    r.clear = function () {};
    // Initialize quality (constructor doesn't run with Object.create).
    r.quality = 2;
    r.lastRenderTimeMs = 0;
    r.lastFPS = 0;
    r.lastRenderTimestamp = 0;
    r.startTime = new Date();
    return r;
}

const segs = [
    new Segment(10, 20, 100, 200, 0.2, 0.3, 0.5, 1.7),
    new Segment(5, 5, 50, 50, 1.0, 0.0, 0.0, 1.5),
];
const lensList = [{ x0: 60, y0: 100, x1: 140, y1: 100, r: 40, f: 30, ior: 1.5,
    diffuse: 0.1, reflective: 0.7, transmissive: 0.2 }];

const r = makeRenderer(segs, lensList, 300, 200, 150, 100, 0.5);

// --- 1. setQuality clamps and clears ---
let clearCalled = false;
r.clear = function () { clearCalled = true; };

r.setQuality(0);
check('setQuality(0) clamps to 1', r.quality === 1, 'quality=' + r.quality);
check('setQuality(0) calls clear()', clearCalled, 'clear was called');

r.setQuality(5);
check('setQuality(5) clamps to 3', r.quality === 3, 'quality=' + r.quality);

r.setQuality(2);
check('setQuality(2) sets medium', r.quality === 2, 'quality=' + r.quality);

// --- 2. Quality factors defined and used ---
const rendererSrc = fs.readFileSync(path.join(__dirname, 'app-patches', 'src', 'zen-renderer.coffee'), 'utf8');
check('kQualityFactors defined', rendererSrc.indexOf('kQualityFactors = [0.3, 1.0, 2.5]') !== -1);
check('firstTrace uses kQualityFactors', rendererSrc.indexOf('kQualityFactors[@quality - 1]') !== -1);
check('startBatchJobs uses kQualityFactors', (rendererSrc.match(/kQualityFactors\[@quality - 1\]/g) || []).length >= 2,
    'occurrences=' + (rendererSrc.match(/kQualityFactors\[@quality - 1\]/g) || []).length);

// --- 3. getStats returns correct counts ---
r.quality = 2;
r.raysTraced = 12345;
r.raySpeed = 99999;
r.lastRenderTimeMs = 42;
r.lastFPS = 24;
const stats = r.getStats();
check('getStats: segmentCount', stats.segmentCount === 2, 'segs=' + stats.segmentCount);
check('getStats: lensCount', stats.lensCount === 1, 'lenses=' + stats.lensCount);
check('getStats: quality', stats.quality === 2, 'quality=' + stats.quality);
check('getStats: raysTraced', stats.raysTraced === 12345, 'rays=' + stats.raysTraced);
check('getStats: renderTimeMs', stats.renderTimeMs === 42, 'time=' + stats.renderTimeMs);
check('getStats: fps', stats.fps === 24, 'fps=' + stats.fps);

// --- 4. getState returns 10 elements (lightIntensity added) ---
const stateArr = r.getState();
check('getState returns 10 elements', stateArr.length === 10, 'len=' + stateArr.length);
check('getState[9] is quality', stateArr[9] === 2, 'quality=' + stateArr[9]);

// --- 5. setState accepts 9 elements ---
const r2 = makeRenderer([], [], 300, 200, 150, 100, 0.5);
r2.setState(stateArr);
check('setState sets quality', r2.quality === 2, 'quality=' + r2.quality);

// --- 6. Blob v8 encodes/decodes quality ---
r.quality = 3;
const blob = r.getStateBlob();
check('blob version byte is 8', blob.charCodeAt(0) === 8, 'got ' + blob.charCodeAt(0));

const r3 = makeRenderer([], [], 300, 200, 0, 0, 0.5);
r3.setStateBlob(blob);
check('v8 blob decodes quality=3', r3.quality === 3, 'quality=' + r3.quality);

// --- 7. v0-v5 default quality to 2 ---
check('v0-v5 default quality to 2',
    rendererSrc.indexOf('@quality = 2 unless @quality') !== -1);

// --- 8. Worker error handling: renderer has error listener and error msg handler ---
check('renderer handles error message', rendererSrc.indexOf("msg.job == 'error'") !== -1 || rendererSrc.indexOf("msg.job === 'error'") !== -1);
check('renderer has worker error listener', rendererSrc.indexOf("addEventListener 'error'") !== -1);

// --- 9. Worker-side try/catch in worker-noasm.coffee ---
const workerSrc = fs.readFileSync(path.join(__dirname, 'app-patches', 'src', 'worker-noasm.coffee'), 'utf8');
check('worker has try/catch in onmessage', workerSrc.indexOf('try') !== -1 && workerSrc.indexOf('catch e') !== -1);
check('worker posts error message', workerSrc.indexOf("'job': 'error'") !== -1);

// --- 10. Phase 2: Light intensity ---
check('lightIntensity field exists', rendererSrc.indexOf('@lightIntensity') !== -1);
check('setLightIntensity method exists', rendererSrc.indexOf('setLightIntensity:') !== -1);
check('lightIntensity in sceneMessage', rendererSrc.indexOf('lightIntensity: @lightIntensity') !== -1);
check('worker reads lightIntensity', workerSrc.indexOf('msg.lightIntensity') !== -1);

// --- 11. Phase 2: Segment color ---
check('Segment has color param', rendererSrc.indexOf('@color = [1.0, 1.0, 1.0]') !== -1);
check('cloneSegment preserves color', rendererSrc.indexOf('s.color or [1.0, 1.0, 1.0]') !== -1);
check('worker reads segment color', workerSrc.indexOf('s.color or [1.0, 1.0, 1.0]') !== -1);
check('worker applies segment color tint', workerSrc.indexOf('rayCr *= closestSeg.cr') !== -1);
check('worker scales histogram by ray color', workerSrc.indexOf('colorScale') !== -1);

// --- 12. Phase 2: Multiple lights ---
check('renderer has lights array', rendererSrc.indexOf('@lights = []') !== -1);
check('sceneMessage includes lights', rendererSrc.indexOf('lights: @lights') !== -1);
check('worker handles multiple lights', workerSrc.indexOf('msg.lights') !== -1);
check('worker loops over lights', workerSrc.indexOf('for light in allLights') !== -1);

// --- 13. Phase 2: Blob v8 with segment color ---
check('blob format is v8', rendererSrc.indexOf('formatVersion = 8') !== -1);
check('v8 segment color encoding', rendererSrc.indexOf('push8F(segColor[0] or 1.0)') !== -1);
check('v8 decoder handles segment color', rendererSrc.indexOf('segStride') !== -1);

// --- 14. Phase 2: Selection helpers ---
const uiSrc = fs.readFileSync(path.join(__dirname, 'app-patches', 'src', 'zen-ui.coffee'), 'utf8');
check('UI has selectAt method', uiSrc.indexOf('selectAt:') !== -1);
check('UI has pointToSegmentDist', uiSrc.indexOf('pointToSegmentDist:') !== -1);
check('UI has deleteSelected', uiSrc.indexOf('deleteSelected:') !== -1);
check('UI has duplicateSelected', uiSrc.indexOf('duplicateSelected:') !== -1);
check('UI has refreshObjectList', uiSrc.indexOf('refreshObjectList:') !== -1);
check('UI has collapsible sections', uiSrc.indexOf('toggleSection:') !== -1);
check('UI has A key for accurate dispersion', uiSrc.indexOf("key == 'a'") !== -1);

console.log('');
console.log(pass + ' passed, ' + fail + ' failed');
process.exit(fail > 0 ? 1 : 0);
