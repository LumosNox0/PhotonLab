// Serialization test: verify share-link blob round-trips segment IOR (v2)
// and stays backward-compatible with v1 (lenses, no segment IOR) and v0.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Compile the renderer source directly so this test is self-contained and
// passes from a clean checkout -- it previously read a fixture from /tmp that
// no repository script created, so it failed until the fixture was made by hand.
const coffee = require(path.join(__dirname, 'node_modules', 'coffee-script'));
const js = coffee.compile(
    fs.readFileSync(path.join(__dirname, 'app-patches', 'src', 'zen-renderer.coffee'), 'utf8'),
    { bare: true }
);

// Minimal stubs so the module loads without a real DOM/Worker.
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
let failures = 0;
function check(name, cond, detail) {
    console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? '  [' + detail + ']' : ''));
    if (!cond) failures++;
}

// Build a renderer-like object with the fields the serialization methods use.
function makeRenderer(segments, lenses, w, h, lightX, lightY, exposure, lightColor, dispersion) {
    const r = Object.create(Renderer.prototype);
    r.segments = segments;
    r.lenses = lenses || [];
    r.width = w; r.height = h;
    r.lightX = lightX; r.lightY = lightY;
    r.exposure = exposure;
    r.lightColor = lightColor || [1.0, 1.0, 1.0];
    r.bandCount = dispersion === undefined ? 6 : (dispersion ? 6 : 1);
    r.accurateDispersion = true;
    // Stub out the worker-driven clear() so serialization can be tested headless.
    r.clear = function () {};
    return r;
}

const segs = [
    new Segment(10, 20, 100, 200, 0.2, 0.3, 0.5, 1.7),
    new Segment(5, 5, 50, 50, 1.0, 0.0, 0.0, 1.5),
];
const lenses = [{ x0: 60, y0: 100, x1: 140, y1: 100, r: 40, f: 30, ior: 1.5,
    diffuse: 0.1, reflective: 0.7, transmissive: 0.2 }];
const r = makeRenderer(segs, lenses, 300, 200, 150, 100, 0.5, [1.0, 0.5, 0.25], true);

// --- v5 round-trip preserves segment IOR + lens IOR + lens materials + light color + dispersion ---
const blob = r.getStateBlob();
check('blob version byte is 6', blob.charCodeAt(0) === 6, 'got ' + blob.charCodeAt(0));

const r2 = makeRenderer([], [], 0, 0, 0, 0, 0);
r2.setStateBlob(blob);
check('v3 round-trip: segment count', r2.segments.length === 2, 'got ' + r2.segments.length);
check('v3 round-trip: seg0 ior', Math.abs(r2.segments[0].ior - 1.7) < 0.01, 'got ' + r2.segments[0].ior);
check('v3 round-trip: seg0 diffuse', Math.abs(r2.segments[0].diffuse - 0.2) < 0.01, 'got ' + r2.segments[0].diffuse);
check('v3 round-trip: seg1 ior (default 1.5)', Math.abs(r2.segments[1].ior - 1.5) < 0.01, 'got ' + r2.segments[1].ior);
check('v3 round-trip: lens count', r2.lenses.length === 1, 'got ' + r2.lenses.length);
check('v3 round-trip: lens ior', Math.abs(r2.lenses[0].ior - 1.5) < 0.01, 'got ' + r2.lenses[0].ior);
check('v3 round-trip: lens f', r2.lenses[0].f === 30, 'got ' + r2.lenses[0].f);
check('v3 round-trip: lens x0', r2.lenses[0].x0 === 60, 'got ' + r2.lenses[0].x0);
check('v3 round-trip: lens y0', r2.lenses[0].y0 === 100, 'got ' + r2.lenses[0].y0);
check('v3 round-trip: lens x1', r2.lenses[0].x1 === 140, 'got ' + r2.lenses[0].x1);
check('v3 round-trip: lens y1', r2.lenses[0].y1 === 100, 'got ' + r2.lenses[0].y1);
check('v3 round-trip: lens r', r2.lenses[0].r === 40, 'got ' + r2.lenses[0].r);
check('v3 round-trip: lens diffuse', Math.abs(r2.lenses[0].diffuse - 0.1) < 0.01, 'got ' + r2.lenses[0].diffuse);
check('v3 round-trip: lens reflective', Math.abs(r2.lenses[0].reflective - 0.7) < 0.01, 'got ' + r2.lenses[0].reflective);
check('v3 round-trip: lens transmissive', Math.abs(r2.lenses[0].transmissive - 0.2) < 0.01, 'got ' + r2.lenses[0].transmissive);
check('v3 round-trip: dimensions', r2.width === 300 && r2.height === 200, r2.width + 'x' + r2.height);
check('v3 round-trip: light', r2.lightX === 150 && r2.lightY === 100, r2.lightX + ',' + r2.lightY);
check('v5 round-trip: light color preserved',
    Math.abs(r2.lightColor[0] - 1.0) < 0.01 && Math.abs(r2.lightColor[1] - 0.5) < 0.01 && Math.abs(r2.lightColor[2] - 0.25) < 0.01,
    'rgb=' + r2.lightColor.join(','));
