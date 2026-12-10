import type {
  McpLoadError,
  McpServerRow,
} from '../../mcp-servers/mcp-file.store';
import type { McpReloadResult } from '../../mcp-servers/mcp-server.service';
import type { McpConfigValidationResult } from '../../mcp-servers/mcp-config.validator';

/** 列表最多展示的服务器数 */
export const MCP_ADMIN_LIST_MAX = 100;
/** 详情里最多列出的工具名数量 */
export const MCP_ADMIN_TOOL_NAMES_MAX = 20;
/** 校验/加载错误最多展示条数 */
export const MCP_ADMIN_ISSUES_MAX = 30;
/** 错误信息截断长度 */
export const MCP_ADMIN_ERROR_MAX_CHARS = 1200;
/** 列表 target 列截断长度 */
export const MCP_ADMIN_TARGET_MAX_CHARS = 120;

export function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * URL 只保留协议 + host，隐藏 path/query。
 *
 * MCP 的 HTTP endpoint 经常把 token 放在查询串或路径里，工具输出不应把它们
 * 带进模型上下文。需要完整 URL 时由模型直接 read 配置文件。
 */
export function redactMcpUrl(url: string | null): string {
  if (!url) return '-';
  try {
    const parsed = new URL(url);
    const path = parsed.pathname && parsed.pathname !== '/' ? '/<path>' : '';
    const query = parsed.search ? '?<query>' : '';
    return `${parsed.protocol}//${parsed.host}${path}${query}`;
  } catch {
    return '<invalid-url>';
  }
}

function typeOf(row: McpServerRow): string {
  return row.type || (row.command ? 'stdio' : 'streamableHttp');
}

function toolCount(row: McpServerRow): number {
  return row.tools ? Object.keys(row.tools).length : 0;
}

function targetOf(row: McpServerRow): string {
  const target = row.command
    ? `stdio:${row.command}`
    : row.url
      ? `http:${redactMcpUrl(row.url)}`
      : '-';
  return truncateText(target, MCP_ADMIN_TARGET_MAX_CHARS);
}

function formatKeys(value: Record<string, unknown> | null): string {
  if (!value) return '(none)';
  const keys = Object.keys(value);
  if (keys.length === 0) return '(none)';
  return truncateText(keys.join(', '), 300);
}

function formatToolNames(row: McpServerRow): string {
  if (!row.tools) return '';
  const names = Object.keys(row.tools);
  if (names.length === 0) return '';
  const shown = names.slice(0, MCP_ADMIN_TOOL_NAMES_MAX);
  const suffix =
    names.length > shown.length
      ? `, ... (+${names.length - shown.length})`
      : '';
  return ` [${shown.join(', ')}${suffix}]`;
}

export function formatMcpServerList(
  rows: McpServerRow[],
  dir: string,
  errors: McpLoadError[],
): string {
  const shown = rows.slice(0, MCP_ADMIN_LIST_MAX);
  const lines = [
    `dir=${dir}`,
    `total=${rows.length} enabled=${rows.filter((row) => row.enabled).length} shown=${shown.length}`,
    'id | name | type | enabled | tools | target',
  ];

  if (shown.length === 0) {
    lines.push('(no servers)');
  } else {
    for (const row of shown) {
      lines.push(
        `${row.id} | ${row.name || row.id} | ${typeOf(row)} | ${row.enabled} | ${toolCount(row)} | ${targetOf(row)}`,
      );
    }
  }

  if (rows.length > shown.length) {
    lines.push(
      `... ${rows.length - shown.length} more; use get_server with a specific id`,
    );
  }

  if (errors.length > 0) {
    lines.push(`loadErrors=${errors.length}`);
    for (const error of errors.slice(0, MCP_ADMIN_ISSUES_MAX)) {
      lines.push(
        `- ${error.file}: ${truncateText(error.message, 300)}`,
      );
    }
    if (errors.length > MCP_ADMIN_ISSUES_MAX) {
      lines.push(
        `... ${errors.length - MCP_ADMIN_ISSUES_MAX} more load errors`,
      );
    }
  }

  return lines.join('\n');
}

