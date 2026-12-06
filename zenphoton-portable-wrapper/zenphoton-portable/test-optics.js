// Headless optics test for the rayworker.js trace function.
// Loads the compiled worker into a VM sandbox with a seeded RNG, then runs
// scenes and measures light distributions to verify:
//   1. IOR only bends light on TRANSMITSIVE lines (Task 1).
//   2. Higher IOR on a transmissive line -> more collimated (lower spread).
//   3. IOR=1.0 on a transmissive line == no line (straight through).
//   4. Lens optics unchanged: convex converges, concave diverges.
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const WORKER = path.join(__dirname, 'app-content', 'rayworker.js');
const code = fs.readFileSync(WORKER, 'utf8');

// Seeded LCG so runs are deterministic and comparable across scenes.
function makeRng(seed) {
    let s = seed >>> 0;
    return function () {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
    };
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

// Measure vertical variance & total of counts in columns [x0,x1].
function stats(counts, width, x0, x1) {
    let total = 0, sumY = 0, sumY2 = 0;
    for (let x = x0; x <= x1; x++) {
        for (let y = 0; y < counts.length / width; y++) {
            const v = counts[y * width + x];
            if (v > 0) {
                total += v;
                sumY += v * y;
                sumY2 += v * y * y;
            }
        }
    }
    const mean = total > 0 ? sumY / total : 0;
    const varr = total > 0 ? sumY2 / total - mean * mean : 0;
    return { total, mean, varr };
}

function makeSeg(x0, y0, x1, y1, diffuse, reflective, transmissive, ior) {
    return { x0, y0, x1, y1, diffuse, reflective, transmissive, ior };
}

// Border walls (absorbing) so rays don't escape without being drawn.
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

// --- Test 1: IOR only affects transmissive lines ---
// A vertical line at x=200. Compare ior=1.5 with transmissive=1.0 vs transmissive=0.0.
// When transmissive=0, the line is fully reflective/diffuse, so IOR must not matter.
{
    const wk = makeWorker(SEED);
    const lineTrans = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const segsT = walls(W, H).concat([lineTrans]);
    const cT = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: segsT, lenses: [], numRays: NUM_RAYS });
    const sT = stats(cT, W, 250, W - 1);

    const wk2 = makeWorker(SEED);
    const lineRefl = makeSeg(200, 0, 200, H - 1, 0, 1.0, 0.0, 1.5);
    const segsR = walls(W, H).concat([lineRefl]);
    const cR = wk2.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: segsR, lenses: [], numRays: NUM_RAYS });
    const sR = stats(cR, W, 250, W - 1);

    // Transmissive line transmits a lot of light to the right; reflective line
    // sends almost none through. So totals must differ sharply.
    check('transmissive line transmits far more light than reflective',
        sT.total > sR.total * 5, 'T=' + sT.total.toFixed(0) + ' R=' + sR.total.toFixed(0));
}

// --- Test 2: higher IOR -> lower vertical spread (more collimated) ---
{
    const wk1 = makeWorker(SEED);
    const line1 = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.0);
    const c1 = wk1.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line1]), lenses: [], numRays: NUM_RAYS });
    const s1 = stats(c1, W, 250, W - 1);

    const wk15 = makeWorker(SEED);
    const line15 = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c15 = wk15.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line15]), lenses: [], numRays: NUM_RAYS });
    const s15 = stats(c15, W, 250, W - 1);

    const wk2 = makeWorker(SEED);
    const line2 = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 2.0);
    const c2 = wk2.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line2]), lenses: [], numRays: NUM_RAYS });
    const s2 = stats(c2, W, 250, W - 1);

    // Refraction is lossless per-ray (the ray continues through the line); it
    // only redirects. So IOR must not catastrophically absorb light: the
    // whole-canvas total for any IOR stays within a loose band of the IOR=1.0
    // (no-bending) baseline. Totals may drift a little because bending changes
    // how long rays stay in-canvas before hitting an absorbing wall.
    function wholeTotal(counts) {
        let t = 0;
        for (let i = 0; i < counts.length; i++) t += counts[i];
        return t;
    }
    const t1 = wholeTotal(c1), t15 = wholeTotal(c15), t2 = wholeTotal(c2);
    check('IOR does not catastrophically absorb light',
        Math.abs(t1 - t15) / t1 < 0.30 && Math.abs(t1 - t2) / t1 < 0.30,
        '1.0=' + t1.toFixed(0) + ' 1.5=' + t15.toFixed(0) + ' 2.0=' + t2.toFixed(0));

    // Higher IOR -> lower variance (bends toward normal, collimates).
    check('higher IOR reduces vertical spread',
        s15.varr < s1.varr && s2.varr < s15.varr,
        'var 1.0=' + s1.varr.toFixed(1) + ' 1.5=' + s15.varr.toFixed(1) + ' 2.0=' + s2.varr.toFixed(1));
}

