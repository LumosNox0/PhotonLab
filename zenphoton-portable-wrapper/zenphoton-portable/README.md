# Zen Photon Garden – portable Windows x64 wrapper

Wrapper only. The upstream app (https://github.com/billyoc/zenphoton, `html/` directory) is fetched and built
unmodified in CI; nothing from upstream is stored in this repo.

## Use
1. Create a new GitHub repo, push these files to `main`.
2. Actions -> "build-windows-portable" -> Run workflow (optionally set an upstream ref/SHA).
3. Download the `ZenPhotonGarden-win-x64-portable` artifact, unzip, run `ZenPhotonGarden/ZenPhotonGarden.exe`.
   Also read the `smoke-report` artifact and the job summary (license check, external URL audit).

## Status
UNTESTED. Written without being able to run the upstream build or a Windows build. The first CI run is the test.
The workflow only publishes the ZIP if the in-CI smoke test passes against the extracted ZIP.

## Known assumptions to verify on first run
- `build.sh` works with apt `jsmin` + npm `coffee-script@1.12.7` on Ubuntu and leaves output in `html/`.
- Upstream license (no LICENSE file was visible in the repo root listing).
- Electron is pinned to 33.2.1 for determinism; bump to a currently supported release.
- No package-lock.json (could not generate offline); commit one after the first successful run.
