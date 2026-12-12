/** 代码块的 Vue 与 HTML 两条渲染路径共享静态图形，复制同时与回合操作栏复用。 */
export const codeActionSvgAttrs = {
  xmlns: 'http://www.w3.org/2000/svg',
  width: '16', height: '16', viewBox: '0 0 16 16',
  fill: 'none', stroke: 'currentColor', 'stroke-width': '1.25',
  'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  'aria-hidden': 'true', focusable: 'false',
} as const;

export const copyIconPath = 'M9.5 5.5V3.25a.75.75 0 0 0-.75-.75h-5.5a.75.75 0 0 0-.75.75v6.5a.75.75 0 0 0 .75.75H5.5';
export const copyIconRect = { x: '5.5', y: '5.5', width: '7', height: '8', rx: '1' } as const;
/** 顶部短行、中央长行在右端折回下一行，箭头向左表示换行后的起点。 */
export const wrapIconPath = 'M2.5 3.5h10M2.5 7.5h9a2.5 2.5 0 0 1 0 5h-4m2-2-2 2 2 2M2.5 12.5h2';

/** 只序列化以上静态属性，不接收 Markdown 或其他用户输入。 */
function attrs(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => `${key}="${value}"`).join(' ');
}
export function codeActionSvg(name: 'copy' | 'wrap'): string {
  const body = name === 'copy'
    ? `<path d="${copyIconPath}"/><rect ${attrs(copyIconRect)}/>`
    : `<path d="${wrapIconPath}"/>`;
  return `<svg ${attrs(codeActionSvgAttrs)}>${body}</svg>`;
}
