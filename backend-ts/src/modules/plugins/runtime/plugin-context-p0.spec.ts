import { PluginRegistry } from "../registry/plugin-registry";
import { SkillRegistry } from "../../skills/core/skill-registry.service";
import { NlsService } from "../i18n/nls.service";
import { EffectScope } from "./effect-scope";
import { PluginContextImpl } from "./plugin-context";
import { ServiceRegistry } from "./service-registry";

function makeContext(extra: Record<string, unknown> = {}) {
  const services = new ServiceRegistry();
  const effects = new EffectScope();
  const ctx = new PluginContextImpl({
    pluginId: "p1",
    pluginName: "Plugin 1",
    manifest: {
      id: "p1",
      name: "Plugin 1",
      description: "test",
      version: "1.0.0",
      category: "user",
      apiVersion: 6,
    },
    dataDir: "/tmp/plugin-data",
    services,
    effects,
    ...(extra as any),
  });
  return { ctx, services, effects };
}

describe("PluginContextImpl Phase 0 services (skills / nls / jobs)", () => {
  beforeEach(() => {
    new SkillRegistry();
  });

  afterEach(() => {
    SkillRegistry.getInstance()?.unregisterByProvider("plugin:p1");
    SkillRegistry.getInstance()?.unregisterByProvider("plugin:other");
    PluginRegistry.clearPlugin("p1");
    jest.restoreAllMocks();
  });

  it("registers skills with provider ownership and restores previous definitions on dispose", () => {
    const { ctx } = makeContext();
    const registry = SkillRegistry.getInstance()!;

    const dispose = ctx.skills.register({
      name: "Skill A",
      description: "desc",
      content: "body",
      version: "1.0.0",
      author: "tester",
      tags: ["demo"],
      resourceBase: { kind: "directory", path: "/skills/a" },
    });

    expect(ctx.get("skills")).toBe(ctx.skills);
    const registered = registry.get("skill a");
    expect(registered).toMatchObject({
      id: "skill a",
      provider: "plugin:p1",
      content: "body",
      resourceBase: { kind: "directory", path: "/skills/a" },
    });

    dispose();
    expect(registry.get("skill a")).toBeUndefined();

    const previous = {
      id: "shared",
      baseDir: "",
      basePath: "__plugin__",
      manifest: { name: "shared", description: "old" },
      contentHash: "old-hash",
      content: "old",
      source: "system" as const,
      enabled: true,
      provider: "plugin:other",
    };
    registry.register(previous);
    const disposeOverwrite = ctx.skills.register({
      name: "shared",
      description: "new",
      content: "new",
    });
    expect(registry.get("shared")?.content).toBe("new");
    disposeOverwrite();
    expect(registry.get("shared")).toEqual(previous);
  });

  it("registers NLS bundles and restores the previous bundle on dispose", () => {
    const nlsService = new NlsService();
    nlsService.registerBundle("p1", "zh", { "settings.title": "旧标题" });
    const { ctx } = makeContext({ nlsService });

    const disposeZh = ctx.nls.register("zh", { "settings.title": "新标题" });
    expect(ctx.get("nls")).toBe(ctx.nls);
    expect(nlsService.resolveString("p1", "%settings.title%", "zh")).toBe("新标题");

    disposeZh();
    expect(nlsService.resolveString("p1", "%settings.title%", "zh")).toBe("旧标题");

    const disposeEn = ctx.nls.register("en", { "settings.title": "Title" });
    expect(nlsService.getBundle("p1", "en")).toEqual({ "settings.title": "Title" });
    disposeEn();
    expect(nlsService.getBundle("p1", "en")).toBeUndefined();
  });

  it("registers work sources and starts WorkRegistry-backed jobs", async () => {
    const workRegistry = {
      start: jest.fn(() => ({ address: "job-uuid-1" })),
      get: jest.fn(() => ({
        address: "job-uuid-1",
        label: "Render",
        status: "completed",
        detail: "done",
        exitCode: 0,
      })),
      kill: jest.fn(() => "requested"),
    };
    const workSources = {
      registerForPlugin: jest.fn((_pluginId: string, input: any) => ({
        id: `plugin:p1:${input.name}`,
      })),
      unregisterForPlugin: jest.fn(() => true),
    };
    const { ctx, effects } = makeContext({ workRegistry, workSources });
    const def = {
      label: "Render",
      notify: true,
      logFilePath: "/tmp/render.log",
      read: jest.fn(async () => ({
        text: "",
        offset: 0,
        nextOffset: 0,
        size: 0,
        truncated: false,
      })),
      cancel: jest.fn(),
      done: Promise.resolve({ status: "completed" as const }),
    };

    const id = ctx.jobs.startWork(def, "s-1");
    expect(id).toBe("job-uuid-1");
    expect(workSources.registerForPlugin).toHaveBeenCalledWith("p1", {
      name: "job",
      label: "plugin:p1",
    });
    expect(workRegistry.start).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "plugin:p1:job",
        ownerSessionId: "s-1",
        label: "Render",
        notify: true,
        logFilePath: "/tmp/render.log",
        read: def.read,
        cancel: def.cancel,
        done: def.done,
      }),
    );

    expect(ctx.jobs.get("job-uuid-1", "s-1")).toEqual({
      id: "job-uuid-1",
      label: "Render",
      state: "completed",
      result: { detail: "done", exitCode: 0 },
    });
    expect(ctx.jobs.cancel("job-uuid-1", "s-1", "stop")).toBe(true);
    expect(workRegistry.kill).toHaveBeenCalledWith("job-uuid-1", "s-1", "stop");

    await effects.dispose();
    expect(workSources.unregisterForPlugin).toHaveBeenCalledWith("p1", "job");
  });

  it("requires a session for startWork and supports named sources", () => {
    const workRegistry = { start: jest.fn(() => ({ address: "job-uuid-2" })) };
    const workSources = {
      registerForPlugin: jest.fn((_pluginId: string, input: any) => ({
        id: `plugin:p1:${input.name}`,
      })),
      unregisterForPlugin: jest.fn(() => true),
    };
    const { ctx } = makeContext({ workRegistry, workSources });
    const def = {
      label: "Render frames",
      read: jest.fn(),
      cancel: jest.fn(),
      done: Promise.resolve({ status: "completed" as const }),
    };

    expect(() => ctx.jobs.startWork(def)).toThrow(/session context/);

    const sourceId = ctx.jobs.registerSource({
      name: "render",
      label: "Blender Render",
    });
    expect(sourceId).toBe("plugin:p1:render");
    ctx.jobs.startWork({ ...def, source: "render" }, "s-2");
    expect(workRegistry.start).toHaveBeenCalledWith(
      expect.objectContaining({ source: "plugin:p1:render", ownerSessionId: "s-2" }),
    );

    const jobId = ctx.jobs.startJob(def, "s-2");
    expect(jobId).toBe("job-uuid-2");
    expect(workRegistry.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "plugin:p1:job", ownerSessionId: "s-2" }),
    );
  });

  it("cancels in-memory jobs when the effect scope is disposed", async () => {
    const { ctx, effects } = makeContext();
    const id = ctx.jobs.start({
      label: "memory job",
      run: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(ctx.jobs.get(id)?.state).toBe("running");

    await effects.dispose();
    expect(ctx.jobs.get(id)?.state).toBe("cancelled");
  });
});
