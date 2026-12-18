/**
 * v6 顶层工具归一化。
 *
 * 与 v5 `PluginApiImpl.registerTool` 保持相同的 schema 展平/旧版 parameters 语义，
 * 但不再经过 `PluginApiImpl`，避免 v6 运行时依赖待删除的 v5 facade。
 */

import { z } from "zod";
import { flattenJsonSchema } from "../toolkit/toolkit";
import type { ToolHandlerDef } from "../types/plugin.types";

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
      if (!clean.type && !clean.anyOf) clean.type = "string";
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

  const schema = def.parameters
    ? {
        type: "object" as const,
        properties: def.parameters,
        required:
          Object.entries(def.parameters)
            .filter(([, value]) => (value as any).required !== false)
            .map(([key]) => key)
            .filter((key) => key.length > 0) || undefined,
      }
    : {
        type: "object" as const,
        properties: {} as Record<string, any>,
      };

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
