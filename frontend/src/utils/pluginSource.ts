/**
 * 安装源「是否 GitHub」的轻量判定（前端侧，只用于决定是否显示「使用镜像」开关）。
 *
 * 真正的归一/校验在后端 `plugin-source.ts`（normalizePluginSource + parsePluginSource），
 * 这里只覆盖用户在输入框里会写的几种写法，宁可漏判也不要误判：
 *  - 规范前缀：github:owner/repo[#ref]、github://owner/repo
 *  - 仓库网页 / clone 地址：https://github.com/owner/repo[.git][/tree/...]
 *  - owner/repo 短写法（后端会归一成 github:）
 *
 * 返回 false 的（gitee:/git:/local:/本地路径）不会套镜像，与后端一致。
 */

const GITHUB_PREFIX = /^github:\/{0,2}[^/\s]+\/\S*/i
const GITHUB_URL = /^https?:\/\/(www\.)?github\.com\/[^/\s]+\/[^/\s]+/i
/** owner/repo 短写法；`D:/x` 这类盘符路径不算（后端也按本地路径处理） */
const SHORT_REPO = /^[^/#:\s]+\/[^/#\s]+(?:#[^\s]+)?$/

export function isGithubPluginSource(raw: string): boolean {
  const input = raw?.trim() ?? ''
  if (!input) return false
  if (GITHUB_PREFIX.test(input)) return true
  if (GITHUB_URL.test(input)) return true
  return SHORT_REPO.test(input)
}
