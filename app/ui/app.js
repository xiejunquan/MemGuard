'use strict';

const api = window.memguard;
const byId = (id) => document.getElementById(id);
const ui = {
  status: byId('status'),
  sampleTime: byId('sample-time'),
  stateError: byId('state-error'),
  monitorFeedback: byId('monitor-feedback'),
  refresh: byId('refresh-button'),
  pause: byId('pause-button'),
  physical: byId('physical-value'),
  physicalDetail: byId('physical-detail'),
  physicalMeter: byId('physical-meter'),
  commit: byId('commit-value'),
  commitDetail: byId('commit-detail'),
  commitMeter: byId('commit-meter'),
  kernel: byId('kernel-value'),
  gpu: byId('gpu-value'),
  search: byId('process-search'),
  candidates: byId('candidate-filter'),
  rows: byId('rows'),
  empty: byId('empty-rows'),
  rowSummary: byId('row-summary'),
  restartFeedback: byId('restart-feedback'),
  form: byId('settings-form'),
  fields: byId('settings-fields'),
  save: byId('save-button'),
  dirty: byId('settings-dirty'),
  settingsFeedback: byId('settings-feedback'),
};

const settingNames = [
  'intervalSeconds', 'memoryThresholdMiB', 'gpuThresholdMiB', 'useGpu',
  'scoreThreshold', 'consecutive', 'cooldownMinutes', 'autoRestartSeconds', 'metric', 'watch', 'ignore',
];
const fields = settingNames.map((name) => [name, ui.form.elements.namedItem(name)]);
const tableRegion = ui.rows.closest('.table-scroll');
const rowViews = new Map();
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

let state = null;
let readError = '';
let subscriptionError = '';
let pushVersion = 0;
let readVersion = 0;
let disposed = false;
let monitorAction = '';
let pendingRestart = null;
let savingSettings = false;
let settingsDirty = false;
let editVersion = 0;

