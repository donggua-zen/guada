/**
 * CompactionService 单元测试（v1.3：压缩编排彻底移出会话）
 *
 * CompactionService 只依赖 CompactionDataSource 窄接口：
 * - shouldCompress：token/窗口/triggerRatio 决策
 * - compress：skip（force 外）→ pre_compact 事件 → Provider 工厂 → CompressionEngine →
 *   getHistory（写路径已播种快照）→ DB 压缩历史 + memory.compacted
 * - DISABLED 模式不构建 Provider；压缩模型解析（配置优先回退会话模型）
 */
import { CompactionService } from '../../src/modules/chat/compaction/compaction.service';
import { SummaryMode } from '../../src/modules/chat/compaction/compression-engine';
import type { CompactionDataSource } from '../../src/modules/chat/compaction/types';
import type { Message } from '../../src/common/types/conversation.types';

/// <reference types="jest" />

function makeMsg(id: string): Message {
  return {
    id,
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text: 'hi' }],
  };
}

function makeMeasurement(totalTokens: number) {
  return {
    revision: 1,
    headerHash: 'test-header',
    reason: 'estimated-no-anchor' as const,
    baseline: { kind: 'estimated' as const, tokens: totalTokens },
    surfaceDeltaTokens: 0,
    totalTokens,
    surfaceTokens: totalTokens,
    envelopeTokens: { systemPrompt: 10, tools: 0 },
    nodes: [
      { index: 0, messageId: 'm0', tokens: 10 },
      { index: 1, messageId: 'm1', tokens: 20 },
    ],
  };
}

function createDataSource(overrides: Partial<CompactionDataSource> = {}): CompactionDataSource {
  const getTokenCount = overrides.getTokenCount ?? jest.fn(async () => 100);
  return {
    sessionId: 's1',
    getCompressionConfig: jest.fn(() => ({
      enabled: true,
      compressionTriggerRatio: 0.8,
      compressionRetainRatio: 0.4,
      summaryMode: SummaryMode.MEMORY_SYNC,
    })),
    getHistory: jest.fn(async () => [makeMsg('m0'), makeMsg('m1')]),
    getPerMessageTokens: jest.fn(async () => [10, 20]),
    getModelConfig: jest.fn(() => ({ modelName: 'gpt-4o' } as any)),
    getTokenMeasurement:
      overrides.getTokenMeasurement ??
      jest.fn(async () => makeMeasurement(await getTokenCount())),
    getTokenCount,
    getEffectiveContextWindow: jest.fn(() => 1000),
    getContextStats: jest.fn(async () => ({
      usedTokens: 100,
      effectiveContextWindow: 1000,
      messageCount: 2,
      breakdown: { systemPrompt: 10, history: 80, tools: 10 },
    })),
    getSystemText: jest.fn(() => 'sys'),
    getTools: jest.fn(() => []),
    appendPrune: jest.fn(async () => {}),
    appendThinkingPrune: jest.fn(async () => 0),
    appendCompact: jest.fn(async () => ({ summaryMessageId: 'm_sum', endSeq: 0 })),
    ...overrides,
  };
}

function createService(overrides: any = {}) {
  const engine = {
    execute: jest.fn(async () => ({
      compacted: true,
      shadowedCount: 1,
      shadowedEndId: 'm0',
      summaryMessageId: 'm_sum',
      summary: '检查点',
    })),
  };
  const settingsStorage = {
    getSettingValue: jest.fn(async () => null), // 无专用压缩模型 → 回退会话模型
  };
  const modelRepository = { findModel: jest.fn() };
  const eventBus = { emit: jest.fn(), parallel: jest.fn(async () => []) };
  const llmService = { completions: jest.fn() };

  const service = new CompactionService(
    engine as any,
    llmService as any,
    settingsStorage as any,
    modelRepository as any,
    eventBus as any,
  );
  return { service, engine, settingsStorage, modelRepository, eventBus, llmService };
}

