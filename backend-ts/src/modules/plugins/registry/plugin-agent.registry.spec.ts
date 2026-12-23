import {
  PluginAgentRegistry,
  isPluginAgentId,
  isPluginAgentOf,
  normalizePluginAgentId,
} from "./plugin-agent.registry";

describe("PluginAgentRegistry", () => {
  beforeEach(() => {
    PluginAgentRegistry.clear();
  });

  afterEach(() => {
    PluginAgentRegistry.clear();
  });

  it("普通插件仍归一化为 plugin-<pluginId>-<defId>", () => {
    const reg = PluginAgentRegistry.commit("demo", "helper", {
      id: "helper",
      name: "Helper",
    });
    expect(reg.agentId).toBe(normalizePluginAgentId("demo", "helper"));
    expect(reg.system).toBe(false);
    expect(isPluginAgentId(reg.agentId)).toBe(true);
    expect(isPluginAgentOf(reg.agentId, "demo")).toBe(true);
  });

  it("受信系统插件使用固定 id（默认助手无 plugin- 前缀）", () => {
    const reg = PluginAgentRegistry.commit(
      "default-assistant",
      "assistant-agent",
      { id: "assistant-agent", name: "默认助手", systemPrompt: "x" },
      { system: true },
    );
    expect(reg.agentId).toBe("assistant-agent");
    expect(reg.system).toBe(true);
    expect(PluginAgentRegistry.findVisibleById("assistant-agent")).toBe(reg);
    expect(PluginAgentRegistry.findAnyById("assistant-agent")).toBe(reg);
    expect(isPluginAgentId("assistant-agent")).toBe(true);
    expect(isPluginAgentOf("assistant-agent", "default-assistant")).toBe(true);
    expect(isPluginAgentOf("assistant-agent", "other")).toBe(false);
    expect(PluginAgentRegistry.hasSystemAgent("default-assistant")).toBe(true);
  });

  it("跨插件最终 id 冲突直接拒绝", () => {
    PluginAgentRegistry.commit(
      "default-assistant",
      "assistant-agent",
      { id: "assistant-agent", name: "默认助手" },
      { system: true },
    );
    expect(() =>
      PluginAgentRegistry.commit(
        "another",
        "assistant-agent",
        { id: "assistant-agent", name: "冒名" },
        { system: true },
      ),
    ).toThrow(/already registered/);
  });

  it("可见性跟随插件启停，remove 同步清理索引", () => {
    PluginAgentRegistry.setAvailabilityChecker((id) => id !== "demo");
    const reg = PluginAgentRegistry.commit("demo", "helper", {
      id: "helper",
      name: "Helper",
    });
    expect(PluginAgentRegistry.findVisibleById(reg.agentId)).toBeUndefined();
    expect(PluginAgentRegistry.findAnyById(reg.agentId)).toBe(reg);
    PluginAgentRegistry.setAvailabilityChecker(() => true);
    expect(PluginAgentRegistry.findVisibleById(reg.agentId)).toBe(reg);
    expect(PluginAgentRegistry.remove("demo", "helper")).toBe(true);
    expect(PluginAgentRegistry.findAnyById(reg.agentId)).toBeUndefined();
  });
});
