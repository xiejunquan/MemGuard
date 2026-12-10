'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { eligibleTarget } = require('../core/policy.cjs');
const { executeWindowsPowerShell } = require('./sampler.cjs');

const script = fs.readFileSync(path.join(__dirname, 'restart.ps1'), 'utf8');
const results = {
  blocked: '目标受保护、路径不存在，或不属于当前 Windows 会话。',
  stale: '软件实例已经变化，未执行操作。请刷新后重新确认。',
  replaced: '发现应用已自行启动了新实例，未对新实例执行关闭或重新启动。',
  'not-stopped': '有进程仍未退出，未启动另一份程序。',
  exited: '启动后程序立刻退出。它可能需要从原快捷方式、登录器或带参数的入口开启。',
  failed: '关闭或启动未完成，目标可能缺少操作权限。请检查应用当前状态。',
};

async function restartWindows(target, environment, confirmForce) {
  if (!eligibleTarget(target, { ...environment, sessionId: target.sessionId })) return { ok: false, message: results.blocked };
  const request = JSON.stringify({ path: target.path, sessionId: target.sessionId, members: target.members });
  const invoke = async (force) => {
    const output = await executeWindowsPowerShell(script, { timeoutMs: 25000, env: {
      MEMGUARD_RESTART_TARGET: request, MEMGUARD_RESTART_FORCE: force ? '1' : '0',
    } });
    return JSON.parse(output.trim().replace(/^\uFEFF/, '')).status;
  };
  let status = await invoke(false);
  if (status === 'needs-force') {
    if (!confirmForce) return { ok: false, message: '软件未正常退出，自动重启未完成；没有强制结束进程。' };
    if (!(await confirmForce(target))) return { ok: false, cancelled: true, message: '已取消强制关闭，未重新启动。' };
    status = await invoke(true);
  }
  return status === 'running' ? { ok: true, message: `${target.name}.exe 已重新运行。` }
    : { ok: false, message: Object.hasOwn(results, status) ? results[status] : results.failed };
}

module.exports = { restartWindows };
