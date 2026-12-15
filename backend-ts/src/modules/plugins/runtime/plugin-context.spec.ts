import { PluginHttpRegistry } from "../http/plugin-http.registry";
import { LlmService } from "../llm/llm-service";
import { PluginRegistry } from "../registry/plugin-registry";
import { EffectScope } from "./effect-scope";
import { PluginContextImpl } from "./plugin-context";
import { ServiceRegistry } from "./service-registry";

function makeContext(manifestOverrides: Record<string, unknown> = {}) {
  const settingsStorage = {
    getSettings: jest.fn(async () => ({ a: 1 })),
    getSettingValue: jest.fn(async (_group: string, _key: string, fallback?: unknown) => fallback),
    updateSettings: jest.fn(async () => undefined),
    deleteSettingValue: jest.fn(async () => undefined),
  };
  const services = new ServiceRegistry();
  const effects = new EffectScope();
  const httpRegistry = new PluginHttpRegistry();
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
      ...manifestOverrides,
    },
    dataDir: "/tmp/plugin-data",
    services,
    effects,
    httpRegistry,
    settingsStorage: settingsStorage as any,
    llm: new LlmService(),
  });

  return { ctx, settingsStorage, services, effects, httpRegistry };
}

describe("PluginContextImpl", () => {
  beforeEach(() => {
    PluginRegistry.registerManifest({
      id: "p1",
      name: "Plugin 1",
      description: "test",
      version: "1.0.0",
      category: "user",
      apiVersion: 6,
    });
  });

  afterEach(() => {
    PluginRegistry.clearPlugin("p1");
    jest.restoreAllMocks();
  });

  it("exposes plugin metadata and storage delegates", async () => {
    const { ctx, settingsStorage } = makeContext();

    expect(ctx.plugin).toEqual(
      expect.objectContaining({ id: "p1", dataDir: "/tmp/plugin-data" }),
    );
    await expect(ctx.storage.getData()).resolves.toEqual({ a: 1 });
    await ctx.storage.setValue("k", 1);
    await ctx.storage.deleteValue("k");

    expect(settingsStorage.getSettings).toHaveBeenCalledWith("plugin:p1");
    expect(settingsStorage.updateSettings).toHaveBeenCalledWith("plugin:p1", { k: 1 });
    expect(settingsStorage.deleteSettingValue).toHaveBeenCalledWith("plugin:p1", "k");
  });

  it("registers tools natively and returns a disposer", () => {
    const { ctx } = makeContext();

    const dispose = ctx.tools.register({
      name: "demo",
      description: "demo",
      execute: async () => "ok",
    });
    expect(PluginRegistry.getTools("p1").map((tool) => tool.name)).toEqual(["demo"]);

    dispose();
    expect(PluginRegistry.getTools("p1")).toEqual([]);
  });

  it("registers prompt sections, slots, routes, and rpc natively", () => {
    const { ctx, httpRegistry } = makeContext();
    const unregisterPrompt = jest.spyOn(PluginRegistry, "unregisterPromptSection");
    const unregisterSlot = jest.spyOn(PluginRegistry, "unregisterSlot");
    const unregisterRpc = jest.spyOn(PluginRegistry, "unregisterRpc");

    const disposePrompt = ctx.prompts.registerSection({
      name: "p1.section",
      order: 1,
      scope: "global",
      text: "hello",
    });
    expect(PluginRegistry.getPromptSections("p1").map((item) => item.name)).toEqual([
      "p1.section",
    ]);
    disposePrompt();
    expect(unregisterPrompt).toHaveBeenCalledWith("p1", "p1.section", "global");

    const disposeSlot = ctx.slots.register({
      name: "main",
      component: "Demo",
    });
    expect(PluginRegistry.getSlots("p1").map((item) => item.component)).toEqual([
      "Demo",
    ]);
    disposeSlot();
    expect(unregisterSlot).toHaveBeenCalledWith("p1", "main", "Demo");

    const disposeRoute = ctx.routes.register({
      method: "GET",
      path: "media/:id",
      handler: jest.fn(),
    });
    expect(httpRegistry.listRoutes("p1")).toEqual([{ method: "GET", path: "media/:id" }]);
    disposeRoute();
    expect(httpRegistry.listRoutes("p1")).toEqual([]);

    const disposeRpc = ctx.rpc.register({
      ping: async () => "pong",
    });
    expect(PluginRegistry.getRpcMethods("p1")).toEqual(["ping"]);
    disposeRpc();
    expect(unregisterRpc).toHaveBeenCalledWith("p1", ["ping"]);
  });

  it("exposes plugin-local services through get/inject", async () => {
    const { ctx } = makeContext();
    expect(ctx.get("storage")).toBe(ctx.storage);

    const callback = jest.fn();
    ctx.inject(["storage", "tools"], callback);
    await Promise.resolve();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("inject waits for services and runs once", async () => {
    const { ctx, services } = makeContext();
    const callback = jest.fn();

    const cancel = ctx.inject(["external-service", "storage"], callback);
    expect(callback).not.toHaveBeenCalled();

    services.register("external-service", {});
    await Promise.resolve();
    expect(callback).toHaveBeenCalledTimes(1);

    services.register("other", {});
    await Promise.resolve();
    expect(callback).toHaveBeenCalledTimes(1);

    cancel();
  });

  it("effect disposers are owned by the context effect scope", async () => {
    const { ctx, effects } = makeContext();
    const dispose = jest.fn();

    ctx.effect(dispose, "demo");
    expect(effects.size).toBe(1);

    await effects.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("provide registers an owned service and disposes it", () => {
    const { ctx, services } = makeContext();
    const dispose = jest.fn();

    const off = ctx.provide("demo", { ok: true }, dispose);
    expect(services.get("demo")).toEqual({ ok: true });

    off();
    expect(services.get("demo")).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("ctx.llm requires an explicit model even without a host LLM", async () => {
    const { ctx } = makeContext();
    await expect(
      ctx.llm.complete({ modelId: "", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "MODEL_REQUIRED" });
  });

  it("denies ctx.llm when the manifest declares other permissions only", async () => {
    const { ctx } = makeContext({ permissions: ["net"] });
    await expect(
      ctx.llm.complete({ modelId: "p1:text", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "LLM_PERMISSION_REQUIRED" });
  });

  it("denies ctx.providerHttp without net permission", async () => {
    const { ctx } = makeContext({ permissions: ["fs"] });
    expect(() => ctx.providerHttp.listProviders()).toThrow(/permissions/);
    expect(() => ctx.providerHttp.describe("p1")).toThrow(/permissions/);
    await expect(
      ctx.providerHttp.request("p1", { method: "GET", path: "/models" }),
    ).rejects.toThrow(/permissions/);
  });
});
