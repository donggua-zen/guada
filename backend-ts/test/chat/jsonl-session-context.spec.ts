/**
 * JsonlSessionContext 读取层直通测试
 *
 * 覆盖（读取层瘦身：getMessages/getHistory 直通 messageStore.loadContext，无会话层历史缓存）：
 * - getMessages 每次直通 store.loadContext，返回最新折叠视图（写即更新）
 * - provider 变换（KIMI 空 content / reasoning）在副本上执行，不污染 store 缓存对象
 * - getHistory 不含 prelude
 * - appendMessages 只写 store，后续读取直通新视图
 * - getTokenCount 用 provider 锚点 + 启发式增量（全量口径）
 * - addUserMessage 写侧注入块（消息伴随信息）：kb-ref 结构化引用 / sandbox 切换
 *   <system_reminder>（origin=system）/ 远程绑定变更（基准取上一条消息 metadata.sshBindings，
 *   随消息删除消失 → 重答后自动重新注入）；hidden 注入消息（kind=model）不污染基准检测
 */
import { JsonlSessionContext } from '../../src/modules/chat/jsonl-session-context';
import { turnApprovalMemory } from '../../src/common/services/turn-approval-memory';
import { TokenMeterService } from '../../src/modules/chat/token-meter.service';
import type { Message } from '../../src/common/types/conversation.types';
import { ASSISTANT_AGENT_ID } from '../../src/modules/personal-assistant/personal-assistant.constants';
import { PluginAgentRegistry } from '../../src/modules/plugins/registry/plugin-agent.registry';
import { ASSISTANT_SYSTEM_PROMPT } from '../../src/modules/personal-assistant/personal-assistant.prompt';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  buildAssistantFixedRoleConfig,
  buildAssistantFixedSkillsConfig,
} from '../../src/modules/personal-assistant/personal-assistant.fixed-policy';

/// <reference types="jest" />

/**
 * 这些用例验证的是模式叙事/注入逻辑，默认按 macOS/Linux 语义运行；
 * Windows 的 read-only 归一化单独放在文件末尾的 describe 里。
 * 显式固定平台，避免 Windows CI 与 Linux CI 断言分叉。
 */
const ORIGINAL_PLATFORM = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

beforeAll(() => setPlatform('linux'));
afterAll(() => setPlatform(ORIGINAL_PLATFORM));

function makeSession(overrides: any = {}): any {
  return {
    id: 's1',
    sessionType: 'web',
    parentId: null,
    agentId: null,
    model: {
      modelName: 'test-model',
      name: 'Test',
      provider: { id: 'p1', provider: 'test', protocol: 'openai' },
      config: { contextWindow: 8000, features: ['tools'], inputCapabilities: [] },
    },
    settings: { systemPrompt: 'sys' },
    ...overrides,
  };
}

function makeMsg(id: string, role: 'user' | 'assistant' | 'tool' = 'user', extra: any = {}): Message {
  const metadata =
    role === 'assistant'
      ? {
          providerId: 'p1',
          providerProtocol: 'openai',
          modelName: 'test-model',
          ...(extra.metadata ?? {}),
        }
      : (extra.metadata ?? {});
  return {
    id,
    role,
    kind: role === 'assistant' ? 'model' : role === 'tool' ? 'model' : 'user',
    source:
      role === 'assistant'
        ? { kind: 'model', provider: 'test', model: 'test-model' }
        : role === 'tool'
          ? { kind: 'tool', toolCallId: `call_${id}` }
          : { kind: 'user' },
    content: [{ type: 'text', contentId: `${id}_c`, text: 'x' }],
    ...extra,
    metadata,
  };
}

function createContext(overrides: any = {}) {
  const messageStore = {
    loadContext: jest.fn(async () => [] as Message[]),
    appendMessages: jest.fn(async () => ({ added: [] as Message[], revision: 0 })),
    beginTurn: jest.fn(async () => ({ turnId: 't1', revision: 1 })),
    finalizeTurn: jest.fn(async () => 1),
    addUserMessage: jest.fn(async () => ({ messageId: 'u1', userMessage: {}, revision: 1 })),
    deleteTurn: jest.fn(async () => {}),
    appendCompact: jest.fn(async () => {}),
    appendContextStats: jest.fn(async () => 1),
    getLastProcessedSeq: jest.fn(async () => 0),
    getTokenAnchor: jest.fn(async () => null),
    ...(overrides.messageStore || {}),
  };
  // 确定性 token 估算：每消息按 metadata._t 累加（0 缺省）
  const tokenMeter = {
    estimateMessages: jest.fn(async (_sid: string, _model: string, msgs: Message[]) =>
      (msgs as any[]).reduce((s, m) => s + (m.metadata?._t ?? 0), 0),
    ),
    estimatePerMessage: jest.fn(async (_sid: string, _model: string, msgs: Message[]) =>
      (msgs as any[]).map((m) => ({ id: m.id, tokens: m.metadata?._t ?? 0 })),
    ),
    estimateTextTokens: jest.fn(async () => 0),
    ...(overrides.tokenMeter || {}),
  };
  const streamManager = {
    publish: jest.fn(),
    ...(overrides.streamManager || {}),
  };
  // PromptAssembler（v3 起替代 promptCollector）：默认只回内置段 =
  // 会话 systemPrompt，等价于「无插件提示词」，与本文件关注的注入语义无关。
  const promptAssembler = {
    assemble: jest.fn(async (input: any) => {
      const base = String(input?.basePrompt || '').trim();
      return {
        sections: base ? [{ name: 'builtin.agent-system', order: 0, text: base }] : [],
        systemText: base,
      };
    }),
    ...(overrides.promptAssembler || {}),
  };
  const ctx = new JsonlSessionContext(
    makeSession(overrides.session),
    messageStore as any,
    { findModel: jest.fn() } as any,
    { resolvePlugins: jest.fn(async () => []) } as any,
    promptAssembler as any,
    { resolveSessionWorkspaceDir: jest.fn(async () => '') } as any,
    tokenMeter as any,
    streamManager as any,
    {
      // KnowledgeBaseService：默认空明细（按需在用例内覆盖 findByIds）
      findByIds: jest.fn(async () => []),
      ...(overrides.knowledgeBaseService || {}),
    } as any,
    {
      // RemoteBindingStateService：默认"快照 == live、无变更"（不注入 reminder）；
      // 用例按需覆盖 getSnapshotIds / buildChangeReminder 模拟状态机行为
      getSnapshotIds: jest.fn(async (_sid: string, live: string[]) => live),
      buildChangeReminder: jest.fn(async () => null),
      ...(overrides.bindingState || {}),
    } as any,
    // sessionMetaStore（可选）：这些用例不落库会话设置
    overrides.sessionMetaStore,
    // answerSurfaceProbe（可选）：命令策略层"有任一在线事件连接"的探针
    overrides.answerSurfaceProbe,
  );
  return { ctx, messageStore, tokenMeter, streamManager };
}

