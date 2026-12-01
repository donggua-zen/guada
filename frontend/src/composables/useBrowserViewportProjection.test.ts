import { describe, expect, it } from "vitest";
import { collectViewportUpdates } from "./useBrowserViewportProjection";

describe("collectViewportUpdates", () => {
  it("主进程已确认的 remote 尺寸跳过，避免 IPC 回环", () => {
    expect(
      collectViewportUpdates([
        {
          windowId: "win_1",
          size: { width: 390, height: 844 },
          remote: { width: 390, height: 844 },
        },
      ]),
    ).toEqual([]);
  });

  it("上一轮已发送的相同尺寸跳过", () => {
    expect(
      collectViewportUpdates([
        {
          windowId: "win_1",
          size: { width: 1280, height: 720 },
          sentKey: "1280x720",
        },
      ]),
    ).toEqual([]);
  });

  it("用户/自适应变化产生一条更新", () => {
    expect(
      collectViewportUpdates([
        {
          windowId: "win_1",
          size: { width: 390, height: 844 },
          remote: { width: 1280, height: 720 },
          sentKey: "1280x720",
        },
      ]),
    ).toEqual([
      {
        windowId: "win_1",
        size: { width: 390, height: 844 },
        key: "390x844",
      },
    ]);
  });

  it("多窗口只返回真正需要同步的项", () => {
    const updates = collectViewportUpdates([
      {
        windowId: "win_1",
        size: { width: 1280, height: 720 },
        remote: { width: 1280, height: 720 },
      },
      {
        windowId: "win_2",
        size: { width: 800, height: 600 },
        sentKey: "800x600",
      },
      {
        windowId: "win_3",
        size: { width: 390, height: 844 },
        remote: { width: 1280, height: 720 },
      },
    ]);

    expect(updates).toEqual([
      {
        windowId: "win_3",
        size: { width: 390, height: 844 },
        key: "390x844",
      },
    ]);
  });
});
