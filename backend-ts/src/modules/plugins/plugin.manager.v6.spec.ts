import { PluginManager } from "./plugin.manager";
import { PluginRegistry } from "./registry/plugin-registry";
import { WorkRegistryService } from "../work/work-registry.service";
import {
  WorkSourceRegistry,
  registerCoreWorkSources,
} from "../work/work-source.registry";

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeManager(options: { providerStore?: any; llmService?: any } = {}) {
  const settingsStorage = {
    getSettings: jest.fn(async () => ({})),
    getSettingValue: jest.fn(async (_group: string, _key: string, fallback: any) => fallback),
    updateSettings: jest.fn(async () => undefined),
    deleteSettingValue: jest.fn(async () => undefined),
  };
  const eventBus = { emit: jest.fn() };
  const manager = new PluginManager(
    settingsStorage as any,
    {} as any,
    {} as any,
    {} as any,
    eventBus as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.providerStore,
    options.llmService,
  );
  return { manager, settingsStorage, eventBus };
}

function makeV6Plugin(overrides: any = {}) {
  const calls: string[] = [];
  const plugin: any = {
    manifest: {
      id: "v6-test",
      name: "V6 Test",
      version: "1.0.0",
      description: "v6 test",
      category: "user",
      apiVersion: 6,
    },
    _enabled: true,
    apply: async (ctx: any) => {
      calls.push("apply");
      ctx.tools.register({
        name: "v6_tool",
        description: "v6 tool",
        execute: async () => "ok",
      });
    },
    onStart: () => {
      calls.push("start");
    },
    onStop: () => {
      calls.push("stop");
    },
    onUnload: () => {
      calls.push("unload");
    },
    ...overrides,
  };
  return { plugin, calls };
}

