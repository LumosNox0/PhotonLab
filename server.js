'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');

const PUBLIC_DIR = path.join(__dirname, 'public');
const LEGACY_DIR = path.join(__dirname, 'zenphoton-portable-wrapper', 'zenphoton-portable', 'app-content');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';

const setStaticHeaders = (res, filePath) => {
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  } else if (filePath.endsWith('.css')) {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
  } else if (filePath.endsWith('.html')) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
  }
};

// Modernized Photon Lab ES-module web app
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], setHeaders: setStaticHeaders }));

// Fallback static mount for shared font/icon assets & legacy /classic route
if (fs.existsSync(LEGACY_DIR)) {
  app.use('/classic', express.static(LEGACY_DIR, { extensions: ['html'], setHeaders: setStaticHeaders }));
  app.use(express.static(LEGACY_DIR, { index: false, setHeaders: setStaticHeaders }));
}

app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`[SERVER] Photon Lab running at http://${HOST}:${PORT}`);
});