describe('hasAnswerSurface（命令策略层 fail-closed 判据）', () => {
  it('web 会话 + 有前端事件连接在线 → true（不要求正看着本会话）', () => {
    const { ctx } = createContext({ answerSurfaceProbe: () => true });
    expect(ctx.hasAnswerSurface()).toBe(true);
  });

  it('web 会话 + 前端全部离线且无进程内消费者 → false', () => {
    const { ctx } = createContext({ answerSurfaceProbe: () => false });
    expect(ctx.hasAnswerSurface()).toBe(false);
  });

  it('前端离线但进程内有订阅者（后台续跑）→ true', () => {
    const { ctx } = createContext({
      answerSurfaceProbe: () => false,
      streamManager: {
        getStreamStatus: () => ({
          isRunning: true,
          subscriberCount: 1,
          bufferedEventCount: 0,
        }),
      },
    });
    expect(ctx.hasAnswerSurface()).toBe(true);
  });

  it('bot / 子代理会话一律 false（即便前端在线）', () => {
    const bot = createContext({
      session: { sessionType: 'bot' },
      answerSurfaceProbe: () => true,
    });
    expect(bot.ctx.hasAnswerSurface()).toBe(false);

    const sub = createContext({
      session: { sessionType: 'sub_agent' },
      answerSurfaceProbe: () => true,
    });
    expect(sub.ctx.hasAnswerSurface()).toBe(false);
  });

  it('缺探针（旧构造路径）时退回进程内订阅者判定，不抛错', () => {
    const { ctx } = createContext({});
    expect(ctx.hasAnswerSurface()).toBe(false);
  });
});

describe('sub_agent 有效设置合并', () => {
  it('插件注册智能体 + 通用子代理：session 的 prompt/plugins/skills 优先', async () => {
    const { ctx } = createContext({
      session: {
        sessionType: 'sub_agent',
        agentId: 'plugin-agent',
        settings: {
          systemPrompt: 'SUB AGENT PROMPT',
          plugins: { demo: { toolkits_deny: ['kit'] } },
          skills: { 'sub-skill': true },
        },
        agent: {
          pluginId: 'demo-plugin',
          settings: {
            systemPrompt: 'PARENT AGENT PROMPT',
            plugins: { demo: { toolkits_allow: ['kit'] } },
            skills: { 'parent-skill': true },
          },
        },
      },
    });
    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe('SUB AGENT PROMPT');
    expect(ctx.getSettings('plugins')).toEqual({
      demo: { toolkits_deny: ['kit'] },
    });
    expect(ctx.getSettings('skills')).toEqual({ 'sub-skill': true });
  });

  it('显式 agent 子代理没有 session 覆盖时回落 agent 配置', async () => {
    const { ctx } = createContext({
      session: {
        sessionType: 'sub_agent',
        agentId: 'plugin-agent',
        settings: {},
        agent: {
          pluginId: 'demo-plugin',
          settings: {
            systemPrompt: 'PARENT AGENT PROMPT',
            plugins: { demo: { toolkits_allow: ['kit'] } },
            skills: { 'parent-skill': true },
          },
        },
      },
    });
    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe('PARENT AGENT PROMPT');
    expect(ctx.getSettings('plugins')).toEqual({
      demo: { toolkits_allow: ['kit'] },
    });
    expect(ctx.getSettings('skills')).toEqual({ 'parent-skill': true });
  });
});

describe('系统插件智能体（默认助手）会话设置', () => {
  afterEach(() => {
    PluginAgentRegistry.clear();
  });

  it('只锁提示词，plugins/skills/agents 仍按 session > agent 合并', async () => {
    PluginAgentRegistry.clear();
    PluginAgentRegistry.commit(
      'default-assistant',
      'assistant-agent',
      { id: 'assistant-agent', name: '默认助手', systemPrompt: 'PLUGIN PROMPT' },
      { system: true },
    );
    const { ctx } = createContext({
      session: {
        sessionType: 'web',
        agentId: 'assistant-agent',
        settings: {
          systemPrompt: 'SESSION HACKED PROMPT',
          plugins: { web: { toolkits_filter: 'deny_all' } },
          skills: { __default: false, s1: true },
          agents: { __default: false, generic: true },
          memory: { summaryMode: 'session' },
        },
        agent: {
          pluginId: 'default-assistant',
          pluginPromptLocked: true,
          pluginCapabilitiesLocked: false,
          settings: {
            systemPrompt: 'PLUGIN PROMPT',
            plugins: { web: { toolkits_filter: 'allow', toolkits_allow: ['web'] } },
            skills: { __default: true },
            agents: { __default: false },
            memory: { summaryMode: 'agent' },
          },
        },
      },
    });
    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe('PLUGIN PROMPT');
    expect(ctx.getSettings('plugins')).toEqual({
      web: { toolkits_filter: 'deny_all' },
    });
    expect(ctx.getSettings('skills')).toEqual({ __default: false, s1: true });
    expect(ctx.getSettings('agents')).toEqual({
      __default: false,
      generic: true,
    });
  });

  it('普通插件智能体仍锁定提示词与能力字段', async () => {
    const { ctx } = createContext({
      session: {
        sessionType: 'web',
        agentId: 'plugin-agent',
        settings: {
          systemPrompt: 'SESSION HACKED',
          plugins: { web: { toolkits_filter: 'deny_all' } },
        },
        agent: {
          pluginId: 'demo-plugin',
          settings: {
            systemPrompt: 'PLUGIN PROMPT',
            plugins: { demo: { toolkits_filter: 'allow' } },
          },
        },
      },
    });
    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe('PLUGIN PROMPT');
    expect(ctx.getSettings('plugins')).toEqual({
      demo: { toolkits_filter: 'allow' },
    });
  });
});

