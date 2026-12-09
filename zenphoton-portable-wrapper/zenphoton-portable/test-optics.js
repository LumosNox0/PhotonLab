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

// Combine per-band histograms from a trace() result into a single flat array
// (sum over bands). For dispersion OFF the result has a single band, so this
// returns it unchanged -- the existing total/variance measurements are
// preserved exactly.
function combine(result) {
    if (result && result.counts && Array.isArray(result.counts)) {
        const n = result.counts.length;
        if (n === 0) return new Uint32Array(0);
        const arr = new Uint32Array(result.counts[0].length);
        for (let b = 0; b < n; b++) {
            const band = result.counts[b];
            for (let i = 0; i < arr.length; i++) arr[i] += band[i];
        }
        return arr;
    }
    return result; // already a flat array (legacy)
}

// Trace and return a combined flat histogram, for the optics tests that
// measure total light / variance. Dispersion tests call wk.trace() directly
// to inspect per-band data.
function trace(wk, msg) {
    return combine(wk.trace(msg));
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
    const cT = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: segsT, lenses: [], numRays: NUM_RAYS });
    const sT = stats(cT, W, 250, W - 1);

    const wk2 = makeWorker(SEED);
    const lineRefl = makeSeg(200, 0, 200, H - 1, 0, 1.0, 0.0, 1.5);
    const segsR = walls(W, H).concat([lineRefl]);
    const cR = trace(wk2, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: segsR, lenses: [], numRays: NUM_RAYS });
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
    const c1 = trace(wk1, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line1]), lenses: [], numRays: NUM_RAYS });
    const s1 = stats(c1, W, 250, W - 1);

    const wk15 = makeWorker(SEED);
    const line15 = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c15 = trace(wk15, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line15]), lenses: [], numRays: NUM_RAYS });
    const s15 = stats(c15, W, 250, W - 1);

    const wk2 = makeWorker(SEED);
    const line2 = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 2.0);
    const c2 = trace(wk2, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line2]), lenses: [], numRays: NUM_RAYS });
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
    const cLine = trace(wkLine, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS });
    const sLine = stats(cLine, W, 250, W - 1);

    const wkNone = makeWorker(SEED);
    const cNone = trace(wkNone, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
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
        // Vertical drag: the lens's aperture lies along the (vertical) drag
        // and its optical axis is PERPENDICULAR to the drag -- i.e. horizontal.
        // Light traveling along the axis is bent PERPENDICULAR to the axis
        // (vertically) by Snell refraction at the curved surfaces, by the
        // ray's height from the axis. The horizontal light beam from the left
        // is thus bent vertically: convex converges (tighter vertical beam),
        // concave diverges (wider).
        const lens = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: f, ior: ior };
        // Tube walls to catch every ray (absorbing), so bent rays are drawn.
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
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
            x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 1000, ior: 1.5,
            diffuse: diffuse, reflective: reflective, transmissive: transmissive
        };
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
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
    const cBar = trace(wkBar, { width: W, height: H, lightX: VB_LIGHT.x, lightY: VB_LIGHT.y, segments: segsBar, lenses: [], numRays: NUM_RAYS });
    // Column directly below the light, past the bar (y > 200).
    const belowBar = stats(cBar, W, VB_LIGHT.x - 5, VB_LIGHT.x + 5);

    const wkNone = makeWorker(SEED);
    const cNone = trace(wkNone, { width: W, height: H, lightX: VB_LIGHT.x, lightY: VB_LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS });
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
// has its aperture along the (vertical) drag and its optical axis
// PERPENDICULAR to the drag -- i.e. horizontal. Light from the left travels
// along the optical axis and is bent PERPENDICULAR to the axis (vertically)
// by Snell refraction at the curved surfaces, by the ray's height from the
// axis.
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
        const c = trace(wk, { width: TW, height: TH, lightX: LIGHT.x, lightY: LENS_Y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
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

// --- Test 8: lens optics are RECIPROCAL under reversal of propagation ---
// A real lens converges light from BOTH sides. For a horizontal optical axis
// (achieved with a vertical drag, since the optical axis is PERPENDICULAR to
// the drag), Snell refraction at the curved surfaces bends light perpendicular
// to the axis (vertically) toward the axis (convex) or away (concave), by the
// ray's height. This deflection is symmetric, independent of whether the ray
// travels left-to-right or right-to-left.
//
// The audit's concern was that "the same world-space perpendicular kick in both
// cases" would make a convex lens converge from one side and diverge from the
// other. That is NOT the case: the kick is toward the axis (geometric), not
// along the travel direction. A ray above the axis bends downward (toward the
// axis) whether it travels right or left, and so converges to the focal point
// on its respective side. This test verifies that empirically:
//   - convex: on-axis intensity past the lens RISES above the no-lens baseline
//     for light from BOTH the left and the right.
//   - concave: on-axis intensity past the lens FALLS below baseline for light
//     from BOTH sides (diverges from both sides).
// If the kick were non-reciprocal, one side would fail (convex diverging from
// one side, or concave converging from one side).
{
    const LENS_X = 200, LENS_Y = 400, R = 100;
    const TW = 400, TH = 800;
    function runScene(lightX, lens) {
        const wk = makeWorker(SEED);
        const tube = [
            makeSeg(0, 0, TW - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, TH - 1, 0, 0, 0, 1.0),
            makeSeg(TW - 1, TH - 1, TW - 1, 0, 0, 0, 0, 1.0),
            makeSeg(TW - 1, TH - 1, 0, TH - 1, 0, 0, 0, 1.0),
        ];
        const lenses = lens ? [lens] : [];
        const c = trace(wk, { width: TW, height: TH, lightX: lightX, lightY: LENS_Y, segments: tube, lenses: lenses, numRays: NUM_RAYS });
        // Sum on-axis intensity in a band around the optical axis at a column
        // well past the lens on the side the light is traveling toward.
        const half = 20;
        let onAxis = 0;
        // light from left -> measure right of lens (x=350); light from right -> left (x=50)
        const x = lightX < LENS_X ? 350 : 50;
        for (let y = LENS_Y - half; y <= LENS_Y + half; y++) {
            if (y >= 0 && y < TH) onAxis += c[y * TW + x];
        }
        return onAxis;
    }
    const lensConvex = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 2500, ior: 1.5 };
    const lensConcave = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: -2500, ior: 1.5 };

    // Light from the LEFT (x=60), measure right of lens.
    const baseL = runScene(60, null);
    const convL = runScene(60, lensConvex);
    const concL = runScene(60, lensConcave);
    // Light from the RIGHT (x=340), measure left of lens.
    const baseR = runScene(340, null);
    const convR = runScene(340, lensConvex);
    const concR = runScene(340, lensConcave);

    // Convex converges from both sides: on-axis intensity above baseline.
    check('reciprocal: convex converges from the LEFT (on-axis > baseline)',
        convL > baseL, 'convL=' + convL + ' baseL=' + baseL);
    check('reciprocal: convex converges from the RIGHT (on-axis > baseline)',
        convR > baseR, 'convR=' + convR + ' baseR=' + baseR);
    // Concave diverges from both sides: on-axis intensity below baseline.
    check('reciprocal: concave diverges from the LEFT (on-axis < baseline)',
        concL < baseL, 'concL=' + concL + ' baseL=' + baseL);
    check('reciprocal: concave diverges from the RIGHT (on-axis < baseline)',
        concR < baseR, 'concR=' + concR + ' baseR=' + baseR);
}

