'use strict';
// Copies the modernized Photon Lab web app and offline font/icon assets
// into dist-tauri/ so Tauri bundles a 100% self-contained desktop installer.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const LEGACY_ASSETS_DIR = path.join(
  ROOT,
  'zenphoton-portable-wrapper',
  'zenphoton-portable',
  'app-content'
);
const OUT_DIR = path.join(ROOT, 'dist-tauri');

const SHARED_ASSETS = [
  'roboto.ttf',
  'favicon.ico',
  'favicon.gif',
  'logo-57.png',
  'logo-72.png',
  'logo-114.png',
  'logo-144.png',
];

function copyDir(src, dest, skipRel = new Set()) {
  let created = false;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    const rel = path.relative(PUBLIC_DIR, srcPath).replace(/\\/g, '/');
    if (skipRel.has(rel)) continue;
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath, skipRel);
    } else if (entry.isFile()) {
      if (!created) { fs.mkdirSync(dest, { recursive: true }); created = true; }
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function main() {
  if (!fs.existsSync(PUBLIC_DIR)) {
    console.error('[TAURI] Missing public/ directory.');
    process.exit(1);
  }
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  copyDir(PUBLIC_DIR, OUT_DIR, new Set(['assets/aistudio']));

  if (fs.existsSync(LEGACY_ASSETS_DIR)) {
    for (const name of SHARED_ASSETS) {
      const from = path.join(LEGACY_ASSETS_DIR, name);
      const to = path.join(OUT_DIR, name);
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.copyFileSync(from, to);
      }
    }
  }

  console.log(`[TAURI] Prepared frontend bundle in ${path.relative(ROOT, OUT_DIR)}/`);
}

main();
