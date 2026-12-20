import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PluginMarketService } from "./market.service";

describe("PluginMarketService（版本锁定：install → #v{version}）", () => {
  function makeService(detail: any) {
    const loader = {
      installPluginJob: jest.fn().mockResolvedValue({ jobId: "job-1" }),
      getPluginPath: jest.fn(),
    };
    const svc = new PluginMarketService(loader as any);
    // 跳过网络：detail 直接用桩
    (svc as any).detail = jest.fn().mockResolvedValue(detail);
    return { svc, loader };
  }

  const plugin = {
    id: "demo",
    source: { type: "github", ref: "main", install: "github:owner/repo" },
    latest: { version: "1.2.3" },
  };

  it("安装：索引基地址 + latest.version → 解析成不可变 tag #v1.2.3", async () => {
    const { svc, loader } = makeService(plugin);
    const res = await svc.installFromMarket("demo", { useMirror: true });

    expect(loader.installPluginJob).toHaveBeenCalledWith("github:owner/repo#v1.2.3", {
      overwrite: undefined,
      useMirror: true,
      expectVersion: "1.2.3",
    });
    expect(res.source).toBe("github:owner/repo#v1.2.3");
  });

  it("旧条目 install 里仍带 #main 时也取基地址再拼 tag", async () => {
    const { svc, loader } = makeService({
      ...plugin,
      source: { type: "github", ref: "main", install: "github:owner/repo#main" },
    });
    await svc.installFromMarket("demo");
    expect(loader.installPluginJob).toHaveBeenCalledWith(
      "github:owner/repo#v1.2.3",
      expect.anything(),
    );
  });

  it("可指定版本（version 参数优先于 latest）", async () => {
    const { svc, loader } = makeService(plugin);
    await svc.installFromMarket("demo", { version: "1.0.0" });
    expect(loader.installPluginJob).toHaveBeenCalledWith(
      "github:owner/repo#v1.0.0",
      expect.objectContaining({ expectVersion: "1.0.0" }),
    );
  });

  it("没有 latest.version 时退化为原 install（不拼 tag）", async () => {
    const { svc, loader } = makeService({ ...plugin, latest: null });
    await svc.installFromMarket("demo");
    expect(loader.installPluginJob).toHaveBeenCalledWith(
      "github:owner/repo",
      expect.objectContaining({ expectVersion: undefined }),
    );
  });

  describe("list（排序透传 + 缓存键）", () => {
    function makeListService() {
      const loader = {} as any;
      const svc = new PluginMarketService(loader);
      const calls: string[] = [];
      (svc as any).fetchJson = jest.fn(async (url: string) => {
        calls.push(url);
        return { items: [], pagination: { page: 1, pageSize: 24, total: 0, totalPages: 0 } };
      });
      return { svc, calls };
    }

    it("sort=downloads / recent 透传给官网", async () => {
      const { svc, calls } = makeListService();
      await svc.list({ page: 1, pageSize: 24, sort: "downloads" });
      expect(calls[0]).toContain("sort=downloads");
      await svc.list({ page: 1, pageSize: 24, sort: "recent" });
      expect(calls[1]).toContain("sort=recent");
    });

    it("非法 sort 被忽略（不透传、不进缓存键）", async () => {
      const { svc, calls } = makeListService();
      await svc.list({ page: 1, pageSize: 24, sort: "drop;table" });
      expect(calls[0]).not.toContain("sort=");
    });

    it("不同 sort 不共用缓存/在飞请求", async () => {
      const { svc, calls } = makeListService();
      const [a, b] = await Promise.all([
        svc.list({ page: 1, pageSize: 24, sort: "downloads" }),
        svc.list({ page: 1, pageSize: 24, sort: "recent" }),
      ]);
      expect(calls).toHaveLength(2);
      expect(calls.some((u) => u.includes("sort=downloads"))).toBe(true);
      expect(calls.some((u) => u.includes("sort=recent"))).toBe(true);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
    });
  });

  describe("updateFromMarket（市场来源的更新按索引 latest 走）", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "guada-market-upd-"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it(".gd-source 与市场基地址一致 → 装 #v{latest}", async () => {
      fs.writeFileSync(path.join(dir, ".gd-source"), "github:owner/repo#v1.0.0", "utf8");
      const { svc, loader } = makeService(plugin);
      loader.getPluginPath.mockReturnValue(dir);

      const res = await svc.updateFromMarket("demo", { useMirror: false });
      expect(res?.source).toBe("github:owner/repo#v1.2.3");
      expect(loader.installPluginJob).toHaveBeenCalledWith(
        "github:owner/repo#v1.2.3",
        expect.objectContaining({ overwrite: true, expectVersion: "1.2.3", useMirror: false }),
      );
    });

    it("手工装了别的 fork（基地址不同）→ 返回 null，不抢分发源", async () => {
      fs.writeFileSync(path.join(dir, ".gd-source"), "github:someone/fork#main", "utf8");
      const { svc, loader } = makeService(plugin);
      loader.getPluginPath.mockReturnValue(dir);

      const res = await svc.updateFromMarket("demo");
      expect(res).toBeNull();
      expect(loader.installPluginJob).not.toHaveBeenCalled();
    });

    it("无 .gd-source / 非外部插件 → 返回 null", async () => {
      const { svc, loader } = makeService(plugin);
      loader.getPluginPath.mockReturnValue(dir); // 空目录
      expect(await svc.updateFromMarket("demo")).toBeNull();
      loader.getPluginPath.mockReturnValue(undefined);
      expect(await svc.updateFromMarket("demo")).toBeNull();
    });
  });
});
