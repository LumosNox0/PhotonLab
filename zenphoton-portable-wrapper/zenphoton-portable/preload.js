'use strict';
// Preload script.
//
// Electron disables the native window.prompt() in renderers: it returns null
// and shows no dialog. The upstream app's "Share link…" button
// (zen-ui.coffee) calls window.prompt("Copy this URL to share your garden.",
// document.location) to display a shareable URL, so it does nothing in a
// plain Electron renderer.
//
// Override window.prompt to request a native dialog from the main process
// (registered in main.js as the 'zenphoton:prompt' IPC channel).
//
// Runs with contextIsolation: true and sandbox: true. The window object is
// shared with the page's context, so this assignment reaches the app's
// scripts, which load after the preload.

const { ipcRenderer } = require('electron');

// The app uses prompt() to display a shareable URL and ignores the return
// value. We still resolve with the default value (or '' on cancel) so any
// caller that reads the result gets a usable string.
window.prompt = function (message, defaultValue) {
  return ipcRenderer.invoke('zenphoton:prompt', {
    message: message == null ? '' : String(message),
    defaultValue: defaultValue == null ? '' : String(defaultValue)
  });
};
