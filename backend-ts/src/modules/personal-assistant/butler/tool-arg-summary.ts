/**
 * 已知工具的参数摘要。
 *
 * 转写里直接展示原始 JSON 参数，会让 write/edit 的正文、subagent 的 task 等
 * 大字段吃掉整条消息预算。这里按插件注册的 schema + display 元信息挑选字段：
 * - argsKey / descriptionKey / renderer 语义字段优先；
 * - 其他标量参数只在足够短时保留；
 * - 已知大字段丢弃，但保留 `key omitted: N chars` 标记，避免误导为“没有这个参数”；
 * - 未知工具或参数解析失败时，退回原始参数截断。
 */
import { PluginRegistry } from '../../plugins/registry/plugin-registry';
import type { ToolHandlerDef } from '../../plugins/types/plugin.types';
import {
  BUTLER_TOOL_ARG_SMALL_MAX_CHARS,
  BUTLER_TOOL_ARG_VALUE_MAX_CHARS,
  BUTLER_TOOL_ARGS_MAX_CHARS,
} from './butler.constants';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function valueLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

function capRaw(raw: string): string {
  if (raw.length <= BUTLER_TOOL_ARGS_MAX_CHARS) return raw;
  return `${raw.slice(0, BUTLER_TOOL_ARGS_MAX_CHARS)}… [truncated ${
    raw.length - BUTLER_TOOL_ARGS_MAX_CHARS
  } chars]`;
}

function capValue(value: unknown, max: number): unknown {
  if (typeof value !== 'string' || value.length <= max) return value;
  return `${value.slice(0, max)}… [truncated ${value.length - max} chars]`;
}

/** 构建全量工具定义索引；插件热重载后重新构建即可，避免缓存陈旧。 */
export function buildToolDefinitionIndex(): Map<string, ToolHandlerDef> {
  const index = new Map<string, ToolHandlerDef>();
  for (const pluginId of PluginRegistry.getAllIds()) {
    for (const tool of PluginRegistry.getTools(pluginId)) {
      if (!index.has(tool.name)) index.set(tool.name, tool);
    }
    for (const kit of PluginRegistry.getToolKits(pluginId)) {
      for (const tool of kit.tools) {
        if (!index.has(tool.name)) index.set(tool.name, tool);
      }
    }
  }
  return index;
}

export function summarizeToolArguments(
  toolName: string,
  rawArgs: string,
  definitions: Map<string, ToolHandlerDef>,
): string {
  const raw = String(rawArgs ?? '');
  if (!raw.trim()) return raw;

  const def = definitions.get(toolName);
  if (!def) return capRaw(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return capRaw(raw);
  }
  if (!isRecord(parsed)) return capRaw(raw);

  const properties = def.parameters?.properties ?? {};
  // 没有注册参数形状的已知工具（理论上不存在）不做猜测
  if (Object.keys(properties).length === 0) return capRaw(raw);

  const keep = new Set<string>();
  const primary = new Set<string>();
  const addPrimary = (key: string | undefined) => {
    if (!key || !(key in parsed)) return;
    keep.add(key);
    primary.add(key);
  };

  addPrimary(def.argsKey);
  addPrimary(def.descriptionKey);
  const renderer = def.displayRenderer;
  if (renderer?.fields) {
    addPrimary(renderer.fields.file);
    if (renderer.kind === 'terminal') addPrimary(renderer.fields.command);
    // diff 的 old/new、content 的 content 属于大字段，故意不保留
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (keep.has(key)) continue;
    if (!(key in properties)) continue;
    if (!isScalar(value)) continue;
    // 非主参数只在足够短时保留；长内容（content/task/old_text 等）统一丢弃并标注长度
    if (valueLength(value) > BUTLER_TOOL_ARG_SMALL_MAX_CHARS) continue;
    keep.add(key);
  }

  const selected: Record<string, unknown> = {};
  const dropped: Array<{ key: string; chars: number }> = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!keep.has(key)) {
      const chars = valueLength(value);
      if (chars > 0) dropped.push({ key, chars });
      continue;
    }
    selected[key] = capValue(
      value,
      primary.has(key)
        ? BUTLER_TOOL_ARG_VALUE_MAX_CHARS
        : BUTLER_TOOL_ARG_SMALL_MAX_CHARS,
    );
  }

  let summary = Object.keys(selected).length > 0
    ? JSON.stringify(selected)
    : '';
  if (summary.length > BUTLER_TOOL_ARGS_MAX_CHARS) {
    summary = capRaw(summary);
  }
  if (dropped.length > 0) {
    summary += ` [${dropped
      .map((item) => `${item.key} omitted: ${item.chars} chars`)
      .join('; ')}]`;
  }
  return summary;
}
