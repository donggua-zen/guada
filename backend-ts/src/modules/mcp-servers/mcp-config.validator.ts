import * as yaml from "js-yaml";
import { isValidMcpServerId } from "./mcp-file.store";

export interface McpConfigValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const KNOWN_KEYS = new Set([
  "id",
  "name",
  "url",
  "type",
  "description",
  "headers",
  "command",
  "args",
  "env",
  "cwd",
  "timeoutMs",
  "enabled",
  "origin",
  "createdAt",
  "updatedAt",
]);

const TRANSPORT_TYPES = new Set(["stdio", "sse", "streamableHttp"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isDateLike(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return !Number.isNaN(Date.parse(value));
  return false;
}

/**
 * 校验 MCP 服务器 YAML 正本。
 *
 * 只报告字段名与原因，不回显字段值（headers/env/args 里可能有密钥）。
 * 与 `McpFileStore.parse()` 的宽容读取不同，这里刻意严格：目标是让模型在
 * `apply_config`/`refresh_tools` 之前发现拼写、类型与互斥字段问题。
 */
export function validateMcpServerYaml(
  content: string,
  fileId: string,
): McpConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isValidMcpServerId(fileId)) {
    errors.push(
      `文件名 "${fileId}" 不是合法 id：不能包含路径字符，不能以 . 开头`,
    );
  }

  let doc: unknown;
  try {
    doc = yaml.load(content);
  } catch (error) {
    return {
      ok: false,
      errors: [`YAML 解析失败：${(error as Error)?.message ?? String(error)}`],
      warnings,
    };
  }

  if (doc === null || doc === undefined) {
    return { ok: false, errors: ["配置文件为空"], warnings };
  }
  if (!isRecord(doc)) {
    return { ok: false, errors: ["根节点必须是映射（key: value）"], warnings };
  }

  const raw = doc;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(`未知字段 "${key}" 将被忽略`);
    }
  }

  if (raw.id !== undefined) {
    warnings.push("不要在 YAML 里写 id；文件名就是 id，写入的 id 会被忽略");
  }
  if (raw.name === undefined || raw.name === null) {
    warnings.push("name 未设置，将使用文件名作为显示名");
  } else if (!isNonEmptyString(raw.name)) {
    errors.push("name 必须是非空字符串");
  }

  if (raw.type !== undefined && raw.type !== null) {
    if (typeof raw.type !== "string" || !TRANSPORT_TYPES.has(raw.type)) {
      errors.push("type 必须是 stdio、sse 或 streamableHttp");
    }
  }

  if (raw.url !== undefined && raw.url !== null && !isNonEmptyString(raw.url)) {
    errors.push("url 必须是非空字符串");
  } else if (isNonEmptyString(raw.url) && !isValidUrl(raw.url)) {
    errors.push("url 不是合法 URL");
  }

  if (
    raw.command !== undefined &&
    raw.command !== null &&
    !isNonEmptyString(raw.command)
  ) {
    errors.push("command 必须是非空字符串");
  }

  if (isNonEmptyString(raw.url) && isNonEmptyString(raw.command)) {
    errors.push("不能同时配置 url 和 command（stdio 与 HTTP 二选一）");
  }

  const effectiveType =
    typeof raw.type === "string" && TRANSPORT_TYPES.has(raw.type)
      ? raw.type
      : isNonEmptyString(raw.command)
        ? "stdio"
        : "streamableHttp";

  if (effectiveType === "stdio" && !isNonEmptyString(raw.command)) {
    errors.push("stdio 服务器必须配置 command");
  }
  if (effectiveType !== "stdio" && !isNonEmptyString(raw.url)) {
    errors.push("HTTP 服务器必须配置 url");
  }

  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args)) {
      errors.push("args 必须是字符串数组");
    } else if (raw.args.some((arg) => typeof arg !== "string")) {
      errors.push("args 的每一项都必须是字符串");
    }
  }

  if (raw.env !== undefined && raw.env !== null) {
    if (!isRecord(raw.env)) {
      errors.push("env 必须是映射（key: value）");
    } else if (Object.values(raw.env).some((value) => typeof value !== "string")) {
      warnings.push("env 的值将统一转成字符串；建议直接写成字符串");
    }
  }

  if (raw.headers !== undefined && raw.headers !== null) {
    if (!isRecord(raw.headers)) {
      errors.push("headers 必须是映射（key: value）");
    } else if (
      Object.values(raw.headers).some((value) => typeof value !== "string")
    ) {
      errors.push("headers 的值必须都是字符串");
    }
  }

  if (
    raw.cwd !== undefined &&
    raw.cwd !== null &&
    typeof raw.cwd !== "string"
  ) {
    errors.push("cwd 必须是字符串");
  }

  if (
    raw.description !== undefined &&
    raw.description !== null &&
    typeof raw.description !== "string"
  ) {
    warnings.push("description 不是字符串，将被忽略");
  }

  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null) {
    const timeout =
      typeof raw.timeoutMs === "string" ? Number(raw.timeoutMs) : raw.timeoutMs;
    if (
      typeof timeout !== "number" ||
      !Number.isFinite(timeout) ||
      timeout <= 0
    ) {
      errors.push("timeoutMs 必须是正数（毫秒）");
    } else if (typeof raw.timeoutMs === "string") {
      warnings.push("timeoutMs 建议写成数字，而不是字符串");
    }
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    if (raw.enabled === "false") {
      errors.push('enabled 必须是布尔值；字符串 "false" 会被当成 true');
    } else {
      errors.push("enabled 必须是布尔值（true/false）");
    }
  }

  for (const key of ["createdAt", "updatedAt"] as const) {
    if (raw[key] !== undefined && raw[key] !== null && !isDateLike(raw[key])) {
      warnings.push(`${key} 不是可解析的时间，将被忽略`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
