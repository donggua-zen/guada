import { z } from "zod";
import { PluginRegistry } from "../registry/plugin-registry";
import { PluginAgentRegistry } from "../registry/plugin-agent.registry";
import { SkillRegistry } from "../../skills/core/skill-registry.service";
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

describe("PluginContextImpl Phase 1 services", () => {
  beforeEach(() => {
    new SkillRegistry();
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
    PluginAgentRegistry.removeByPlugin("p1");
    SkillRegistry.getInstance()?.unregisterByProvider("plugin:p1");
    jest.restoreAllMocks();
  });

  it("registers raw tools and protects duplicate registrations on dispose", () => {
    const { ctx } = makeContext();
    const disposeRaw = ctx.tools.registerRaw({
      name: "raw_tool",
      description: "raw",
      parameters: { type: "object", properties: {} },
      handler: async () => "ok",
    });
    expect(PluginRegistry.getTools("p1").map((t) => t.name)).toContain("raw_tool");
    disposeRaw();
    expect(PluginRegistry.getTools("p1").map((t) => t.name)).not.toContain("raw_tool");

    PluginRegistry.registerTool("p1", {
      name: "dup_tool",
      description: "external",
      parameters: { type: "object", properties: {} },
      handler: () => "existing",
    });
    const disposeDup = ctx.tools.register({
      name: "dup_tool",
      description: "new",
      execute: () => "new",
    });
    disposeDup();
    expect(PluginRegistry.getTools("p1").find((t) => t.name === "dup_tool")?.description).toBe(
      "external",
    );
  });

  it("supports content prompt sugar, validation, and transforms", () => {
    const { ctx } = makeContext();
    const dispose = ctx.prompts.register({
      content: "hello prompt",
      frequency: "STATIC",
      description: "demo",
    });
    const sections = PluginRegistry.getPromptSections("p1");
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      name: "p1.prompt.0",
      order: 5000,
      scope: "global",
      text: "hello prompt",
      description: "demo",
    });
    dispose();
    expect(PluginRegistry.getPromptSections("p1")).toHaveLength(0);

    expect(() =>
      ctx.prompts.registerSection({ name: "builtin.x", text: "x" }),
    ).toThrow(/reserved prefix/);

    const disposeSection = ctx.prompts.registerSection({ name: "p1.a", text: "a" });
    expect(() =>
      ctx.prompts.registerSection({ name: "p1.a", text: "a2" }),
    ).toThrow(/already registered/);
    disposeSection();

    const disposeTransform = ctx.prompts.registerTransform({
      id: "p1.transform",
      order: 1,
      transform: (assembly: any) => assembly,
    });
    expect(PluginRegistry.getPromptTransforms("p1")).toHaveLength(1);
    disposeTransform();
    expect(PluginRegistry.getPromptTransforms("p1")).toHaveLength(0);
  });

  it("registers toolkits with tools, prompts, and skills synced on change", async () => {
    const { ctx, effects } = makeContext({
      manifest: {
        id: "p1",
        name: "Plugin 1",
        description: "test",
        version: "1.0.0",
        category: "user",
        apiVersion: 6,
        source: "user",
      },
    });
    const handle = ctx.tools.registerKit({
      id: "kit1",
      name: "Kit 1",
      governance: "self",
      onLoad: (tk) => {
        tk.registerTool({
          name: "kit_tool",
          description: "kit tool",
          inputSchema: z.object({ q: z.string() }),
          execute: () => "ok",
        });
        tk.registerPrompt({ content: "kit prompt", frequency: "STATIC" });
        tk.registerSkill({
          name: "kit-skill",
          description: "kit skill",
          content: "skill body",
        });
      },
    });

    expect(handle.id).toBe("kit1");
    const kits = PluginRegistry.getToolKits("p1");
    expect(kits).toHaveLength(1);
    expect(kits[0].def.id).toBe("kit1");
    expect(kits[0].def.governance).toBeUndefined();
    expect(kits[0].tools.map((t) => t.name)).toEqual(["kit_tool"]);

    const sections = PluginRegistry.getPromptSections("p1");
    expect(sections.map((s) => s.name)).toContain("p1.toolkit.kit1.0");
    expect(sections.find((s) => s.name === "p1.toolkit.kit1.0")?.toolkitId).toBe(
      "kit1",
    );

    const skill = SkillRegistry.getInstance()!.get("kit-skill");
    expect(skill).toMatchObject({ provider: "plugin:p1", toolkitId: "kit1" });

    await effects.dispose();
    expect(PluginRegistry.getToolKits("p1")).toHaveLength(0);
    expect(PluginRegistry.getPromptSections("p1")).toHaveLength(0);
    expect(SkillRegistry.getInstance()!.get("kit-skill")).toBeUndefined();
  });

  it("registers hooks and disposes the specific entry", () => {
    const hookRegistry = {
      register: jest.fn(() => "entry-1"),
      unregisterEntry: jest.fn(() => true),
    };
    const { ctx } = makeContext({ hookRegistry });
    const dispose = ctx.hooks.register({
      event: "turn.stopping",
      handler: () => undefined,
    });
    expect(hookRegistry.register).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ event: "turn.stopping" }),
    );
    dispose();
    expect(hookRegistry.unregisterEntry).toHaveBeenCalledWith("p1", "entry-1");

    expect(() =>
      ctx.hooks.register({ event: "unknown" as any, handler: () => undefined }),
    ).toThrow(/not open to plugins/);
  });

  it("registers local commands and command providers", () => {
    const localCommandRegistry = {
      register: jest.fn(),
      unregister: jest.fn(() => true),
    };
    const commandRegistry = {
      register: jest.fn(),
      unregister: jest.fn(),
    };
    const { ctx } = makeContext({ localCommandRegistry, commandRegistry });
    const disposeLocal = ctx.commands.registerLocal({
      name: "hello",
      description: "say hello",
      aliases: ["hi"],
      handler: () => ({ text: "ok" }),
    });
    expect(localCommandRegistry.register).toHaveBeenCalledWith(
      "hello",
      expect.any(Function),
      expect.objectContaining({ pluginId: "p1", aliases: ["hi"] }),
    );
    expect(() =>
      ctx.commands.registerLocal({
        name: "hi",
        description: "dup",
        handler: () => ({ text: "dup" }),
      }),
    ).toThrow(/already registered/);
    disposeLocal();
    expect(localCommandRegistry.unregister).toHaveBeenCalledWith("p1", "hello");

    const provider = {
      id: "my-cmd",
      trigger: "slash" as const,
      fetchItems: async () => [],
      parse: () => undefined,
    };
    const disposeProvider = ctx.commands.registerProvider(provider);
    expect(commandRegistry.register).toHaveBeenCalledWith(provider);
    disposeProvider();
    expect(commandRegistry.unregister).toHaveBeenCalledWith("my-cmd");
  });

  it("registers plugin agents with kit defaults and disposes them", () => {
    const { ctx } = makeContext();
    ctx.tools.registerKit({ id: "kitA" });
    const dispose = ctx.agents.register({
      id: "helper",
      name: "Helper",
      description: "helps",
    });
    const agents = PluginAgentRegistry.getByPlugin("p1");
    expect(agents).toHaveLength(1);
    expect(agents[0].defId).toBe("helper");
    expect(agents[0].agentId).toBe("plugin-p1-helper");
    expect(agents[0].def.toolkits).toEqual(["kitA"]);
    expect(() =>
      ctx.agents.register({ id: "helper", name: "Helper 2" }),
    ).toThrow(/already registered/);
    dispose();
    expect(PluginAgentRegistry.getByPlugin("p1")).toHaveLength(0);
  });

  it("system plugin context registers fixed agent id without plugin- prefix", () => {
    const { ctx } = makeContext({ isSystemPlugin: true });
    const dispose = ctx.agents.register({
      id: "assistant-agent",
      name: "默认助手",
    });
    const agents = PluginAgentRegistry.getByPlugin("p1");
    expect(agents).toHaveLength(1);
    expect(agents[0].agentId).toBe("assistant-agent");
    expect(agents[0].system).toBe(true);
    expect(PluginAgentRegistry.findVisibleById("assistant-agent")).toBe(
      agents[0],
    );
    dispose();
    expect(PluginAgentRegistry.findAnyById("assistant-agent")).toBeUndefined();
  });

  it("registers themes, UI pages, attachments, and workspace providers", () => {
    const { ctx } = makeContext();
    const disposeTheme = ctx.themes.register({
      id: "p1.dark",
      name: "Dark",
      cssFile: "frontend/dark.css",
    });
    expect(PluginRegistry.getThemes("p1")).toHaveLength(1);
    expect(PluginRegistry.getThemes("p1")[0].cssFiles).toEqual({
      light: "frontend/dark.css",
      dark: "frontend/dark.css",
    });
    disposeTheme();
    expect(PluginRegistry.getThemes("p1")).toHaveLength(0);
    expect(() =>
      ctx.themes.register({ id: "p1.empty", name: "Empty" }),
    ).toThrow(/must declare/);

    const disposeUi = ctx.ui.registerPage({
      id: "p1.page",
      label: "Page",
      component: "Page",
      placement: "settings",
    } as any);
    expect(PluginRegistry.getUiPages("p1")).toHaveLength(1);
    disposeUi();
    expect(PluginRegistry.getUiPages("p1")).toHaveLength(0);

    const disposeAttachment = ctx.attachments.register({
      id: "p1.att",
      label: "Att",
      icon: "x",
      list: async () => [],
    });
    expect(PluginRegistry.getAttachmentTypes("p1")).toHaveLength(1);
    disposeAttachment();
    expect(PluginRegistry.getAttachmentTypes("p1")).toHaveLength(0);

    const factory = {
      scheme: "demo",
      label: "Demo",
      configSchema: [],
      create: () => ({}),
      makeCacheKey: () => "demo",
    } as any;
    const disposeWs = ctx.workspaces.registerProvider(factory);
    expect(PluginRegistry.getWorkspaceProviders("p1")).toHaveLength(1);
    disposeWs();
    expect(PluginRegistry.getWorkspaceProviders("p1")).toHaveLength(0);
  });

  it("registers speech engines and provider contributions with disposers", () => {
    const speechEngineRegistry = {
      registerPluginEngine: jest.fn(),
      removePluginEngine: jest.fn(() => true),
      registerPluginEngines: jest.fn(),
      setPluginEnginesActive: jest.fn(),
    };
    const providerCoordinator = {
      commit: jest.fn(),
      remove: jest.fn(),
    };
    const { ctx } = makeContext({
      speechEngineRegistry,
      providerCoordinator,
      isPluginEnabled: () => true,
    });

    const engine = {
      id: "demo-engine",
      name: "Demo Engine",
      capabilities: { tts: { voices: [], supportsSpeed: false } },
      configFields: [],
      synthesize: async () => ({ audio: Buffer.alloc(0), contentType: "audio/mpeg" }),
    };
    const disposeSpeech = ctx.speech.register(engine);
    expect(speechEngineRegistry.registerPluginEngine).toHaveBeenCalledWith(
      "p1",
      engine,
      true,
    );
    disposeSpeech();
    expect(speechEngineRegistry.removePluginEngine).toHaveBeenCalledWith(
      "p1",
      "demo-engine",
    );

    const disposeType = ctx.providers.registerType({
      type: "demo-provider",
      protocol: "openai",
    } as any);
    expect(providerCoordinator.commit).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({
        types: [expect.objectContaining({ type: "demo-provider" })],
      }),
      true,
    );
    disposeType();
    expect(providerCoordinator.commit).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({ types: [] }),
      true,
    );

    const adapter = {
      protocol: "demo-proto",
      chatCompletion: async () => ({}),
    };
    const disposeAdapter = ctx.providers.registerProtocolAdapter({
      protocol: "demo-proto",
      adapter: adapter as any,
    });
    expect(providerCoordinator.commit).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({
        adapters: [expect.objectContaining({ protocol: "demo-proto" })],
      }),
      true,
    );
    disposeAdapter();
    expect(providerCoordinator.commit).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({ adapters: [] }),
      true,
    );
  });

  it("registers turn reminder providers and exposes host apiVersion", () => {
    const turnReminderRegistry = {
      register: jest.fn(),
      unregister: jest.fn(() => true),
    };
    const { ctx } = makeContext({ turnReminderRegistry });
    const provider = {
      id: "reminder-1",
      build: () => ({ persist: [], transient: [] }),
    };
    const dispose = ctx.turnReminders.register(provider as any);
    expect(turnReminderRegistry.register).toHaveBeenCalledWith("p1", provider);
    dispose();
    expect(turnReminderRegistry.unregister).toHaveBeenCalledWith("p1", "reminder-1");
    expect(ctx.apiVersion).toBe(6);
  });
});
