'use strict';
// Thin Electron shell. It serves the unmodified upstream html/ directory over a
// privileged custom scheme (file:// cannot start Web Workers, per upstream README),
// blocks all network access, and opens the app's index.html.
const { app, BrowserWindow, protocol, session, shell, Menu, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const smoke = require('./smoke.js');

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
let mainWindow = null; // the app window; parent for native dialogs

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
      const contentType = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

      // Smoke: inject the instrumentation script into index.html so it runs
      // before the app's scripts (wrapping window.Worker). This avoids the
      // pre-load wc.executeJavaScript / wc.debugger calls that can hang in a
      // packaged app and prevent the report from ever being written.
      if (SMOKE && rel.toLowerCase().replace(/\/+$/, '') === '/index.html') {
        const html = buf.toString('utf8');
        const tag = '<script>' + smoke.INJECT + '</script>\n';
        const injected = html.includes("<script src='zenphoton.js'")
          ? html.replace("<script src='zenphoton.js'", tag + "<script src='zenphoton.js'")
          : html.replace('</head>', tag + '</head>');
        return new Response(injected, { headers: { 'Content-Type': contentType } });
      }

      return new Response(buf, {
        headers: { 'Content-Type': contentType }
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

// Electron disables window.prompt() in renderers, which breaks the upstream
// app's "Share link…" button. The preload overrides window.prompt to ask the
// main process for a native dialog; handle that request here. The app uses
// prompt() to display a shareable URL (ignoring the return value), but we
// resolve with the default value (or '' on cancel) so callers that read it
// still get a usable string. Always resolves so the renderer's returned
// promise never rejects.
function registerPromptDialog() {
  ipcMain.handle('zenphoton:prompt', async (_event, args) => {
    const message = (args && args.message) || '';
    const defaultValue = (args && args.defaultValue) || '';
    const win = mainWindow || BrowserWindow.getFocusedWindow() || undefined;
    try {
      const result = await dialog.showMessageBox(win, {
        type: 'info',
        title: 'Share link',
        message: message || 'Copy this URL to share your garden.',
        detail: defaultValue,
        buttons: ['Cancel', 'OK'],
        defaultId: 1,
        cancelId: 0
      });
      return result.response === 1 ? defaultValue : '';
    } catch (_) {
      return defaultValue;
    }
  });
}

// Surface renderer-side failures to the terminal. The upstream app shows a
// generic "browser not supported" message whenever it fails to initialize
// (browserSupported() is false, the Renderer constructor throws, or the app
// scripts never run). That message hides the real error, so we log the actual
// console errors, load failures, and renderer crashes here to make the true
// cause visible. Run the app from a terminal to see these lines.
function attachDiagnostics(win) {
  const wc = win.webContents;

  wc.on('dom-ready', () => console.log('[RENDERER] DOM ready'));
  wc.on('did-finish-load', () => console.log('[RENDERER] Page finished loading'));

  wc.on('console-message', (_event, level, message) => {
    if (level === 3) {
      console.error('[RENDERER ERROR]', String(message));
    }
  });

  wc.on('did-fail-load', (_event, code, description, url) => {
    console.error(`[RENDERER ERROR] Load failed: ${code} ${description} ${url}`);
  });

  wc.on('render-process-gone', (_event, details) => {
    console.error('[RENDERER ERROR] Renderer process gone:', JSON.stringify(details));
  });
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 900, backgroundColor: '#000000', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.js') }
  });
  mainWindow = win;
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

  attachDiagnostics(win);

  if (SMOKE) {
    console.log('[SMOKE] Attaching smoke listeners...');
    await smoke.attach(win, ctx);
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
  registerPromptDialog();
  await createWindow();
});

app.on('window-all-closed', () => app.quit());