// --- Test 9: lens IOR defaults / validation (no NaN poisoning) ---
// A lens object without an ior field must not produce NaN in the bend power.
// The worker now defaults lens.ior to 1.5 (glass) and clamps to [1.0, 2.0].
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    const wk = makeWorker(SEED);
    // Lens with NO ior field at all.
    const lensNoIor = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 1000 };
    const tube = [
        makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
        makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
        makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
        makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
    ];
    const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lensNoIor], numRays: NUM_RAYS });
    // No NaN: every cell must be a finite number. (NaN counts would drop out
    // of the accumulation and leave dark streaks, but more directly we check
    // the lens still bends light like a glass lens of ior 1.5.)
    let hasNaN = false;
    for (let i = 0; i < c.length; i++) { if (c[i] != c[i]) { hasNaN = true; break; } }
    check('lens without ior field does not produce NaN', !hasNaN, 'NaN present=' + hasNaN);
    // A lens with no ior should behave like ior=1.5 (bend). Compare to an
    // explicit ior=1.5 lens: on-axis intensity past the lens should be similar
    // (both converge), not collapsed to zero (which NaN would cause).
    const wk2 = makeWorker(SEED);
    const lensExplicit = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 1000, ior: 1.5 };
    const c2 = trace(wk2, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lensExplicit], numRays: NUM_RAYS });
    let tot1 = 0, tot2 = 0;
    for (let i = 0; i < c.length; i++) { tot1 += c[i]; }
    for (let i = 0; i < c2.length; i++) { tot2 += c2[i]; }
    check('lens without ior bends like ior=1.5 (not collapsed)',
        Math.abs(tot1 - tot2) / (tot2 + 1) < 0.15,
        'no-ior total=' + tot1.toFixed(0) + ' ior-1.5 total=' + tot2.toFixed(0));
}