describe("PluginManager v6 runtime", () => {
  afterEach(() => {
    PluginRegistry.clearPlugin("v6-test");
    PluginRegistry.clearPlugin("v6-pending");
    PluginRegistry.clearPlugin("v6-llm");
    PluginRegistry.clearPlugin("v6-provider");
  });

  it("loads a v6 plugin through apply(ctx) and registers tools", async () => {
    const { manager } = makeManager();
    const { plugin, calls } = makeV6Plugin();

    await manager.registerPlugin(plugin, true);

    expect(calls).toEqual(["apply", "start"]);
    expect(PluginRegistry.getTools("v6-test").map((tool) => tool.name)).toEqual([
      "v6_tool",
    ]);
    expect(manager.getPlugin("v6-test")?.runtime?.getState()).toBe("active");
  });

  it("does not run onStart for a plugin registered disabled", async () => {
    const { manager } = makeManager();
    const { plugin, calls } = makeV6Plugin();

    await manager.registerPlugin(plugin, false);
    expect(calls).toEqual(["apply"]);

    await manager.setPluginEnabled("v6-test", true);
    expect(calls).toEqual(["apply", "start"]);
  });

  it("disables and re-enables without re-applying", async () => {
    const { manager } = makeManager();
    const { plugin, calls } = makeV6Plugin();

    await manager.registerPlugin(plugin, true);
    await manager.setPluginEnabled("v6-test", false);
    await manager.setPluginEnabled("v6-test", true);

    expect(calls).toEqual(["apply", "start", "stop", "start"]);
  });

  it("unloads through the runtime and disposes registered tools", async () => {
    const { manager } = makeManager();
    const { plugin, calls } = makeV6Plugin();

    await manager.registerPlugin(plugin, true);
    await manager.unregisterPlugin("v6-test");

    expect(calls).toEqual(["apply", "start", "stop", "unload"]);
    expect(PluginRegistry.getTools("v6-test")).toEqual([]);
    expect(manager.getPlugin("v6-test")).toBeUndefined();
  });

  it("exposes ctx.llm with an explicit model and no session", async () => {
    const model: any = {
      id: "p1:text",
      modelName: "text",
      name: "Text",
      modelType: "text",
      config: {},
      provider: {
        id: "p1",
        name: "P1",
        type: "openai",
        protocol: "openai",
        apiUrl: "https://example.test/v1",
        apiKey: "secret",
        enabled: true,
      },
    };
    const providerStore = {
      listEnabledProviders: () => [model.provider],
      listModels: () => [model],
      findModel: (id: string) => (id === model.id ? model : undefined),
    };
    const calls: any[] = [];
    const llmService = {
      completions: async (params: any) => {
        calls.push(params);
        return {
          content: "ok",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        };
      },
    };
    const { manager } = makeManager({ providerStore, llmService });

    let result: any;
    const plugin: any = {
      manifest: {
        id: "v6-llm",
        name: "V6 LLM",
        version: "1.0.0",
        description: "llm",
        category: "user",
        apiVersion: 6,
      },
      _enabled: true,
      inject: ["llm"],
      apply: async (ctx: any) => {
        result = await ctx.llm.complete({
          modelId: "p1:text",
          messages: [{ role: "user", content: "hi" }],
          purpose: "plugin:test",
        });
      },
    };

    await manager.registerPlugin(plugin, true);

    expect(result).toEqual(
      expect.objectContaining({ text: "ok", model: "text", modelId: "p1:text" }),
    );
    expect(calls[0]).toEqual(
      expect.objectContaining({ model: "text", purpose: "plugin:test" }),
    );
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("exposes ctx.providerHttp without leaking the provider key", async () => {
    const providerStore = {
      getProvider: (id: string) =>
        id === "p1"
          ? {
              id: "p1",
              name: "P1",
              type: "openai",
              protocol: "openai",
              apiUrl: "https://example.test",
              apiKey: "secret",
              enabled: true,
            }
          : undefined,
    };
    const { manager } = makeManager({ providerStore });

    let info: any;
    const plugin: any = {
      manifest: {
        id: "v6-provider",
        name: "V6 Provider",
        version: "1.0.0",
        description: "provider",
        category: "user",
        apiVersion: 6,
        permissions: ["net"],
      },
      _enabled: true,
      inject: ["providerHttp"],
      apply: (ctx: any) => {
        info = ctx.providerHttp.describe("p1");
      },
    };

    await manager.registerPlugin(plugin, true);

    expect(info).toEqual(
      expect.objectContaining({
        id: "p1",
        baseUrl: "https://example.test",
        hasCredentials: true,
      }),
    );
    expect(JSON.stringify(info)).not.toContain("secret");
  });

  it("keeps a plugin pending until injected services exist", async () => {
    const { manager } = makeManager();
    const apply = jest.fn();
    const plugin: any = {
      manifest: {
        id: "v6-pending",
        name: "V6 Pending",
        version: "1.0.0",
        description: "pending",
        category: "user",
        apiVersion: 6,
      },
      _enabled: true,
      inject: ["external-service"],
      apply,
    };

    await manager.registerPlugin(plugin, true);
    expect(apply).not.toHaveBeenCalled();
    expect(manager.getPlugin("v6-pending")?.runtime?.getState()).toBe("pending");

    (manager as any).serviceRegistry.register("external-service", { ok: true });
    await waitFor(
      () => manager.getPlugin("v6-pending")?.runtime?.getState() === "active",
    );

    expect(apply).toHaveBeenCalledTimes(1);
    expect(manager.getPlugin("v6-pending")?.runtime?.getState()).toBe("active");
  });

  it("treats plugin-local service names as satisfied for inject", async () => {
    const { manager } = makeManager();
    const apply = jest.fn();
    const plugin: any = {
      manifest: {
        id: "v6-local-inject",
        name: "V6 Local Inject",
        version: "1.0.0",
        description: "local inject",
        category: "user",
        apiVersion: 6,
      },
      _enabled: true,
      inject: ["storage", "tools"],
      apply,
    };

    await manager.registerPlugin(plugin, true);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(manager.getPlugin("v6-local-inject")?.runtime?.getState()).toBe("active");
    await manager.unregisterPlugin("v6-local-inject");
    PluginRegistry.clearPlugin("v6-local-inject");
  });

  it("wires ctx.jobs to the host WorkRegistry for session-bound background work", async () => {
    const eventBus = { emit: jest.fn() };
    const workSources = new WorkSourceRegistry();
    registerCoreWorkSources(workSources);
    const workRegistry = new WorkRegistryService(eventBus as any, workSources);
    const settingsStorage = {
      getSettings: jest.fn(async () => ({})),
      getSettingValue: jest.fn(async (_g: string, _k: string, fallback: any) => fallback),
      updateSettings: jest.fn(async () => undefined),
      deleteSettingValue: jest.fn(async () => undefined),
    };
    const manager = new PluginManager(
      settingsStorage as any,
      {} as any,
      {} as any,
      {} as any,
      eventBus as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      workRegistry,
      workSources,
    );

    let captured: any;
    const plugin: any = {
      manifest: {
        id: "v6-work",
        name: "V6 Work",
        version: "1.0.0",
        description: "work",
        category: "user",
        apiVersion: 6,
      },
      _enabled: true,
      apply: async (ctx: any) => {
        captured = ctx;
        ctx.tools.register({
          name: "start_bg",
          description: "start background",
          execute: async () => "ok",
        });
      },
    };

    await manager.registerPlugin(plugin, true);
    expect(captured).toBeDefined();

    const id = captured.jobs.startWork(
      {
        label: "Blender render",
        logFilePath: "/tmp/x.log",
        read: async () => ({
          text: "",
          offset: 0,
          nextOffset: 0,
          size: 0,
          truncated: false,
        }),
        cancel: () => undefined,
        done: Promise.resolve({ status: "completed" as const }),
      },
      "session-1",
    );

    expect(id).toMatch(/^job-/);
    const list = workRegistry.list("session-1");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      address: id,
      ownerSessionId: "session-1",
      source: "plugin:v6-work:job",
      label: "Blender render",
    });

    expect(() =>
      captured.jobs.startWork(
        {
          label: "no session",
          read: async () => ({
            text: "",
            offset: 0,
            nextOffset: 0,
            size: 0,
            truncated: false,
          }),
          cancel: () => undefined,
          done: Promise.resolve({ status: "completed" as const }),
        },
      ),
    ).toThrow(/session context/);

    await manager.unregisterPlugin("v6-work");
    PluginRegistry.clearPlugin("v6-work");
    workRegistry.onModuleDestroy();
  });
});