check('v5 round-trip: band count preserved', r2.bandCount === 6, 'bandCount=' + r2.bandCount);
check('v5 round-trip: accurate dispersion preserved', r2.accurateDispersion === true, 'accurateDispersion=' + r2.accurateDispersion);
check('v6 round-trip: quality preserved (default medium=2)', r2.quality === 2, 'quality=' + r2.quality);

// --- Segment default ior when omitted ---
const segNoIor = new Segment(0, 0, 1, 1, 0, 0, 0);
check('Segment default ior is 1.5', Math.abs(segNoIor.ior - 1.5) < 0.01, 'got ' + segNoIor.ior);

// --- v2 backward compat: a v2 blob (lenses, no lens materials) still decodes,
//     with lenses defaulting to fully transmissive (plain glass) ---
function encodeV2(segments, lenses, w, h, lightX, lightY, exposure) {
    const bytes = [];
    const push8 = (v) => bytes.push(String.fromCharCode(v | 0));
    const push8F = (v) => push8(Math.max(0, Math.min(255, (v * 255) | 0)));
    const push16 = (v) => { push8(((v | 0) >> 8) & 0xFF); push8((v | 0) & 0xFF); };
    push8(2);
    push16(w); push16(h); push16(lightX); push16(lightY); push8F(exposure);
    push16(segments.length);
    for (const s of segments) {
        push16(s.x0); push16(s.y0); push16(s.x1); push16(s.y1);
        push8F(s.diffuse); push8F(s.reflective); push8F(s.transmissive);
        push8F(s.ior - 1.0);
    }
    push16(lenses.length);
    for (const l of lenses) {
        push16(l.x); push16(l.y); push16(l.r); push16(l.f); push8F(l.ior - 1.0);
    }
    return bytes.join('');
}
const v2Blob = encodeV2(segs, [{ x: 100, y: 100, r: 40, f: 30, ior: 1.5 }], 300, 200, 150, 100, 0.5);
const r3 = makeRenderer([], [], 0, 0, 0, 0, 0);
r3.setStateBlob(v2Blob);
check('v2 blob decodes (version dispatch)', r3.segments.length === 2 && r3.lenses.length === 1,
    'segs=' + r3.segments.length + ' lenses=' + r3.lenses.length);
check('v2 decode: seg0 ior preserved', Math.abs(r3.segments[0].ior - 1.7) < 0.01, 'got ' + r3.segments[0].ior);
check('v2 decode: lens ior preserved', Math.abs(r3.lenses[0].ior - 1.5) < 0.01, 'got ' + r3.lenses[0].ior);
check('v2 decode: lens material defaults to transmissive',
    Math.abs(r3.lenses[0].transmissive - 1.0) < 0.01 && Math.abs(r3.lenses[0].reflective) < 0.01,
    'trans=' + r3.lenses[0].transmissive + ' refl=' + r3.lenses[0].reflective);
check('v2 decode: old centre+radius lens synthesizes drag endpoints',
    r3.lenses[0].x0 === 60 && r3.lenses[0].y0 === 100 && r3.lenses[0].x1 === 140 && r3.lenses[0].y1 === 100,
    'x0=' + r3.lenses[0].x0 + ' y0=' + r3.lenses[0].y0 + ' x1=' + r3.lenses[0].x1 + ' y1=' + r3.lenses[0].y1);