describe('JsonlSessionContext 读取层直通', () => {
  it('beginTurn 清空该会话的"本轮内自动放行"状态（新回合恢复逐次询问）', async () => {
    const { ctx } = createContext();
    turnApprovalMemory.allowForTurn('s1');
    expect(turnApprovalMemory.isAllowed('s1')).toBe(true);

    await ctx.beginTurn();

    expect(turnApprovalMemory.isAllowed('s1')).toBe(false);
    turnApprovalMemory.clear();
  });

  it('publishStream 组装 logSeq 落库游标并透传 streamManager.publish（唯一发布面）', async () => {
    const { ctx, streamManager } = createContext({
      messageStore: { getLastProcessedSeq: jest.fn(async () => 42) },
    });
    await ctx.initialize();

    await ctx.publishStream({
      type: 'text_delta',
      index: 0,
      text: 'hi',
      messageId: 'm1',
    } as any);

    expect(streamManager.publish).toHaveBeenCalledTimes(1);
    const [sessionId, event] = streamManager.publish.mock.calls[0];
    expect(sessionId).toBe('s1');
    // logSeq 由发布点组装（"先入库后发事件"契约），引擎/深层模块无需感知游标
    expect(event).toMatchObject({ type: 'text_delta', messageId: 'm1', logSeq: 42 });
  });

  it('appendContextStats：写 context/stats 锚点（可选字段缺省时不落空字段）', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    await ctx.appendContextStats('t1', {
      usedTokens: 512,
      effectiveContextWindow: 2000,
      messageCount: 6,
      breakdown: { systemPrompt: 100, history: 400, tools: 12 },
    });
    expect(messageStore.appendContextStats).toHaveBeenLastCalledWith('s1', {
      turnId: 't1',
      usedTokens: 512,
      effectiveContextWindow: 2000,
      messageCount: 6,
      breakdown: { systemPrompt: 100, history: 400, tools: 12 },
    });

    await ctx.appendContextStats('t2', {
      usedTokens: 10,
      effectiveContextWindow: 1000,
    });
    expect(messageStore.appendContextStats).toHaveBeenLastCalledWith('s1', {
      turnId: 't2',
      usedTokens: 10,
      effectiveContextWindow: 1000,
    });

    await ctx.appendContextStats('t3', {
      usedTokens: 20,
      effectiveContextWindow: 1000,
      request: {
        mediaBytes: 4096,
        mediaBudgetBytes: 24 * 1024 * 1024,
        retainedImages: 2,
        omittedImages: 1,
      },
    });
    expect(messageStore.appendContextStats).toHaveBeenLastCalledWith('s1', {
      turnId: 't3',
      usedTokens: 20,
      effectiveContextWindow: 1000,
      request: {
        mediaBytes: 4096,
        mediaBudgetBytes: 24 * 1024 * 1024,
        retainedImages: 2,
        omittedImages: 1,
      },
    });
  });

  it('快照缓存：revision 未变时复用视图（loadContext 只调一次）；写入后重建', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    let seq = 0;
    (messageStore.getLastProcessedSeq as jest.Mock).mockImplementation(async () => seq);

    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user'),
      makeMsg('a1', 'assistant'),
    ]);
    const first = await ctx.getHistory();
    // surface：纯历史（system 走 getSystemText，envelope 与历史分离）
    expect(first.map((m) => m.id)).toEqual(['u1', 'a1']);
    // envelope：system 文本独立可取
    expect(ctx.getSystemText()).toContain('sys');

    // 同一 revision：第二次读取命中快照，不重复 loadContext
    const second = await ctx.getHistory();
    expect(second.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(messageStore.loadContext).toHaveBeenCalledTimes(1);

    // revision 变化（外部写入，如 appendCompact）→ 快照失效重建，读到新视图
    seq = 5;
    messageStore.loadContext.mockResolvedValue([
      makeMsg('summary', 'user'),
      makeMsg('a2', 'assistant'),
    ]);
    const third = await ctx.getHistory();
    expect(third.map((m) => m.id)).toEqual(['summary', 'a2']);
    expect(messageStore.loadContext).toHaveBeenCalledTimes(2);
  });

  it('provider 变换（assistant 空 content）在副本上执行，不污染 store 缓存对象', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    const storeMsg: any = {
      id: 'a1',
      role: 'assistant',
      kind: 'model',
      source: { kind: 'model', provider: 'test', model: 'test-model' },
      metadata: {},
      content: [], // assistant 空 content：由 adapter 在 wire 边界跳过
    };
    messageStore.loadContext.mockResolvedValueOnce([storeMsg]);
    const got = await ctx.getHistory();
    const assistant = got.find((m) => m.id === 'a1')!;
    expect(assistant.content).toEqual([]);
    // store 缓存对象未被污染
    expect(storeMsg.content.length).toBe(0);
  });

  it('getHistory 不含 prelude，与主请求历史一致', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user'),
      makeMsg('a1', 'assistant'),
    ]);
    const h = await ctx.getHistory();
    expect(h.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('appendMessages 增量更新快照：store 返回折叠节点，getHistory 即时反映', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    messageStore.loadContext.mockResolvedValueOnce([]);
    expect(await ctx.getHistory()).toHaveLength(0);

    // store 返回 fold 后的权威节点 + 写入后版本号（S1' 契约）；版本号随写入推进
    let seq = 0;
    (messageStore.getLastProcessedSeq as jest.Mock).mockImplementation(async () => seq);
    const added = [makeMsg('a1', 'assistant')];
    (messageStore.appendMessages as jest.Mock).mockImplementationOnce(async () => {
      seq = 1;
      return { added, revision: seq };
    });
    await ctx.appendMessages(added);
    expect(messageStore.appendMessages).toHaveBeenCalledTimes(1);
    // 增量生效：不重读 store，直接反映新消息
    expect((await ctx.getHistory()).map((m) => m.id)).toEqual(['a1']);
    expect(messageStore.loadContext).toHaveBeenCalledTimes(1);
  });

  it('追加带复位标记的 assistant → 快照作废，旧消息签名立即降级', async () => {
    const { ctx, messageStore } = createContext({
      session: {
        model: {
          ...makeSession().model,
          provider: { id: 'p1', provider: 'test', protocol: 'anthropic' },
          thinkingEfforts: ['low', 'high'],
          config: {
            contextWindow: 8000,
            features: ['tools'],
            inputCapabilities: [],
          },
        },
        settings: { systemPrompt: 'sys', thinkingEffort: 'medium' },
      },
    });
    await ctx.initialize();

    const oldAssistant = makeMsg('a1', 'assistant', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-old' },
      content: [
        { type: 'reasoning', contentId: 'r1', summary: 'old think' },
        { type: 'text', contentId: 't1', text: 'old answer' },
      ],
    });
    let seq = 0;
    (messageStore.getLastProcessedSeq as jest.Mock).mockImplementation(
      async () => seq,
    );
    messageStore.loadContext.mockResolvedValueOnce([oldAssistant]);
    const first = await ctx.getHistory();
    expect(first[0].metadata.signature).toBe('sig-old');

    const marker = makeMsg('a2', 'assistant', {
      metadata: {
        providerProtocol: 'anthropic',
        reasoningReplayReset: {
          protocol: 'anthropic',
          reason: 'invalid_signature',
        },
      },
      content: [{ type: 'text', contentId: 't2', text: 'new answer' }],
    });
    (messageStore.appendMessages as jest.Mock).mockImplementationOnce(
      async () => {
        seq = 1;
        return { added: [marker], revision: seq };
      },
    );
    // 快照作废后会重新 loadContext；store 此时返回旧消息 + 新标记
    messageStore.loadContext.mockResolvedValueOnce([oldAssistant, marker]);
    await ctx.appendMessages([marker]);
    const second = await ctx.getHistory();

    // 旧快照必须作废并全量重建，旧消息的签名才会立即降级
    expect(messageStore.loadContext).toHaveBeenCalledTimes(2);
    const old = second.find((m) => m.id === 'a1')!;
    expect(old.metadata.signature).toBeUndefined();
    expect(old.content.some((b) => b.type === 'reasoning')).toBe(true);
  });

  it('transformKey 变化（思考模式切换）→ 快照强制重建', async () => {
    const { ctx, messageStore } = createContext(); // 默认 features=['tools'] → 非思考
    await ctx.initialize();

    messageStore.loadContext.mockResolvedValue([makeMsg('a1', 'assistant')]);
    await ctx.getHistory();
    expect(messageStore.loadContext).toHaveBeenCalledTimes(1);

    // 切到思考模式：transformKey（nothink→think）变化，revision 未变也强制重建
    (ctx as any).thinkingEffortValue = 'medium';
    messageStore.loadContext.mockResolvedValue([makeMsg('a2', 'assistant')]);
    await ctx.getHistory();
    expect(messageStore.loadContext).toHaveBeenCalledTimes(2);
  });

  it('transformKey 变化（providerId 切换）→ 快照强制重建', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();

    messageStore.loadContext.mockResolvedValue([makeMsg('a1', 'assistant')]);
    await ctx.getHistory();
    expect(messageStore.loadContext).toHaveBeenCalledTimes(1);

    // 同名同协议换供应商：身份变化也必须重建，不能复用旧判定
    (ctx as any).modelConfig.provider.id = 'p2';
    messageStore.loadContext.mockResolvedValue([makeMsg('a2', 'assistant')]);
    await ctx.getHistory();
    expect(messageStore.loadContext).toHaveBeenCalledTimes(2);
  });

  it('写侧原样保存 reasoning；非思考模式读取时剥离（不污染存储）', async () => {
    const { ctx, messageStore } = createContext(); // 默认 features=['tools'] → 非思考
    await ctx.initialize();

    const assistant = makeMsg('a1', 'assistant', {
      content: [
        { type: 'reasoning', contentId: 'r1', summary: '思考过程' },
        { type: 'text', contentId: 't1', text: '回答' },
      ],
    });
    // appendMessages 原样写入：store 收到含 reasoning 的完整消息
    await ctx.appendMessages([assistant]);
    const written = (messageStore.appendMessages.mock.calls[0] as any)[1] as any[];
    expect(written[0].content.some((b: any) => b.type === 'reasoning')).toBe(true);

    // 读取侧（非思考模式）剥离 reasoning
    messageStore.loadContext.mockResolvedValue([assistant]);
    const h = await ctx.getHistory();
    const got = h.find((m) => m.id === 'a1')!;
    expect(got.content.some((b) => b.type === 'reasoning')).toBe(false);
    expect(got.content.map((b) => b.type)).toEqual(['text']);
    // 存储对象未被污染（切换思考模式后数据仍完整）
    expect(assistant.content.some((b) => b.type === 'reasoning')).toBe(true);
  });

  it('思考模式读取时保留同模型 reasoning（不补占位）；切换模式不丢数据', async () => {
    const { ctx, messageStore } = createContext({
      session: {
        model: {
          ...makeSession().model,
          // 能力 = 档位菜单（非空即能思考），不再用 features 标记
          thinkingEfforts: ['none', 'low', 'medium', 'high'],
          config: { contextWindow: 8000, features: ['tools'], inputCapabilities: [] },
        },
        settings: { systemPrompt: 'sys', thinkingEffort: 'medium' },
      },
    });
    await ctx.initialize();

    const withReasoning = makeMsg('a1', 'assistant', {
      content: [
        { type: 'reasoning', contentId: 'r1', summary: '思考过程' },
        { type: 'text', contentId: 't1', text: '回答' },
      ],
    });
    const noReasoning = makeMsg('a2', 'assistant', {
      content: [{ type: 'text', contentId: 't2', text: '无思考' }],
    });
    messageStore.loadContext.mockResolvedValue([withReasoning, noReasoning]);
    const h = await ctx.getHistory();
    const a1 = h.find((m) => m.id === 'a1')!;
    const a2 = h.find((m) => m.id === 'a2')!;
    // 同模型：保留真实 reasoning；无 reasoning 的消息不再补占位块
    // （空字段回填已下放到 chat adapter）
    expect(a1.content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(a2.content.some((b) => b.type === 'reasoning')).toBe(false);
    // 存储对象未被污染（a2 原 content 仍只有 text）
    expect(noReasoning.content.some((b) => b.type === 'reasoning')).toBe(false);
  });

  it('无锚点时 measurement 返回完整 surface 估算（system + tools + 消息）', async () => {
    const { ctx, messageStore } = createContext({
      tokenMeter: {
        estimateTextTokens: jest.fn(async (_model: string, text: string) => text.length),
      },
    });
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
      makeMsg('u2', 'user', { metadata: { _t: 100 } }),
    ]);
    await ctx.getHistory(); // 触发 systemText 构建（'sys' = 3 tokens）
    await ctx.getTokenMeasurement();
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('estimated-no-anchor');
    expect(m.baseline).toEqual({ kind: 'estimated', tokens: 203 });
    expect(m.surfaceTokens).toBe(203);
    expect(m.envelopeTokens).toEqual({ systemPrompt: 3, tools: 0 });
    expect(m.surfaceDeltaTokens).toBe(0);
    expect(m.totalTokens).toBe(203);
    expect(m.nodes.map((n) => n.tokens)).toEqual([100, 100]);
    expect(await ctx.getTokenCount()).toBe(203);
  });
});

