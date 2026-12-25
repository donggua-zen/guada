import {
  buildToolHandlerDef,
  normalizeLegacyToolParameters,
} from "./tool-def";

describe("legacy tool parameters schema", () => {
  it("strips boolean required markers from properties and builds top-level required array", () => {
    const schema = normalizeLegacyToolParameters({
      prompt: { type: "string", description: "p" },
      ratio: { type: "string", required: false, description: "r" },
      count: { type: "number", required: false, description: "c" },
      meta: {
        type: "object",
        properties: {
          nested: { type: "string", required: false },
        },
        required: ["nested"],
      },
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        prompt: { type: "string", description: "p" },
        ratio: { type: "string", description: "r" },
        count: { type: "number", description: "c" },
        meta: {
          type: "object",
          properties: {
            nested: { type: "string" },
          },
          required: ["nested"],
        },
      },
      required: ["prompt", "meta"],
    });
    expect(JSON.stringify(schema)).not.toContain('"required":false');
  });

  it("does not mutate the plugin-provided parameter map", () => {
    const parameters = {
      ratio: { type: "string", required: false },
    };
    normalizeLegacyToolParameters(parameters);
    expect(parameters.ratio).toEqual({ type: "string", required: false });
  });

  it("buildToolHandlerDef emits valid JSON Schema for legacy tools", () => {
    const tool = buildToolHandlerDef({
      name: "legacy_tool",
      description: "legacy",
      parameters: {
        prompt: { type: "string" },
        ratio: { type: "string", required: false },
        count: { type: "number", required: false },
      },
      execute: async () => "ok",
    });

    expect(tool.parameters.type).toBe("object");
    expect(tool.parameters.required).toEqual(["prompt"]);
    expect(tool.parameters.properties.prompt).toEqual({ type: "string" });
    expect(tool.parameters.properties.ratio).toEqual({ type: "string" });
    expect(tool.parameters.properties.count).toEqual({ type: "number" });
    expect(JSON.stringify(tool.parameters)).not.toContain('"required":false');
  });

  it("collapses anyOf and drops pattern while keeping length bounds", () => {
    const schema = normalizeLegacyToolParameters({
      query: {
        anyOf: [
          { type: "string", description: "按文本查" },
          { type: "number", description: "按编号查" },
        ],
      },
      digest: {
        type: "string",
        pattern: "[0-9a-fA-F]{64}",
        minLength: 64,
        maxLength: 64,
      },
      choose: { oneOf: [{ type: "string" }, { type: "number" }] },
    });

    expect(schema.properties.query).toEqual({
      type: ["string", "number"],
    });
    expect(schema.properties.digest).toEqual({
      type: "string",
      minLength: 64,
      maxLength: 64,
    });
    expect((schema.properties.choose as any).oneOf).toEqual([
      { type: "string" },
      { type: "number" },
    ]);
    expect(schema.required).toEqual(["query", "digest", "choose"]);
    expect(JSON.stringify(schema)).not.toContain('"anyOf"');
    expect(JSON.stringify(schema)).not.toContain('"pattern"');
  });

  it("returns empty object schema when parameters are absent", () => {
    expect(normalizeLegacyToolParameters(undefined)).toEqual({
      type: "object",
      properties: {},
    });
  });
});
