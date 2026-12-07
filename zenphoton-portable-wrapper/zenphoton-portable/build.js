'use strict';
// Build step for the wrapper.
//
// The upstream app ships its compiled bundles (zenphoton.js, rayworker.js,
// rayworker-asm.js) as gitignored build artifacts produced by its own
// build.sh (`coffee -c/-p | jsmin`). The CI workflow compiles them in a
// separate job and drops them into app-content via an artifact download, but
// there was no equivalent step for a local build. As a result, a local
// `npm run dist` produced an app whose app-content contained only the
// .coffee sources: index.html's <script src='photonlab.js'> 404'd, the app
// never initialized, and the upstream #notsupported fallback -- the generic
// "your browser isn't supported" message -- was shown. That message is
// misleading: it is not about browser support, it is the app failing to load.
// (The main bundle is named photonlab.js in this wrapper; the upstream name
// zenphoton.js is kept only for the upstream build references above.)
//
// This script reproduces upstream build.sh (using the JS API of the
// coffee-script and jsmin devDependencies) so a local build produces a working
// app. Run it directly, or via `npm run build` / `npm run dist` / `npm start`.

const fs = require('fs');
const path = require('path');

let coffee;
let jsmin;
try {
  coffee = require('coffee-script');
  jsmin = require('jsmin').jsmin;
} catch (_) {
  console.error('[BUILD] Build dependencies are missing.');
  console.error('[BUILD] Run `npm install` first (needs devDependencies: coffee-script, jsmin).');
  process.exit(1);
}

const ROOT = path.join(__dirname, 'app-content');
const SRC = path.join(ROOT, 'src');
// Patch overlay: app-patches/ holds our modified sources (lenses, IOR
// refraction, ctrl+drag, materials, dynamic sizing, two-pane UI). It is the
// source of truth for those files; everything else comes from upstream
// html/. build.js applies the overlay onto app-content/ before compiling, so
// both local and CI builds always include the patches. app-patches/ only
// contains the files we changed, so copying it is a sparse overlay.
const PATCHES = path.join(__dirname, 'app-patches');

function applyPatches() {
  if (!fs.existsSync(PATCHES)) {
    console.warn('[BUILD] No app-patches/ directory; building upstream sources unchanged.');
    return;
  }
  const patchSrc = path.join(PATCHES, 'src');
  if (fs.existsSync(patchSrc)) {
    for (const name of fs.readdirSync(patchSrc)) {
      fs.copyFileSync(path.join(patchSrc, name), path.join(SRC, name));
      console.log(`[BUILD] applied patch: src/${name}`);
    }
  }
  // Overlay the patched index.html (two-pane UI, IOR slider, lens controls).
  const patchIndex = path.join(PATCHES, 'index.html');
  if (fs.existsSync(patchIndex)) {
    fs.copyFileSync(patchIndex, path.join(ROOT, 'index.html'));
    console.log('[BUILD] applied patch: index.html');
  }
}

function read(name) {
  return fs.readFileSync(path.join(SRC, name), 'utf8');
}

// Match upstream `coffee -c -p` / `coffee -p -s`: compile with the default
// wrapping (no --bare). The stdin form used by build.sh is byte-identical to
// compile() of the concatenated sources.
function compile(code) {
  return coffee.compile(code, {});
}

function write(name, contents) {
  const out = path.join(ROOT, name);
  fs.writeFileSync(out, contents);
  console.log(`[BUILD] wrote ${path.relative(process.cwd(), out)} (${contents.length} bytes)`);
}

function build() {
  if (!fs.existsSync(SRC)) {
    console.error('[BUILD] app-content/src is missing.');
    console.error('[BUILD] Populate app-content with the upstream html/ directory first');
    console.error('[BUILD] (e.g. clone billyoc/zenphoton and copy its html/* into app-content),');
    console.error('[BUILD] then run `npm run build`.');
    process.exit(1);
  }

  // Apply the patch overlay before compiling, so the sources read below
  // include our lenses / IOR / ctrl+drag / materials / sizing / UI changes.
  // This runs after the upstream-content check (which needs app-content/src to
  // exist) but before any source reads, so the patched files are what gets
  // compiled.
  applyPatches();

  const header = read('header.js');

  // Worker thread (plain JS version): header + compiled worker-noasm.coffee
  let rayworker = jsmin(header + compile(read('worker-noasm.coffee')));
  write('rayworker.js', rayworker);

  // Worker thread (asm.js version): header + asm core + compiled asm shell
  let rayworkerAsm = jsmin(header + read('worker-asm-core.js') + compile(read('worker-asm-shell.coffee')));
  write('rayworker-asm.js', rayworkerAsm);

  // Main file: header + jQuery + hotkeys + asm feature test + all app CoffeeScript
  let main = jsmin(
    header +
    read('jquery-1.9.1.min.js') +
    read('jquery.hotkeys.js') +
    read('asmjs-feature-test.js') +
    compile(
      read('zen-renderer.coffee') +
      read('zen-widgets.coffee') +
      read('zen-ui.coffee') +
      read('zen-setup.coffee')
    )
  );
  write('photonlab.js', main);

  console.log('[BUILD] Done.');
}

build();
