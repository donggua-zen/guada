import { SubAgentPlugin } from "../../src/modules/sub-agent/sub-agent.plugin";
import type { PluginApi } from "../../src/modules/plugins/api/plugin-api";
import { ASSISTANT_AGENT_ID } from "../../src/modules/personal-assistant/personal-assistant.constants";

function makeApi() {
  const captured: { tools: any[]; commandProviders: any[] } = {
    tools: [],
    commandProviders: [],
  };
  const api = {
    registerNls: () => {},
    registerToolKit: () => ({
      registerTool: (def: any) => captured.tools.push(def),
      registerPrompt: () => {},
    }),
    registerCommandProvider: (def: any) => captured.commandProviders.push(def),
  } as unknown as PluginApi;
  return { api, captured };
}

describe("SubAgentPlugin 豆豆固定 generic 边界", () => {
  it("豆豆上下文中拒绝命名智能体并允许 generic", async () => {
    const manager = { spawn: jest.fn().mockResolvedValue({ subSessionId: "s1", status: "running", jobId: "j1" }) };
    const agentStore = {
      listAgents: jest.fn().mockResolvedValue([]),
      findById: jest.fn(async (id: string) => ({ id, name: id, description: "" })),
    };
    const plugin = new SubAgentPlugin(manager as any, agentStore as any);
    const { api, captured } = makeApi();
    await plugin.onLoad(api);
    const spawnTool = captured.tools.find((t) => t.name === "subagent_spawn");
    const ctx = {
      session: {
        sessionId: "assistant",
        sessionType: "assistant",
        agentId: ASSISTANT_AGENT_ID,
        getSettings: () => ({ __default: false, generic: true }),
      },
      toolCallId: "t1",
    };

    await expect(
      spawnTool.execute({ name: "x", task: "y", agentId: "custom-agent" }, ctx),
    ).rejects.toThrow(/not allowed/i);
    expect(manager.spawn).not.toHaveBeenCalled();

    await expect(
      spawnTool.execute({ name: "x", task: "y", agentId: "generic" }, ctx),
    ).resolves.toBeDefined();
    expect(manager.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "generic" }),
      "foreground",
      undefined,
    );
  });

  it("@ 提及不向豆豆暴露命名智能体", async () => {
    const agentStore = {
      listAgents: jest.fn().mockResolvedValue([{ id: "custom-agent", name: "Custom" }]),
      findById: jest.fn(async (id: string) => ({ id, name: id, description: "d" })),
    };
    const plugin = new SubAgentPlugin({ spawn: jest.fn() } as any, agentStore as any);
    const { api, captured } = makeApi();
    await plugin.onLoad(api);
    const provider = captured.commandProviders[0];

    await expect(provider.fetchItems({ agentId: ASSISTANT_AGENT_ID })).resolves.toEqual([]);
    await expect(
      provider.parse({ name: "custom-agent" }, { agentId: ASSISTANT_AGENT_ID }),
    ).resolves.toBeUndefined();
  });
});