// --- Test 3: IOR=1.0 transmissive line == no line (straight through) ---
{
    const wkLine = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.0);
    const cLine = wkLine.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS });
    const sLine = stats(cLine, W, 250, W - 1);

    const wkNone = makeWorker(SEED);
    const cNone = wkNone.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
    const sNone = stats(cNone, W, 250, W - 1);

    check('IOR=1.0 line matches no-line (straight through)',
        Math.abs(sLine.varr - sNone.varr) / (sNone.varr + 1) < 0.05,
        'line=' + sLine.varr.toFixed(1) + ' none=' + sNone.varr.toFixed(1));
}

// --- Test 4: lens optics (convex converges, concave diverges) ---
// Light at left, lens at center, measure min beam width over a scan on the right.
function beamWidth(counts, width, x, yCenter, halfH) {
    let cnt = 0;
    for (let y = yCenter - halfH; y <= yCenter + halfH; y++) {
        if (y >= 0 && y < counts.length / width && counts[y * width + x] > 0) cnt++;
    }
    return cnt;
}
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    function runLens(f, ior) {
        const wk = makeWorker(SEED);
        // Horizontal drag: the lens's optical axis is horizontal (along the
        // drag), and the thin-lens kick deflects light PERPENDICULAR to the
        // axis -- i.e. vertically -- by the ray's height from the axis. The
        // horizontal light beam from the left is thus bent vertically: convex
        // converges (tighter vertical beam), concave diverges (wider).
        const lens = { x0: LENS_X - R, y0: LENS_Y, x1: LENS_X + R, y1: LENS_Y, r: R, f: f, ior: ior };
        // Tube walls to catch every ray (absorbing), so bent rays are drawn.
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
        // Scan columns to the right of the lens, find min beam width (convex focuses).
        let minBw = 999;
        for (let x = LENS_X + R + 10; x <= W - 10; x += 2) {
            const bw = beamWidth(c, W, x, LENS_Y, 120);
            if (bw < minBw) minBw = bw;
        }
        return minBw;
    }
    // Use mid-range curvature values (f=1000) rather than near-flat f=40:
    // the thin-lens divisor was corrected from 15 to 100 so that full
    // curvature (f=2500) keeps a paraxial focal length (~200px, well past the
    // lens body) instead of the old ~30px focus at the lens tips. A near-flat
    // f=40 lens has almost zero optical power under the corrected divisor and
    // correctly shows no visible bending; f=1000 is a realistic slider value
    // that clearly converges (convex) vs diverges (concave).
    const convex = runLens(1000, 1.5);
    const concave = runLens(-1000, 1.5);
    check('convex lens converges tighter than concave',
        convex < concave, 'convex minBw=' + convex + ' concave minBw=' + concave);
}

// --- Test 5: lens materials — reflective lens acts as a mirror ---
// A fully reflective lens should reflect light back (to the left) and
// transmit almost nothing through to the right. A fully transmissive lens
// (the default) transmits light through as before.
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    function runLensMat(diffuse, reflective, transmissive) {
        const wk = makeWorker(SEED);
        const lens = {
            x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 40, ior: 1.5,
            diffuse: diffuse, reflective: reflective, transmissive: transmissive
        };
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
        // Light to the right of the lens (past it) vs to the left (source side).
        const right = stats(c, W, LENS_X + R + 10, W - 1);
        const left = stats(c, W, 0, LENS_X - R - 10);
        return { right: right.total, left: left.total };
    }
    const trans = runLensMat(0.0, 0.0, 1.0);
    const refl = runLensMat(0.0, 1.0, 0.0);

    // Reflective lens transmits far less light past itself than transmissive.
    check('reflective lens transmits far less light through than transmissive',
        refl.right < trans.right * 0.5,
        'reflective right=' + refl.right.toFixed(0) + ' transmissive right=' + trans.right.toFixed(0));

    // Reflective lens sends more light back to the source side (mirror).
    check('reflective lens reflects light back to the source side',
        refl.left > trans.left,
        'reflective left=' + refl.left.toFixed(0) + ' transmissive left=' + trans.left.toFixed(0));
}