describe('CompactionService', () => {
  describe('shouldCompress', () => {
    it('token 压力达到 triggerRatio 返回 true', async () => {
      const { service } = createService();
      const ds = createDataSource(); // 100/1000 = 0.1 < 0.8
      expect(await service.shouldCompress(ds)).toBe(false);
      const hot = createDataSource({ getTokenCount: jest.fn(async () => 900) }); // 0.9 >= 0.8
      expect(await service.shouldCompress(hot)).toBe(true);
    });

    it('窗口口径：1M 总窗口 + 384K 输出 → 有效 979K，669K 不触发、881K 触发', async () => {
      const { service } = createService();
      const config = {
        enabled: true,
        compressionTriggerRatio: 0.9,
        compressionRetainRatio: 0.4,
        summaryMode: SummaryMode.MEMORY_SYNC,
      };
      const dsLow = createDataSource({
        getTokenCount: jest.fn(async () => 669_501),
        getEffectiveContextWindow: jest.fn(() => 979_000),
        getCompressionConfig: jest.fn(() => config),
      });
      expect(await service.shouldCompress(dsLow)).toBe(false);

      const dsHigh = createDataSource({
        getTokenCount: jest.fn(async () => 881_100),
        getEffectiveContextWindow: jest.fn(() => 979_000),
        getCompressionConfig: jest.fn(() => config),
      });
      expect(await service.shouldCompress(dsHigh)).toBe(true);
    });
  });

  describe('compress', () => {
    it('force 外且未超目标 → skip（返回 getMessages，不触引擎/事件）', async () => {
      const { service, engine, eventBus } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 100) }); // 100 <= 500 target
      const result = await service.compress(ds);
      expect(result.messages.length).toBe(2);
      expect(result.compacted).toBe(false);
      expect(engine.execute).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('空跑（未超阈值 / 档位关闭）也带占用：结果卡渲染的同时环形指示器同步', async () => {
      const { service } = createService();
      const stats = {
        usedTokens: 100,
        effectiveContextWindow: 1000,
        messageCount: 2,
        breakdown: { systemPrompt: 10, history: 80, tools: 10 },
      };

      const below = await service.compress(
        createDataSource({ getTokenCount: jest.fn(async () => 100) }),
      );
      expect(below.skipReason).toBe('below-threshold');
      expect(below.contextStats).toEqual(stats);

      const dsOff = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: false,
          compressionTriggerRatio: 0.9,
          compressionRetainRatio: 0.4,
          summaryMode: SummaryMode.MEMORY_SYNC,
        })),
      });
      const disabled = await service.compress(dsOff);
      expect(disabled.skipReason).toBe('tier-disabled');
      expect(disabled.contextStats).toEqual(stats);
    });

    it('关闭自动压缩只旁路自动路径：force（手动/超窗恢复）仍执行，且无摘要直接丢弃', async () => {
      const { service, engine } = createService();
      const dsOff = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: false,
          compressionTriggerRatio: 0.85,
          compressionRetainRatio: 0.16,
          summaryMode: SummaryMode.DISABLED,
        })),
      });
      await service.compress(dsOff, { force: true, reason: 'manual' });
      // 关闭档下没有摘要 provider（summaryMode=DISABLED）→ 引擎按"丢弃"处理，不生成摘要
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          force: true,
          summaryProvider: undefined,
          summaryMode: SummaryMode.DISABLED,
        }),
      );
    });

    it('完整编排：pre_compact → 引擎(messages=history) → refresh → memory.compacted（无 DB 写入）', async () => {
      const { service, engine, eventBus } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) }); // > target 500
      const refreshed = await service.compress(ds);

      // 引擎以请求消息列表作为唯一数据源
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          messages: [makeMsg('m0'), makeMsg('m1')],
          summaryMode: SummaryMode.MEMORY_SYNC,
          force: false,
        }),
      );
      // 压缩后 surface：写路径已播种快照，compress 直接 getHistory()
      expect(ds.getHistory).toHaveBeenCalled();
      expect(refreshed.messages.length).toBe(2);
      expect(refreshed.compacted).toBe(true);
      // v1.4：遮蔽为区间 + 条数（不再离散 id 清单）
      expect(refreshed.shadowedCount).toBe(1);
      expect(refreshed.shadowedEndId).toBe('m0');
      // 事件：pre_compact 与 compacted
      const emits = eventBus.emit.mock.calls.map((c: any[]) => c[0]);
      expect(emits).toContain('memory.pre_compact');
      expect(emits).toContain('memory.compacted');
    });

    it('force 透传：手动/溢出路径 force=true 传给引擎（跳过触发判断；retain 仍按配置比例）', async () => {
      const { service, engine } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ force: true }),
      );
    });

    it('摘要输入硬预算：按摘要模型窗口计算传给引擎（窗口缺省 128000 → 87232）；trigger 透传', async () => {
      const { service, engine } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true, reason: 'manual' });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          summaryInputBudgetTokens: 87_232, // 128000 − 32768 − max(8000, 6400)
          maxSummaryTokens: 32_768,
          summaryInputFormat: 'raw', // 无专用模型且默认假定前缀可复用
          trigger: 'manual',
        }),
      );
    });

    it('摘要输入硬预算：优先用专用压缩模型自身的 contextWindow', async () => {
      const { service, settingsStorage, modelRepository, engine } = createService();
      settingsStorage.getSettingValue.mockResolvedValueOnce('custom_id');
      modelRepository.findModel.mockReturnValueOnce({
        modelName: 'deepseek-v4-flash',
        provider: { provider: 'deepseek' },
        config: { contextWindow: 1_000_000 },
      });
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true, reason: 'manual' });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          summaryInputBudgetTokens: 917_232, // 1M − 32768 − 50000
          maxSummaryTokens: 32_768,
          summaryInputFormat: 'serialized', // 专用压缩模型没有主请求前缀可复用
        }),
      );
    });

    it('摘要输出上限：按模型 maxOutputTokens 收敛（8192）', async () => {
      const { service, settingsStorage, modelRepository, engine } = createService();
      settingsStorage.getSettingValue.mockResolvedValueOnce('custom_id');
      modelRepository.findModel.mockReturnValueOnce({
        modelName: 'small-output-model',
        provider: { provider: 'deepseek' },
        config: { contextWindow: 1_000_000, maxOutputTokens: 8_192 },
      });
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true, reason: 'manual' });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          maxSummaryTokens: 8_192,
          summaryInputBudgetTokens: 941_808, // 1M − 8192 − 50000
        }),
      );
    });

    it('摘要输出上限：compressionSummaryTokens 覆盖默认值', async () => {
      const { service, engine } = createService();
      const ds = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: true,
          compressionTriggerRatio: 0.8,
          compressionRetainRatio: 0.4,
          compressionSummaryTokens: 12_000,
          summaryMode: SummaryMode.MEMORY_SYNC,
        })),
      });
      await service.compress(ds, { force: true, reason: 'manual' });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ maxSummaryTokens: 12_000 }),
      );
    });

    it('摘要分支：前缀缓存不可用（模型刚切换）→ serialized；可复用 → raw', async () => {
      const { service, engine } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true, useStablePrefix: false });
      expect(engine.execute).toHaveBeenLastCalledWith(
        's1',
        expect.objectContaining({ summaryInputFormat: 'serialized' }),
      );
      await service.compress(ds, { force: true, useStablePrefix: true });
      expect(engine.execute).toHaveBeenLastCalledWith(
        's1',
        expect.objectContaining({ summaryInputFormat: 'raw' }),
      );
    });

    it('摘要输入降级：引擎 degraded 透传到 CompressOutcome（供事件/摘要卡展示）', async () => {
      const { service, engine } = createService();
      const degraded = {
        reason: 'budget-infeasible' as const,
        strippedToolResults: 16,
        strippedReasoning: 3,
        strippedImages: 1,
        strippedFiles: 0,
        truncatedRounds: 2,
        droppedMessages: 6,
        droppedTokens: 12_345,
        summaryInputTokens: 100_000,
        budgetTokens: 118_000,
      };
      engine.execute.mockResolvedValueOnce({
        compacted: true,
        shadowedCount: 48,
        shadowedEndId: 'm0',
        summaryMessageId: 'm_sum',
        summary: 'S',
        degraded,
      } as any);
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      const result = await service.compress(ds, { force: true });
      expect(result.degraded).toEqual(degraded);
    });

    it('trigger 透传：reason=overflow → 引擎收到 overflow（触发源仅用于诊断，降级阶梯统一）', async () => {
      const { service, engine } = createService();
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service.compress(ds, { force: true, reason: 'overflow' });
      expect(engine.execute).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ trigger: 'overflow' }),
      );
    });

    it('服务层不再写占用锚点（一级微压缩自结算；统一 measurement 通过 surface delta 结算）', async () => {
      const { service, engine } = createService();
      engine.execute.mockResolvedValueOnce({
        compacted: false,
        shadowedCount: 0,
        skipReason: 'no-summary-provider',
      } as any);
      const recordPostPruneStats = jest.fn(async () => {});
      const ds = createDataSource({ recordPostPruneStats });
      const result = await service.compress(ds, { force: true });
      expect(recordPostPruneStats).not.toHaveBeenCalled();
      expect(result.compacted).toBe(false);
      expect(result.contextStats).toEqual({
        usedTokens: 100,
        effectiveContextWindow: 1000,
        messageCount: 2,
        breakdown: { systemPrompt: 10, history: 80, tools: 10 },
      });
    });

    it('传入 hook 时：确认二级压缩后发 compaction.before（parallel 等待订阅者，payload 完整）', async () => {
      const { eventBus } = createService();
      // 引擎在确认二级压缩后调用 onBeforeCompaction
      const engine = { execute: jest.fn(async (_sid: string, opts: any) => {
        await opts.onBeforeCompaction();
        return { compacted: true, shadowedCount: 1, shadowedEndId: 'm0', summaryMessageId: 'm_sum', summary: '检查点' };
      }) };
      const service2 = new CompactionService(
        engine as any,
        { completions: jest.fn() } as any,
        { getSettingValue: jest.fn(async () => null) } as any,
        { findModel: jest.fn() } as any,
        eventBus as any,
      );
      const sessionContext = { sessionId: 's1' } as any;
      const ds = createDataSource({ getTokenCount: jest.fn(async () => 900) });
      await service2.compress(ds, {
        hook: { sessionContext },
      });

      const calls = (eventBus.parallel as jest.Mock).mock.calls as any[];
      expect(calls.length).toBe(1);
      expect(calls[0][0]).toBe('compaction.before');
      expect(calls[0][1].sessionContext).toBe(sessionContext);
      expect(calls[0][1].summaryMode).toBe(SummaryMode.MEMORY_SYNC);
    });

    it('DISABLED 模式：不构建 Provider（llmService 不被调用）', async () => {
      const { service, llmService } = createService();
      const ds = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: true,
          compressionTriggerRatio: 0.8,
          compressionRetainRatio: 0.4,
          summaryMode: SummaryMode.DISABLED,
        })),
      });
      await service.compress(ds);
      expect(llmService.completions).not.toHaveBeenCalled();
    });

    it('档位关闭（enabled=false）：非 force 直接旁路（不触引擎/不发事件）；force 仍可压缩', async () => {
      const { service, engine, eventBus } = createService();
      const ds = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: false,
          compressionTriggerRatio: 0.9,
          compressionRetainRatio: 0.4,
          summaryMode: SummaryMode.MEMORY_SYNC,
        })),
      });

      const bypassed = await service.compress(ds);
      expect(bypassed.compacted).toBe(false);
      expect(engine.execute).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();

      // 手动压缩（force）不受关闭档门控
      const forced = await service.compress(ds, { force: true });
      expect(forced.compacted).toBe(true);
      expect(engine.execute).toHaveBeenCalledTimes(1);
    });

    it('压缩模型解析：配置专用模型优先，回退会话模型', async () => {
      const { service, settingsStorage, modelRepository, llmService } = createService();
      const customModel = { modelName: 'deepseek-compress', provider: { provider: 'deepseek' }, config: {} };
      settingsStorage.getSettingValue.mockResolvedValueOnce('custom_id');
      modelRepository.findModel.mockReturnValueOnce(customModel);
      const ds = createDataSource({
        getTokenCount: jest.fn(async () => 900),
        getCompressionConfig: jest.fn(() => ({
          enabled: true,
          compressionTriggerRatio: 0.8,
          compressionRetainRatio: 0.4,
          summaryMode: SummaryMode.FAST,
        })),
      });
      await service.compress(ds);
      expect(modelRepository.findModel).toHaveBeenCalledWith('custom_id');
      expect(llmService.completions).not.toHaveBeenCalled(); // 引擎 mock 不真正调 provider
      // Provider 已用专用模型构建（llmService.completions 未被引擎 mock 调，验证 resolve 发生）
      expect(settingsStorage.getSettingValue).toHaveBeenCalled();
    });
  });
});