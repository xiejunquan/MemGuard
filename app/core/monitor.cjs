'use strict';

const { EventEmitter } = require('node:events');
const { eligibleTarget, groupApplications, primaryBytes, scoreGroup, settingsOf } = require('./policy.cjs');

class Monitor extends EventEmitter {
  constructor({ sample, restart, settings, environment, clock = Date.now }) {
    super();
    this.sample = sample;
    this.restart = restart;
    this.settings = settingsOf(settings);
    this.environment = environment;
    this.clock = clock;
    this.paused = false;
    this.error = null;
    this.latest = null;
    this.sequence = 0;
    this.revision = 0;
    this.history = new Map();
    this.cooldowns = new Map();
    this.jobs = new Set();
    this.active = false;
  }

  start() {
    this.active = true;
    this.schedule(0);
  }

  dispose() {
    this.active = false;
    this.revision++;
    clearTimeout(this.timer);
  }

  schedule(delay = this.settings.intervalSeconds * 1000) {
    clearTimeout(this.timer);
    if (!this.active || this.paused) return;
    this.timer = setTimeout(async () => {
      const start = this.clock();
      await this.refresh();
      this.schedule(Math.max(0, this.settings.intervalSeconds * 1000 - (this.clock() - start)));
    }, delay);
  }

  state() {
    const sample = this.latest && {
      id: this.latest.id,
      at: this.latest.at,
      system: this.latest.system,
      groups: this.latest.groups.map(({ id, name, path, count, privateBytes, workingSetBytes, gpuSharedBytes,
        score, candidate, streak, reasons, canRestart }) => ({ id, name, path, count, privateBytes,
        workingSetBytes, gpuSharedBytes, score, candidate, streak, reasons, canRestart, restarting: this.jobs.has(id) })),
    };
    return { settings: { ...this.settings }, paused: this.paused, error: this.error, sample };
  }

  publish() {
    this.emit('state', this.state());
  }

  setPaused(value) {
    if (value === this.paused) return;
    this.paused = value;
    this.history.clear();
    if (this.latest) this.latest.groups = this.latest.groups.map((group) => ({ ...group, streak: 0 }));
    this.revision++;
    this.schedule(0);
    this.publish();
  }

  configure(settings) {
    this.settings = settingsOf(settings, this.settings);
    this.history.clear();
    this.cooldowns.clear();
    this.latest = null;
    this.error = null;
    this.revision++;
    this.schedule(0);
    this.publish();
  }

  refresh() {
    if (this.pending) return this.pending;
    const revision = this.revision;
    this.pending = this.collect(revision).finally(() => { this.pending = null; });
    return this.pending;
  }

  async collect(revision) {
    try {
      const raw = await this.sample();
      if (this.revision !== revision) return { ok: false, message: '策略已变化，本次采样已跳过。' };
      const now = this.clock();
      const paused = this.paused;
      const { settings, environment } = this;
      const context = { ...environment, sessionId: raw.processes.find((item) => item.pid === environment.selfPid)?.sessionId };
      const nextHistory = new Map();
      const groups = groupApplications(raw.processes, settings, context).map((group) => {
        const prior = this.history.get(group.id);
        const same = prior?.signature === group.signature ? prior : null;
        const history = same ? same.points.filter(({ at }) => now - at <= 5 * 60 * 1000) : [];
        const result = scoreGroup(group, raw.system, settings, history[0]);
        const streak = !paused && result.candidate ? (same?.streak || 0) + 1 : 0;
        if (!paused) nextHistory.set(group.id, {
          signature: group.signature, streak,
          points: [...history, { at: now, memory: primaryBytes(group, settings), gpu: group.gpuSharedBytes }].slice(-40),
        });
        return { ...group, ...result, streak, canRestart: eligibleTarget(group, context) };
      });
      groups.sort((a, b) => b.score - a.score || primaryBytes(b, settings) - primaryBytes(a, settings) || a.name.localeCompare(b.name));
      this.history = nextHistory;
      this.latest = { id: ++this.sequence, at: raw.at, system: raw.system, sessionId: context.sessionId, groups };
      this.error = null;
      for (const [id, until] of this.cooldowns) if (until <= now) this.cooldowns.delete(id);
      this.publish();
      if (!paused) this.emit('sample');
      return { ok: true, message: '采样已更新。' };
    } catch (error) {
      if (this.revision !== revision) return { ok: false, message: '本次采样已跳过。' };
      this.history.clear();
      if (this.latest) this.latest.groups = this.latest.groups.map((group) => ({ ...group, streak: 0 }));
      this.error = error instanceof Error ? error.message : '内存采样失败';
      this.publish();
      return { ok: false, message: this.error };
    }
  }

  nextAlert() {
    if (this.paused || this.error || !this.latest) return null;
    return this.latest.groups.find((group) => this.meetsAlertThresholds(group) && !this.cooldowns.has(group.id)) || null;
  }

  meetsAlertThresholds(group) {
    const { scoreThreshold, consecutive } = this.settings;
    return group.candidate && group.score >= scoreThreshold && group.streak >= consecutive && !this.jobs.has(group.id);
  }

  async restartAfterCountdown(target, revision) {
    const cancelled = { ok: false, cancelled: true, message: '监控已暂停或策略已变更，已取消自动重启。' };
    if (this.paused || this.revision !== revision) return cancelled;
    const result = await this.refresh();
    if (this.paused || this.revision !== revision) return cancelled;
    if (!result.ok || this.error) return { ok: false, message: '未能重新采样，未自动重启。' };
    const current = this.latest?.groups.find((group) => group.id === target.id && group.signature === target.signature);
    if (!current?.canRestart || !this.meetsAlertThresholds(current)) {
      return { ok: false, message: '进程实例已变化或不再符合告警条件，未自动重启。' };
    }
    return this.runRestart(current, { automatic: true });
  }

  deferAlert(target) {
    this.cooldowns.set(target.id, this.clock() + this.settings.cooldownMinutes * 60 * 1000);
  }

  targetFor(id, snapshotId) {
    if (this.error || !this.latest || this.latest.id !== snapshotId) return null;
    return this.latest.groups.find((group) => group.id === id && group.canRestart) || null;
  }

  async runRestart(target, { automatic = false } = {}) {
    if (!target?.canRestart) return { ok: false, message: '此目标不支持一键重启。' };
    if (this.jobs.has(target.id)) return { ok: false, message: '该软件正在重启。' };
    this.jobs.add(target.id);
    this.publish();
    try {
      const result = await this.restart(target, this.environment, { automatic });
      this.history.delete(target.id);
      return result;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '重启失败' };
    } finally {
      this.jobs.delete(target.id);
      this.publish();
      if (this.active) this.schedule(this.paused ? undefined : 0);
    }
  }
}

module.exports = { Monitor };
