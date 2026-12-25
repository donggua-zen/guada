import { z } from "zod";
import { Toolkit } from "./toolkit";

/**
 * 工具 schema 展平契约。
 *
 * 展平产物是**发给模型**的 parameters（ToolExecutor.toFlatToolDefs 直接用它），
 * 所以这里钉死的是"模型到底看得见什么"：
 * - 嵌套形状（数组元素对象 / 子对象）必须保留——此前只留顶层 type/description，
 *   模型看不到 {step,status} / options 元素形状，只能靠先验猜（实测写错过）；
 * - 但要有**深度上限**，避免把整棵 schema 灌进提示词；
 * - 标量字段与"缺描述用字段名兜底"等既有行为不能变。
 */
const makeTool = (inputSchema: any, display?: any) => {
  const tk = new Toolkit({ id: "t", name: "t" } as any, "plugin-x");
  tk.registerTool({
    name: "demo",
    description: "demo tool",
    inputSchema,
    execute: async () => "ok",
    display,
  } as any);
  return tk.getTools()[0];
};

describe("Toolkit.registerTool：schema 展平", () => {
  it("保留数组元素对象的形状（items.properties/required/enum）", () => {
    const tool = makeTool(
      z.object({
        action: z.enum(["create", "add"]).describe("动作"),
        contents: z
          .array(
            z.object({
              step: z.string().describe("步骤文本"),
              status: z.enum(["pending", "completed"]).describe("状态"),
            }),
          )
          .optional()
          .describe("待办项"),
      }),
    );

    const contents = tool.parameters.properties.contents as any;
    expect(contents.type).toBe("array");
    expect(contents.description).toBe("待办项");
    expect(contents.items.type).toBe("object");
    expect(contents.items.properties.step).toEqual({
      type: "string",
      description: "步骤文本",
    });
    expect(contents.items.properties.status.enum).toEqual([
      "pending",
      "completed",
    ]);
    expect(contents.items.required).toEqual(["step", "status"]);
  });

  it("标量字段形状不变，且缺描述时用字段名兜底", () => {
    const tool = makeTool(
      z.object({
        file_path: z.string().describe("文件路径"),
        timeout: z.number().optional(),
      }),
    );

    expect(tool.parameters.properties.file_path).toEqual({
      type: "string",
      description: "文件路径",
    });
    // 无描述 → 字段名兜底（原有行为，给模型最低限度的语义锚点）
    expect(tool.parameters.properties.timeout).toEqual({
      type: "number",
      description: "timeout",
    });
    expect(tool.parameters.required).toEqual(["file_path"]);
  });

  it("保留数值/长度/条数约束，避免模型看不到上限而写出超限参数", () => {
    const tool = makeTool(
      z.object({
        count: z.number().min(1).max(50).describe("条数"),
        name: z.string().min(2).max(10).describe("名称"),
        tags: z.array(z.string()).max(5).describe("标签"),
      }),
    );

    expect(tool.parameters.properties.count).toMatchObject({
      minimum: 1,
      maximum: 50,
      description: "条数",
    });
    expect(tool.parameters.properties.name).toMatchObject({
      minLength: 2,
      maxLength: 10,
    });
    expect(tool.parameters.properties.tags).toMatchObject({ maxItems: 5 });
  });

  it("超过深度上限的子树只留容器类型（不把整棵 schema 灌进提示词）", () => {
    const tool = makeTool(
      z.object({
        level1: z.array(
          z.object({
            level2: z.array(z.object({ level3: z.string().describe("太深了") })),
          }),
        ),
      }),
    );

    const level1 = tool.parameters.properties.level1 as any;
    expect(level1.items.properties.level2.type).toBe("array");
    // 深度截断：不再展开 level3
    expect(level1.items.properties.level2.items).toBeUndefined();
    expect(JSON.stringify(tool.parameters)).not.toContain("太深了");
  });

  it("argsKey 推断仍只看顶层 string 字段（数组字段不会被误选）", () => {
    const tool = makeTool(
      z.object({
        questions: z.array(z.string()),
        q: z.string().describe("查询词"),
      }),
    );
    // 未显式声明 display.argsKey 时，取第一个顶层 string 字段
    expect(tool.parameters.properties.questions.type).toBe("array");
    expect(tool.parameters.properties.q.type).toBe("string");
  });

  it("显式 display.argsKey 优先于推断", () => {
    const tool = makeTool(
      z.object({ q: z.string(), questions: z.array(z.string()) }),
      { text: { executing: "", completed: "" }, argsKey: "questions" },
    );
    // parameters 里两个字段都在（argsKey 只是前端摘要用的声明）
    expect(Object.keys(tool.parameters.properties).sort()).toEqual([
      "q",
      "questions",
    ]);
  });

  it("display.argsKey/argsCountUnit 透传到注册项（数组参数的单位后缀）", () => {
    const tool = makeTool(
      z.object({ questions: z.array(z.string()) }),
      {
        text: { executing: "", completed: "" },
        argsKey: "questions",
        argsCountUnit: "%askUser.display.questionsUnit%",
      },
    );
    expect(tool.argsKey).toBe("questions");
    // 保留 %key% 原文，由 NLS 在下发前解析；丢了字段前端就只显示数字
    expect(tool.argsCountUnit).toBe("%askUser.display.questionsUnit%");
  });
});

