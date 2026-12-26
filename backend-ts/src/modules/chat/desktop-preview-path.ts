import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { PreviewScope } from './preview-ticket.service';

const deny = () => new ForbiddenException('File outside HTML preview scope');

/** 在任何 normalize / resolve 之前检查，不能把隐藏、上跳、盘符、NTFS 数据流等消掉再授权。 */
export function isPreviewPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    value.split('/').every(name => name && !name.startsWith('.') && !/[\\:?\x00-\x1f]|[. ]$/.test(name));
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw deny();
  }
}

/** URL 只解码一次，段内编码的斜杠不能改变目录层级。POST 的 path 是文件名，不是 URL。 */
export function decodePreviewPath(encodedPath: string): string {
  if (/%2f/i.test(encodedPath)) throw deny();
  return decode(encodedPath);
}

function assertUnderRoot(filePath: string, root: string): void {
  if (root !== '.' && (!isPreviewPath(root) || !filePath.startsWith(`${root}/`))) throw deny();
}

/** 签发和每次读取（含子资源）共用。旧桌面代理的额外根目录只能进一步收窄票据。 */
export async function resolvePreviewFile(
  workspaceDir: string, filePath: string, scope?: PreviewScope, desktopRoot?: string | string[],
) {
  if (!isPreviewPath(filePath)) throw deny();
  if (scope) assertUnderRoot(filePath, scope.root);
  if (desktopRoot !== undefined) {
    if (typeof desktopRoot !== 'string') throw deny();
    assertUnderRoot(filePath, decode(desktopRoot));
  }

  try {
    // 工作区本身可以是链接；其下逐级 lstat，不能经由目录链接或 Windows junction 读到别处。
    const workspace = await realpath(workspaceDir);
    const workspaceId = createHash('sha256').update(workspace).digest('base64url');
    if (scope && scope.workspaceId !== workspaceId) throw deny();
    const parts = filePath.split('/');
    const name = parts.pop()!;
    let directory = workspace;
    for (const part of parts) {
      directory = path.join(directory, part);
      if (!(await lstat(directory)).isDirectory()) throw deny();
    }
    const resolvedPath = path.join(directory, name);
    const stat = await lstat(resolvedPath);
    if (stat.isDirectory()) throw new BadRequestException('Cannot read directory as file');
    if (!stat.isFile() || stat.nlink !== 1) throw deny();
    // 再拒绝实际落点与授权路径不一致的文件（如短文件名别名）。
    if (path.relative(resolvedPath, await realpath(resolvedPath)) !== '') throw deny();
    return { resolvedPath, stat, workspaceId };
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT': case 'ENOTDIR': throw new NotFoundException('File not found');
      case 'ELOOP': case 'EPERM': case 'EACCES': case 'ENAMETOOLONG': throw deny();
      default: throw error;
    }
  }
}