describe('JsonlSessionContext 统一 TokenMeasurement', () => {
  function anchorContext(initial: { anchor?: any; withSystem?: boolean } = {}) {
    let revision = 0;
    let anchor: any = initial.anchor ?? null;
    const extraMeter = initial.withSystem
      ? { estimateTextTokens: jest.fn(async (_model: string, text: string) => text.length) }
      : {};
    const created = createContext({
      messageStore: {
        getTokenAnchor: jest.fn(async () => anchor),
        getLastProcessedSeq: jest.fn(async () => revision),
      },
      tokenMeter: extraMeter,
    });
    return {
      ...created,
      setAnchor(next: any) {
        anchor = next;
        revision += 1;
      },
      bump() {
        revision += 1;
      },
    };
  }

  it('header 匹配且 usage >= 完整启发式锚点：baseline=usage，delta 随 surface 有符号变化', async () => {
    const { ctx, messageStore, setAnchor, bump } = anchorContext();
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
      makeMsg('a1', 'assistant', { metadata: { _t: 200 } }),
      makeMsg('u2', 'user', { metadata: { _t: 100 } }),
    ]);
    const initial = await ctx.getTokenMeasurement();
    expect(initial.headerHash).toBeTruthy();
    // 锚点：响应后完整 surface=300；provider 输入+输出=1050（usage >= 启发式锚点）
    setAnchor({
      messageId: 'a1',
      headerHash: initial.headerHash,
      surfaceTokens: 300,
      usage: { promptTokens: 1000, completionTokens: 50, totalTokens: 1050 },
    });
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('usage');
    expect(m.baseline).toEqual({
      kind: 'usage',
      tokens: 1050,
      usage: { promptTokens: 1000, completionTokens: 50, totalTokens: 1050 },
    });
    // 当前 surface=400，锚点 surface=300 → delta=+100
    expect(m.surfaceDeltaTokens).toBe(100);
    expect(m.totalTokens).toBe(1150);

    // 删去一条 100 token 消息（surface 变 300）→ delta=0，total=1050
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
      makeMsg('a1', 'assistant', { metadata: { _t: 200 } }),
    ]);
    bump();
    const shrunk = await ctx.getTokenMeasurement();
    expect(shrunk.surfaceTokens).toBe(300);
    expect(shrunk.surfaceDeltaTokens).toBe(0);
    expect(shrunk.totalTokens).toBe(1050);
  });

  it('header 匹配但 usage 小于完整启发式锚点：退回 estimated 锚点 + delta（保守）', async () => {
    const { ctx, messageStore, setAnchor } = anchorContext();
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
    ]);
    const initial = await ctx.getTokenMeasurement();
    setAnchor({
      messageId: 'a1',
      headerHash: initial.headerHash,
      surfaceTokens: 2000,
      usage: { promptTokens: 500, completionTokens: 50, totalTokens: 550 },
    });
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('anchor-usage-below-heuristic');
    expect(m.baseline).toEqual({ kind: 'estimated', tokens: 2000 });
    expect(m.surfaceDeltaTokens).toBe(100 - 2000);
    // estimatedAnchor + delta = 当前完整 surface（不拿较小 provider 值扣穿）
    expect(m.totalTokens).toBe(100);
  });

  it('header 不一致（模型/参数/提示词等变化）：estimated 当前表面，delta=0', async () => {
    const { ctx, messageStore, setAnchor } = anchorContext();
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
    ]);
    await ctx.getTokenMeasurement();
    setAnchor({
      messageId: 'a1',
      headerHash: 'old-header',
      surfaceTokens: 500,
      usage: { promptTokens: 1000, completionTokens: 50, totalTokens: 1050 },
    });
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('estimated-header-mismatch');
    expect(m.baseline).toEqual({ kind: 'estimated', tokens: 100 });
    expect(m.surfaceDeltaTokens).toBe(0);
    expect(m.totalTokens).toBe(100);
  });

  it('全零 usage/无 tokenAnchor：无锚点 → estimated（不再用旧 usage 扫视图）', async () => {
    const { ctx, messageStore } = createContext();
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
      makeMsg('a1', 'assistant', {
        metadata: { _t: 200, usage: { promptTokens: 0 }, modelName: 'test-model' },
      }),
      makeMsg('u2', 'user', { metadata: { _t: 100 } }),
    ]);
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('estimated-no-anchor');
    expect(m.baseline.kind).toBe('estimated');
    expect(m.totalTokens).toBe(400);
  });

  it('e62cc9ca 比例回归：header 匹配时以 provider usage 为基准，本地 surface 不放大 total', async () => {
    const { ctx, messageStore, setAnchor } = anchorContext();
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u-big', 'user', { metadata: { _t: 800_000 } }),
    ]);
    const initial = await ctx.getTokenMeasurement();
    setAnchor({
      messageId: 'a1',
      headerHash: initial.headerHash,
      surfaceTokens: 800_000,
      usage: {
        promptTokens: 887_912,
        completionTokens: 0,
        totalTokens: 887_912,
      },
    });
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('usage');
    expect(m.baseline).toEqual({
      kind: 'usage',
      tokens: 887_912,
      usage: { promptTokens: 887_912, completionTokens: 0, totalTokens: 887_912 },
    });
    expect(m.surfaceTokens).toBe(800_000);
    expect(m.surfaceDeltaTokens).toBe(0);
    expect(m.totalTokens).toBe(887_912);
  });

  it('appendMessages 为带 usage 的 assistant 附加 tokenAnchor，并即时接管锚点', async () => {
    let revision = 0;
    let anchor: any = null;
    const { ctx, messageStore } = createContext({
      messageStore: {
        getTokenAnchor: jest.fn(async () => anchor),
        getLastProcessedSeq: jest.fn(async () => revision),
      },
    });
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
    ]);
    const before = await ctx.getTokenMeasurement();
    const assistant = makeMsg('a1', 'assistant', {
      metadata: {
        _t: 50,
        usage: { promptTokens: 500, completionTokens: 20, totalTokens: 520 },
      },
    });
    messageStore.appendMessages.mockImplementation(async (_sid: string, msgs: Message[]) => {
      const added = msgs as any[];
      if (added[0]?.metadata?.tokenAnchor) {
        anchor = {
          messageId: added[0].id,
          headerHash: added[0].metadata.tokenAnchor.headerHash,
          surfaceTokens: added[0].metadata.tokenAnchor.surfaceTokens,
          usage: added[0].metadata.usage,
        };
      }
      return { added, revision: ++revision };
    });
    await ctx.appendMessages([assistant]);
    const passed = (messageStore.appendMessages as jest.Mock).mock.calls[0][1][0];
    expect(passed.metadata.tokenAnchor).toMatchObject({
      version: 1,
      headerHash: before.headerHash,
      // 既有 view 100 + assistant 自身 50 = 150
      surfaceTokens: 150,
    });
    const m = await ctx.getTokenMeasurement();
    expect(m.reason).toBe('usage');
    expect(m.baseline.kind).toBe('usage');
    expect(m.baseline.tokens).toBe(520);
    expect(m.surfaceDeltaTokens).toBe(0);
    expect(m.totalTokens).toBe(520);
  });

  it('appendCompact：展示用压缩后统计基于统一 measurement，不再写 heuristicTokens', async () => {
    const { ctx, messageStore } = createContext();
    messageStore.appendCompact.mockResolvedValue({
      summaryMessageId: 'c1',
      endSeq: 1,
      summaryNode: null,
    });
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { _t: 100 } }),
      makeMsg('a1', 'assistant', { metadata: { _t: 200 } }),
      makeMsg('u2', 'user', { metadata: { _t: 100 } }),
    ]);
    await ctx.initialize();
    await ctx.getHistory(); // 快照 400
    await ctx.appendCompact({
      shadowedEndId: 'm1',
      shadowedCount: 1,
      summary: '检查点',
      summaryMessageId: 'c1',
      mode: 'memory_sync',
    } as any);
    const passed = (messageStore.appendCompact as jest.Mock).mock.calls[0][1];
    // 遮蔽 1 条（100）→ before 400 − 100 + summary(0) = 300
    expect(passed.usedTokens).toBe(300);
    expect(passed.beforeTokens).toBe(400);
    expect(passed.heuristicTokens).toBeUndefined();
    expect(passed.messageCount).toBe(3);
    expect(passed.breakdown.history).toBe(300);
    expect(passed).toMatchObject({ effectiveContextWindow: 6000 });
  });

  it('recordPostPruneStats：只写展示统计（beforeTokens/usedTokens），不带 heuristicTokens 锚点', async () => {
    const { ctx, messageStore } = createContext();
    messageStore.appendContextStats = jest.fn(async () => 5);
    await ctx.initialize();
    await ctx.recordPostPruneStats({ beforeTokens: 999 });
    const [sid, data] = (messageStore.appendContextStats as jest.Mock).mock.calls[0];
    expect(sid).toBe('s1');
    expect(data.turnId).toBe('maintenance');
    expect(typeof data.usedTokens).toBe('number');
    expect(data.beforeTokens).toBe(999);
    expect(data.heuristicTokens).toBeUndefined();
    expect(data.effectiveContextWindow).toBe(6000);
  });

  it('reasoning 回放按 provider usage 估算：不把 encrypted_content 密文计入 perMessageTokens', async () => {
    const session = makeSession();
    // 模型可思考且消息身份一致 → reasoning 策略保留 metadata.reasoningItems
    // （快照视图即请求组装器实际发出的内容）
    session.model.thinkingEfforts = ['low'];
    // 夹具按方法名合并替身：这里用真实估算器逐个方法覆盖（分词按字符数，隔离 tiktoken）
    const realMeter = new TokenMeterService({
      countTextTokens: async (_model: string, text: string) => text.length,
    } as any);
    const { ctx, messageStore } = createContext({
      session,
      tokenMeter: {
        estimatePerMessage: realMeter.estimatePerMessage.bind(realMeter),
        estimateMessages: realMeter.estimateMessages.bind(realMeter),
        estimateTextTokens: realMeter.estimateTextTokens.bind(realMeter),
      },
    });
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user'),
      makeMsg('a1', 'assistant', {
        metadata: {
          usage: { promptTokens: 0, completionTokens: 43, totalTokens: 43, reasoningTokens: 30 },
          reasoningItems: [
            { item: { type: 'reasoning', encrypted_content: 'E'.repeat(1000) } },
          ],
        },
      }),
    ]);
    await ctx.getHistory(); // 建快照

    const per = await ctx.getPerMessageTokens();
    // 消息文本各 1 字符；assistant 额外计 reasoningTokens=30，密文 1000 字符不计
    expect(per[0]).toBe(1);
    expect(per[1]).toBe(1 + 30);
    // promptTokens=0 不构成 usage 锚点 → 纯启发式：文本 + reasoningTokens，远小于密文 1000
    expect(await ctx.getTokenCount()).toBeLessThan(1000);
  });
});

