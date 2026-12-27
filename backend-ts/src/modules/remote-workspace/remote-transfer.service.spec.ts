import { WorkRegistryService } from "../work/work-registry.service";
import { WorkSourceRegistry, registerCoreWorkSources } from "../work/work-source.registry";
import type { WorkAddress } from "../work/work.types";
import { RemoteTransferService } from "./remote-transfer.service";
import { TRANSFER_STALL_MS } from "./transfer-progress";

const MB = 1024 * 1024;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timeout");
    await delay(5);
  }
}

function makeManager(agent: any): any {
  return { getAgent: jest.fn(async () => agent) };
}

function input(overrides: Record<string, any> = {}) {
  return {
    action: "upload" as const,
    connection: "conn1",
    localPath: "/tmp/big.iso",
    remotePath: "/data/big.iso",
    sessionId: "s1",
    attachments: { "ssh-connection": ["c1"] },
    ...overrides,
  };
}

function jobIdOf(text: string): WorkAddress {
  const match = /Work address: (job-[^\s,]+)/.exec(text);
  if (!match) throw new Error(`no job id in: ${text}`);
  return match[1] as WorkAddress;
}

describe("RemoteTransferService", () => {
  let registry: WorkRegistryService;

  beforeEach(() => {
    const sources = new WorkSourceRegistry();
    registerCoreWorkSources(sources);
    registry = new WorkRegistryService({ emit: jest.fn() } as any, sources);
  });

  afterEach(() => {
    registry.onModuleDestroy();
  });

  it("短传输：返回原始结果，不注册 job（行为与改造前一致）", async () => {
    const upload = jest.fn(
      async (_l: string, _r: string, _s: AbortSignal, onProgress: any) => {
        onProgress?.(100, 100);
        return "Uploaded: /tmp/big.iso → /data/big.iso (100 bytes)";
      },
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    await expect(service.run(input({ thresholdMs: 5_000 }))).resolves.toBe(
      "Uploaded: /tmp/big.iso → /data/big.iso (100 bytes)",
    );
    expect(registry.list("s1")).toHaveLength(0);
  });

  it("thresholdMs=0 的前台路径：外部 abort 仍能传到内部 controller", async () => {
    let capturedSignal: AbortSignal | undefined;
    const upload = jest.fn(
      (_l: string, _r: string, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          capturedSignal = signal;
          signal.addEventListener(
            "abort",
            () => reject(new Error("aborted by user")),
            { once: true },
          );
        }),
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    const controller = new AbortController();
    const running = service.run(
      input({ thresholdMs: 0, signal: controller.signal }),
    );
    await waitFor(() => !!capturedSignal);
    controller.abort();

    await expect(running).rejects.toThrow(/aborted by user/);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it("显式后台但无法注册（无 registry）：前台阻塞期间仍可取消", async () => {
    let capturedSignal: AbortSignal | undefined;
    const upload = jest.fn(
      (_l: string, _r: string, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          capturedSignal = signal;
          signal.addEventListener(
            "abort",
            () => reject(new Error("aborted by user")),
            { once: true },
          );
        }),
    );
    // 不注入 registry → promote 返回 undefined → 退化为前台阻塞
    const service = new RemoteTransferService(makeManager({ upload }));

    const controller = new AbortController();
    const running = service.run(
      input({ background: true, signal: controller.signal }),
    );
    await waitFor(() => !!capturedSignal);
    controller.abort();

    await expect(running).rejects.toThrow(/aborted by user/);
    expect(capturedSignal!.aborted).toBe(true);
  });

  it("超过阈值转后台：返回 job id，work_read 能读到百分比/速率/耗时，完成后结算", async () => {
    let release!: (text: string) => void;
    const upload = jest.fn(
      (_l: string, _r: string, _s: AbortSignal, onProgress: any) => {
        onProgress?.(5 * MB, 10 * MB);
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    const text = await service.run(input({ thresholdMs: 20 }));
    expect(text).toMatch(
      /^\[Transfer exceeded .*switched to background\. Work address: job-/,
    );
    expect(text).toContain("Progress: 5.0MB / 10.0MB (50%)");
    expect(text).toContain("reported automatically");
    expect(text).toContain("work_read for bytes transferred, speed and ETA");
    expect(text).toContain("do not re-issue an active transfer");

    const jobId = jobIdOf(text);
    const snap = registry.get(jobId, "s1")!;
    expect(snap).toMatchObject({
      source: "transfer",
      status: "running",
      handle: "conn1",
      label: "remote_transfer upload big.iso → conn1",
    });
    expect(snap.progress?.done).toBe(5 * MB);
    expect(snap.progress?.total).toBe(10 * MB);
    expect(snap.progress?.note).toContain("50%");

    // work_read 路径：内存文本每次重新生成，永远是最新态
    const read = await registry.readIncremental(jobId, "s1");
    expect(read.output.text).toContain("remote_transfer upload [running]");
    expect(read.output.text).toContain("(50.0%)");
    expect(read.output.text).toContain("elapsed:");
    expect(read.output.text).not.toContain("chunks: 0 / 0");

    release("Uploaded: /tmp/big.iso → /data/big.iso (10485760 bytes)");
    await waitFor(() => registry.get(jobId, "s1")?.status === "completed");

    const finished = registry.get(jobId, "s1")!;
    expect(finished.progress?.done).toBe(10 * MB);
    expect(finished.progress?.note).toContain("done in");
    const finalRead = await registry.readIncremental(jobId, "s1");
    expect(finalRead.output.text).toContain(
      "result: Uploaded: /tmp/big.iso → /data/big.iso (10485760 bytes)",
    );
  });

  it("background=true：不等待，立刻返回 Job ID（含总量未知的多段文案）", async () => {
    const upload = jest.fn(
      (_l: string, _r: string, _s: AbortSignal, _p: any) =>
        new Promise<string>(() => {
          /* 永不结束：只要不卡住 run() 即可 */
        }),
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    const text = await service.run(input({ background: true }));
    expect(text).toContain("Transfer moved to background");
    expect(text).toContain("Space out checks");
    const jobId = jobIdOf(text);
    expect(registry.get(jobId, "s1")?.status).toBe("running");
  });

  it("job_stop：cancel 钩子 abort 传输，作业结算 killed", async () => {
    const upload = jest.fn(
      (_l: string, _r: string, signal: AbortSignal, onProgress: any) => {
        onProgress?.(1 * MB, 10 * MB);
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("aborted by job_stop");
            error.name = "AbortError";
            reject(error);
          });
        });
      },
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    const jobId = jobIdOf(await service.run(input({ background: true })));
    registry.kill(jobId, "s1", "test stop");

    await waitFor(() => {
      const status = registry.get(jobId, "s1")?.status;
      return status === "killed";
    });
    const read = await registry.readIncremental(jobId, "s1");
    expect(read.output.text).toContain("aborted");
  });

  it("工具级 abort（用户 stop）：前台等待直接抛错，不留下 job", async () => {
    const upload = jest.fn(
      (_l: string, _r: string, signal: AbortSignal, _p: any) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("aborted by user");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const service = new RemoteTransferService(makeManager({ upload }), registry);

    const controller = new AbortController();
    const promise = service.run(
      input({ thresholdMs: 60_000, signal: controller.signal }),
    );
    await delay(10);
    controller.abort();

    await expect(promise).rejects.toThrow(/aborted by user/);
    expect(registry.list("s1")).toHaveLength(0);
  });

  it("没有 job registry：退化为阻塞等待，结果仍正确", async () => {
    const upload = jest.fn(
      async (_l: string, _r: string, _s: AbortSignal, _p: any) => {
        await delay(20);
        return "Uploaded: x (1 bytes)";
      },
    );
    const service = new RemoteTransferService(makeManager({ upload }));

    // 阈值 1ms：必然"超时"，但没有 registry → 继续等到传完
    await expect(
      service.run(input({ thresholdMs: 1 })),
    ).resolves.toBe("Uploaded: x (1 bytes)");
  });

  it("下载：重复检查同一任务可看到速度变化和停滞信号，不会重复下载", async () => {
    let release!: (text: string) => void;
    let report!: (bytes: number, total: number) => void;
    const download = jest.fn(
      (_r: string, _l: string, _s: AbortSignal, onProgress: typeof report) => {
        report = onProgress;
        report(2 * MB, 8 * MB);
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
    );
    const service = new RemoteTransferService(makeManager({ download }), registry);

    const text = await service.run(
      input({
        action: "download",
        localPath: "/tmp/out.iso",
        remotePath: "/data/out.iso",
        thresholdMs: 20,
      }),
    );
    const jobId = jobIdOf(text);
    const read = await registry.readIncremental(jobId, "s1");
    expect(read.output.text).toContain("remote_transfer download [running]");
    expect(read.output.text).toContain("(25.0%)");
    expect(registry.get(jobId, "s1")?.label).toBe(
      "remote_transfer download out.iso → conn1",
    );

    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now + 2_000);
    try {
      report(4 * MB, 8 * MB);
      const moving = await registry.readIncremental(jobId, "s1");
      expect(moving.output.text).toContain("(50.0%)");
      expect(moving.output.text).toMatch(/speed: [\d.]+[KM]B\/s.*eta:/);
      clock.mockReturnValue(now + 2_000 + TRANSFER_STALL_MS + 1);
      const slow = await registry.readIncremental(jobId, "s1");
      expect(slow.output.text).toContain("no progress for");
      expect(slow.work.status).toBe("running");
      expect(download).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }

    release("Downloaded: /data/out.iso → /tmp/out.iso (8388608 bytes)");
    await waitFor(() => registry.get(jobId, "s1")?.status === "completed");
  });
});
