/// <reference types="jest" />

import { normalizeKbRelativePath } from '../../src/modules/knowledge-base/kb-file.service';

/**
 * 「按路径取原件」的路径归一化
 *
 * 这条路由把**用户可控的相对路径**（Markdown 里的 `![](./img/a.png)`）带进服务端，
 * 所以归一化的语义必须钉死：能接受的形态、必须拒绝的形态、以及不能"猜"的地方。
 *
 * 注意这里只做**查库前的规范化**：真正落盘路径由 itemId 拼，越界路径拿不到条目，
 * 但这层仍要拒掉 `..`——否则会出现"能查到库外条目"的错觉。
 */
describe('normalizeKbRelativePath', () => {
  it('普通相对路径原样保留', () => {
    expect(normalizeKbRelativePath('docs/README.md')).toBe('docs/README.md');
  });

  it('去掉前导斜杠与 ./ 段', () => {
    expect(normalizeKbRelativePath('/docs/a.png')).toBe('docs/a.png');
    expect(normalizeKbRelativePath('./docs/./a.png')).toBe('docs/a.png');
  });

  it('反斜杠统一成正斜杠（Windows 形态）', () => {
    expect(normalizeKbRelativePath('docs\\img\\a.png')).toBe('docs/img/a.png');
  });

  it('解析 .. 但拒绝越出库根', () => {
    expect(normalizeKbRelativePath('docs/api/../img/a.png')).toBe('docs/img/a.png');
    expect(normalizeKbRelativePath('../a.png')).toBeNull();
    expect(normalizeKbRelativePath('docs/../../a.png')).toBeNull();
  });

  it('去掉查询串与锚点', () => {
    expect(normalizeKbRelativePath('docs/a.png?raw=1')).toBe('docs/a.png');
    expect(normalizeKbRelativePath('docs/a.png#top')).toBe('docs/a.png');
  });

  it('逐段 URL 解码（base href 拼出来的地址会编码一次）', () => {
    expect(normalizeKbRelativePath('docs/%E4%B8%AD%E6%96%87.png')).toBe('docs/中文.png');
    expect(normalizeKbRelativePath('docs/a%20b.png')).toBe('docs/a b.png');
  });

  it('非法编码不抛错，按原样处理', () => {
    expect(normalizeKbRelativePath('docs/%zz.png')).toBe('docs/%zz.png');
  });

  it('空值/指向根目录一律返回 null（该路由只服务具体文件）', () => {
    expect(normalizeKbRelativePath('')).toBeNull();
    expect(normalizeKbRelativePath(null)).toBeNull();
    expect(normalizeKbRelativePath(undefined)).toBeNull();
    expect(normalizeKbRelativePath('/')).toBeNull();
    expect(normalizeKbRelativePath('./')).toBeNull();
  });
});
