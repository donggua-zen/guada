import { ForbiddenException } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodePreviewPath, resolvePreviewFile } from '../../src/modules/chat/desktop-preview-path';
import type { PreviewScope } from '../../src/modules/chat/preview-ticket.service';

describe('HTML 预览的目录权限', () => {
  let workspace: string;
  let scope: PreviewScope;
  const site = '演示 #1';
  const validate = (name: string, directory = site) =>
    resolvePreviewFile(workspace, name, undefined, encodeURIComponent(directory));

  beforeAll(async () => {
    const tmp = path.resolve(__dirname, '../../tmp');
    fs.mkdirSync(tmp, { recursive: true });
    workspace = fs.mkdtempSync(path.join(tmp, 'desktop-preview-'));
    fs.mkdirSync(path.join(workspace, site, 'css'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'other', site), { recursive: true });
    for (const name of ['index.html', `${site}/index.html`, `${site}/css/a.css`, `${site}/.hidden`,
      'other/a.css', `other/${site}/index.html`]) {
      fs.writeFileSync(path.join(workspace, name), 'fixture');
    }
    const { workspaceId } = await resolvePreviewFile(workspace, `${site}/index.html`);
    scope = { mode: 'desktop', root: site, workspaceId };
  });
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

  it('允许根目录入口和当前目录的子资源，桌面头以整体编码传入多级目录', async () => {
    await expect(validate('index.html', '.')).resolves.toMatchObject({ resolvedPath: path.join(workspace, 'index.html') });
    await expect(validate(`${site}/css/a.css`)).resolves.toMatchObject({ workspaceId: scope.workspaceId });
    await expect(validate(`${site}/css/a.css`, `${site}/css`)).resolves.toBeDefined();
  });

  it('拒绝其他目录、隐藏文件和非法头值', async () => {
    for (const name of ['other/a.css', 'index.html', `${site}/.hidden`]) {
      await expect(validate(name)).rejects.toBeInstanceOf(ForbiddenException);
    }
    for (const encodedRoot of ['..', '%', '', '/other', 'a%2F..', ['.']]) {
      await expect(resolvePreviewFile(workspace, 'index.html', undefined, encodedRoot))
        .rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('URL 逐段只解码一次，拒绝非法编码和段内分隔符', () => {
    expect(decodePreviewPath('%23/a%252Fb')).toBe('#/a%2Fb');
    for (const encoded of ['%', 'a%2Fb', 'a%2fb']) {
      expect(() => decodePreviewPath(encoded)).toThrow(ForbiddenException);
    }
  });

  it('同一会话换工作区后旧目录票据不可再用，即使相对路径相同', async () => {
    await expect(resolvePreviewFile(path.join(workspace, 'other'), `${site}/index.html`, scope))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('允许工作区本身是链接，拒绝其下的目录链接及多链接文件', async () => {
    const link = path.join(workspace, site, 'link');
    fs.symlinkSync(path.join(workspace, 'other'), link, 'junction');
    await expect(resolvePreviewFile(link, 'a.css')).resolves.toBeDefined();
    await expect(validate(`${site}/link/a.css`)).rejects.toBeInstanceOf(ForbiddenException);
    fs.linkSync(path.join(workspace, 'other', site, 'index.html'), path.join(workspace, site, 'alias.html'));
    await expect(validate(`${site}/alias.html`)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(resolvePreviewFile(workspace, `other/${site}/index.html`)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