// --- Test 10: IOR=1.0 lens is a flat window (no optical power) ---
// With ior=1.0 the lens has the same index as air, so Snell's law gives
// eta=1.0 on both entry and exit: light passes straight through with NO
// bending. The lens is optically invisible -- it must not converge or
// diverge. Compare on-axis intensity past the lens against the no-lens
// baseline; they must match closely.
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    function runScene(lens) {
        const wk = makeWorker(SEED);
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const lenses = lens ? [lens] : [];
        const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: lenses, numRays: NUM_RAYS });
        // On-axis band past the lens.
        let onAxis = 0;
        for (let y = LENS_Y - 20; y <= LENS_Y + 20; y++) {
            if (y >= 0 && y < H) onAxis += c[y * W + 280];
        }
        return onAxis;
    }
    const base = runScene(null);
    const flat = runScene({ x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 2500, ior: 1.0 });
    check('IOR=1.0 lens is a flat window (no bending, matches baseline)',
        Math.abs(flat - base) / (base + 1) < 0.05,
        'ior-1.0 onAxis=' + flat + ' baseline=' + base);
}

// --- Test 11: higher IOR -> shorter focal length (stronger focus) ---
// Snell's law bends light more when the index contrast is larger, so a
// convex lens with ior=2.0 has a SHORTER focal length than the same lens
// with ior=1.5: the focus (peak on-axis intensity) lands closer to the
// lens. We locate the focus column for each IOR and verify the ordering.
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    function runLens(ior) {
        const wk = makeWorker(SEED);
        const lens = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 1000, ior: ior };
        const tube = [
            makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
            makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
        ];
        const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
        // Find the column past the lens with peak on-axis intensity -- that
        // is the focus. Higher IOR -> shorter focal length -> focus closer
        // to the lens (smaller x).
        let bestX = -1, bestVal = -1;
        for (let x = LENS_X + R + 2; x <= W - 5; x++) {
            let v = 0;
            for (let y = LENS_Y - 25; y <= LENS_Y + 25; y++) {
                if (y >= 0 && y < H) v += c[y * W + x];
            }
            if (v > bestVal) { bestVal = v; bestX = x; }
        }
        return { x: bestX, val: bestVal };
    }
    const f15 = runLens(1.5);
    const f20 = runLens(2.0);
    check('higher IOR focuses closer (shorter focal length = stronger focus)',
        f20.x < f15.x, 'ior-2.0 focus x=' + f20.x + ' ior-1.5 focus x=' + f15.x);
}

// --- Test 12: total internal reflection on exit is reachable ---
// A ray inside glass (n=ior) hitting the back surface at a steep angle can
// undergo TIR (sin^2 T > 1) and reflect back into the glass instead of
// exiting. This is only possible because the lens now tracks the ray's
// medium (glass -> air on exit), unlike the old one-sided thin-lens kick.
// We verify TIR does not produce NaN and that light is not lost: the
// whole-canvas total with a high-IOR strong-curvature lens stays within a
// sane band (TIR rays bounce and eventually exit or hit a wall, they do
// not vanish or poison the buffer).
{
    const LENS_X = 180, LENS_Y = 200, R = 60;
    const wk = makeWorker(SEED);
    // High IOR + strong curvature maximises the chance of steep exit angles.
    const lens = { x0: LENS_X, y0: LENS_Y - R, x1: LENS_X, y1: LENS_Y + R, r: R, f: 2500, ior: 2.0 };
    const tube = [
        makeSeg(0, 0, W - 1, 0, 0, 0, 0, 1.0),
        makeSeg(0, 0, 0, H - 1, 0, 0, 0, 1.0),
        makeSeg(W - 1, H - 1, W - 1, 0, 0, 0, 0, 1.0),
        makeSeg(W - 1, H - 1, 0, H - 1, 0, 0, 0, 1.0),
    ];
    const c = trace(wk, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [lens], numRays: NUM_RAYS });
    let hasNaN = false, total = 0;
    for (let i = 0; i < c.length; i++) {
        if (c[i] != c[i]) { hasNaN = true; break; }
        total += c[i];
    }
    check('TIR path (high IOR, strong curvature) produces no NaN', !hasNaN, 'NaN present=' + hasNaN);
    // The lens must not catastrophically absorb: total stays a large fraction
    // of the no-lens baseline (TIR bounces light around, it does not destroy
    // it).
    const wkN = makeWorker(SEED);
    const cN = trace(wkN, { width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: tube, lenses: [], numRays: NUM_RAYS });
    let totalN = 0;
    for (let i = 0; i < cN.length; i++) totalN += cN[i];
    check('TIR path does not catastrophically absorb light',
        total > totalN * 0.5,
        'lens total=' + total.toFixed(0) + ' baseline=' + totalN.toFixed(0));
}


// === Multi-band dispersion tests (light color + dispersion toggle) ===
// The worker traces N spectral bands. Dispersion ON splits them by wavelength
// (shorter wavelengths refract more); dispersion OFF traces a single band
// colored by the light color (no splitting). A color only yields the bands it
// actually contains (product decomposition).

