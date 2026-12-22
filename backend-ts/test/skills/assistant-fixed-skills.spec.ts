import { SkillOrchestrator } from "../../src/modules/skills/core/skill-orchestrator.service";
import { SkillRegistry } from "../../src/modules/skills/core/skill-registry.service";
import type { SkillDefinition } from "../../src/modules/skills/interfaces/skill-manifest.interface";
import { ASSISTANT_AGENT_ID } from "../../src/modules/personal-assistant/personal-assistant.constants";

function makeSkill(overrides: Partial<SkillDefinition> & { id: string }): SkillDefinition {
  return {
    id: overrides.id,
    basePath: "__plugin__",
    manifest: {
      name: overrides.id,
      description: "desc",
      version: "1.0.0",
    },
    contentHash: "hash",
    content: "content",
    source: "system",
    enabled: true,
    ...overrides,
  } as SkillDefinition;
}

describe("豆豆固定技能边界", () => {
  let registry: SkillRegistry;
  let orchestrator: SkillOrchestrator;

  beforeEach(() => {
    registry = new SkillRegistry();
    const loader = {
      loadInstructions: jest.fn(async (skill: any) => `body:${skill.id}`),
    };
    const toggleStub = {
      getProjectOverrides: () => new Map(),
      getProjectOverride: () => undefined,
      getGlobalOverrides: () => new Map(),
      getGlobalOverride: () => undefined,
    };
    orchestrator = new SkillOrchestrator(
      { getSourceSkills: () => [] } as any,
      registry,
      loader as any,
      {} as any,
      { isPluginEnabled: () => true } as any,
      {
        listToolSkills: () => [],
        resolveToolSkill: () => undefined,
        retiredToolkitMessage: () => undefined,
      } as any,
      toggleStub as any,
    );

    registry.register(
      makeSkill({
        id: "assistant-butler",
        provider: "plugin:assistant_capabilities",
        toolkitId: "assistant_sessions",
      }),
    );
    registry.register(
      makeSkill({
        id: "user-skill",
        source: "global",
        provider: undefined,
      }),
    );
    registry.register(
      makeSkill({
        id: "skill-creator",
        provider: "plugin:skill-bundled",
      }),
    );
  });

  it("豆豆清单只返回固定内置技能，忽略工作区/全局技能", () => {
    const session = {
      agentId: ASSISTANT_AGENT_ID,
      workspacePath: "/tmp/ws",
      getResolvedPlugins: () => [],
    };
    const ids = orchestrator
      .listSkills(true, "/tmp/ws", session)
      .map((s) => s.id);
    expect(ids).toEqual(["assistant-butler"]);
  });

  it("豆豆只能读取固定内置技能，不能加载用户技能或 skill-creator", async () => {
    const session = {
      agentId: ASSISTANT_AGENT_ID,
      workspacePath: "/tmp/ws",
      getResolvedPlugins: () => [],
    };
    await expect(orchestrator.skillLearn("assistant-butler", session)).resolves.toMatchObject({
      content: "body:assistant-butler",
    });
    await expect(orchestrator.skillLearn("user-skill", session)).resolves.toBeNull();
    await expect(orchestrator.skillLearn("skill-creator", session)).resolves.toBeNull();
  });

  it("普通智能体的技能可见性不受豆豆固定策略影响", () => {
    const session = {
      agentId: "normal-agent",
      getResolvedPlugins: () => [],
    };
    const ids = orchestrator.listSkills(true, undefined, session).map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["user-skill", "skill-creator"]));
  });
});