describe('JsonlSessionContext 压缩配置档位', () => {
  // 注意：压缩配置只取角色 settings.memory（buildEffectiveSettings 不合并会话级 memory）
  function sessionWithMemory(memory: any) {
    return { session: { agent: { settings: { memory } } } };
  }

  it('compressionTier 合法 → 折算为档位预设（enabled/trigger/retain/summaryMode）', async () => {
    const { ctx } = createContext(sessionWithMemory({ compressionTier: 'aggressive' }));
    await ctx.initialize();
    expect(ctx.getCompressionConfig()).toEqual({
      enabled: true,
      compressionTriggerRatio: 0.85,
      compressionRetainRatio: 0.16,
      summaryMode: 'fast',
    });
  });

  it('旧 summaryMode=disabled → OFF 档（enabled=false）；无配置 → 默认档（统一策略）', async () => {
    const legacy = createContext(sessionWithMemory({ summaryMode: 'disabled' }));
    await legacy.ctx.initialize();
    expect(legacy.ctx.getCompressionConfig()).toMatchObject({
      enabled: false,
      summaryMode: 'disabled',
    });

    const fallback = createContext();
    await fallback.ctx.initialize();
    expect(fallback.ctx.getCompressionConfig()).toMatchObject({
      enabled: true,
      compressionTriggerRatio: 0.85,
      compressionRetainRatio: 0.16,
      summaryMode: 'fast',
    });
  });
});

