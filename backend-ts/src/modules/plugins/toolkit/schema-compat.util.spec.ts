import {
  collapseAnyOfBranches,
  sanitizeRawToolSchema,
} from "./schema-compat.util";

describe("collapseAnyOfBranches：anyOf 确定性降级", () => {
  it("nullable 标量保留 null（type 数组）", () => {
    expect(
      collapseAnyOfBranches(
        [{ type: "string", description: "原值" }, { type: "null" }],
        { description: "查询" },
      ),
    ).toEqual({ description: "查询", type: ["string", "null"] });
  });

  it("混合标量合并为 type 数组", () => {
    expect(
      collapseAnyOfBranches([{ type: "string" }, { type: "number" }]),
    ).toEqual({ type: ["string", "number"] });
  });

  it("字面量分支合并为 enum，nullable 时 enum 含 null", () => {
    expect(
      collapseAnyOfBranches([
        { type: "string", const: "a" },
        { type: "string", const: "b" },
        { type: "null" },
      ]),
    ).toEqual({ type: ["string", "null"], enum: ["a", "b", null] });
  });

  it("对象分支合并 properties，required 取交集", () => {
    expect(
      collapseAnyOfBranches([
        {
          type: "object",
          properties: { file: { type: "string" } },
          required: ["file"],
        },
        {
          type: "object",
          properties: { url: { type: "string" }, file: { type: "string" } },
          required: ["url"],
        },
      ]),
    ).toEqual({
      type: "object",
      properties: {
        file: { type: "string" },
        url: { type: "string" },
      },
    });
  });

  it("判别键的单值字面量合并为 enum", () => {
    expect(
      collapseAnyOfBranches([
        {
          type: "object",
          properties: {
            kind: { type: "string", const: "a" },
            x: { type: "string" },
          },
          required: ["kind", "x"],
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", const: "b" },
            y: { type: "number" },
          },
          required: ["kind", "y"],
        },
      ]),
    ).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b"] },
        x: { type: "string" },
        y: { type: "number" },
      },
      required: ["kind"],
    });
  });

  it("数组分支保留 items，nullable 用 type 数组表达", () => {
    expect(
      collapseAnyOfBranches([
        { type: "array", items: { type: "string" } },
        { type: "null" },
      ]),
    ).toEqual({ type: ["array", "null"], items: { type: "string" } });
  });

  it("无法归类的分支只保留包装层注解，绝不输出 anyOf", () => {
    const collapsed = collapseAnyOfBranches(
      [{ oneOf: [{ type: "string" }, { type: "number" }] }],
      { description: "保留注解" },
    );
    expect(collapsed).toEqual({ description: "保留注解" });
  });
});

describe("sanitizeRawToolSchema：原始 JSON Schema 上游兼容归一化", () => {
  it("折叠任意层级的 anyOf，保留 oneOf 与其他关键字", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        // 分支内的 pattern/minimum 会随联合合并而丢弃（模型提示只保留类型）
        query: {
          anyOf: [
            { type: "string", pattern: "^a" },
            { type: "number", minimum: 1 },
          ],
        },
        list: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        choice: {
          oneOf: [
            {
              type: "object",
              properties: {
                a: { anyOf: [{ type: "string" }, { type: "number" }] },
              },
            },
            { type: "null" },
          ],
        },
      },
    };

    const sanitized = sanitizeRawToolSchema(schema);
    const serialized = JSON.stringify(sanitized);

    expect(serialized).not.toContain('"anyOf"');
    expect(sanitized.properties.query).toEqual({ type: ["string", "number"] });
    expect(sanitized.properties.list.items).toEqual({
      type: ["string", "null"],
    });
    // oneOf 透传，但分支内部的 anyOf 仍被收敛
    expect(sanitized.properties.choice.oneOf).toHaveLength(2);
    expect(
      sanitized.properties.choice.oneOf[0].properties.a,
    ).toEqual({ type: ["string", "number"] });
    expect(sanitized.additionalProperties).toBe(false);
  });

  it("$defs/$ref 原样保留，$defs 内的 anyOf 同样被折叠", () => {
    const sanitized = sanitizeRawToolSchema({
      $defs: { value: { anyOf: [{ type: "string" }, { type: "number" }] } },
      type: "object",
      properties: { v: { $ref: "#/$defs/value" } },
    });

    expect(sanitized.properties.v).toEqual({ $ref: "#/$defs/value" });
    expect(sanitized.$defs.value).toEqual({ type: ["string", "number"] });
  });

  it("不修改入参（可安全复用于 MCP 缓存对象）", () => {
    const schema = { anyOf: [{ type: "string" }, { type: "null" }] };
    const snapshot = JSON.parse(JSON.stringify(schema));

    sanitizeRawToolSchema(schema);

    expect(schema).toEqual(snapshot);
  });

  it("字面量值里的 anyOf 键名不会被当作 schema 遍历", () => {
    const sanitized = sanitizeRawToolSchema({
      type: "object",
      properties: {
        value: {
          type: "object",
          default: { anyOf: ["原样保留"] },
        },
      },
    });

    expect(sanitized.properties.value.default).toEqual({
      anyOf: ["原样保留"],
    });
  });

  it("丢弃 pattern，保留 minLength/maxLength 等长度约束", () => {
    const sanitized = sanitizeRawToolSchema({
      type: "object",
      properties: {
        artifact_sha256: {
          type: "string",
          pattern: "[0-9a-fA-F]{64}",
          minLength: 64,
          maxLength: 64,
          title: "Artifact Sha256",
        },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: {
              digest: { type: "string", pattern: "^[0-9a-f]{64}$" },
            },
          },
        },
      },
    });

    expect(JSON.stringify(sanitized)).not.toContain('"pattern"');
    expect(sanitized.properties.artifact_sha256).toEqual({
      type: "string",
      minLength: 64,
      maxLength: 64,
      title: "Artifact Sha256",
    });
    expect(
      sanitized.properties.nested.items.properties.digest,
    ).toEqual({ type: "string" });
  });

  it("名字恰好是 pattern 的属性与 $defs 条目不会被误删", () => {
    const sanitized = sanitizeRawToolSchema({
      type: "object",
      properties: {
        pattern: { type: "string", pattern: "^x$", maxLength: 10 },
      },
      $defs: {
        pattern: { type: "string", pattern: "^y$", minLength: 2 },
      },
    });

    expect(sanitized.properties.pattern).toEqual({
      type: "string",
      maxLength: 10,
    });
    expect(sanitized.$defs.pattern).toEqual({
      type: "string",
      minLength: 2,
    });
  });

  it("default/examples 等字面量里的 pattern 键原样保留", () => {
    const sanitized = sanitizeRawToolSchema({
      type: "object",
      properties: {
        config: {
          type: "object",
          default: { pattern: "[0-9a-f]{64}" },
        },
      },
    });

    expect(sanitized.properties.config.default).toEqual({
      pattern: "[0-9a-f]{64}",
    });
  });
});