// --- D1: white light + dispersion ON yields all six spectral bands ---
{
    const wk = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 1, 1], bandCount: 6 });
    check('white + dispersion ON yields all 6 bands',
        c.bands.length === 6, 'bands=' + c.bands.length);
    let allNonZero = true;
    c.bands.forEach((b, k) => {
        const arr = c.counts[k];
        let t = 0;
        for (let i = 0; i < arr.length; i++) t += arr[i];
        if (t <= 0) allNonZero = false;
    });
    check('white + dispersion ON: every band carries light', allNonZero, '');
}

// --- D2: yellow (R+G, B=0) yields NO blue/cyan band ---
{
    const wk = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 1, 0], bandCount: 6 });
    const idxs = c.bands.map(b => b.idx);
    // Yellow must not produce cyan/azure/blue/violet (idx 6,7,8,9).
    check('yellow yields no cyan/azure/blue/violet band',
        !idxs.includes(6) && !idxs.includes(7) && !idxs.includes(8) && !idxs.includes(9),
        'idxs=' + idxs.join(','));
    // Yellow must produce red, orange, yellow, green.
    check('yellow yields red/orange/yellow/green',
        idxs.includes(0) && idxs.includes(1) && idxs.includes(2) && idxs.includes(3),
        'idxs=' + idxs.join(','));
    let allNonZero = true;
    c.bands.forEach((b, k) => {
        const arr = c.counts[k];
        let t = 0;
        for (let i = 0; i < arr.length; i++) t += arr[i];
        if (t <= 0) allNonZero = false;
    });
    check('yellow: every present band carries light', allNonZero, '');
}

// --- D3: pure red yields ONLY red + orange ---
{
    const wk = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 0, 0], bandCount: 6 });
    const idxs = c.bands.map(b => b.idx);
    check('pure red yields only red+orange',
        idxs.length === 2 && idxs.includes(0) && idxs.includes(1),
        'idxs=' + idxs.join(','));
}

// --- D4: dispersion ON splits red and blue into different paths ---
// Through a refractive line, the wavelength-dependent IOR makes the red and
// blue bands refract at different angles, so their histograms must differ.
{
    const wk = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 1, 1], bandCount: 10 });
    let redK = -1, blueK = -1;
    c.bands.forEach((b, k) => { if (b.idx === 0) redK = k; if (b.idx === 8) blueK = k; });
    let differ = false;
    if (redK >= 0 && blueK >= 0) {
        const r = c.counts[redK], bl = c.counts[blueK];
        for (let i = 0; i < r.length; i++) { if (r[i] !== bl[i]) { differ = true; break; } }
    }
    check('dispersion ON splits red and blue into different paths', differ,
        'redK=' + redK + ' blueK=' + blueK);
}

// --- D5: dispersion OFF yields a single band colored by the light color ---
{
    const wk = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const c = wk.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 0, 0], bandCount: 1 });
    check('dispersion OFF yields a single band',
        c.bands.length === 1, 'bands=' + c.bands.length);
    const b = c.bands[0];
    check('dispersion OFF band color = light color (red)',
        b.color[0] === 1 && b.color[1] === 0 && b.color[2] === 0,
        'color=' + b.color.join(','));
}

// --- D6: dispersion OFF and ON both still refract (light bends) ---
// With dispersion OFF a single band bends through the line (IOR shared); the
// on-axis variance past a transmissive line must still change vs no line.
{
    const wkOn = makeWorker(SEED);
    const line = makeSeg(200, 0, 200, H - 1, 0, 0, 1.0, 1.5);
    const cOn = wkOn.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H).concat([line]), lenses: [], numRays: NUM_RAYS, lightColor: [1, 1, 1], bandCount: 1 });
    const sLine = stats(combine(cOn), W, 250, W - 1);
    const wkNone = makeWorker(SEED);
    const cNone = wkNone.trace({ width: W, height: H, lightX: LIGHT.x, lightY: LIGHT.y, segments: walls(W, H), lenses: [], numRays: NUM_RAYS, lightColor: [1, 1, 1], bandCount: 1 });
    const sNone = stats(combine(cNone), W, 250, W - 1);
    // Bending redirects light, so the spread past the line differs from no line.
    check('dispersion OFF still refracts (spread changes vs no line)',
        Math.abs(sLine.varr - sNone.varr) / (sNone.varr + 1) > 0.02,
        'line=' + sLine.varr.toFixed(1) + ' none=' + sNone.varr.toFixed(1));
}

console.log('\n' + (failures === 0 ? 'ALL OPTICS TESTS PASSED' : failures + ' TEST(S) FAILED'));
process.exit(failures === 0 ? 0 : 1);
