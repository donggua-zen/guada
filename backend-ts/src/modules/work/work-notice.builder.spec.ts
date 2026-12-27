import { WorkNoticeBuilder } from "./work-notice.builder";
import { WorkRegistryService } from "./work-registry.service";
import { PluginManager } from "../plugins/plugin.manager";
import { SessionService } from "../chat/session.service";
import { promises as fs } from "fs";
import { tmpdir } from "os";
import { join } from "path";

function work(overrides: any = {}) {
  return {
    address: "job-1",
    runId: "run-1",
    ownerSessionId: "s1",
    source: "shell",
    sourceLabel: "Shell",
    label: "npm test",
    status: "completed",
    observed: false,
    ...overrides,
  } as any;
}

function makeBuilder(overrides?: {
  hasConsumer?: boolean;
  claim?: boolean;
  readError?: Error;
  pluginManager?: any;
  sessionService?: any;
  output?: {
    text?: string;
    size?: number;
    truncated?: boolean;
    logFilePath?: string;
  };
}) {
  const outputText = overrides?.output?.text ?? "hello from work";
  const registry = {
    get: jest.fn(() => work()),
    hasActiveReadConsumer: jest.fn(() => overrides?.hasConsumer ?? false),
    tryClaimReadDelivery: jest.fn(() => overrides?.claim ?? true),
    releaseReadDelivery: jest.fn(),
    markContentDelivered: jest.fn(),
    readIncremental: jest.fn(async () => {
      if (overrides?.readError) throw overrides.readError;
      return {
        output: {
          text: outputText,
          offset: 0,
          nextOffset: Buffer.byteLength(outputText, "utf8"),
          size:
            overrides?.output?.size ??
            Buffer.byteLength(outputText, "utf8"),
          truncated: overrides?.output?.truncated ?? false,
          ...(overrides?.output?.logFilePath
            ? { logFilePath: overrides.output.logFilePath }
            : {}),
        },
        work: work(),
        incremental: true,
      };
    }),
  };
  const builder = new WorkNoticeBuilder(
    registry as any,
    overrides?.pluginManager,
    overrides?.sessionService,
  );
  return { builder, registry };
}

describe("WorkNoticeBuilder", () => {
  it("构造器元数据是真实类，不再是 Object", () => {
    expect(
      Reflect.getMetadata("design:paramtypes", WorkNoticeBuilder),
    ).toEqual([WorkRegistryService, PluginManager, SessionService]);
  });

  it("claim 成功：读走剩余内容并返回 contentClaim", async () => {
    const { builder, registry } = makeBuilder();
    const built = await builder.build(work());

    expect(registry.tryClaimReadDelivery).toHaveBeenCalledWith(
      { address: "job-1", runId: "run-1" },
      "s1",
    );
    expect(built.skip).toBeFalsy();
    expect(built.contentClaim).toEqual({ address: "job-1", runId: "run-1" });
    expect(built.payload?.blocks[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("hello from work"),
    });
    expect(registry.releaseReadDelivery).not.toHaveBeenCalled();
  });

  it("已有 read consumer：skip，不 claim/不读", async () => {
    const { builder, registry } = makeBuilder({ hasConsumer: true });
    const built = await builder.build(work());

    expect(built.skip).toBe(true);
    expect(registry.tryClaimReadDelivery).not.toHaveBeenCalled();
    expect(registry.readIncremental).not.toHaveBeenCalled();
  });

  it("终态已被拉取路径 observed：skip", async () => {
    const { builder, registry } = makeBuilder();
    registry.get.mockReturnValue({ ...work(), observed: true });

    const built = await builder.build(work());

    expect(built.skip).toBe(true);
    expect(registry.tryClaimReadDelivery).not.toHaveBeenCalled();
  });

  it("claim 失败：skip", async () => {
    const { builder } = makeBuilder({ claim: false });
    const built = await builder.build(work());
    expect(built.skip).toBe(true);
  });

  it("正常完成但没有增量输出：不引导模型再次读取", async () => {
    const { builder } = makeBuilder({ output: { text: "" } });
    const built = await builder.build(work());
    const text = (built.payload!.blocks[0] as any).text;
    expect(text).toContain("No new output");
    expect(text).not.toContain("work_read");
  });

  it("读取失败：释放 claim，降级为纯状态通知", async () => {
    const { builder, registry } = makeBuilder({
      readError: new Error("disk gone"),
    });
    const built = await builder.build(work());

    expect(registry.releaseReadDelivery).toHaveBeenCalledWith({
      address: "job-1",
      runId: "run-1",
    });
    expect(built.contentClaim).toBeUndefined();
    expect((built.payload!.blocks[0] as any).text).toContain("try work_read job-1 once");
    expect(built.payload?.blocks[0]).toMatchObject({
      type: "text",
      text: expect.not.stringContaining("hello from work"),
    });
  });

  it("work 工具不可见时不带 work_read 提示", async () => {
    const pluginManager = {
      resolvePlugins: jest.fn(async () => [
        {
          plugin: { id: "work" },
          enabledToolKits: [{ id: "work", loadMode: "none" }],
        },
      ]),
    };
    const sessionService = {
      getSessionById: jest.fn(async () => ({ settings: { plugins: {} } })),
    };
    const { builder } = makeBuilder({ pluginManager, sessionService });
    const built = await builder.build(work());
    const text = (built.payload!.blocks[0] as any).text as string;

    expect(text).not.toContain("Use work_read");
  });

  it("work 工具可见且内容完整时提示无需 work_read", async () => {
    const pluginManager = {
      resolvePlugins: jest.fn(async () => [
        {
          plugin: { id: "work" },
          enabledToolKits: [{ id: "work", loadMode: "eager" }],
        },
      ]),
    };
    const sessionService = {
      getSessionById: jest.fn(async () => ({ settings: { plugins: {} } })),
    };
    const { builder } = makeBuilder({ pluginManager, sessionService });
    const built = await builder.build(work());
    const text = (built.payload!.blocks[0] as any).text as string;

    expect(text).toContain("no need to work_read");
  });

  it("超过 600 行且有日志文件：不携带正文，只给路径/大小/总行数", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "notice-"));
    const logFile = join(dir, "job.log");
    const body =
      Array.from({ length: 601 }, (_, index) => `line-${index + 1}`).join(
        "\n",
      ) + "\n";
    await fs.writeFile(logFile, body, "utf8");
    const size = (await fs.stat(logFile)).size;

    const { builder } = makeBuilder({
      output: { text: body, size, logFilePath: logFile },
    });
    const built = await builder.build(work({ logFilePath: logFile }));
    const text = (built.payload!.blocks[0] as any).text as string;

    expect(text).not.toContain("--- output ---");
    expect(text).not.toContain("line-601");
    expect(text).toContain("Output too large to inline");
    expect(text).toContain(`file size: ${size} bytes`);
    expect(text).toContain("total lines: 601");
    expect(text).toContain(
      `If needed, read the relevant parts of the log with the read tool: ${logFile}`,
    );

    await fs.rm(dir, { recursive: true, force: true });
  });

  it("超过 16KB 且没有日志文件：只保留尾部 16KB/600 行", async () => {
    const big = "x".repeat(20 * 1024);
    const { builder } = makeBuilder({ output: { text: big } });
    const built = await builder.build(work());
    const text = (built.payload!.blocks[0] as any).text as string;

    expect(text).toContain("truncated to the last 16KB / 600 lines");
    expect(text).not.toContain("Use work_read");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(17 * 1024);
  });
});