export function formatMcpServerDetail(row: McpServerRow): string {
  const lines = [
    `id=${row.id}`,
    `name=${row.name || row.id}`,
    `type=${typeOf(row)}`,
    `enabled=${row.enabled}`,
    `command=${row.command || '-'}`,
    `args=${row.args?.length ?? 0}${row.args?.length ? ' (values hidden)' : ''}`,
    `url=${redactMcpUrl(row.url)}`,
    `headers=${formatKeys(row.headers)}`,
    `env=${formatKeys(row.env)}`,
    `cwd=${row.cwd || '-'}`,
    `timeoutMs=${row.timeoutMs ?? '-'}`,
    `tools=${toolCount(row)}${formatToolNames(row)}`,
    `createdAt=${row.createdAt}`,
    `updatedAt=${row.updatedAt}`,
  ];
  if (row.description) {
    lines.push(`description=${truncateText(row.description, 300)}`);
  }
  if (row.origin) {
    lines.push(`origin=${row.origin.market}:${row.origin.itemId}`);
  }
  return lines.join('\n');
}

export function formatMcpValidation(
  id: string | undefined,
  result: McpConfigValidationResult,
  fileCount?: number,
): string {
  const target = id ? `id=${id}` : `files=${fileCount ?? 0}`;

  if (result.ok) {
    const lines = [
      result.warnings.length > 0
        ? `OK ${target} warnings=${result.warnings.length}`
        : `OK ${target}`,
    ];
    for (const warning of result.warnings.slice(0, MCP_ADMIN_ISSUES_MAX)) {
      lines.push(`- [warning] ${warning}`);
    }
    if (result.warnings.length > MCP_ADMIN_ISSUES_MAX) {
      lines.push(
        `... ${result.warnings.length - MCP_ADMIN_ISSUES_MAX} more warnings`,
      );
    }
    return lines.join('\n');
  }

  const lines = [
    `ERROR INVALID_CONFIG ${target} errors=${result.errors.length} warnings=${result.warnings.length}`,
  ];
  for (const error of result.errors.slice(0, MCP_ADMIN_ISSUES_MAX)) {
    lines.push(`- [error] ${error}`);
  }
  if (result.errors.length > MCP_ADMIN_ISSUES_MAX) {
    lines.push(
      `... ${result.errors.length - MCP_ADMIN_ISSUES_MAX} more errors`,
    );
  }
  for (const warning of result.warnings.slice(0, MCP_ADMIN_ISSUES_MAX)) {
    lines.push(`- [warning] ${warning}`);
  }
  if (result.warnings.length > MCP_ADMIN_ISSUES_MAX) {
    lines.push(
      `... ${result.warnings.length - MCP_ADMIN_ISSUES_MAX} more warnings`,
    );
  }
  return lines.join('\n');
}

export function formatMcpApplyResult(result: McpReloadResult): string {
  const lines = [
    `${result.errors.length > 0 ? 'WARN applied' : 'OK applied'} servers=${result.servers} enabled=${result.enabled} invalidated=${result.invalidated.length} needsRefresh=${result.needsRefresh.length} errors=${result.errors.length}`,
  ];

  if (result.invalidated.length > 0) {
    lines.push(`- invalidated: ${result.invalidated.join(', ')}`);
  }
  if (result.needsRefresh.length > 0) {
    lines.push(
      `- needsRefresh: ${result.needsRefresh.join(', ')} (call refresh_tools before enabling/using)`,
    );
  }
  for (const error of result.errors.slice(0, MCP_ADMIN_ISSUES_MAX)) {
    lines.push(`- ${error.file}: ${truncateText(error.message, 300)}`);
  }
  if (result.errors.length > MCP_ADMIN_ISSUES_MAX) {
    lines.push(
      `... ${result.errors.length - MCP_ADMIN_ISSUES_MAX} more load errors`,
    );
  }

  return lines.join('\n');
}

export function formatMcpRefreshResult(row: McpServerRow): string {
  return `OK id=${row.id} tools=${toolCount(row)} enabled=${row.enabled}`;
}

export function formatMcpTestResult(
  id: string,
  result: { ok: boolean; error?: string; reason?: string },
): string {
  if (result.ok) return `OK id=${id} connected`;
  const reason = result.reason ? ` reason=${result.reason}` : '';
  return `ERROR CONNECTION_FAILED id=${id}${reason}: ${truncateText(
    result.error || 'Connection failed',
    MCP_ADMIN_ERROR_MAX_CHARS,
  )}`;
}
