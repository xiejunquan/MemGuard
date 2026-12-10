'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BrowserWindow } = require('electron');

const alertPage = path.join(__dirname, 'ui', 'alert.html');

function openAlertWindow({ target, seconds, signal, onShown }) {
  const popup = new BrowserWindow({ width: 560, height: 475, show: false, title: 'MemGuard · 内存占用提醒',
    alwaysOnTop: true, autoHideMenuBar: true, resizable: false, maximizable: false, minimizable: false,
    backgroundColor: '#101822', webPreferences: { preload: path.join(__dirname, 'alert-preload.cjs'),
      partition: 'memguard-alert', sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const { webContents } = popup;
  const duration = target.canRestart ? seconds : 0;
  let deadline = null;
  let timer;
  let shown = false;
  let settled = false;
  let resolve;
  const result = new Promise((done) => { resolve = done; });
  const finish = (choice) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    if (!popup.isDestroyed()) popup.destroy();
    resolve(choice);
  };
  const cancel = () => finish('cancel');
  signal.addEventListener('abort', cancel, { once: true });

  const validSender = (event) => event.sender === webContents && event.senderFrame === webContents.mainFrame
    && event.senderFrame?.url === pathToFileURL(alertPage).href;
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-navigate', (event) => { event.preventDefault(); cancel(); });
  webContents.on('render-process-gone', cancel);
  popup.on('unresponsive', cancel);
  popup.on('hide', cancel);
  popup.on('closed', cancel);

  webContents.ipc.handle('memory-alert:read', (event) => {
    if (!validSender(event) || settled || shown) return null;
    return { name: target.name, path: target.path, score: target.score, reasons: target.reasons,
      streak: target.streak, canRestart: target.canRestart, duration };
  });
  webContents.ipc.handle('memory-alert:ready', (event) => {
    if (!validSender(event) || settled || shown) return null;
    clearTimeout(timer);
    popup.show();
    if (!popup.isVisible()) { cancel(); return null; }
    shown = true;
    if (duration > 0) {
      deadline = Date.now() + duration * 1000;
      timer = setTimeout(() => finish(popup.isVisible() ? 'timeout' : 'cancel'), duration * 1000);
    }
    onShown();
    return { deadline };
  });
  webContents.ipc.on('memory-alert:choose', (event, choice) => {
    if (!shown || settled || !validSender(event)) return;
    if (choice === 'cancel' || (choice === 'restart' && target.canRestart)) finish(choice);
  });

  if (signal.aborted) cancel();
  else {
    timer = setTimeout(cancel, 10000);
    popup.loadFile(alertPage).catch(cancel);
  }
  return { popup, result };
}

module.exports = { openAlertWindow };
