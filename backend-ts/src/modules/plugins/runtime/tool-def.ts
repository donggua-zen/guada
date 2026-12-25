/**
 * v6 顶层工具归一化。
 *
 * 与 v5 `PluginApiImpl.registerTool` 保持相同的 schema 展平/旧版 parameters 语义，
 * 但不再经过 `PluginApiImpl`，避免 v6 运行时依赖待删除的 v5 facade。
 */

import { z } from "zod";
import { flattenJsonSchema } from "../toolkit/toolkit";
import { sanitizeRawToolSchema } from "../toolkit/schema-compat.util";
import type { ToolHandlerDef } from "../types/plugin.types";

/** 递归移除旧式 parameters 里属性上的布尔 required 标记（如 required:false）。 */
function stripLegacyRequiredMarkers(value: any): any {
  if (Array.isArray(value)) return value.map(stripLegacyRequiredMarkers);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "required" && typeof child === "boolean") continue;
    out[key] = stripLegacyRequiredMarkers(child);
  }
  return out;
}

/**
 * 归一化旧式 `parameters`（属性表）为合法 JSON Schema。
 *
 * 历史上插件用 `{ ratio: { type: "string", required: false } }` 表达可选参数；
 * 这些布尔标记只是注册期元数据，不能原样留在属性 schema 中——JSON Schema 的
 * `required` 只能是顶层字符串数组，严格供应商（OpenAI 等）会直接拒绝。
 */
export function normalizeLegacyToolParameters(
  parameters: Record<string, any> | null | undefined,
): ToolHandlerDef["parameters"] {
  if (!parameters || typeof parameters !== "object") {
    return { type: "object", properties: {} };
  }
  const properties: Record<string, any> = {};
  const required: string[] = [];
  for (const [key, value] of Object.entries(parameters)) {
    if (!key) continue;
    const marker =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as any).required
        : undefined;
    if (marker !== false) required.push(key);
    properties[key] = stripLegacyRequiredMarkers(value);
  }
  return sanitizeRawToolSchema({
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  });
}

export function buildToolHandlerDef(def: any): ToolHandlerDef {
  if (def.inputSchema) {
    const zodSchema = def.inputSchema as any;
    const rawJson = z.toJSONSchema(zodSchema) as any;
    const root =
      rawJson.type === "object"
        ? rawJson
        : rawJson.$defs?.[Object.keys(rawJson.$defs || {})[0]] || rawJson;
    const required: string[] = root.required || [];
    const properties: Record<string, any> = {};
    const rawProps = root.properties || {};
    const defs = rawJson.$defs as Record<string, any> | undefined;

    for (const [key, val] of Object.entries(rawProps)) {
      const clean = flattenJsonSchema(val, 1, defs);
      if (!clean.description) clean.description = key;
      if (!clean.type && !clean.oneOf) clean.type = "string";
      properties[key] = clean;
    }

    const argsKey =
      def.display?.argsKey ??
      Object.keys(properties).find((key) => properties[key]?.type === "string");

    return {
      name: def.name,
      description: def.description,
      parameters: {
        type: "object",
        properties,
        required: required.length > 0 ? required : undefined,
      },
      _zodSchema: zodSchema,
      handler: async (args, ctx, signal) => {
        const parsed = zodSchema.parse(args);
        return def.execute(parsed, ctx, signal);
      },
      dangerLevel: def.dangerLevel,
      toolSet: def.toolSet,
      readOnly: def.readOnly,
      allowedInPlanMode: def.allowedInPlanMode,
      requiresUserInteraction: def.requiresUserInteraction,
      exemptFromLargeResult: def.exemptFromLargeResult,
      icon: def.display?.icon,
      actionType: def.display?.actionType,
      argsKey,
      argsCountUnit: def.display?.argsCountUnit,
      displayText: def.display?.text,
      displayAggregate: def.display?.aggregate,
      displayRenderer: def.display?.renderer,
      visibleTo: def.visibleTo,
    };
  }

  const schema = normalizeLegacyToolParameters(def.parameters);

  const argsKey =
    def.display?.argsKey ||
    (() => {
      const fnStr = def.execute.toString();
      const match = fnStr.match(/async\s*\(\s*\{\s*(\w+)/);
      return match?.[1];
    })();

  return {
    name: def.name,
    description: def.description,
    parameters: schema,
    handler: (args: any, ctx?: any, signal?: AbortSignal) => {
      return def.execute(args, ctx, signal);
    },
    dangerLevel: def.dangerLevel,
    toolSet: def.toolSet,
    readOnly: def.readOnly,
    allowedInPlanMode: def.allowedInPlanMode,
    requiresUserInteraction: def.requiresUserInteraction,
    exemptFromLargeResult: def.exemptFromLargeResult,
    icon: def.display?.icon,
    actionType: def.display?.actionType,
    argsKey,
    argsCountUnit: def.display?.argsCountUnit,
    displayText: def.display?.text,
    displayAggregate: def.display?.aggregate,
    displayRenderer: def.display?.renderer,
    visibleTo: def.visibleTo,
  };
}
