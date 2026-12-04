# Zen Photon Garden – portable Windows x64 wrapper

Wrapper only. The upstream app (https://github.com/billyoc/zenphoton, `html/` directory) is fetched and built
in CI; nothing from upstream is stored in this repo. The repo's `app-patches/` directory holds our modifications
to the upstream sources, and `build.js` applies that overlay onto the freshly-fetched upstream `html/` before
compiling — so the packaged app includes the patches (lenses, IOR refraction, ctrl+drag placement, materials,
dynamic sizing, two-pane UI).

## The "your browser isn't supported" message

This is an **Electron shell hosting the upstream web app** — the app itself was written for browsers, so it
carries a `browserSupported()` check and a `#notsupported` fallback. Electron is Chromium, so the check normally
passes. The message shows whenever the app fails to initialize, and its default text hides the real cause.

The most common real cause in this wrapper: the compiled bundles (`zenphoton.js`, `rayworker.js`,
`rayworker-asm.js`) were missing. Upstream ships them as gitignored build artifacts; a local build that skipped
the compile step ended up with `app-content/` containing only `.coffee` sources, so `index.html`'s
`<script src='zenphoton.js'>` 404'd, the app never ran, and the fallback showed. `npm run build` / `npm run dist`
now compile those bundles, which fixes this.

To see the **actual** error (console errors, load failures, renderer crashes), run the app **from a terminal**
and watch for `[RENDERER ERROR]` lines.

## Build (CI)
1. Create a new GitHub repo, push these files to `main`.
2. Actions -> "build-windows-portable" -> Run workflow (optionally set an upstream ref/SHA).
3. Download the `ZenPhotonGarden-win-x64-portable` artifact, unzip, run `ZenPhotonGarden/ZenPhotonGarden.exe`.

The workflow builds the upstream app in one job, then packages it in a second job. `npm run dist` runs the local
build step (`build.js`) before packaging, so the packaged app always has the compiled bundles.

## Build (local)
The wrapper repo does not store the upstream app; provide it first:

```sh
# 1. Fetch the upstream app's html/ into app-content
git clone https://github.com/billyoc/zenphoton /tmp/zenphoton
cp -r /tmp/zenphoton/html/* app-content/

# 2. Install and build the bundles (compiles .coffee -> zenphoton.js etc.)
npm install
npm run build        # or: npm run dist   (build + package)

# 3. Run in dev, or package:
npm start            # dev: builds, then launches Electron
npm run dist         # builds, then produces dist/win-unpacked/
```

`npm run build` (`build.js`) reproduces upstream `build.sh` using the `coffee-script` and `jsmin`
devDependencies, then **applies the `app-patches/` overlay** onto `app-content/` before compiling, so the
generated bundles (`zenphoton.js`, `rayworker.js`, `rayworker-asm.js`) always include the patches.

## Manual smoke test
A smoke test (`--smoke-test` flag + `smoke.js`) verifies the app initializes (workers spawn, canvas renders).
It is **not** run in CI; use it manually:

```sh
ci/smoke.ps1 -Exe dist/win-unpacked/ZenPhotonGarden.exe -Report smoke-report.json
```

## Status
UNTESTED against a real Windows run in this environment. The build step (`build.js`) is verified to produce
syntactically valid, symbol-complete bundles (`zenphoton.js`, `rayworker.js`, `rayworker-asm.js`). The first
successful end-to-end Windows run is the real test.

## Known assumptions to verify on first run
- `build.sh` / `build.js` work with `coffee-script@1.12.7` + `jsmin` and leave output in `app-content/`.
- Upstream license (no LICENSE file was visible in the repo root listing).
- Electron is pinned to 33.2.1 for determinism; bump to a currently supported release.
- `window.prompt()` (used by the app's "Share link…" button) is disabled in Electron renderers. A preload
  (`preload.js`) overrides it to show a native dialog via the main process, so the share link works.
- No package-lock.json committed; generate one after the first successful `npm install`.
