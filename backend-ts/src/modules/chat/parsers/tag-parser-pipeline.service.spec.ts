/**
 * TagParserPipeline 引用行隔离测试。
 *
 * 划词引用以 Markdown 引用块（行首 `> `）进入正文；引用内容是助手原文，
 * 里面可能出现 [/skill:...] 之类的字面示例，不应触发命令注入。
 */
import { TagParserPipeline } from "./tag-parser-pipeline.service";
import type { CommandProviderRegistry } from "../../commands/command-provider-registry.service";

function createPipeline(): TagParserPipeline {
  const registry = {
    getParser: jest.fn((type: string) => {
      if (type !== "skill") return undefined;
      return async (attrs: Record<string, string>) => ({
        replacement: "",
        appendix: `SKILL:${attrs.name ?? ""}`,
      });
    }),
  };
  return new TagParserPipeline(registry as unknown as CommandProviderRegistry);
}

describe("TagParserPipeline 引用行隔离", () => {
  it("普通标签照常生成注入块", async () => {
    const pipeline = createPipeline();
    const result = await pipeline.parse('请使用[/skill:coder label="coder"]');
    expect(result.injectionBlocks).toHaveLength(1);
    expect(result.injectionBlocks[0]).toMatchObject({ type: "text", origin: "system" });
    expect((result.injectionBlocks[0] as { text: string }).text).toContain("SKILL:coder");
    expect(result.originalText).toBe('请使用[/skill:coder label="coder"]');
  });

  it("Markdown 引用行里的标签不注入", async () => {
    const pipeline = createPipeline();
    const result = await pipeline.parse('> 示例：[/skill:coder label="coder"]');
    expect(result.injectionBlocks).toEqual([]);
    expect(result.originalText).toBe('> 示例：[/skill:coder label="coder"]');
  });

  it("引用行之后的新行标签仍注入", async () => {
    const pipeline = createPipeline();
    const result = await pipeline.parse('> 引用内容\n\n[/skill:coder label="coder"]');
    expect(result.injectionBlocks).toHaveLength(1);
    expect((result.injectionBlocks[0] as { text: string }).text).toContain("SKILL:coder");
  });

  it("多行引用里的多个标签全部跳过", async () => {
    const pipeline = createPipeline();
    const result = await pipeline.parse("> [/skill:a]\n> [/skill:b]");
    expect(result.injectionBlocks).toEqual([]);
  });

  it("最多 3 个前导空格的引用行同样跳过", async () => {
    const pipeline = createPipeline();
    const result = await pipeline.parse("   > [/skill:coder]");
    expect(result.injectionBlocks).toEqual([]);
  });
});
