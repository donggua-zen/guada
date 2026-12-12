import { icons, svg } from './icons.js';

const oldIcons = await fetch('./old-icons.json').then(response => {
  if (!response.ok) throw new Error('无法载入原版图标');
  return response.json();
});
const icon = (key, old = false) => old ? oldIcons[key] : svg(key);
const button = (key, old = false, disabled = false) => `<button type="button" class="tool" data-action="${key}" data-tip="${icons[key].label}" aria-label="${icons[key].label}" ${disabled ? 'disabled' : ''}>${icon(key, old)}</button>`;
function toolbar({ old = false, speech = false, user = false, disabled = false } = {}) {
  const actions = ['copy', ...(user ? ['edit'] : ['regenerate', ...(speech ? ['speaker'] : []), 'branch']), 'more'];
  return actions.map(key => button(key, old, key === 'branch' && disabled)).join('') + (user ? '' : `<span class="meta usage" title="Token 总用量 541K">${icon('usage', old)}<span>541K tok</span></span><span class="meta">${icon('clock', old)}<span>38.8 秒</span></span><span class="timestamp" title="2026-12-12 15:22">15:22</span>`);
}
document.querySelector('#old-toolbar').innerHTML = toolbar({ old: true });
document.querySelector('#new-toolbar').innerHTML = toolbar();
document.querySelector('#demo-toolbar').innerHTML = toolbar();
document.querySelector('#user-toolbar').innerHTML = toolbar({ user: true });
document.querySelector('#disabled-toolbar').innerHTML = toolbar({ disabled: true });
document.querySelector('#icon-grid').innerHTML = Object.entries(icons).map(([key, { label }]) => `<div class="icon-card"><div class="zoom-icon">${svg(key, 64)}</div><div class="actual-icon">${svg(key)}</div><span class="icon-label">${label}</span><span class="icon-key">${key}</span></div>`).join('');

const theme = document.querySelector('#theme');
theme.addEventListener('click', () => {
  const dark = document.documentElement.classList.toggle('dark');
  theme.textContent = dark ? '切换浅色' : '切换深色';
  theme.setAttribute('aria-pressed', String(dark));
});
document.querySelector('#speech').addEventListener('change', event => {
  closeMenus();
  document.querySelector('#demo-toolbar').innerHTML = toolbar({ speech: event.target.checked });
});
let toastTimer;
function toast(message) {
  const node = document.querySelector('#toast');
  node.textContent = message;
  node.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('visible'), 2200);
}
function closeMenus() {
  document.querySelectorAll('.menu').forEach(menu => menu.remove());
  document.querySelectorAll('[aria-expanded]').forEach(node => node.setAttribute('aria-expanded', 'false'));
}
document.addEventListener('click', event => {
  const target = event.target.closest('[data-action]');
  if (!target) { closeMenus(); return; }
  const action = target.dataset.action;
  if (action === 'more') {
    const open = target.getAttribute('aria-expanded') === 'true';
    closeMenus();
    if (!open) {
      target.setAttribute('aria-expanded', 'true');
      const menu = document.createElement('div');
      menu.className = 'menu';
      menu.setAttribute('role', 'menu');
      menu.innerHTML = `<button role="menuitem" data-action="delete">${svg('delete')}删除此回合</button>`;
      target.parentElement.append(menu);
      menu.style.left = `${target.offsetLeft}px`;
    }
    return;
  }
  closeMenus();
  if (action === 'speaker') {
    const playing = target.classList.toggle('is-playing');
    const label = playing ? '停止朗读' : '朗读';
    target.setAttribute('aria-label', label);
    target.setAttribute('aria-pressed', String(playing));
    target.dataset.tip = label;
    target.innerHTML = playing ? '<span class="bars" aria-hidden="true"><i></i><i></i><i></i><i></i></span>' : svg('speaker');
    toast(playing ? '朗读波形演示（不播放音频）' : '已停止演示');
  } else {
    toast({ copy: '复制反馈演示 · 未写入剪贴板', regenerate: '重新生成演示 · 未调用模型', branch: '分支演示 · 未创建会话', edit: '编辑演示 · 未修改内容', delete: '删除演示 · 未删除真实消息' }[action]);
  }
});
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMenus(); });
document.documentElement.dataset.ready = 'true';
