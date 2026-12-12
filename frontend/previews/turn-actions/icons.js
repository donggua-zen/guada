// 临时设计稿：原生 16px 网格，不依赖其他图标库。
export const icons = {
  copy: { label: '复制', body: '<path d="M9.5 5.5V3.25a.75.75 0 0 0-.75-.75h-5.5a.75.75 0 0 0-.75.75v6.5a.75.75 0 0 0 .75.75H5.5"/><rect x="5.5" y="5.5" width="7" height="8" rx="1"/>' },
  regenerate: { label: '重新生成', body: '<path d="M13.1 6A5.25 5.25 0 1 0 13.2 9.5M13.5 2.5v4h-4"/>' },
  branch: { label: '从此处分支', body: '<path d="M4.5 5v6M4.5 9h4a3 3 0 0 0 3-3V5"/><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="11.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/>' },
  more: { label: '更多', body: '<g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r=".875"/><circle cx="8" cy="8" r=".875"/><circle cx="12.5" cy="8" r=".875"/></g>' },
  usage: { label: 'Token 用量', body: '<path d="M2.5 3.5v9a1 1 0 0 0 1 1h10M6 10V7M9.5 10V3M13 10V5"/>' },
  clock: { label: '工作时长', body: '<circle cx="8" cy="8" r="5.5"/><path d="M8 4.5V8l2.5 1.5"/>' },
  speaker: { label: '朗读', body: '<path d="m7.5 3.5-4 3h-2v3h2l4 3zM10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.25 6.25 0 0 1 0 9"/>' },
  edit: { label: '编辑', body: '<path d="m9.5 3.5 3 3M3 10l7.5-7.5a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L6 13l-3.5.5z"/>' },
  delete: { label: '删除', body: '<path d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.5 8a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1l.5-8M6.5 7.5v3M9.5 7.5v3"/>' },
};
export function svg(key, size = 16) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-icon="${key}">${icons[key].body}</svg>`;
}
