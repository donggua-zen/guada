import {
  TransferTask,
  formatDuration,
  TRANSFER_STALL_MS,
} from "./transfer-progress";

const MB = 1024 * 1024;

describe("TransferTask", () => {
  let nowValue: number;
  const now = () => nowValue;

  beforeEach(() => {
    nowValue = 1_700_000_000_000;
  });

  function makeTask(total?: number) {
    return new TransferTask(
      {
        action: "upload",
        connection: "prod-web",
        from: "D:/data/big.iso",
        to: "/data/big.iso",
        total,
      },
      now,
    );
  }

  it("报告包含百分比、瞬时/平均速率、ETA 与分块数", () => {
    const task = makeTask(100 * MB);
    task.update(10 * MB, 100 * MB);
    nowValue += 3_000; // 3s 传了 40MB → ≈13.3MB/s
    task.update(50 * MB);

    const text = task.render();
    expect(text).toContain("remote_transfer upload [running]");
    expect(text).toContain("connection: prod-web");
    expect(text).toContain("from: D:/data/big.iso");
    expect(text).toContain("to:   /data/big.iso");
    expect(text).toContain("50.0MB / 100.0MB (50.0%)");
    expect(text).toContain("elapsed: 00:03");
    expect(text).toContain("speed: 13.3MB/s");
    expect(text).toContain("avg");
    expect(text).toContain("eta: ~00:03");
    expect(text).toContain("chunks: 50 / 100 (1MB each)");
    expect(text).not.toContain("no progress for");
  });

  it("总量未知时不报百分比/ETA/chunks，速率仍可算", () => {
    const task = makeTask();
    task.update(4 * MB);
    nowValue += 2_000;
    task.update(10 * MB);

    const text = task.render();
    expect(text).toContain("progress: 10.0MB / unknown");
    expect(text).not.toContain("(50.0%)");
    expect(text).not.toContain("eta:");
    expect(text).not.toContain("chunks:");
    expect(text).toContain("speed:");
  });

  it("长时间没有新字节 → 报告停滞，并给出最后一次成功块的时间", () => {
    const task = makeTask(100 * MB);
    task.update(10 * MB);
    nowValue += 1_000;
    task.update(20 * MB);

    nowValue += TRANSFER_STALL_MS + 2_000;
    const text = task.render();
    expect(text).toContain("no progress for 00:32");
    expect(text).toContain("link may be stalled");
    expect(text).toContain("last successful chunk at 00:01");
  });

  it("完成：进度收满，结果行带上原始返回文本", () => {
    const task = makeTask(10 * MB);
    task.update(5 * MB);
    nowValue += 2_000;
    task.complete("Uploaded: a → b (10485760 bytes)");

    const text = task.render();
    expect(text).toContain("remote_transfer upload [completed]");
    expect(text).toContain("(100.0%)");
    expect(text).toContain("result: Uploaded: a → b (10485760 bytes)");
    expect(task.getState()).toBe("completed");
  });

  it("失败/中止：终态带错误或已传进度", () => {
    const failed = makeTask(10 * MB);
    failed.update(2 * MB);
    failed.fail(new Error("ws_closed"));
    expect(failed.render()).toContain("error: ws_closed");

    const stopped = makeTask(10 * MB);
    stopped.update(3 * MB);
    stopped.cancel();
    expect(stopped.render()).toContain(
      "result: aborted after 3.0MB of 10.0MB",
    );
  });

  it("snapshot 给 UI 用的 note：百分比 · 速率 · ETA；终态换成 done in", () => {
    const task = makeTask(10 * MB);
    task.update(5 * MB);
    nowValue += 5_000;
    task.update(6 * MB);

    const running = task.snapshot();
    expect(running.done).toBe(6 * MB);
    expect(running.total).toBe(10 * MB);
    expect(running.note).toContain("60%");
    expect(running.note).toContain("/s");
    expect(running.note).toContain("ETA");

    nowValue += 1_000;
    task.complete("Uploaded: x");
    const done = task.snapshot();
    expect(done.done).toBe(10 * MB);
    expect(done.note).toContain("done in");
  });

  it("终止后 update 不再改动进度（避免迟到回调把完成态改回 running 语义）", () => {
    const task = makeTask(10 * MB);
    task.complete("Uploaded: x");
    task.update(1 * MB);
    expect(task.getTransferred()).toBe(10 * MB);
    expect(task.getState()).toBe("completed");
  });
});

describe("formatDuration", () => {
  it("分钟以内 / 分钟 / 小时", () => {
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(12_000)).toBe("00:12");
    expect(formatDuration(5 * 60_000 + 3_000)).toBe("05:03");
    expect(formatDuration(3_723_000)).toBe("1:02:03");
  });
});
