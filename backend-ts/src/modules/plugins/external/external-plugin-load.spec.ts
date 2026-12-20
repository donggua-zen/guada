import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ExternalPluginLoader } from "./external-plugin-loader";

describe("ExternalPluginLoader (local dir contract)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-load-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writePlugin(files: Record<string, string>) {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
  }

  it("loads manifest, entry and calls onLoad with the plugin api", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "demo-plugin",
        name: "Demo",
        version: "1.0.0",
        description: "demo",
        main: "index.js",
        apiVersion: 2,
        permissions: ["prompt"],
      }),
      "index.js": `
        class Demo {
          constructor() { this.manifest = { id: 'inline', name: 'Inline', version: '0.0.0', description: 'x' }; }
          async onLoad(api) {
            api.registerSlot({ name: 'settings', component: 'SettingsPage', meta: { label: 'Demo' } });
          }
        }
        module.exports = Demo;
      `,
    });

    const registered: any[] = [];
    const slotCalls: any[] = [];
    const manager = {
      getPlugin: () => undefined,
      registerPlugin: async (instance: any) => {
        registered.push(instance);
        await instance.onLoad({
          registerSlot: (reg: any) => slotCalls.push(reg),
        });
      },
    };
    const config = { get: () => undefined };
    const nls = { registerBundle: () => undefined };
    const eventBus = { emit: () => undefined };

    const loader = new ExternalPluginLoader(
      manager as any,
      config as any,
      nls as any,
      eventBus as any,
    );

    await (loader as any).loadExternalPlugin(root, "user");

    expect(registered).toHaveLength(1);
    expect(registered[0].manifest.id).toBe("demo-plugin");
    expect(registered[0].manifest.apiVersion).toBe(2);
    expect(registered[0].manifest.permissions).toEqual(["prompt"]);
    expect(slotCalls).toEqual([
      expect.objectContaining({ name: "settings", component: "SettingsPage" }),
    ]);
  });

  it("重载清理 require 缓存覆盖整个插件目录（入口 + lib/ 子模块）", () => {
    const loader = new ExternalPluginLoader(
      {
        getPlugin: () => undefined,
        registerPlugin: async () => undefined,
      } as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );
    // jest 的 require.cache 是只读视图，这里注入普通对象验证清理范围
    const siblingDir = `${root}-other`;
    const cache: Record<string, unknown> = {
      [path.join(root, "lib", "util.js")]: {},
      [path.join(root, "index.js")]: {},
      [path.join(siblingDir, "x.js")]: {},
    };

    (loader as any).clearRequireCacheInDir(root, cache);

    expect(cache[path.join(root, "lib", "util.js")]).toBeUndefined();
    expect(cache[path.join(root, "index.js")]).toBeUndefined();
    // 前缀必须带分隔符：同前缀的兄弟目录不能被误清
    expect(cache[path.join(siblingDir, "x.js")]).toBeDefined();
  });

  it("冷启动首次加载不扫 require.cache，重载才清", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "cold-demo",
        name: "Cold Demo",
        version: "1.0.0",
        description: "cold start",
        main: "index.js",
        apiVersion: 4,
      }),
      "index.js": "class P { async onLoad() {} }\nmodule.exports = P;\nmodule.exports.default = P;",
    });
    const loader = new ExternalPluginLoader(
      {
        getPlugin: () => undefined,
        registerPlugin: async () => undefined,
        unregisterPlugin: async () => undefined,
      } as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );
    const spy = jest.spyOn(loader as any, "clearRequireCacheInDir");
    await (loader as any).loadExternalPlugin(root, "user");
    expect(spy).not.toHaveBeenCalled(); // 首次加载：入口不在缓存里 → 跳过全量扫描
    await (loader as any).loadExternalPlugin(root, "user");
    expect(spy).toHaveBeenCalledTimes(1); // 重载：入口已在缓存 → 清整个目录
  });

  it("loads a v6 object plugin with apply/inject", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "v6-demo",
        name: "V6 Demo",
        version: "1.0.0",
        description: "v6",
        main: "index.js",
        apiVersion: 6,
      }),
      "index.js": `
        module.exports = {
          inject: ['llm'],
          apply(ctx) { ctx.tools.register({ name: 'v6_tool', description: 'v6' }); },
        };
      `,
    });

    const registered: any[] = [];
    const manager = {
      getPlugin: () => undefined,
      registerPlugin: async (instance: any) => {
        registered.push(instance);
      },
    };
    const loader = new ExternalPluginLoader(
      manager as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );

    await (loader as any).loadExternalPlugin(root, "user");

    expect(registered).toHaveLength(1);
    expect(registered[0].manifest.id).toBe("v6-demo");
    expect(registered[0].manifest.apiVersion).toBe(6);
    expect(registered[0].inject).toEqual(["llm"]);
    expect(typeof registered[0].apply).toBe("function");
  });

  it("loads a v6 class plugin with static inject", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "v6-class",
        name: "V6 Class",
        version: "1.0.0",
        description: "v6 class",
        main: "index.js",
        apiVersion: 6,
      }),
      "index.js": `
        class V6Class {
          static inject = ['llm'];
          constructor() {
            this.manifest = { id: 'inline', name: 'Inline', version: '0.0.0', description: 'x' };
          }
          apply(ctx) { ctx.tools.register({ name: 'class_tool', description: 'x', execute: async () => 'ok' }); }
        }
        module.exports = V6Class;
      `,
    });

    const registered: any[] = [];
    const loader = new ExternalPluginLoader(
      {
        getPlugin: () => undefined,
        registerPlugin: async (instance: any) => {
          registered.push(instance);
        },
      } as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );

    await (loader as any).loadExternalPlugin(root, "user");

    expect(registered).toHaveLength(1);
    expect(registered[0].inject).toEqual(["llm"]);
    expect(typeof registered[0].apply).toBe("function");
  });

  it("does not misclassify a v5 class with a static apply as v6", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "v5-static-apply",
        name: "V5 Static Apply",
        version: "1.0.0",
        description: "v5",
        main: "index.js",
        apiVersion: 5,
      }),
      "index.js": `
        class V5Plugin {
          static apply() { throw new Error('must not run as v6'); }
          constructor() {
            this.manifest = { id: 'inline', name: 'Inline', version: '0.0.0', description: 'x' };
          }
          async onLoad(api) {
            api.registerSlot({ name: 'settings', component: 'V5Page' });
          }
        }
        module.exports = V5Plugin;
      `,
    });

    const slots: any[] = [];
    const loader = new ExternalPluginLoader(
      {
        getPlugin: () => undefined,
        registerPlugin: async (instance: any) => {
          await instance.onLoad({ registerSlot: (reg: any) => slots.push(reg) });
        },
      } as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );

    await (loader as any).loadExternalPlugin(root, "user");

    expect(slots).toEqual([
      expect.objectContaining({ name: "settings", component: "V5Page" }),
    ]);
  });

  it("rejects an apiVersion newer than the host", async () => {
    writePlugin({
      "manifest.json": JSON.stringify({
        id: "future-plugin",
        name: "Future",
        version: "1.0.0",
        description: "future",
        apiVersion: 999,
      }),
      "index.js": "module.exports = class {};",
    });

    const loader = new ExternalPluginLoader(
      { getPlugin: () => undefined, registerPlugin: async () => undefined } as any,
      { get: () => undefined } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );

    await expect((loader as any).loadExternalPlugin(root, "user")).rejects.toThrow(
      /apiVersion 999/,
    );
  });
});

