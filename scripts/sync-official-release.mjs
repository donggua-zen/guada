#!/usr/bin/env node
/**
 * 手动触发官网发布同步 API：一次调用更新 config.json / changelog.json / 下载页数据。
 *
 * 用法：
 *   RELEASE_ADMIN_TOKEN=xxx node scripts/sync-official-release.mjs 1.0.21
 *   RELEASE_ADMIN_TOKEN=xxx node scripts/sync-official-release.mjs v1.0.21 --dry-run
 *   RELEASE_ADMIN_TOKEN=xxx node scripts/sync-official-release.mjs 1.0.21 --description "摘要" --mandatory
 *
 * 说明：GitCode 附件必须已补传；API 会校验 GitHub Release 资产与 GitCode 可达性后才写入。
 */
const args = process.argv.slice(2);
const versionArg = args.find((arg) => !arg.startsWith('--'));
if (!versionArg) {
  console.error('用法: RELEASE_ADMIN_TOKEN=xxx node scripts/sync-official-release.mjs <version> [--dry-run] [--force] [--description <text>] [--notes-file <file>] [--mandatory]');
  process.exit(1);
}
const valueOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const token = process.env.RELEASE_ADMIN_TOKEN?.trim();
if (!token) {
  console.error('缺少 RELEASE_ADMIN_TOKEN 环境变量');
  process.exit(1);
}
const url = valueOf('--url') || process.env.RELEASE_SYNC_URL || 'https://ai.dingd.cn/api/admin/release/sync';
const fs = await import('node:fs');
const body = {
  version: versionArg,
  ...(args.includes('--dry-run') ? { dryRun: true } : {}),
  ...(args.includes('--force') ? { force: true } : {}),
  ...(args.includes('--mandatory') ? { mandatory: true } : {}),
  ...(valueOf('--description') ? { description: valueOf('--description') } : {}),
};
const notesFile = valueOf('--notes-file');
if (notesFile) body.notes = fs.readFileSync(notesFile, 'utf8');

try {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Token': token,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  console.log(JSON.stringify(data, null, 2));
  if (!response.ok) process.exit(1);
} catch (error) {
  console.error(`调用发布同步 API 失败：${error?.message || error}`);
  process.exit(1);
}
