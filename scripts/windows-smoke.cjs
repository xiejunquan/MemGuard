'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { executeWindowsPowerShell, sampleWindows } = require('../app/windows/sampler.cjs');
const { restartWindows } = require('../app/windows/restart.cjs');
const { DEFAULTS, groupApplications } = require('../app/core/policy.cjs');

async function fixture() {
  assert.equal(process.platform, 'win32');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'memguard-v2-test-'));
  const image = path.join(folder, `mg-fixture-${randomUUID()}.exe`);
  const env = { MEMGUARD_FIXTURE_IMAGE: image };
  const environment = { windowsDir: process.env.SystemRoot, selfPid: process.pid, selfPath: process.execPath };
  const source = `Add-Type -TypeDefinition @'
public static class Fixture {
  public static void Main() { System.Threading.Thread.Sleep(90000); }
}
'@ -OutputType WindowsApplication -OutputAssembly $env:MEMGUARD_FIXTURE_IMAGE -ErrorAction Stop`;

  try {
    await executeWindowsPowerShell(source, { timeoutMs: 15000, env });
    const child = spawn(image, { windowsHide: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    await wait(250);
    const getTarget = async () => {
      const { processes } = await sampleWindows();
      return groupApplications(processes.filter((item) => item.path?.toLowerCase() === image.toLowerCase()), DEFAULTS, environment)[0];
    };
    const target = await getTarget();
    assert.equal(target?.count, 1);
    const stale = { ...target, members: [{ ...target.members[0], started: '1' }] };
    assert.match((await restartWindows(stale, environment, () => assert.fail('stale target requested force'))).message, /未执行操作/);
    let asked = 0;
    const refused = await restartWindows(target, environment, () => { asked++; return false; });
    assert.ok(refused.cancelled);
    assert.equal((await getTarget()).members[0].pid, target.members[0].pid);
    const auto = await restartWindows(target, environment);
    assert.equal(auto.ok, false);
    assert.match(auto.message, /没有强制结束进程/);
    assert.equal((await getTarget()).members[0].started, target.members[0].started);
    const result = await restartWindows(target, environment, () => { asked++; return true; });
    assert.equal(asked, 2);
    assert.equal(result.ok, true, result.message);
    const replacement = await getTarget();
    assert.ok(replacement);
    assert.notEqual(replacement.members[0].started, target.members[0].started);
    console.log('WINDOWS_SMOKE_OK: stale instance rejected; cancel and automatic no-force both preserved the fixture; confirmed restart replaced it.');
  } finally {
    await executeWindowsPowerShell(`
      $image = $env:MEMGUARD_FIXTURE_IMAGE
      foreach ($item in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($image))) {
        try { if ($item.MainModule.FileName -ieq $image -and -not $item.HasExited) { $item.Kill(); $null = $item.WaitForExit(2000) } } catch {}
      }
    `, { env }).catch(() => {});
    await fs.unlink(image).catch(() => {});
    await fs.rmdir(folder).catch(() => {});
  }
}

fixture().catch((error) => { console.error(error); process.exitCode = 1; });