// --- v1 backward compat: encode a v1-style blob (no segment ior) and decode ---
// v1 layout: version=1, then segments (11 bytes each, no ior), then lenses.
function encodeV1(segments, lenses, w, h, lightX, lightY, exposure) {
    const bytes = [];
    const push8 = (v) => bytes.push(String.fromCharCode(v | 0));
    const push8F = (v) => push8(Math.max(0, Math.min(255, (v * 255) | 0)));
    const push16 = (v) => { push8(((v | 0) >> 8) & 0xFF); push8((v | 0) & 0xFF); };
    push8(1);
    push16(w); push16(h); push16(lightX); push16(lightY); push8F(exposure);
    push16(segments.length);
    for (const s of segments) {
        push16(s.x0); push16(s.y0); push16(s.x1); push16(s.y1);
        push8F(s.diffuse); push8F(s.reflective); push8F(s.transmissive);
    }
    push16(lenses.length);
    for (const l of lenses) {
        push16(l.x); push16(l.y); push16(l.r); push16(l.f); push8F(l.ior - 1.0);
    }
    return bytes.join('');
}
const v1Blob = encodeV1(segs, [{ x: 100, y: 100, r: 40, f: 30, ior: 1.5 }], 300, 200, 150, 100, 0.5);
const r4 = makeRenderer([], [], 0, 0, 0, 0, 0);
r4.setStateBlob(v1Blob);
check('v1 blob decodes (version dispatch)', r4.segments.length === 2 && r4.lenses.length === 1,
    'segs=' + r4.segments.length + ' lenses=' + r4.lenses.length);
check('v1 decode: seg0 ior defaults to 1.5', Math.abs(r4.segments[0].ior - 1.5) < 0.01, 'got ' + r4.segments[0].ior);
check('v1 decode: lens ior preserved', Math.abs(r4.lenses[0].ior - 1.5) < 0.01, 'got ' + r4.lenses[0].ior);
check('v1 decode: lens material defaults to transmissive',
    Math.abs(r4.lenses[0].transmissive - 1.0) < 0.01, 'got ' + r4.lenses[0].transmissive);
check('v1 decode: old centre+radius lens synthesizes drag endpoints',
    r4.lenses[0].x0 === 60 && r4.lenses[0].y0 === 100 && r4.lenses[0].x1 === 140 && r4.lenses[0].y1 === 100,
    'x0=' + r4.lenses[0].x0 + ' y0=' + r4.lenses[0].y0 + ' x1=' + r4.lenses[0].x1 + ' y1=' + r4.lenses[0].y1);

// --- v3 backward compat: a v3 blob (no light color / dispersion fields) still
//     decodes, defaulting to white light with dispersion off ---
function encodeV3(segments, lenses, w, h, lightX, lightY, exposure) {
    const bytes = [];
    const push8 = (v) => bytes.push(String.fromCharCode(v | 0));
    const push8F = (v) => push8(Math.max(0, Math.min(255, (v * 255) | 0)));
    const push16 = (v) => { push8(((v | 0) >> 8) & 0xFF); push8((v | 0) & 0xFF); };
    push8(3);
    push16(w); push16(h); push16(lightX); push16(lightY); push8F(exposure);
    push16(segments.length);
    for (const s of segments) {
        push16(s.x0); push16(s.y0); push16(s.x1); push16(s.y1);
        push8F(s.diffuse); push8F(s.reflective); push8F(s.transmissive);
        push8F(s.ior - 1.0);
    }
    push16(lenses.length);
    for (const l of lenses) {
        push16(l.x0); push16(l.y0); push16(l.x1); push16(l.y1);
        push16(l.r); push16(l.f); push8F(l.ior - 1.0);
        push8F(l.diffuse || 0); push8F(l.reflective || 0); push8F(l.transmissive || 1);
    }
    return bytes.join('');
}
const v3Blob = encodeV3(segs, lenses, 300, 200, 150, 100, 0.5);
const r5 = makeRenderer([], [], 0, 0, 0, 0, 0);
r5.setStateBlob(v3Blob);
check('v3 blob decodes (version dispatch)', r5.segments.length === 2 && r5.lenses.length === 1,
    'segs=' + r5.segments.length + ' lenses=' + r5.lenses.length);
check('v3 decode: defaults to white light',
    Math.abs(r5.lightColor[0] - 1.0) < 0.01 && Math.abs(r5.lightColor[1] - 1.0) < 0.01 && Math.abs(r5.lightColor[2] - 1.0) < 0.01,
    'rgb=' + r5.lightColor.join(','));
check('v3 decode: defaults to dispersion off', r5.bandCount === 1, 'bandCount=' + r5.bandCount);

console.log('\n' + (failures === 0 ? 'ALL SERIALIZATION TESTS PASSED' : failures + ' TEST(S) FAILED'));
process.exit(failures === 0 ? 0 : 1);