describe("ExternalPluginLoader (install dir naming)", () => {
  let userDir: string;
  let srcRoot: string;

  beforeEach(() => {
    userDir = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-user-"));
    srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-src-"));
  });

  afterEach(() => {
    fs.rmSync(userDir, { recursive: true, force: true });
    fs.rmSync(srcRoot, { recursive: true, force: true });
  });

  function writeSource(dirName: string, manifest: Record<string, unknown>) {
    const dir = path.join(srcRoot, dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ name: "Demo", version: "1.0.0", description: "d", ...manifest }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "index.js"), "module.exports = class {};", "utf8");
    return dir;
  }

  function makeLoader() {
    const registered: any[] = [];
    const unregistered: string[] = [];
    const loader = new ExternalPluginLoader(
      {
        getPlugin: () => undefined,
        registerPlugin: async (instance: any) => {
          registered.push(instance);
        },
        unregisterPlugin: async (pluginId: string) => {
          unregistered.push(pluginId);
        },
      } as any,
      {
        get: (key: string) => (key === "PLUGINS_USER_DIR" ? userDir : undefined),
      } as any,
      { registerBundle: () => undefined } as any,
      { emit: () => undefined } as any,
    );
    return { loader, registered, unregistered };
  }

  /** 在用户目录里放一份已安装的 demo */
  function writeInstalled() {
    const dir = path.join(userDir, "demo");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", description: "d" }),
      "utf8",
    );
    return dir;
  }

  it("installs into <userDir>/<manifest.id>, not the source folder name", async () => {
    const src = writeSource("guada-plugin-demo", {
      id: "demo",
      apiVersion: 4,
    });
    const { loader } = makeLoader();

    const result = await (loader as any).doInstall(`local:${src}`);

    expect(result.id).toBe("demo");
    expect(result.dir).toBe(path.join(userDir, "demo"));
    expect(fs.existsSync(path.join(userDir, "demo", "manifest.json"))).toBe(true);
    // 不再按源目录名建目录
    expect(fs.existsSync(path.join(userDir, "guada-plugin-demo"))).toBe(false);
    // 暂存目录应清理干净
    expect(
      fs.readdirSync(userDir).filter((name) => name.startsWith(".staging-")),
    ).toEqual([]);
  });

  it("detects an existing install under a legacy folder name", async () => {
    // 旧版按源名建目录：目录叫 legacy-dir，但 manifest.id 是 demo
    const legacy = path.join(userDir, "legacy-dir");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(
      path.join(legacy, "manifest.json"),
      JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", description: "d" }),
      "utf8",
    );

    const src = writeSource("guada-plugin-demo", { id: "demo" });
    const { loader } = makeLoader();

    await expect((loader as any).doInstall(`local:${src}`)).rejects.toThrow(
      /已安装（目录 legacy-dir）/,
    );
    // 失败后不留暂存目录
    expect(
      fs.readdirSync(userDir).filter((name) => name.startsWith(".staging-")),
    ).toEqual([]);
  });

  it("overwrites an existing install when overwrite is set", async () => {
    const oldDir = writeInstalled();
    fs.writeFileSync(path.join(oldDir, "stale.txt"), "old", "utf8");
    const src = writeSource("guada-plugin-demo", { id: "demo", version: "2.0.0" });
    const { loader } = makeLoader();

    const result = await (loader as any).doInstall(`local:${src}`, undefined, undefined, {
      overwrite: true,
    });

    expect(result.dir).toBe(oldDir);
    expect(JSON.parse(fs.readFileSync(path.join(oldDir, "manifest.json"), "utf8")).version).toBe(
      "2.0.0",
    );
    // 旧目录整体被替换，而不是与新版本合并
    expect(fs.existsSync(path.join(oldDir, "stale.txt"))).toBe(false);
    expect(
      fs.readdirSync(userDir).filter((name) => name.startsWith(".staging-")),
    ).toEqual([]);
  });

  it("unregisters the running instance before overwriting its dir", async () => {
    const oldDir = writeInstalled();
    const src = writeSource("guada-plugin-demo", { id: "demo" });
    const { loader, unregistered } = makeLoader();
    (loader as any).pluginPaths.set("demo", { dir: oldDir, source: "user" });

    await (loader as any).doInstall(`local:${src}`, undefined, undefined, { overwrite: true });

    // 不注销的话新版本会被 loadExternalPlugin 以「id 已注册」跳过
    expect(unregistered).toEqual(["demo"]);
  });

  it("keeps the existing install when an overwrite download fails", async () => {
    const oldDir = writeInstalled();
    const { loader } = makeLoader();

    await expect(
      (loader as any).doInstall(
        `local:${path.join(srcRoot, "missing")}`,
        undefined,
        undefined,
        { overwrite: true },
      ),
    ).rejects.toThrow(/路径不存在/);
    // 旧版本在下载成功后才移除：下载失败时现有插件原样保留
    expect(fs.readdirSync(oldDir)).toEqual(["manifest.json"]);
  });

  it("rejects an install whose manifest has no id", async () => {
    const dir = path.join(srcRoot, "broken");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ name: "NoId", version: "1.0.0", description: "d" }),
      "utf8",
    );
    const { loader } = makeLoader();

    await expect((loader as any).doInstall(`local:${dir}`)).rejects.toThrow(
      /缺少 id/,
    );
    expect(fs.readdirSync(userDir)).toEqual([]);
  });

  it("期望版本与 manifest.version 不一致时拒绝安装（不落地）", async () => {
    const src = writeSource("guada-plugin-demo", { id: "demo", version: "1.0.0" });
    const { loader } = makeLoader();

    await expect(
      (loader as any).doInstall(`local:${src}`, undefined, undefined, {
        expectVersion: "2.0.0",
      }),
    ).rejects.toThrow(/版本校验失败.*请求 v2\.0\.0/);
    expect(fs.existsSync(path.join(userDir, "demo"))).toBe(false);
    expect(fs.readdirSync(userDir).filter((n) => n.startsWith(".staging-"))).toEqual([]);
  });

  it("期望版本一致时正常安装", async () => {
    const src = writeSource("guada-plugin-demo", { id: "demo", version: "1.0.0" });
    const { loader } = makeLoader();

    const result = await (loader as any).doInstall(`local:${src}`, undefined, undefined, {
      expectVersion: "1.0.0",
    });
    expect(result.id).toBe("demo");
    expect(fs.existsSync(path.join(userDir, "demo", "manifest.json"))).toBe(true);
  });

  it("后台安装任务返回结构化进度/事件，完成后阶段为 success", async () => {
    const src = writeSource("guada-plugin-demo", { id: "demo" });
    const { loader } = makeLoader();

    const { jobId } = await (loader as any).installPluginJob(`local:${src}`);
    let state: any = null;
    for (let i = 0; i < 100; i += 1) {
      state = await (loader as any).getInstallLog(jobId);
      if (state?.done) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(state?.done).toBe(true);
    expect(state?.result?.success).toBe(true);
    expect(state?.progress?.stage).toBe("success");
    expect(Array.isArray(state?.events)).toBe(true);
    expect(
      state.events.some((e: any) => e.level === "success" && /插件已安装/.test(e.text)),
    ).toBe(true);
  });

  it("仓库里没有该 tag 时给出可读错误", () => {
    const { loader } = makeLoader();
    const parsed = { display: "github:owner/repo#v0.2.0", ref: "v0.2.0" };
    const msg = (loader as any).enhanceInstallError(
      new Error("git clone 退出码 128: Remote branch v0.2.0 not found in upstream origin"),
      parsed,
      { expectVersion: "0.2.0" },
    );
    expect(msg.message).toMatch(/找不到版本 v0\.2\.0/);
  });

  it("git 不可用（没装 git）时自动回退 ZIP 下载", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const AdmZip = require("adm-zip");
    const zip = new AdmZip();
    zip.addFile(
      "guada-plugin-demo-main/manifest.json",
      Buffer.from(
        JSON.stringify({
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          description: "d",
          apiVersion: 4,
          main: "index.js",
        }),
      ),
    );
    zip.addFile(
      "guada-plugin-demo-main/index.js",
      Buffer.from("module.exports = class {};"),
    );
    const zipBuf = zip.toBuffer();

    const { loader } = makeLoader();
    // 模拟 git 二进制不存在：cloneOnce 直接失败
    (loader as any).cloneOnce = jest
      .fn()
      .mockRejectedValue(new Error("未检测到 git（未安装或不在 PATH 中）"));

    const fetchSpy = jest.spyOn(global as any, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => zipBuf.buffer.slice(zipBuf.byteOffset, zipBuf.byteOffset + zipBuf.byteLength),
    } as any);

    try {
      const logs: string[] = [];
      const result = await (loader as any).doInstall(
        "github:owner/repo#main",
        (line: string) => logs.push(line),
      );

      expect(result.id).toBe("demo");
      expect(fs.existsSync(path.join(userDir, "demo", "manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(userDir, "demo", "index.js"))).toBe(true);
      expect(logs.join("\n")).toMatch(/改用 ZIP 下载/);
      // 归档地址取自 GitHub archive/{ref}.zip（镜像或直连）
      const url = String(fetchSpy.mock.calls[0]?.[0]);
      expect(url).toMatch(/owner\/repo\/archive\/main\.zip$/);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

/**
 * 开发目录里的插件常常是「junction / 符号链接」：
 *   主仓 plugins/clay-skin → ../../../guada_plugins/guada-plugin-clay-skin
 * 而 Windows 上 readdir(withFileTypes) 对 junction 报 isSymbolicLink()=true、
 * isDirectory()=false。若扫描只认 isDirectory()，这些插件会被静默跳过，
 * 客户端「插件」页里根本看不到（2026-11-30 实测就是这个问题）。
 */
describe("ExternalPluginLoader (linked plugin dirs)", () => {
  let pluginsDir: string;
  let repoDir: string;

  beforeEach(() => {
    pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugins-"));
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-repo-"));
  });

  afterEach(() => {
    fs.rmSync(pluginsDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  /** 在 repoDir 里落一个可直接加载的最小插件 */
  function writePluginAt(dir: string, id: string) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ id, name: id, version: "1.0.0", description: "d", main: "index.js" }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "index.js"), "module.exports = class {};", "utf8");
    return dir;
  }

  function buildLoader() {
    const registered: any[] = [];
    const manager = {
      getPlugin: () => undefined,
      registerPlugin: async (inst: any) => {
        registered.push(inst);
      },
    };
    const loader = new ExternalPluginLoader(
      manager as any,
      { get: (k: string) => (k === "PLUGINS_DEV_DIR" ? pluginsDir : undefined) } as any,
      { registerBundle: () => undefined, resolveString: (_i: string, s: string) => s } as any,
      { emit: () => undefined } as any,
    );
    return { loader, registered };
  }

  it("发现并加载以符号链接挂进来的插件目录", async () => {
    // 目标仓目录（真实插件本体）
    const target = writePluginAt(path.join(repoDir, "guada-plugin-linked"), "linked-skin");
    // 插件目录里只放一个链接
    const linkPath = path.join(pluginsDir, "linked-skin");
    let linked = true;
    try {
      fs.symlinkSync(target, linkPath, "junction");
    } catch {
      try {
        fs.symlinkSync(target, linkPath, "dir");
      } catch {
        linked = false;
      }
    }
    if (!linked) {
      // 无权限建链接（Windows 非管理员/开发者模式关闭）时跳过，不误报失败
      expect(true).toBe(true);
      return;
    }

    // 前提校验：链接在 readdir 里确实不是 isDirectory()
    const entry = fs
      .readdirSync(pluginsDir, { withFileTypes: true })
      .find((e) => e.name === "linked-skin")!;
    expect(entry.isDirectory()).toBe(false);

    const { loader, registered } = buildLoader();
    await loader.loadAllExternalPlugins();

    expect(registered.map((p) => p.manifest.id)).toContain("linked-skin");
  });

  it("链接目标不存在时不影响同目录其它插件", async () => {
    writePluginAt(path.join(pluginsDir, "normal-plugin"), "normal-plugin");
    try {
      fs.symlinkSync(path.join(repoDir, "not-there"), path.join(pluginsDir, "broken"), "junction");
    } catch {
      /* 无权限建链接：本用例退化为只验正常目录 */
    }

    const { loader, registered } = buildLoader();
    await loader.loadAllExternalPlugins();

    expect(registered.map((p) => p.manifest.id)).toContain("normal-plugin");
  });
});
