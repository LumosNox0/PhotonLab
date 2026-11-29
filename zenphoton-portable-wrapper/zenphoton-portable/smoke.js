
'use strict';

const fs = require('fs');
const { app } = require('electron');

const INJECT = `(() => {
  const s = window.__zpSmoke = {
    workers: 0,
    workerErrors: [],
    workerMessages: 0,
    errors: []
  };

  const W = window.Worker;

  window.Worker = function (url, opts) {
    s.workers++;
    const w = new W(url, opts);

    w.addEventListener('error', e =>
      s.workerErrors.push(String(e.message || 'error') + ' @' + e.filename)
    );

    w.addEventListener('message', () => {
      s.workerMessages++;
    });

    return w;
  };

  window.Worker.prototype = W.prototype;

  window.addEventListener('error', e =>
    s.errors.push(String(e.message))
  );

  window.addEventListener('unhandledrejection', e =>
    s.errors.push(String(e.reason))
  );
})();`;

const COLLECT = `(() => {
  const canvases = [...document.querySelectorAll('canvas')].map(c => {
    let nonUniform = null;

    try {
      const g = c.getContext('2d');

      if (g && c.width && c.height) {
        const d = g.getImageData(0, 0, c.width, c.height).data;
        nonUniform = false;

        for (let i = 4; i < d.length; i += 4) {
          if (
            d[i] !== d[0] ||
            d[i+1] !== d[1] ||
            d[i+2] !== d[2] ||
            d[i+3] !== d[3]
          ) {
            nonUniform = true;
            break;
          }
        }
      }
    } catch (e) {
      nonUniform = 'error: ' + e.message;
    }

    return {
      width: c.width,
      height: c.height,
      nonUniform
    };
  });

  return {
    smoke: window.__zpSmoke || null,
    canvases,
    title: document.title
  };
})`;

function arg(name) {
  const a = process.argv.find(x => x.startsWith(name + '='));
  return a ? a.slice(name.length + 1) : null;
}

async function attach(win, ctx) {
  ctx.consoleErrors = [];
  ctx.loadFailures = [];

  const wc = win.webContents;

  wc.on('console-message', (a, b, c) => {
    const level = typeof b === 'number' ? b : (a && a.level);
    const msg = typeof c === 'string' ? c : (a && a.message);

    if (level === 3 || level === 'error') {
      ctx.consoleErrors.push(String(msg));
    }
  });

  wc.on('did-fail-load', (_e, code, desc, url) => {
    ctx.loadFailures.push(`${code} ${desc} ${url}`);
  });

  console.log('[SMOKE] Debugger bypassed.');
}

  wc.on('did-fail-load', (_e, code, desc, url) => {
    ctx.loadFailures.push(`${code} ${desc} ${url}`);
  });

  console.log('[SMOKE] Before debugger.attach');
  wc.debugger.attach('1.3');
  console.log('[SMOKE] After debugger.attach');

  await wc.debugger.sendCommand('Page.enable');
  console.log('[SMOKE] Page.enable completed');

  await wc.debugger.sendCommand(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: INJECT }
  );

  console.log('[SMOKE] Script injection completed');
}

function finishAfterDelay(win, ctx) {
  const reportPath = arg('--smoke-report') || 'smoke-report.json';

  const hardTimeout = setTimeout(() => {
    write({ pass: false, reason: 'hard timeout' }, 1);
  }, 60000);

  function write(report, code) {
    clearTimeout(hardTimeout);

    try {
      fs.writeFileSync(
        reportPath,
        JSON.stringify(report, null, 2)
      );
    } catch (e) {
      console.error('[SMOKE] Report write failed:', e);
    }

    app.exit(code);
  }

  win.webContents.once('did-finish-load', () => {
    console.log('[SMOKE] Page finished loading');

    setTimeout(async () => {
      try {
        console.log('[SMOKE] Collecting results');

        const r = await win.webContents.executeJavaScript(COLLECT);
        const s = r.smoke || {};

        const checks = {
          workerCreated: (s.workers || 0) >= 1,
          noWorkerErrors: (s.workerErrors || []).length === 0,
          noPageErrors:
            (s.errors || []).length === 0 &&
            ctx.consoleErrors.length === 0,
          noMissingLocalFiles:
            ctx.missing.length === 0 &&
            ctx.loadFailures.length === 0,
          canvasPresent: r.canvases.length >= 1,
          canvasHasContent:
            r.canvases.some(c => c.nonUniform === true)
        };

        const pass = Object.values(checks).every(Boolean);

        write({
          pass,
          checks,
          details: r,
          missingLocalFiles: ctx.missing,
          loadFailures: ctx.loadFailures,
          consoleErrors: ctx.consoleErrors,
          blockedExternalRequests: ctx.blocked,
          electron: process.versions.electron,
          chrome: process.versions.chrome
        }, pass ? 0 : 1);

      } catch (e) {
        write({
          pass: false,
          reason: String(e)
        }, 1);
      }
    }, 10000);
  });
}

module.exports = { attach, finishAfterDelay };
