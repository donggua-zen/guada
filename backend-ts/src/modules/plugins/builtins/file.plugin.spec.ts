import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FilePlugin } from "./file.plugin";

/**
 * grep/glob 的取消契约。
 *
 * 用户点停止时引擎只置位 AbortSignal，工具必须自己检查并以 AbortError 结束；
 * 否则整个回合要等搜索把目录扫完才收尾（表现为「点停止没反应，搜索结果先出来，
 * 之后才显示已手动终止」）。这里同时钉住二进制跳过，避免安装包被整文件解码。
 */

type ToolExecute = (
  args: Record<string, any>,
  ctx: any,
  signal?: AbortSignal,
) => Promise<any>;

/** 用假 api 捕获插件注册的工具定义，再取 execute（同 todo.plugin.spec 的模式） */
async function loadTools(): Promise<{
  grep: ToolExecute;
  glob: ToolExecute;
}> {
  const plugin = new FilePlugin(
    {
      resolveFilePath: (filePath: string, root?: string) =>
        path.join(root || process.cwd(), filePath),
      isPathWithin: () => true,
    } as any,
    {} as any,
    { resolveRemoteTarget: async () => null } as any,
    {} as any,
  );

  const captured: Record<string, any> = {};
  const toolkit = {
    registerTool: (def: any) => {
      captured[def.name] = def;
    },
    registerPrompt: () => {},
  };
  const api: any = {
    registerNls: () => {},
    registerToolKit: () => toolkit,
  };
  await plugin.onLoad(api);

  return {
    grep: (args, ctx, signal) => captured.grep.execute(args, ctx, signal),
    glob: (args, ctx, signal) => captured.glob.execute(args, ctx, signal),
  };
}

describe("FilePlugin 搜索工具的中止契约", () => {
  let tmpRoot: string;
  let tools: Awaited<ReturnType<typeof loadTools>>;

  beforeAll(async () => {
    tools = await loadTools();
  });

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "file-plugin-abort-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const ctx = () =>
    ({ session: { sessionId: "s1", workspacePath: tmpRoot } }) as any;

  it("grep 基本功能：返回 relPath:line 形式的匹配行", async () => {
    fs.writeFileSync(
      path.join(tmpRoot, "a.ts"),
      ["const needle = 1;", "const other = 2;", ""].join("\n"),
    );

    const output = await tools.grep({ pattern: "needle", path: "." }, ctx());

    expect(output).toContain("a.ts:1:");
    expect(output).not.toContain("other");
  });

  it("grep 跳过二进制文件（前缀含 NUL）", async () => {
    fs.writeFileSync(path.join(tmpRoot, "text.ts"), "needle\n");
    fs.writeFileSync(
      path.join(tmpRoot, "blob.bin"),
      Buffer.concat([
        Buffer.from([0x4e, 0x55, 0x4c, 0x00]),
        Buffer.from("needle\n"),
      ]),
    );

    const output = await tools.grep({ pattern: "needle", path: "." }, ctx());

    expect(output).toContain("text.ts:1:");
    expect(output).not.toContain("blob.bin");
  });

  it("grep 收到已中止信号：不扫描直接抛 AbortError", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      tools.grep({ pattern: "needle", path: "." }, ctx(), controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("grep 扫描中中止：在扫完整棵树之前以 AbortError 结束", async () => {
    // 8MB 单文件保证 abort 落在扫描过程中（而不是枚举/扫描之前）
    fs.writeFileSync(
      path.join(tmpRoot, "big.log"),
      `${"x".repeat(40)}\n`.repeat(200_000),
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    await expect(
      tools.grep(
        { pattern: "not-present", path: "." },
        ctx(),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("glob 收到已中止信号：不枚举直接抛 AbortError", async () => {
    fs.writeFileSync(path.join(tmpRoot, "a.ts"), "x");
    const controller = new AbortController();
    controller.abort();

    await expect(
      tools.glob({ pattern: "**/*.ts" }, ctx(), controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("glob 基本功能：返回文件列表", async () => {
    fs.writeFileSync(path.join(tmpRoot, "a.ts"), "x");

    const output = await tools.glob({ pattern: "**/*.ts" }, ctx());

    expect(output).toContain("1 files found:");
    expect(output).toContain("a.ts");
  });
});
