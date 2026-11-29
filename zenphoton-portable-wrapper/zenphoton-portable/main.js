'use strict';
// Thin Electron shell. It serves the unmodified upstream html/ directory over a
// privileged custom scheme (file:// cannot start Web Workers, per upstream README),
// blocks all network access, and opens the app's index.html.
const { app, BrowserWindow, protocol, session, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const SMOKE = process.argv.includes('--smoke-test');
const SCHEME = 'zenphoton';
const START_URL = `${SCHEME}://app/index.html`;
const ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'zenphoton')
  : path.join(__dirname, 'app-content');

// Portable: keep profile data next to the exe when possible.
if (app.isPackaged) {
  try {
    const dataDir = path.join(path.dirname(process.execPath), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.W_OK);
    app.setPath('userData', dataDir);
  } catch (_) { /* fall back to default userData */ }
}

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm'
};

const ctx = { blocked: [], missing: [] }; // inspected by the smoke test

function registerHandler() {
  protocol.handle(SCHEME, async (request) => {
    let rel;
    try { rel = decodeURIComponent(new URL(request.url).pathname); }
    catch (_) { return new Response('Bad request', { status: 400 }); }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(ROOT, rel));
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      const buf = await fs.promises.readFile(file);
      return new Response(buf, {
        headers: { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' }
      });
    } catch (_) {
      if (!/favicon\.ico$/i.test(rel)) ctx.missing.push(rel);
      return new Response('Not found', { status: 404 });
    }
  });
}

function blockNetwork() {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] },
    (details, callback) => { ctx.blocked.push(details.url); callback({ cancel: true }); }
  );
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 900, backgroundColor: '#000000', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url); // opens in the OS browser; app itself stays offline
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${SCHEME}://`)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  if (SMOKE) {
    const smoke = require('./smoke.js');
    console.log('[SMOKE] Attaching debugger...');
    await smoke.attach(win, ctx);
    console.log('[SMOKE] Debugger attached.');
    smoke.finishAfterDelay(win, ctx);
    console.log('[SMOKE] Test timers started.');

    console.log('[SMOKE] Loading app...');
    win.loadURL(START_URL);
  } else {
    win.loadURL(START_URL);
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  registerHandler();
  blockNetwork();
  await createWindow();
});

app.on('window-all-closed', () => app.quit());