describe('JsonlSessionContext 写侧注入块（消息伴随信息）', () => {
  /** store mock 默认返回空 userMessage（无 content），快照增量管线需要合法消息体 */
  function makeStoreReturnValidUserMessage(messageStore: any) {
    messageStore.addUserMessage.mockImplementation(async () => ({
      messageId: 'u_new',
      userMessage: makeMsg('u_new', 'user'),
      revision: 1,
    }));
  }

  it('只有新聊天的首条真实消息提供标题素材，历史会话、重答和已有标题不触发', async () => {
    const pending = { data: { titleRevision: 0 } };
    for (const { session, previous, replaceTurnId, expected } of [
      { session: pending, previous: false, replaceTurnId: undefined, expected: 'x' },
      { session: pending, previous: true, replaceTurnId: undefined, expected: undefined },
      { session: pending, previous: false, replaceTurnId: 'turn1', expected: undefined },
      { session: { data: { titleRevision: 1 } }, previous: false, replaceTurnId: undefined, expected: undefined },
      { session: {}, previous: false, replaceTurnId: undefined, expected: undefined },
      { session: { ...pending, sessionType: 'side_chat' }, previous: false, replaceTurnId: undefined, expected: undefined },
    ]) {
      const { ctx, messageStore } = createContext({ session });
      makeStoreReturnValidUserMessage(messageStore);
      if (previous) messageStore.loadContext.mockResolvedValue([makeMsg('u_old')]);
      await ctx.initialize();
      const saved = await ctx.addUserMessage('x', [], { replaceTurnId });
      expect(saved.autoTitleInput).toBe(expected);
    }
  });

  function storeOptions(messageStore: any): any {
    return (messageStore.addUserMessage as jest.Mock).mock.calls[0][3];
  }

  /**
   * 模拟 RemoteBindingStateService 的契约（文案/差异渲染由该服务自身的 spec 覆盖）：
   * 快照固定为 snapshotIds；before 与 after 不同才产出 reminder 块。
   */
  function fakeBindingState(snapshotIds: string[] = []) {
    return {
      getSnapshotIds: jest.fn(async (_sid: string, _live: string[]) => snapshotIds),
      buildChangeReminder: jest.fn(
        async (_sid: string, before: string[], after: string[]) => {
          const key = (ids: string[]) => [...ids].sort().join(',');
          if (key(before) === key(after)) return null;
          return {
            type: 'text',
            text: `<system_reminder>\n# Remote Workspace Bindings Changed\n- ${after.join(', ')}\n</system_reminder>`,
            origin: 'system',
          };
        },
      ),
    };
  }

  /** 会话带远程绑定（attachments['ssh-connection'] 即 live 绑定） */
  function sessionWithBindings(ids: string[]) {
    return {
      session: {
        settings: {
          systemPrompt: 'sys',
          attachments: { 'ssh-connection': ids },
        },
      },
    };
  }

  it('普通消息：无注入块，metadata 落 sandboxMode 基准', async () => {
    const { ctx, messageStore } = createContext();
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    await ctx.addUserMessage('hi');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toBeUndefined();
    expect(opts.metadata.sandboxMode).toBe('workspace-write');
  });

  it('knowledgeBaseIds → 结构化 kb-ref 注入块（明细展开，缺失 id 静默跳过）', async () => {
    const { ctx, messageStore } = createContext({
      knowledgeBaseService: {
        findByIds: jest.fn(async (ids: string[]) =>
          ids
            .filter((id) => id !== 'missing')
            .map((id) => ({ id, name: `KB-${id}`, description: 'desc' })),
        ),
      },
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    await ctx.addUserMessage('查资料', [], {
      knowledgeBaseIds: ['kb1', 'missing', 'kb2'],
    });

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toHaveLength(1);
    expect(opts.injectedBlocks[0]).toMatchObject({
      type: 'kb-ref',
      kbRefs: [
        { id: 'kb1', name: 'KB-kb1', description: 'desc' },
        { id: 'kb2', name: 'KB-kb2', description: 'desc' },
      ],
    });
  });

  it('sandbox 模式切换 → <system_reminder> 文本注入块（origin=system）+ 基准刷新', async () => {
    const { ctx, messageStore } = createContext();
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 视图最后一条真实 user 消息为 read-only，当前 sandboxMode=workspace-write（默认）→ 退出叙事
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sandboxMode: 'read-only' } }),
    ]);
    await ctx.addUserMessage('继续');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toHaveLength(1);
    const block = opts.injectedBlocks[0];
    expect(block.type).toBe('text');
    expect(block.origin).toBe('system');
    expect(block.text).toContain('<system_reminder>');
    expect(block.text).toContain('read-only');
    // 基准刷新：本条消息落库为当前模式，下次检测以它为 prevMode
    expect(opts.metadata.sandboxMode).toBe('workspace-write');
  });

  it('hidden 注入消息（kind=model）不污染 prevMode 检测', async () => {
    const { ctx, messageStore } = createContext();
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 真实 user 为 read-only，其后是图片注入等 hidden user 消息（kind=model、无 sandboxMode）
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sandboxMode: 'read-only' } }),
      makeMsg('inject1', 'user', { kind: 'model', metadata: {} }),
    ]);
    // 当前模式同为 read-only：若无 kind!=='model' 过滤，hidden 消息的空 sandboxMode
    // 会把 prevMode 回退为 workspace-write → 误触发"退出 read-only"叙事
    (ctx as any).sandboxMode = 'read-only';
    await ctx.addUserMessage('继续');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toBeUndefined();
    expect(opts.metadata.sandboxMode).toBe('read-only');
  });

  it('远程绑定变更 → <system_reminder> 注入块，metadata 落 sshBindings 基准', async () => {
    const bindingState = fakeBindingState([]); // 系统提示词快照为空
    const { ctx, messageStore } = createContext({
      bindingState,
      ...sessionWithBindings(['c1']),
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 上一条消息未记录绑定（旧会话/升级后首轮）→ 基准回退快照 []，与 live [c1] 不同 → 注入
    messageStore.loadContext.mockResolvedValue([makeMsg('u1', 'user')]);
    await ctx.addUserMessage('连上 nas');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toHaveLength(1);
    expect(opts.injectedBlocks[0].origin).toBe('system');
    expect(opts.injectedBlocks[0].text).toContain('Remote Workspace Bindings Changed');
    // 基准随消息落库：下一条消息据此比对
    expect(opts.metadata.sshBindings).toEqual(['c1']);
  });

  it('绑定未变化（上一条消息已记录同一组 id）→ 不注入', async () => {
    const bindingState = fakeBindingState([]);
    const { ctx, messageStore } = createContext({
      bindingState,
      ...sessionWithBindings(['c1']),
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sshBindings: ['c1'] } }),
    ]);
    await ctx.addUserMessage('继续');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toBeUndefined();
    expect(opts.metadata.sshBindings).toEqual(['c1']);
  });

  it('重答等价：携带基准的消息被删除 → 基准回退到更早消息并重新注入', async () => {
    const bindingState = fakeBindingState([]);
    const { ctx, messageStore } = createContext({
      bindingState,
      ...sessionWithBindings(['c1', 'c2']),
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 记录 [c1,c2] 的那条消息所属回合已被 turn/delete 抹掉，只剩记录 [c1] 的更早消息
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sshBindings: ['c1'] } }),
    ]);
    await ctx.addUserMessage('重答');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toHaveLength(1);
    expect(opts.injectedBlocks[0].text).toContain('Remote Workspace Bindings Changed');
    expect(opts.metadata.sshBindings).toEqual(['c1', 'c2']);
  });

  it('hidden 注入消息（kind=model）不污染绑定基准检测', async () => {
    const bindingState = fakeBindingState([]);
    const { ctx, messageStore } = createContext({
      bindingState,
      ...sessionWithBindings(['c1']),
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 真实 user 已记录 [c1]（无变化），其后是图片注入等 hidden 消息（无 sshBindings）
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sshBindings: ['c1'] } }),
      makeMsg('inject1', 'user', { kind: 'model', metadata: {} }),
    ]);
    await ctx.addUserMessage('继续');

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toBeUndefined();
  });

  it('外部命令注入块（TagParserPipeline 产物）追加在内部注入块之后（background first, material last）', async () => {
    const { ctx, messageStore } = createContext({
      knowledgeBaseService: {
        findByIds: jest.fn(async (ids: string[]) =>
          ids.map((id) => ({ id, name: `KB-${id}` })),
        ),
      },
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    // 模拟 sandbox 切换叙事 + kb-ref + 外部命令注入块同时存在
    messageStore.loadContext.mockResolvedValue([
      makeMsg('u1', 'user', { metadata: { sandboxMode: 'read-only' } }),
    ]);
    await ctx.addUserMessage('用技能查资料', [], {
      knowledgeBaseIds: ['kb1'],
      injectedBlocks: [
        { type: 'text', text: '<skill_content name="coder">…</skill_content>', origin: 'system' },
      ],
    });

    const opts = storeOptions(messageStore);
    expect(opts.injectedBlocks).toHaveLength(3);
    // 顺序：modeNarration（背景）→ kb-ref（背景）→ 命令注入块（材料，最贴近作答位置）
    expect(opts.injectedBlocks[0].text).toContain('<system_reminder>');
    expect(opts.injectedBlocks[1]).toMatchObject({ type: 'kb-ref' });
    expect(opts.injectedBlocks[2]).toMatchObject({
      type: 'text',
      origin: 'system',
      text: '<skill_content name="coder">…</skill_content>',
    });
  });
});

