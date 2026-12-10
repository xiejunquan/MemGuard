'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } = require('electron');
const { Monitor } = require('./core/monitor.cjs');
const { openAlertWindow } = require('./alert-window.cjs');
const { settingsOf } = require('./core/policy.cjs');
const { readSettings, writeSettings } = require('./core/settings.cjs');
const { sampleWindows } = require('./windows/sampler.cjs');
const { restartWindows } = require('./windows/restart.cjs');

const smoke = process.argv.includes('--smoke');
const uiFile = path.join(__dirname, 'ui', 'index.html');
const title = 'MemGuard · 内存监测';
let window;
let tray;
let monitor;
let quitting = false;
let dialogBusy = false;
let pendingAlert;
let configWrite = Promise.resolve();

function icon() {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 3; y < 29; y++) {
    for (let x = 3; x < 29; x++) {
      if (Math.hypot(x - 15.5, y - 15.5) > 13) continue;
      const i = (size * y + x) * 4;
      const bar = ((x >= 8 && x <= 10 && y >= 17) || (x >= 14 && x <= 17 && y >= 13)
        || (x >= 21 && x <= 23 && y >= 9)) && y <= 22;
      pixels.set(bar ? [210, 237, 128, 255] : [53, 36, 21, 255], i);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

function showWindow() {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function modal(options) {
  return window?.isVisible() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

async function confirmForce(target) {
  const { response } = await modal({ type: 'warning', title: '程序尚未退出',
    message: `${target.name}.exe 仍在运行，是否强制结束剩余实例？`,
    detail: `${target.path}\n强制结束可能丢失未保存的内容。`,
    buttons: ['取消', '强制结束并重启'], defaultId: 0, cancelId: 0, noLink: true });
  return response === 1;
}

async function showAlert() {
  if (smoke || quitting || dialogBusy) return;
  const target = monitor.nextAlert();
  if (!target) return;
  dialogBusy = true;
  const controller = new AbortController();
  const revision = monitor.revision;
  let shown = false;
  pendingAlert = controller;
  try {
    const alert = openAlertWindow({ target, seconds: monitor.settings.autoRestartSeconds, signal: controller.signal,
      onShown: () => { shown = true; } });
    const choice = await alert.result;
    pendingAlert = undefined;
    if (shown && !quitting && monitor.revision === revision) monitor.deferAlert(target);
    if (choice === 'cancel' || controller.signal.aborted || !target.canRestart || quitting
      || monitor.paused || monitor.revision !== revision) return;
    const result = choice === 'timeout' ? await monitor.restartAfterCountdown(target, revision) : await monitor.runRestart(target);
    if (!result.cancelled) await modal({ type: result.ok ? 'info' : 'warning',
      title: result.ok ? '重新运行' : '未完成重启', message: result.message, buttons: ['知道了'] });
  } finally {
    pendingAlert = undefined;
    dialogBusy = false;
  }
}

async function requestRestart(request) {
  if (quitting || dialogBusy) return { ok: false, message: '请先处理当前提示。' };
  if (!request || typeof request.id !== 'string' || !Number.isInteger(request.snapshotId)) {
    return { ok: false, message: '没有可验证的重启目标。' };
  }
  const target = monitor.targetFor(request.id, request.snapshotId);
  if (!target) return { ok: false, message: '列表已刷新或目标不可重启，请重新选择。' };
  dialogBusy = true;
  try {
    const { response } = await modal({ type: 'warning', title: '确认重启', message: `重启 ${target.name}.exe？`,
      detail: `${target.path}\n仅处理本会话内已确认的 ${target.count} 个进程；请先保存工作。`,
      buttons: ['取消', '重启软件'], defaultId: 0, cancelId: 0, noLink: true });
    return response === 1 ? await monitor.runRestart(target) : { ok: false, cancelled: true, message: '已取消。' };
  } finally {
    dialogBusy = false;
  }
}

function bindIPC(configFile) {
  const handle = (channel, action) => ipcMain.handle(`memguard:${channel}`, (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || event.senderFrame.url !== pathToFileURL(uiFile).href) throw new Error('无效的操作来源。');
    return action(...args);
  });
  handle('state', () => monitor.state());
  handle('refresh', () => monitor.refresh());
  handle('pause', (paused) => {
    if (typeof paused !== 'boolean') return { ok: false, message: '无效的暂停状态。' };
    monitor.setPaused(paused);
    if (paused) pendingAlert?.abort();
    return { ok: true, message: paused ? '监控已暂停，手动采样不会告警。' : '监控已恢复。' };
  });
  handle('save', (settings) => {
    if (smoke) return { ok: false, message: '测试模式不保存配置。' };
    const save = configWrite.then(async () => {
      const values = settingsOf(settings, monitor.settings);
      try { await writeSettings(configFile, values); } catch {
        return { ok: false, message: '无法写入本地配置，原策略未更改。' };
      }
      monitor.configure(values);
      pendingAlert?.abort();
      return { ok: true, message: '检测策略已保存。' };
    });
    configWrite = save.catch(() => {});
    return save;
  });
  handle('restart', (request) => smoke ? { ok: false, message: '测试模式不重启程序。' } : requestRestart(request));
}

async function run() {
  if (process.platform !== 'win32') throw new Error('MemGuard 当前仅支持 Windows。');
  const configFile = path.join(app.getPath('userData'), 'policy-v2.json');
  const settings = smoke ? { values: settingsOf(), warning: null } : await readSettings(configFile);
  monitor = new Monitor({ sample: sampleWindows, settings: settings.values,
    restart: (target, env, { automatic }) => restartWindows(target, env, automatic ? null : confirmForce),
    environment: { selfPid: process.pid, selfPath: process.execPath, windowsDir: process.env.SystemRoot } });

  Menu.setApplicationMenu(null);
  const image = icon();
  window = new BrowserWindow({ width: 1250, height: 810, minWidth: 770, minHeight: 570, show: false,
    icon: image, title, backgroundColor: '#101822', webPreferences: { preload: path.join(__dirname, 'preload.cjs'),
      ...(smoke ? { partition: 'memguard-smoke' } : {}), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => { if (!quitting && !smoke && tray) { event.preventDefault(); window.hide(); } });
  monitor.on('state', (state) => {
    if (!window.isDestroyed()) window.webContents.send('memguard:update', state);
    tray?.setToolTip(state.paused ? `${title}（已暂停）` : title);
  });
  monitor.on('sample', () => showAlert().catch((error) => console.error(error.message)));
  bindIPC(configFile);
  await window.loadFile(uiFile);

  if (smoke) {
    const result = await monitor.refresh();
    if (!result.ok) throw new Error(result.message);
    const expectedRows = monitor.state().sample.groups.length;
    const state = await window.webContents.executeJavaScript(`new Promise((resolve) => {
      const finish = () => ({ rows: document.querySelectorAll('#rows tr').length,
        countdownSetting: document.querySelector('[name="autoRestartSeconds"]')?.value,
        form: Boolean(document.querySelector('#settings-form')), status: document.querySelector('#status')?.textContent.trim() });
      let attempts = 0;
      const check = setInterval(() => {
        const summary = finish();
        if (summary.rows > 0 || ++attempts > 50) { clearInterval(check); resolve(summary); }
      }, 50);
    })`);
    if (!state.form || !state.rows || !expectedRows || !state.status || state.countdownSetting !== '0') {
      throw new Error(`UI 未渲染有效样本: ${JSON.stringify(state)}`);
    }
    await testAlertWindow();
    console.log(`SMOKE_OK ${JSON.stringify({ ...state, expectedRows })}`);
    app.exit(0);
    return;
  }

  tray = new Tray(image);
  tray.setToolTip(title);
  tray.on('click', showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开面板', click: showWindow },
    { label: '暂停 / 继续监控', click: () => {
      monitor.setPaused(!monitor.paused);
      if (monitor.paused) pendingAlert?.abort();
    } },
    { label: '立即采样', click: () => monitor.refresh() },
    { type: 'separator' }, { label: '退出 MemGuard', click: () => app.quit() },
  ]));
  app.on('second-instance', showWindow);
  showWindow();
  monitor.start();
  if (settings.warning) await modal({ type: 'warning', title, message: settings.warning });
}

async function testAlertWindow() {
  const target = { name: 'memguard-smoke-fixture', path: null, score: 80, reasons: ['用于界面自检，不会重启任何软件。'],
    streak: 3, canRestart: true };
  for (const mode of ['cancel', 'restart', 'timeout', 'close', 'disabled', 'protected']) {
    const controller = new AbortController();
    let shown;
    const ready = new Promise((resolve) => { shown = resolve; });
    const { popup, result } = openAlertWindow({ target: { ...target, canRestart: mode !== 'protected' },
      seconds: mode === 'disabled' ? 0 : mode === 'timeout' ? 1 : 6,
      signal: controller.signal, onShown: shown });
    const expected = ['restart', 'timeout'].includes(mode) ? mode : 'cancel';
    try {
      await Promise.race([ready, result]);
      if (mode !== 'timeout' && !popup.isDestroyed()) {
        const contents = await popup.webContents.executeJavaScript(`new Promise((resolve) => {
          const timer = setInterval(() => {
            const countdown = document.querySelector('#countdown').textContent;
            const restartHidden = document.querySelector('#restart').hidden;
            if (!countdown) return;
            clearInterval(timer);
            ${['cancel', 'restart'].includes(mode) ? `setTimeout(() => document.querySelector('#${mode}').click(), 0);` : ''}
            resolve({ countdown, restartHidden });
          }, 25);
        })`);
        if (mode === 'protected' && (!contents.restartHidden || !contents.countdown.includes('仅提醒'))) throw new Error('受保护目标不应自动重启');
        if (mode === 'disabled' && !contents.countdown.includes('已关闭')) throw new Error('倒计时未关闭');
        if (!['protected', 'disabled'].includes(mode) && !contents.countdown.includes('秒后自动重启')) throw new Error('倒计时未显示');
        if (['close', 'disabled', 'protected'].includes(mode)) popup.close();
      }
      if ((await result) !== expected) throw new Error(`提醒窗口未按预期处理：${mode}`);
    } finally {
      controller.abort();
    }
  }
}

app.on('before-quit', (event) => {
  if (dialogBusy && !pendingAlert) {
    event.preventDefault();
    return;
  }
  quitting = true;
  pendingAlert?.abort();
  monitor?.dispose();
  tray?.destroy();
});
if (smoke || app.requestSingleInstanceLock()) {
  app.whenReady().then(run).catch((error) => { console.error(error); app.exit(1); });
} else {
  app.quit();
}
