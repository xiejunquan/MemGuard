'use strict';

const path = require('node:path').win32;

const MiB = 2 ** 20;
const DEFAULTS = Object.freeze({
  intervalSeconds: 10,
  memoryThresholdMiB: 2048,
  gpuThresholdMiB: 1536,
  useGpu: true,
  scoreThreshold: 68,
  consecutive: 3,
  cooldownMinutes: 15,
  autoRestartSeconds: 0,
  metric: 'workingSet',
  watch: '',
  ignore: '',
});

const OBSERVE_EXCLUDED = new Set([
  'system', 'idle', 'registry', 'secure system', 'memory compression',
  'smss', 'csrss', 'wininit', 'winlogon', 'lsass', 'services', 'svchost',
  'dwm', 'conhost', 'fontdrvhost', 'sihost', 'audiodg', 'wudfhost', 'wmiprvse',
  'explorer', 'msmpeng', 'taskhostw', 'memguard',
]);
const NEVER_RESTART = new Set([...OBSERVE_EXCLUDED, 'powershell', 'pwsh', 'cmd', 'windowsterminal', 'wt', 'openconsole', 'taskmgr']);

function integer(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function settingsOf(input, base = DEFAULTS) {
  const value = input && typeof input === 'object' ? input : {};
  return {
    intervalSeconds: integer(value.intervalSeconds, base.intervalSeconds, 3, 120),
    memoryThresholdMiB: integer(value.memoryThresholdMiB, base.memoryThresholdMiB, 64, 1048576),
    gpuThresholdMiB: integer(value.gpuThresholdMiB, base.gpuThresholdMiB, 64, 1048576),
    useGpu: typeof value.useGpu === 'boolean' ? value.useGpu : base.useGpu,
    scoreThreshold: integer(value.scoreThreshold, base.scoreThreshold, 1, 100),
    consecutive: integer(value.consecutive, base.consecutive, 1, 12),
    cooldownMinutes: integer(value.cooldownMinutes, base.cooldownMinutes, 1, 240),
    autoRestartSeconds: integer(value.autoRestartSeconds, base.autoRestartSeconds ?? DEFAULTS.autoRestartSeconds, 0, 600),
    metric: ['private', 'workingSet'].includes(value.metric) ? value.metric : base.metric,
    watch: typeof value.watch === 'string' ? value.watch.trim().slice(0, 2500) : base.watch,
    ignore: typeof value.ignore === 'string' ? value.ignore.trim().slice(0, 2500) : base.ignore,
  };
}

const normalizeName = (name) => String(name || '').trim().toLowerCase().replace(/\.exe$/, '');
const nameSet = (value) => new Set(value.split(/[\n,;，；]/).map(normalizeName).filter(Boolean));
const nonnegative = (number) => Number.isFinite(number) && number >= 0 ? number : 0;
const clamp01 = (number) => Math.max(0, Math.min(1, number));

function pathKey(value) {
  return typeof value === 'string' && value ? path.normalize(value).toLowerCase() : '';
}

function instanceToken(member) {
  return `${member.pid}/${member.started || '?'}`;
}

function groupApplications(processes, settings, { selfPath, selfPid } = {}) {
  const ignored = nameSet(settings.ignore);
  const watched = nameSet(settings.watch);
  const groups = new Map();
  for (const item of processes) {
    const name = normalizeName(item.name);
    const image = pathKey(item.path);
    if (!name || item.pid === selfPid || (image && image === pathKey(selfPath))
      || ignored.has(name) || OBSERVE_EXCLUDED.has(name) || item.sessionId === 0
      || (watched.size && !watched.has(name))) continue;

    const id = JSON.stringify([item.sessionId ?? null, image || `name:${name}`]);
    if (!groups.has(id)) groups.set(id, {
      id, name, path: item.path || null, sessionId: item.sessionId ?? null, members: [],
      privateBytes: 0, workingSetBytes: 0, gpuSharedBytes: null,
    });
    const group = groups.get(id);
    group.members.push({ pid: item.pid, started: item.started });
    group.privateBytes += nonnegative(item.privateBytes);
    group.workingSetBytes += nonnegative(item.workingSetBytes);
    if (Number.isFinite(item.gpuSharedBytes) && item.gpuSharedBytes >= 0) {
      // A shared allocation can appear under multiple PIDs; use the strongest single signal.
      group.gpuSharedBytes = Math.max(group.gpuSharedBytes ?? 0, item.gpuSharedBytes);
    }
  }
  return [...groups.values()].map((group) => ({ ...group, count: group.members.length,
    signature: group.members.map(instanceToken).sort().join(',') }));
}

function eligibleTarget(group, { selfPath, windowsDir, selfPid, sessionId } = {}) {
  if (!group || !Number.isInteger(sessionId) || sessionId <= 0 || group.sessionId !== sessionId) return false;
  const image = pathKey(group.path);
  const windows = pathKey(windowsDir).replace(/\\+$/, '');
  return /^[a-z]:\\[^:]+\.exe$/i.test(image) && Boolean(windows) && image !== pathKey(selfPath)
    && !image.startsWith(`${windows}\\`) && !image.includes('\\windowsapps\\')
    && !NEVER_RESTART.has(normalizeName(group.name)) && !NEVER_RESTART.has(normalizeName(path.basename(image)))
    && group.members.length > 0 && group.members.every(({ pid, started }) => (
      Number.isInteger(pid) && pid > 4 && pid !== selfPid && typeof started === 'string' && /^\d{1,19}$/.test(started)
    ));
}

function formatMiB(bytes) {
  return bytes == null ? '不可用' : bytes >= 1024 * MiB
    ? `${(bytes / (1024 * MiB)).toFixed(2)} GiB` : `${Math.round(bytes / MiB)} MiB`;
}

const primaryBytes = (group, settings) => nonnegative(settings.metric === 'private' ? group.privateBytes : group.workingSetBytes);

function scoreGroup(group, system, settings, previous = null) {
  const memory = primaryBytes(group, settings);
  const memoryLimit = settings.memoryThresholdMiB * MiB;
  const gpuLimit = settings.gpuThresholdMiB * MiB;
  const gpu = settings.useGpu ? nonnegative(group.gpuSharedBytes) : 0;
  const ratio = Math.max(memory / memoryLimit, gpu / gpuLimit);
  if (ratio < 1) return { score: 0, candidate: false, reasons: [] };

  const reasons = [];
  if (memory >= memoryLimit) reasons.push(`${settings.metric === 'private' ? '私有提交' : '物理工作集'} ${formatMiB(memory)}，达到阈值`);
  if (gpu >= gpuLimit) reasons.push(`GPU 共享计数 ${formatMiB(gpu)}，达到阈值（不等于独占内存）`);

  const memoryGrowth = previous ? Math.max(0, memory - previous.memory) / memoryLimit : 0;
  const gpuGrowth = previous && settings.useGpu && previous.gpu != null
    ? Math.max(0, gpu - previous.gpu) / gpuLimit : 0;
  const growth = Math.max(memoryGrowth, gpuGrowth);
  if (growth >= 0.1) {
    const delta = gpuGrowth > memoryGrowth ? gpu - previous.gpu : memory - previous.memory;
    reasons.push(`同一组进程近期增长 ${formatMiB(delta)}`);
  }

  const physicalPressure = system.totalBytes > 0 && system.availableBytes != null
    ? (1 - system.availableBytes / system.totalBytes) * 100 : 0;
  const commitPressure = system.commitLimitBytes > 0 && system.commitBytes != null
    ? system.commitBytes / system.commitLimitBytes * 100 : 0;
  const pressure = Math.max(physicalPressure, commitPressure);
  if (pressure >= 85) reasons.push(`系统${physicalPressure >= commitPressure ? '物理内存用量' : '提交量'} ${Math.round(pressure)}%`);

  const score = Math.min(100, Math.round(58 + 32 * clamp01((ratio - 1) / 2)
    + 5 * clamp01(growth / 0.5) + 10 * clamp01((pressure - 70) / 25)));
  return { score, candidate: true, reasons };
}

module.exports = { DEFAULTS, groupApplications, settingsOf, scoreGroup, eligibleTarget, primaryBytes, formatMiB };