/**
 * 联合类型收敛契约。
 *
 * 部分上游不接受函数定义里的 anyOf：zod 的 z.union()/.nullable() 产物必须在
 * 生成侧降级；oneOf（z.xor / discriminatedUnion）保留透传。
 */
const expectNoAnyOf = (node: any): void => {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(expectNoAnyOf);
    return;
  }
  expect(node.anyOf).toBeUndefined();
  Object.values(node).forEach(expectNoAnyOf);
};

describe("Toolkit.registerTool：anyOf 收敛 / oneOf 透传", () => {
  it("nullable 标量保留 null（type 数组）", () => {
    const tool = makeTool(
      z.object({ q: z.string().nullable().describe("查询词") }),
    );

    expect(tool.parameters.properties.q).toEqual({
      type: ["string", "null"],
      description: "查询词",
    });
    expectNoAnyOf(tool.parameters);
  });

  it("nullable 对象保留完整结构", () => {
    const tool = makeTool(
      z.object({ filter: z.object({ a: z.string() }).nullable() }),
    );

    expect(tool.parameters.properties.filter).toEqual({
      type: ["object", "null"],
      properties: { a: { type: "string" } },
      required: ["a"],
      description: "filter",
    });
    expectNoAnyOf(tool.parameters);
  });

  it("nullable enum 的 enum 合并 null", () => {
    const tool = makeTool(z.object({ status: z.enum(["a", "b"]).nullable() }));

    expect(tool.parameters.properties.status).toEqual({
      type: ["string", "null"],
      enum: ["a", "b", null],
      description: "status",
    });
  });

  it("混合标量联合输出 type 数组", () => {
    const tool = makeTool(z.object({ v: z.union([z.string(), z.number()]) }));

    expect(tool.parameters.properties.v).toEqual({
      type: ["string", "number"],
      description: "v",
    });
  });

  it("同类型字面量联合合并为 enum", () => {
    const tool = makeTool(
      z.object({ mode: z.union([z.literal("fast"), z.literal("slow")]) }),
    );

    expect(tool.parameters.properties.mode).toEqual({
      type: "string",
      enum: ["fast", "slow"],
      description: "mode",
    });
  });

  it("单个字面量折叠为单值 enum", () => {
    const tool = makeTool(z.object({ mode: z.literal("on") }));

    expect(tool.parameters.properties.mode).toEqual({
      type: "string",
      enum: ["on"],
      description: "mode",
    });
  });

  it("对象联合合并 properties，required 取交集", () => {
    const tool = makeTool(
      z.object({
        target: z.union([
          z.object({ file: z.string() }),
          z.object({ url: z.string(), file: z.string().optional() }),
        ]),
      }),
    );

    expect(tool.parameters.properties.target).toEqual({
      type: "object",
      properties: {
        file: { type: "string" },
        url: { type: "string" },
      },
      description: "target",
    });
    expectNoAnyOf(tool.parameters);
  });

  it("数组元素中的联合同样收敛", () => {
    const tool = makeTool(
      z.object({ tags: z.array(z.union([z.string(), z.number()])) }),
    );

    expect(tool.parameters.properties.tags).toEqual({
      type: "array",
      items: { type: ["string", "number"] },
      description: "tags",
    });
    expectNoAnyOf(tool.parameters);
  });

  it("discriminatedUnion 保留 oneOf，且不兜底成 string", () => {
    const tool = makeTool(
      z.object({
        action: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("a"), x: z.string() }),
          z.object({ kind: z.literal("b"), y: z.number() }),
        ]),
      }),
    );

    const action = tool.parameters.properties.action as any;
    expect(action.type).toBeUndefined();
    expect(action.description).toBe("action");
    expect(action.oneOf).toHaveLength(2);
    expect(action.oneOf[0].properties.kind).toEqual({
      type: "string",
      enum: ["a"],
    });
    expect(action.oneOf[0].required).toEqual(
      expect.arrayContaining(["kind", "x"]),
    );
    expect(action.oneOf[1].properties.y).toEqual({ type: "number" });
    // oneOf 分支内部也不能残留 anyOf
    expectNoAnyOf(tool.parameters);
  });

  it("z.xor 的 oneOf 原样保留", () => {
    const tool = makeTool(
      z.object({ choice: z.xor([z.string(), z.number()]) }),
    );

    expect(tool.parameters.properties.choice).toEqual({
      oneOf: [{ type: "string" }, { type: "number" }],
      description: "choice",
    });
  });

  it("深度上限附近的联合仍被收敛，输出全程无 anyOf", () => {
    const tool = makeTool(
      z.object({
        level1: z.array(
          z.object({
            level2: z.array(
              z.object({ level3: z.union([z.string(), z.number()]) }),
            ),
          }),
        ),
      }),
    );

    expect(JSON.stringify(tool.parameters)).not.toContain('"anyOf"');
    expectNoAnyOf(tool.parameters);
  });

  it("丢弃 pattern，保留长度约束（strict 上游的正则编译限制）", () => {
    const tool = makeTool(
      z.object({
        sha256: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .length(64)
          .describe("SHA256"),
      }),
    );

    expect(tool.parameters.properties.sha256).toEqual({
      type: "string",
      minLength: 64,
      maxLength: 64,
      description: "SHA256",
    });
    expect(JSON.stringify(tool.parameters)).not.toContain('"pattern"');
  });

  it("真实插件形态：可空时间戳与 record|string 联合", () => {
    // scheduler：expires_at 允许传 null 取消过期
    // personal-assistant：params 允许对象或 JSON 字符串
    const tool = makeTool(
      z.object({
        expires_at: z
          .string()
          .nullable()
          .optional()
          .describe("New expiry ISO timestamp; pass null to cancel expiry"),
        params: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .optional()
          .describe("Action parameters object"),
      }),
    );

    expect(tool.parameters.properties.expires_at).toEqual({
      type: ["string", "null"],
      description: "New expiry ISO timestamp; pass null to cancel expiry",
    });
    // object 优先于标量：参数对象是主用法，字符串形态仍由 zod 运行时接受
    expect(tool.parameters.properties.params).toEqual({
      type: "object",
      properties: {},
      description: "Action parameters object",
    });
    expect(tool.parameters.required).toBeUndefined();
    expectNoAnyOf(tool.parameters);
  });
});
