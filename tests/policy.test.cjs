'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, eligibleTarget, groupApplications, scoreGroup, settingsOf } = require('../app/core/policy.cjs');

const mb = 2 ** 20;
const env = { selfPid: 42, selfPath: 'C:\\Tools\\MemGuard.exe', windowsDir: 'C:\\Windows', sessionId: 1 };
const row = (overrides) => ({ pid: 50, name: 'demo', path: 'C:\\Tools\\Demo.exe', sessionId: 1, started: '640009000000000000',
  privateBytes: 900 * mb, workingSetBytes: 850 * mb, gpuSharedBytes: null, ...overrides });

test('countdown defaults off for existing configurations and accepts only valid integer seconds', () => {
  assert.equal(settingsOf({ intervalSeconds: 60 }).autoRestartSeconds, 0);
  assert.equal(settingsOf({ autoRestartSeconds: 60 }).autoRestartSeconds, 60);
  assert.equal(settingsOf({ autoRestartSeconds: 600 }).autoRestartSeconds, 600);
  for (const invalid of [-1, 601, 2.5, '60']) {
    assert.equal(settingsOf({ autoRestartSeconds: invalid }).autoRestartSeconds, 0);
  }
});

test('group identity is executable path plus session, not a basename; GPU evidence is not summed', () => {
  const groups = groupApplications([row({ gpuSharedBytes: 500 * mb }), row({ pid: 51, path: 'c:\\tools\\demo.EXE', gpuSharedBytes: 600 * mb }),
    row({ pid: 52, path: 'C:\\Preview\\demo.exe' }), row({ pid: 53, sessionId: 2 }), row({ pid: 54, sessionId: 0 })], DEFAULTS, env);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].privateBytes, 1800 * mb);
  assert.equal(groups[0].gpuSharedBytes, 600 * mb);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[1].gpuSharedBytes, null);
  assert.equal(eligibleTarget(groups[2], env), false);
});

test('an Infoflow-like GPU signal enters the ranking despite low physical working set', () => {
  const group = row({ workingSetBytes: 1030 * mb, gpuSharedBytes: 5000 * mb });
  const system = { totalBytes: 32000 * mb, availableBytes: 1200 * mb };
  const result = scoreGroup(group, system, DEFAULTS);
  assert.ok(result.candidate && result.score >= DEFAULTS.scoreThreshold);
  assert.match(result.reasons[0], /GPU/);
  assert.equal(scoreGroup(group, system, { ...DEFAULTS, useGpu: false }).score, 0);
});

test('stable and shrinking observations are not counted as growth', () => {
  const group = row({ workingSetBytes: 3072 * mb });
  const baseline = scoreGroup(group, {}, DEFAULTS);
  for (const memory of [3072, 3500]) {
    assert.deepEqual(scoreGroup(group, {}, DEFAULTS, { memory: memory * mb, gpu: null }), baseline);
  }
  assert.ok(scoreGroup(group, {}, DEFAULTS, { memory: 2300 * mb, gpu: null }).score > baseline.score);
});

test('100 is reachable when the GPU signal is switched off', () => {
  const result = scoreGroup(row({ workingSetBytes: 8000 * mb }), { totalBytes: 10000 * mb, availableBytes: 200 * mb },
    { ...DEFAULTS, useGpu: false, scoreThreshold: 100 });
  assert.equal(result.score, 100);
});

test('restart guards cannot be removed by changing the monitor lists', () => {
  const [normal] = groupApplications([row()], DEFAULTS, env);
  assert.equal(eligibleTarget(normal, env), true);
  for (const overrides of [{ path: null }, { path: 'C:\\Windows\\test.exe' }, { path: '\\\\host\\share\\demo.exe' },
    { name: 'powershell' }, { started: null }, { pid: 42 }, { path: env.selfPath }, { sessionId: null }]) {
    const [group] = groupApplications([row(overrides)], { ...DEFAULTS, ignore: '' }, env);
    assert.equal(eligibleTarget(group, env), false);
  }
  assert.equal(settingsOf({ scoreThreshold: 101, useGpu: 'true' }).scoreThreshold, DEFAULTS.scoreThreshold);
});
