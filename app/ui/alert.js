'use strict';

const byId = (id) => document.getElementById(id);
const cancel = () => window.memoryAlert.choose('cancel');
byId('cancel').addEventListener('click', cancel);
byId('restart').addEventListener('click', () => window.memoryAlert.choose('restart'));
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') cancel(); });

window.memoryAlert.read().then(async (data) => {
  if (!data) return;
  const target = byId('target');
  const path = byId('path');
  const notice = byId('notice');
  const digits = byId('seconds');
  const label = byId('countdown-label');
  const progress = byId('time-left');
  target.textContent = `${data.name}.exe`;
  target.title = target.textContent;
  path.textContent = data.path || '执行路径不可读取';
  if (data.path) path.title = data.path;
  byId('score').textContent = data.score;
  byId('streak').textContent = `连续 ${data.streak} 次达标`;
  byId('reasons').replaceChildren(...data.reasons.map((reason) => {
    const item = document.createElement('li');
    item.textContent = reason;
    return item;
  }));
  byId('restart').hidden = !data.canRestart;
  if (data.duration > 0) {
    byId('detail').textContent = '请先保存工作。到时重新检查占用，符合条件才尝试正常重启。';
  } else if (data.canRestart) {
    byId('detail').textContent = '保存工作后可立即重启，或取消本次提醒。';
  } else {
    byId('detail').textContent = '程序路径、会话或进程身份无法安全验证。';
  }

  const ready = await window.memoryAlert.ready();
  if (!ready) return;
  if (ready.deadline) {
    notice.dataset.mode = 'countdown';
    progress.max = data.duration * 1000;
    progress.hidden = false;
    const update = () => {
      const remaining = Math.max(0, ready.deadline - Date.now());
      digits.hidden = remaining === 0;
      digits.textContent = remaining ? Math.ceil(remaining / 1000) : '';
      label.textContent = remaining ? ' 秒后自动重启' : '正在复核是否需要自动重启…';
      progress.value = remaining;
    };
    update();
    setInterval(update, 200);
  } else if (data.canRestart) {
    label.textContent = '自动重启已关闭';
  } else {
    label.textContent = '此目标仅提醒，不支持重启';
  }
}).catch(cancel);