function text(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function badge(node, label, tone) {
  if (node.dataset.tone !== tone) node.dataset.tone = tone;
  text(node, label);
}

function feedback(node, message, tone = 'neutral') {
  if (node.dataset.tone !== tone) node.dataset.tone = tone;
  text(node, message);
}

function element(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function actionError(error, fallback) {
  return typeof error?.message === 'string' && error.message ? error.message : fallback;
}

function hasCounter(value) {
  return Number.isFinite(value) && value >= 0;
}

function memory(value, unavailable = '—') {
  if (!hasCounter(value)) return unavailable;
  if (value === 0) return '0 B';
  let size = value;
  let unit = 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${numberFormat.format(size)} ${units[unit]}`;
}

function setMeter(node, used, limit) {
  const available = hasCounter(used) && hasCounter(limit) && limit > 0;
  node.hidden = !available;
  if (available) {
    const fraction = used / limit;
    node.value = Math.min(1, fraction);
    node.setAttribute('aria-valuetext', percentFormat.format(fraction));
  }
}

function setActionButton(button, label, disabled, busy = false) {
  text(button, label);
  setButtonAvailability(button, disabled || busy);
}

function setButtonAvailability(button, blocked) {
  const value = String(blocked);
  if (button.getAttribute('aria-disabled') !== value) button.setAttribute('aria-disabled', value);
  // A polling update can block a button while it has focus; keep it focused until the user leaves.
  button.disabled = blocked && document.activeElement !== button;
  button.tabIndex = blocked ? -1 : 0;
}

function disableOnBlur(button) {
  button.addEventListener('blur', () => {
    if (button.getAttribute('aria-disabled') === 'true') button.disabled = true;
  });
}

function renderOverview() {
  const sample = state?.sample;
  const system = sample?.system;
  const error = [readError, subscriptionError, state?.error].filter(Boolean).join('；');
  ui.stateError.hidden = !error;
  text(ui.stateError, error);

  if (readError) badge(ui.status, state ? '连接异常' : '连接失败', 'danger');
  else if (state?.error) badge(ui.status, '采样异常', 'danger');
  else if (state?.paused) badge(ui.status, '已暂停', 'warning');
  else if (subscriptionError) badge(ui.status, '实时更新不可用', 'warning');
  else if (sample) badge(ui.status, '监控中', 'positive');
  else badge(ui.status, state ? '等待采样' : '正在连接', 'neutral');

  const at = Number.isFinite(sample?.at) ? new Date(sample.at) : null;
  if (at && !Number.isNaN(at.getTime())) {
    text(ui.sampleTime, timeFormat.format(at));
  } else {
    text(ui.sampleTime, '尚未采样');
  }

  const total = system?.totalBytes;
  const available = system?.availableBytes;
  const used = hasCounter(total) && hasCounter(available) && total >= available ? total - available : null;
  text(ui.physical, memory(used, '不可用'));
  text(ui.physicalDetail, `可用 ${memory(available)} / 总量 ${memory(total)}`);
  setMeter(ui.physicalMeter, used, total);
  text(ui.commit, memory(system?.commitBytes, '不可用'));
  text(ui.commitDetail, `上限 ${memory(system?.commitLimitBytes)}`);
  setMeter(ui.commitMeter, system?.commitBytes, system?.commitLimitBytes);
  text(ui.kernel, memory(system?.kernelPoolBytes, '不可用'));
  text(ui.gpu, memory(system?.gpuSharedBytes, '不可用'));

  setActionButton(ui.refresh, monitorAction === 'refresh' ? '刷新中…' : '立即刷新', !api, !!monitorAction);
  const pauseLabel = state?.paused ? '恢复监控' : '暂停监控';
  setActionButton(ui.pause, monitorAction === 'pause' ? '正在切换…' : pauseLabel, !state, !!monitorAction);
}

function makeRow(id) {
  const row = element('tr');
  const app = element('th', 'app-cell');
  app.scope = 'row';
  const name = element('span', 'app-name');
  const meta = element('span', 'app-meta');
  const count = element('span', 'app-count');
  const path = element('span', 'app-path');
  meta.append(count, path);
  app.append(name, meta);

  const privateBytes = element('td', 'number');
  const workingSet = element('td', 'number');
  const gpu = element('td', 'number gpu-cell');
  const score = element('td', 'number score');
  const status = element('td', 'row-state');
  const flag = element('span', 'badge row-badge');
  const reasons = element('span', 'row-reasons');
  status.append(flag, reasons);

  const operation = element('td', 'operation');
  const restart = element('button', 'row-button');
  restart.type = 'button';
  restart.addEventListener('click', () => requestRestart(id));
  disableOnBlur(restart);
  operation.append(restart);
  row.append(app, privateBytes, workingSet, gpu, score, status, operation);
  return { row, name, count, path, privateBytes, workingSet, gpu, score, flag, reasons, restart };
}

function updateRow(view, group) {
  const name = group.name || '未知应用';
  text(view.name, name);
  text(view.count, `${numberFormat.format(group.count)} 个进程`);
  text(view.path, group.path || '');
  view.path.hidden = !group.path;
  if (group.path) view.path.title = group.path;
  else view.path.removeAttribute('title');
  text(view.privateBytes, memory(group.privateBytes));
  text(view.workingSet, memory(group.workingSetBytes));
  text(view.gpu, memory(group.gpuSharedBytes));
  text(view.score, Number.isFinite(group.score) ? numberFormat.format(group.score) : '—');

  const streak = group.streak > 0 ? ` · 连续 ${numberFormat.format(group.streak)} 次` : '';
  if (group.restarting) badge(view.flag, '重启中', 'info');
  else if (group.candidate) badge(view.flag, `候选${streak}`, 'warning');
  else if (streak) badge(view.flag, `观察中${streak}`, 'neutral');
  else badge(view.flag, '未达条件', 'neutral');
  const reasons = group.reasons.join('；');
  text(view.reasons, reasons);
  view.reasons.hidden = !reasons;

  const waiting = pendingRestart === group.id;
  const blocked = !group.canRestart || group.restarting || pendingRestart !== null || !!state.error;
  const label = group.restarting ? '重启中…' : waiting ? '请求中…' : '重启…';
  const accessibleLabel = `${label} ${name}`;
  if (view.restart.getAttribute('aria-label') !== accessibleLabel) view.restart.setAttribute('aria-label', accessibleLabel);
  setActionButton(view.restart, label, blocked);
}

function renderRows() {
  const sample = state?.sample;
  const groups = sample?.groups ?? [];
  const query = ui.search.value.trim().toLocaleLowerCase('zh-CN');
  const candidatesOnly = ui.candidates.checked;
  const scoreOf = (group) => Number.isFinite(group.score) ? group.score : -Infinity;
  const visible = groups.filter((group) => (
    (!candidatesOnly || group.candidate) && (!query ||
      group.name.toLocaleLowerCase('zh-CN').includes(query) ||
      (group.path ?? '').toLocaleLowerCase('zh-CN').includes(query))
  )).sort((a, b) => scoreOf(b) - scoreOf(a));
  const visibleIds = new Set(visible.map((group) => group.id));
  const focusedRow = document.activeElement?.closest('#rows > tr');

  for (const [id, view] of rowViews) {
    if (visibleIds.has(id)) continue;
    if (view.row === focusedRow) tableRegion.focus({ preventScroll: true });
    view.row.remove();
    rowViews.delete(id);
  }

  // Reorder siblings around the focused row so it stays attached to the document.
  let next = null;
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const group = visible[index];
    let view = rowViews.get(group.id);
    if (!view) {
      view = makeRow(group.id);
      rowViews.set(group.id, view);
    }
    updateRow(view, group);
    if (view.row !== focusedRow && (view.row.parentNode !== ui.rows || view.row.nextSibling !== next)) {
      ui.rows.insertBefore(view.row, next);
    }
    next = view.row;
  }

  ui.empty.hidden = visible.length > 0;
  if (!sample) text(ui.empty, '尚未采样');
  else if (!groups.length) text(ui.empty, '本次采样没有应用记录');
  else text(ui.empty, '没有符合条件的应用');
  const candidates = groups.filter((group) => group.candidate).length;
  text(ui.rowSummary, sample ? `显示 ${visible.length} / ${groups.length} 个应用 · ${candidates} 个候选` : '暂无排名');
}

function readField(field) {
  if (field.type === 'checkbox') return field.checked;
  if (field.type === 'number') return field.valueAsNumber;
  return field.value;
}

function renderSettings() {
  const settings = state?.settings;
  ui.fields.disabled = !settings;
  if (settings && !settingsDirty && !savingSettings) {
    for (const [name, field] of fields) {
      if (document.activeElement === field) continue;
      if (field.type === 'checkbox') {
        if (field.checked !== settings[name]) field.checked = settings[name];
      } else {
        const value = String(settings[name] ?? '');
        if (field.value !== value) field.value = value;
      }
    }
  }
  ui.dirty.hidden = !settingsDirty;
  setActionButton(ui.save, savingSettings ? '保存中…' : '保存设置', !settings, savingSettings);
}

function applyState(next) {
  state = next;
  readError = '';
  renderOverview();
  renderRows();
  renderSettings();
}

async function readState() {
  const read = ++readVersion;
  const pushes = pushVersion;
  const isCurrent = () => !disposed && read === readVersion && pushes === pushVersion;
  try {
    const next = await api.getState();
    if (isCurrent()) applyState(next);
    return !disposed && !readError;
  } catch (error) {
    if (isCurrent()) {
      readError = actionError(error, '无法读取监控状态。');
      renderOverview();
    }
    return !disposed && !readError;
  }
}

async function runMonitorAction(action) {
  if (!api || monitorAction || (action === 'pause' && !state)) return;
  const paused = !state?.paused;
  monitorAction = action;
  feedback(ui.monitorFeedback, '');
  renderOverview();
  try {
    const result = await (action === 'refresh' ? api.refresh() : api.setPaused(paused));
    feedback(ui.monitorFeedback, result.message || (result.ok ? '操作已完成。' : '操作失败。'), result.ok ? 'positive' : 'danger');
  } catch (error) {
    feedback(ui.monitorFeedback, actionError(error, '操作失败。'), 'danger');
  } finally {
    await readState();
    monitorAction = '';
    renderOverview();
  }
}

async function requestRestart(id) {
  const sample = state?.sample;
  const group = sample?.groups.find((entry) => entry.id === id);
  if (pendingRestart !== null || !group?.canRestart || group.restarting || state.error) return;

  pendingRestart = id;
  feedback(ui.restartFeedback, '');
  renderRows();
  try {
    const result = await api.requestRestart({ id, snapshotId: sample.id });
    if (result.cancelled) feedback(ui.restartFeedback, result.message || '已取消重启。');
    else {
      feedback(ui.restartFeedback, result.message || (result.ok ? '重启请求已处理。' : '无法重启。'), result.ok ? 'positive' : 'danger');
      await readState();
    }
  } catch (error) {
    feedback(ui.restartFeedback, actionError(error, '无法重启。'), 'danger');
  } finally {
    pendingRestart = null;
    renderRows();
  }
}

// Keep the renderer URL unchanged: the main process uses it to validate IPC calls.
for (const button of document.querySelectorAll('[data-section]')) {
  button.addEventListener('click', () => {
    const target = byId(button.dataset.section);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  });
}

for (const button of [ui.refresh, ui.pause, ui.save]) disableOnBlur(button);
ui.refresh.addEventListener('click', () => runMonitorAction('refresh'));
ui.pause.addEventListener('click', () => runMonitorAction('pause'));
ui.search.addEventListener('input', renderRows);
ui.candidates.addEventListener('change', renderRows);
ui.form.addEventListener('input', () => {
  editVersion += 1;
  settingsDirty = fields.some(([name, field]) => readField(field) !== state?.settings[name]);
  if (!savingSettings) feedback(ui.settingsFeedback, '');
  renderSettings();
});
ui.form.addEventListener('focusout', () => queueMicrotask(renderSettings));

ui.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state?.settings || savingSettings || !ui.form.reportValidity()) return;
  const settings = Object.fromEntries(fields.map(([name, field]) => [name, readField(field)]));
  const submittedVersion = editVersion;
  savingSettings = true;
  feedback(ui.settingsFeedback, '');
  renderSettings();
  try {
    const result = await api.saveSettings(settings);
    if (result.ok && await readState()) {
      settingsDirty = submittedVersion !== editVersion && fields.some(([name, field]) => readField(field) !== state.settings[name]);
    }
    feedback(ui.settingsFeedback, result.message || (result.ok ? '设置已保存。' : '无法保存设置。'), result.ok ? 'positive' : 'danger');
  } catch (error) {
    feedback(ui.settingsFeedback, actionError(error, '无法保存设置。'), 'danger');
  } finally {
    savingSettings = false;
    renderSettings();
  }
});

if (api) {
  let unsubscribe;
  try {
    unsubscribe = api.subscribe((next) => {
      if (disposed) return;
      pushVersion += 1;
      applyState(next);
    });
  } catch {
    subscriptionError = '无法接收实时更新，可手动刷新。';
  }
  window.addEventListener('pagehide', () => {
    disposed = true;
    if (typeof unsubscribe === 'function') unsubscribe();
  }, { once: true });
  renderOverview();
  void readState();
} else {
  readError = '监控接口不可用，请在 MemGuard 应用中打开此页面。';
  renderOverview();
}