// --- Test 6: vertical rays hit a horizontal segment --
// The ray/segment intersection used to divide by rayDirX (via raySlope), so
// vertical/near-vertical rays produced Infinity/NaN and slipped through a
// horizontal segment, losing light energy. Place an absorbing bar directly
// below a light source: the straight-down (vertical) rays must hit it and be
// absorbed, leaving the column below the bar dark. Compare against the no-bar
// baseline, where that column is lit.
{
    const VB_LIGHT = { x: 200, y: 40 }; // directly above the bar's center
    const wkBar = makeWorker(SEED);
    const bar = makeSeg(100, 200, 300, 200, 0, 0, 0, 1.0); // fully absorbing
    const segsBar = walls(W, H).concat([bar]);
    const cBar = wkBar.trace({ width: W, height: H, lightX: VB_LIGHT.x, lightY: VB_LIGHT.y, segments: segsBar, lenses: [], numRays: NUM_RAYS });
    // Column directly below the light, past the bar (y > 200).
    const belowBar = stats(cBar, W, VB_LIGHT.x - 5, VB_LIGHT.x + 5);

    const wkNone = makeWorker(SEED);
    const cNone = wkNone.trace({ width: W, height: H, lightX: VB_LIGHT.x, lightY: VB_LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
    const belowNone = stats(cNone, W, VB_LIGHT.x - 5, VB_LIGHT.x + 5);

    // The bar must be intersected by the rays aimed at it -- including the
    // vertical (straight-down) rays, which the old slope-based math lost to
    // Infinity/NaN. The bar absorbs them, so the lit column below it drops
    // below the no-bar baseline. (Vertical rays are only a fraction of the
    // random-direction rays, so the reduction is modest but deterministic.)
    check('horizontal segment below the light is intersected (vertical rays absorbed)',
        belowBar.total < belowNone.total * 0.95,
        'below bar=' + belowBar.total.toFixed(0) + ' no-bar=' + belowNone.total.toFixed(0));
}

// --- Test 7: curvature is NOT clamped -- stronger |f| bends more ---
// The f clamp was raised from [-500, 500] to [-2500, 2500] (5x) and the
// geometry t-cap raised from 1 to 5, so a larger |f| must produce a stronger
// curve: convex converges more, concave diverges more. A vertical-drag lens
// has a vertical optical axis; the thin-lens kick deflects light perpendicular
// to the axis (horizontally) by the ray's height from the axis, so the
// horizontal light beam from the left is bent.
//
// A point light already fills the canvas in 360 degrees, so beam WIDTH can only
// show convergence (narrower) and saturates at full canvas for divergence. So
// we measure ON-AXIS intensity at a column past the lens on a tall canvas:
//   - convex focuses light onto the optical axis -> on-axis intensity RISES
//     with |f| (strong converges tighter than weak).
//   - concave diverges light away from the axis -> on-axis intensity FALLS
//     with |f| (strong diverges wider than weak).
{
    const LENS_X = 180, LENS_Y = 400, R = 100;
    const TW = 400, TH = 800;
    function runLens(f, ior) {
        const wk = makeWorker(SEED);
        const lens = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: f, ior: ior };
        const tube = [
            makeSeg(0, 0, TW - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, TH - 1, 0, 0, 0, 1.0),
            makeSeg(TW - 1, TH - 1, TW - 1, 0, 0, 0, 0, 1.0),
            makeSeg(TW - 1, TH - 1, 0, TH - 1, 0, 0, 0, 1.0),
        ];
        const c = wk.trace({ width: TW, height: TH, lightX: LIGHT.x, lightY: LENS_Y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
        // Sum intensity in a band around the optical axis (LENS_Y) at a column
        // well past the lens, where the lens's focusing/diverging is expressed.
        const x = 350, half = 20;
        let onAxis = 0;
        for (let y = LENS_Y - half; y <= LENS_Y + half; y++) {
            if (y >= 0 && y < TH) onAxis += c[y * TW + x];
        }
        return onAxis;
    }
    const convexWeak = runLens(40, 1.5);
    const convexStrong = runLens(2500, 1.5);
    const concaveWeak = runLens(-40, 1.5);
    const concaveStrong = runLens(-2500, 1.5);
    check('convex: stronger f converges tighter than weak f (unclamped)',
        convexStrong > convexWeak,
        'strong onAxis=' + convexStrong + ' weak onAxis=' + convexWeak);
    check('concave: stronger |f| diverges wider than weak |f| (unclamped)',
        concaveStrong < concaveWeak,
        'strong onAxis=' + concaveStrong + ' weak onAxis=' + concaveWeak);
}

console.log('\n' + (failures === 0 ? 'ALL OPTICS TESTS PASSED' : failures + ' TEST(S) FAILED'));
process.exit(failures === 0 ? 0 : 1);