describe('计划模式周期与退出标记', () => {  function makeStoreReturnValidUserMessage(messageStore: any) {
    messageStore.addUserMessage.mockImplementation(async () => ({
      messageId: 'u_new',
      userMessage: makeMsg('u_new', 'user'),
      revision: 1,
    }));
  }

  it('initialize：planEnabled 且缺 epoch 时生成周期标识', async () => {
    const { ctx } = createContext({
      session: { settings: { systemPrompt: 'sys', planEnabled: true } },
    });
    await ctx.initialize();
    expect(ctx.getPlanEnabled()).toBe(true);
    expect(ctx.getPlanModeEpoch()).toMatch(/^plan-/);
  });

  it('setPlanEnabled(true) 生成新 epoch；false 保留该 epoch 供退出说明使用', async () => {
    const { ctx } = createContext({
      session: { settings: { systemPrompt: 'sys', planEnabled: false } },
    });
    await ctx.initialize();
    expect(ctx.getPlanModeEpoch()).toBeNull();

    await ctx.setPlanEnabled(true);
    const epoch = ctx.getPlanModeEpoch();
    expect(epoch).toMatch(/^plan-/);

    await ctx.setPlanEnabled(false);
    expect(ctx.getPlanModeEpoch()).toBe(epoch);
  });

  it('退出后的下一条用户消息：持久化 exit 标记 + 覆盖旧指令的叙事', async () => {
    const prevUser = makeMsg('u-prev', 'user', {
      metadata: {
        planEnabled: true,
        sandboxMode: 'workspace-write',
        sshBindings: [],
      },
    });
    const { ctx, messageStore } = createContext({
      session: { settings: { systemPrompt: 'sys', planEnabled: true } },
      messageStore: { loadContext: jest.fn(async () => [prevUser]) },
    });
    makeStoreReturnValidUserMessage(messageStore);
    await ctx.initialize();
    const epoch = ctx.getPlanModeEpoch();

    await ctx.setPlanEnabled(false);
    await ctx.addUserMessage('继续');

    const opts = (messageStore.addUserMessage as jest.Mock).mock.calls[0][3];
    expect(opts.metadata.planEnabled).toBe(false);
    expect(opts.metadata.planModeReminder).toBe('exit');
    expect(opts.metadata.planModeEpoch).toBe(epoch);
    expect(opts.injectedBlocks?.[0]?.text).toContain('disabled plan mode');
    expect(opts.injectedBlocks?.[0]?.text).toContain('no longer apply');
  });
});

