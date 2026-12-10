'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../app/core/monitor.cjs');

const mb = 2 ** 20;
const environment = { selfPid: 900, selfPath: 'C:\\Apps\\MemGuard.exe', windowsDir: 'C:\\Windows' };
function snapshot({ memory = 4096, pid = 500, started = '639274835128343232', path = 'C:\\Apps\\demo.exe' } = {}) {
  return { at: Date.now(), system: { totalBytes: 32000 * mb, availableBytes: 5000 * mb }, processes: [
    { pid: environment.selfPid, path: environment.selfPath, name: 'MemGuard', sessionId: 1 },
    { pid, path, started, sessionId: 1, name: 'demo', workingSetBytes: memory * mb, privateBytes: memory * mb },
  ] };
}

const make = (sample, restart = async () => ({ ok: true }), settings = { consecutive: 2, scoreThreshold: 60 }) =>
  new Monitor({ sample, restart, settings, environment });

test('threshold and consecutive sightings gate alerts; cooldown suppresses only the shown target', async () => {
  const monitor = make(async () => snapshot());
  await monitor.refresh();
  assert.equal(monitor.nextAlert(), null);
  await monitor.refresh();
  const target = monitor.nextAlert();
  assert.ok(target?.canRestart);
  monitor.deferAlert(target);
  await monitor.refresh();
  assert.equal(monitor.nextAlert(), null);
});

test('failed sampling breaks the streak and marks existing data stale', async () => {
  let fail = false;
  const monitor = make(async () => { if (fail) throw new Error('CIM error'); return snapshot(); });
  await monitor.refresh();
  const goodID = monitor.state().sample.id;
  fail = true;
  assert.equal((await monitor.refresh()).ok, false);
  assert.equal(monitor.state().error, 'CIM error');
  assert.equal(monitor.state().sample.id, goodID);
  assert.equal(monitor.targetFor(monitor.state().sample.groups[0].id, goodID), null);
  fail = false;
  await monitor.refresh();
  assert.equal(monitor.nextAlert(), null);
  assert.equal(monitor.state().sample.groups[0].streak, 1);
});

test('pausing in-flight and manual refreshes while paused never alert', async () => {
  let resolve;
  let sampler = () => new Promise((done) => { resolve = done; });
  const monitor = make(() => sampler(), undefined, { consecutive: 1, scoreThreshold: 1 });
  let events = 0;
  monitor.on('sample', () => { events++; });
  const inFlight = monitor.refresh();
  monitor.setPaused(true);
  resolve(snapshot());
  await inFlight;
  sampler = async () => snapshot();
  await monitor.refresh();
  assert.equal(monitor.state().sample.groups.length, 1);
  assert.equal(monitor.nextAlert(), null);
  assert.equal(events, 0);
});

test('startup identity changes break the growth history and alert streak even for a reused PID', async () => {
  let input = snapshot({ started: '640000000000000001', memory: 2100 });
  const monitor = make(async () => input);
  await monitor.refresh();
  input = snapshot({ started: '640000000000000002', memory: 6000 });
  await monitor.refresh();
  assert.equal(monitor.state().sample.groups[0].streak, 1);
  assert.equal(monitor.state().sample.groups[0].reasons.some((reason) => reason.includes('增长')), false);
});

test('restart locks per target and keeps the confirmed path even after a different same-name app is sampled', async () => {
  let input = snapshot();
  let release;
  const actual = [];
  const monitor = make(async () => input, (target) => {
    actual.push(target.path);
    return new Promise((resolve) => { release = resolve; });
  });
  await monitor.refresh();
  const { sample } = monitor.state();
  const confirmed = monitor.targetFor(sample.groups[0].id, sample.id);
  input = snapshot({ path: 'C:\\Preview\\demo.exe' });
  await monitor.refresh();
  assert.equal(monitor.targetFor(sample.groups[0].id, sample.id), null);
  const inFlight = monitor.runRestart(confirmed);
  assert.equal((await monitor.runRestart(confirmed)).ok, false);
  assert.deepEqual(actual, ['C:\\Apps\\demo.exe']);
  release({ ok: true });
  assert.equal((await inFlight).ok, true);
});

test('countdown expiry refreshes the target and runs one graceful-only restart despite cooldown', async () => {
  let calls = 0;
  const monitor = make(async () => { calls++; return snapshot(); }, async (target, _env, options) => {
    assert.equal(target.path, 'C:\\Apps\\demo.exe');
    assert.equal(options.automatic, true);
    assert.equal(calls, 3);
    return { ok: true };
  });
  await monitor.refresh();
  await monitor.refresh();
  const target = monitor.nextAlert();
  monitor.deferAlert(target);
  assert.equal(monitor.nextAlert(), null);
  assert.equal((await monitor.restartAfterCountdown(target, monitor.revision)).ok, true);
});

test('countdown cannot restart a recovered application or a different instance', async (t) => {
  for (const [name, changes] of Object.entries({ recovered: { memory: 100 }, replaced: { started: '1' },
    moved: { path: 'C:\\Other\\demo.exe' } })) {
    await t.test(name, async () => {
      let input = snapshot();
      const monitor = make(async () => input, () => assert.fail('Unexpected restart'));
      await monitor.refresh();
      await monitor.refresh();
      const target = monitor.nextAlert();
      input = snapshot(changes);
      assert.match((await monitor.restartAfterCountdown(target, monitor.revision)).message, /未自动重启/);
    });
  }
});

test('pausing during the final sample cancels countdown rather than restarting', async () => {
  let sampler = async () => snapshot();
  const monitor = make(() => sampler(), () => assert.fail('Unexpected restart'));
  await monitor.refresh();
  await monitor.refresh();
  const target = monitor.nextAlert();
  let resolve;
  sampler = () => new Promise((done) => { resolve = done; });
  const running = monitor.restartAfterCountdown(target, monitor.revision);
  monitor.setPaused(true);
  resolve(snapshot());
  assert.equal((await running).cancelled, true);
});
