import { PluginsController } from "./plugins.controller";

describe("PluginsController.updatePlugin 分流（市场来源 vs .gd-source）", () => {
  function build(market?: any) {
    const externalLoader = {
      updatePluginJob: jest
        .fn()
        .mockResolvedValue({ jobId: "job-legacy", source: "github:0wner/repo#main" }),
    };
    const ctrl = new PluginsController(
      {} as any,
      externalLoader as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      market,
    );
    return { ctrl, externalLoader };
  }

  it("市场来源且基地址一致：走 updateFromMarket（#v{latest}）", async () => {
    const market = {
      updateFromMarket: jest
        .fn()
        .mockResolvedValue({ jobId: "job-market", source: "github:owner/repo#v1.2.3" }),
    };
    const { ctrl, externalLoader } = build(market);

    const res = await ctrl.updatePlugin("demo", { useMirror: false });

    expect(res.jobId).toBe("job-market");
    expect(market.updateFromMarket).toHaveBeenCalledWith("demo", { useMirror: false });
    expect(externalLoader.updatePluginJob).not.toHaveBeenCalled();
  });

  it("updateFromMarket 返回 null（local / dev / 别的 fork）：回退 updatePluginJob", async () => {
    const market = { updateFromMarket: jest.fn().mockResolvedValue(null) };
    const { ctrl, externalLoader } = build(market);

    const res = await ctrl.updatePlugin("demo", { useMirror: true });

    expect(res.jobId).toBe("job-legacy");
    expect(externalLoader.updatePluginJob).toHaveBeenCalledWith("demo", { useMirror: true });
  });

  it("未注入市场服务（测试/精简装配）：直接走 updatePluginJob", async () => {
    const { ctrl, externalLoader } = build(undefined);
    const res = await ctrl.updatePlugin("demo");
    expect(res.jobId).toBe("job-legacy");
    expect(externalLoader.updatePluginJob).toHaveBeenCalledWith("demo", { useMirror: true });
  });
});