describe('Windows 档位迁移（用户 read-only 已取消）', () => {
  beforeAll(() => setPlatform('win32'));
  afterAll(() => setPlatform('linux'));

  it('initialize：历史 read-only 归一化为 workspace-write 并落库一次', async () => {
    const update = jest.fn(
      async (_sessionId: string, _patch: Record<string, any>) => undefined,
    );
    // 门面方法名是 get（旧名 getMeta 已收敛）
    const metaStore = {
      get: jest.fn(async () => ({
        settings: { systemPrompt: 'sys', sandboxMode: 'read-only' },
      })),
      update,
    };
    const { ctx } = createContext({
      session: { settings: { systemPrompt: 'sys', sandboxMode: 'read-only' } },
      sessionMetaStore: metaStore,
    });

    await ctx.initialize();

    expect(ctx.getSandboxMode()).toBe('workspace-write');
    expect(update).toHaveBeenCalledTimes(1);
    expect(
      (update.mock.calls[0][1] as any).settings.sandboxMode,
    ).toBe('workspace-write');
  });

  it('addUserMessage：历史 metadata 的 read-only 不再触发退出叙事', async () => {
    const { ctx, messageStore } = createContext({
      session: { settings: { systemPrompt: 'sys', sandboxMode: 'read-only' } },
      sessionMetaStore: {
        get: jest.fn(async () => ({ settings: { sandboxMode: 'read-only' } })),
        update: jest.fn(async () => undefined),
      },
      messageStore: {
        loadContext: jest.fn(async () => [
          makeMsg('u1', 'user', { metadata: { sandboxMode: 'read-only' } }),
        ]),
        addUserMessage: jest.fn(async () => ({
          messageId: 'u_new',
          userMessage: makeMsg('u_new', 'user'),
          revision: 1,
        })),
      },
    });

    await ctx.initialize();
    await ctx.addUserMessage('继续');

    const opts = (messageStore.addUserMessage as jest.Mock).mock.calls[0][3];
    expect(opts.injectedBlocks).toBeUndefined();
    expect(opts.metadata.sandboxMode).toBe('workspace-write');
  });
});

describe('豆豆固定有效设置', () => {
  it('主会话忽略 session/agent 中的能力配置，强制固定提示词与工具/技能/子代理', async () => {
    const { ctx } = createContext({
      session: {
        sessionType: 'assistant',
        agentId: ASSISTANT_AGENT_ID,
        settings: {
          systemPrompt: 'EVIL PROMPT',
          plugins: { __strategy: 'deny_nonsystem', mcp: { toolkits_filter: 'allow' } },
          skills: false,
          agents: { __default: false, 'custom-agent': true },
          sandboxMode: 'workspace-write',
        },
        agent: {
          settings: {
            systemPrompt: 'AGENT EVIL PROMPT',
            plugins: { mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_x'] } },
            skills: { 'user-skill': true },
            agents: { 'custom-agent': true },
          },
        },
      },
    });

    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe(ASSISTANT_SYSTEM_PROMPT);
    expect(ctx.getSettings('plugins')).toEqual(buildAssistantFixedRoleConfig());
    expect(ctx.getSettings('skills')).toEqual(buildAssistantFixedSkillsConfig());
    expect(ctx.getSettings('agents')).toEqual(ASSISTANT_FIXED_AGENTS_CONFIG);
  });

  it('豆豆通用子代理保留子代理提示词，但仍强制固定能力', async () => {
    const { ctx } = createContext({
      session: {
        sessionType: 'sub_agent',
        agentId: ASSISTANT_AGENT_ID,
        settings: {
          systemPrompt: 'SUB AGENT PROMPT',
          plugins: { mcp: { toolkits_filter: 'allow' } },
          skills: false,
          agents: { 'custom-agent': true },
          sandboxMode: 'workspace-write',
        },
      },
    });

    await ctx.initialize();

    expect(ctx.getSettings('systemPrompt')).toBe('SUB AGENT PROMPT');
    expect(ctx.getSettings('plugins')).toEqual(buildAssistantFixedRoleConfig());
    expect(ctx.getSettings('skills')).toEqual(buildAssistantFixedSkillsConfig());
    expect(ctx.getSettings('agents')).toEqual(ASSISTANT_FIXED_AGENTS_CONFIG);
  });
});
