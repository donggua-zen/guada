/// <reference types="jest" />

import { foldEvents } from '../../src/common/persistence/replayer';
import type { BaseEvent } from '../../src/common/persistence/types';
import type { FileRef } from '../../src/common/types/conversation.types';

// ─── 事件构造辅助 ───

function ev(partial: Partial<BaseEvent> & { type: BaseEvent['type'] }): BaseEvent {
  return {
    seq: 0,
    time: 1700000000000,
    data: {},
    ...partial,
  } as BaseEvent;
}

function turnStart(turnId: string, seq: number): BaseEvent {
  return ev({ type: 'turn/start', seq, data: { turnId, kind: 'turn', metadata: {} } });
}

function userMessage(messageId: string, seq: number): BaseEvent {
  return ev({
    type: 'user/message',
    seq,
    // P6：事件格式统一为 blocks
    data: {
      messageId,
      kind: 'user',
      blocks: [{ type: 'text', contentId: messageId, text: '你好' }],
      metadata: {},
    },
  });
}

function assistantMessage(messageId: string, seq: number): BaseEvent {
  return ev({
    type: 'assistant/message',
    seq,
    data: {
      messageId,
      content: [
        { type: 'text', contentId: messageId, text: '回答内容' },
      ],
      metadata: { modelName: 'test-model' },
    },
  });
}

function turnFinish(turnId: string, seq: number): BaseEvent {
  return ev({
    type: 'turn/finish',
    seq,
    data: {
      turnId,
      promptTokens: 100,
      completionTokens: 50,
      cachedTokens: 10,
      totalTokens: 160,
      finishReason: 'stop',
      totalDurationMs: 1234,
      modelName: 'test-model',
    },
  });
}

describe('replayer 折叠 - 扁平消息 surface（零 turn 结构，P0-1 回归）', () => {
  it('消息平铺 + 归属标签 + turn/finish 清游标', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantMessage('a1', 3),
      turnFinish('t1', 4),
    ];

    const state = foldEvents(events);
    // 扁平 surface：消息平铺在 messages（带归属标签），零回合结构
    expect(state.messages.map((n) => n.id)).toEqual(['u1', 'a1']);
    expect(state.messages.every((n) => n.turnId === 't1')).toBe(true);
    expect('turnMeta' in state).toBe(false);
    expect('turns' in state).toBe(false);
    // P0-1 回归：turn/finish 清空游标（下一回合事件不挂进上一回合）
    expect(state.currentTurnId).toBeNull();
  });

  it('context/stats：只推进 seq，不改变消息 surface / 回合游标', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantMessage('a1', 3),
      ev({
        type: 'context/stats',
        seq: 4,
        data: { turnId: 't1', usedTokens: 500, effectiveContextWindow: 1000 },
      }),
      turnFinish('t1', 5),
    ];

    const state = foldEvents(events);
    expect(state.messages.map((n) => n.id)).toEqual(['u1', 'a1']);
    expect(state.currentTurnId).toBeNull();
    expect(state.lastProcessedSeq).toBe(5);
  });

  it('连续两个回合：finish 后游标复位，第二个回合消息正确归位', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantMessage('a1', 3),
      turnFinish('t1', 4),
      turnStart('t2', 5),
      userMessage('u2', 6),
      assistantMessage('a2', 7),
      turnFinish('t2', 8),
    ];

    const state = foldEvents(events);
    const byTurn = (tid: string) =>
      state.messages.filter((n) => n.turnId === tid).map((n) => n.id);
    expect(byTurn('t1')).toEqual(['u1', 'a1']);
    expect(byTurn('t2')).toEqual(['u2', 'a2']);
  });

  it('turnId 不匹配的 finish（P0-1 旧行为产物）被安全忽略，不抛错', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      // 旧 bug 产物：overwrite 写 "" / resume 写 assistant 消息 id → 匹配失败
      turnFinish('', 3),
      assistantMessage('a1', 4),
    ];

    const state = foldEvents(events);
    expect(state.messages.map((n) => n.id)).toEqual(['u1', 'a1']);
    // 不匹配的 finish 不清游标（游标保持 t1，后续消息归属不丢失）
    expect(state.currentTurnId).toBe('t1');
  });

  it('折叠态即可视视图：纯消息级（turn 无关）', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantMessage('a1', 3),
      turnFinish('t1', 4),
    ];
    const msgs = foldEvents(events).messages;
    expect(msgs.map((m) => m.id)).toEqual(['u1', 'a1']);
  });
});

describe('审批与 metadata 补丁事件', () => {
  function turnStart(id: string, seq: number) {
    return { type: 'turn/start' as const, seq, time: seq, data: { turnId: id, kind: 'turn', metadata: {} } };
  }
  function userMessage(id: string, seq: number) {
    return { type: 'user/message' as const, seq, time: seq, data: { messageId: id, kind: 'user', blocks: [{ type: 'text', contentId: id, text: 'q' }], metadata: {} } };
  }
  function assistantMessage(id: string, seq: number) {
    return { type: 'assistant/message' as const, seq, time: seq, data: { messageId: id, content: [{ type: 'text', contentId: `${id}_c`, text: 'a' }], metadata: {} } };
  }

  it('ask/asked 与 ask/answered 事件无状态透传（审计），不破坏折叠', () => {
    const events = [
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantMessage('a1', 3),
      {
        type: 'ask/asked' as const,
        seq: 4,
        time: 4,
        data: { requestId: 'r1', kind: 'approval', questions: [{ id: 'approval', question: '是否同意？', options: [{ label: '同意' }] }] },
      },
      {
        type: 'ask/answered' as const,
        seq: 5,
        time: 5,
        data: { requestId: 'r1', answers: [{ id: 'approval', selected: ['拒绝'] }] },
      },
    ];
    const state = foldEvents(events);
    expect(state.messages.map((n) => n.id)).toEqual(['u1', 'a1']);
  });
});

describe('replayer 折叠 - token 计量锚点（TokenAnchor）', () => {
  function assistantWithUsage(
    id: string,
    seq: number,
    promptTokens?: number,
    anchor?: { headerHash: string; surfaceTokens: number } | null,
  ) {
    const metadata: Record<string, unknown> = {};
    if (promptTokens !== undefined) {
      metadata.modelName = 'test-model';
      metadata.usage = {
        promptTokens,
        completionTokens: 10,
        totalTokens: promptTokens + 10,
      };
    }
    if (anchor) {
      metadata.tokenAnchor = { version: 1, ...anchor };
    }
    return {
      type: 'assistant/message' as const,
      seq,
      time: seq,
      data: {
        messageId: id,
        content: [{ type: 'text', contentId: `${id}_c`, text: 'a' }],
        metadata,
      },
    };
  }
  function compactionEnd(seq: number, data: Record<string, unknown>) {
    return { type: 'compaction/end' as const, seq, time: seq, data };
  }

  it('带 provider usage + tokenAnchor 的助手消息 → 记录锚点事实；无 usage 不设锚点', () => {
    const withoutUsage = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2),
    ]);
    expect(withoutUsage.tokenAnchor).toBeNull();

    const withUsage = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, {
        headerHash: 'h1',
        surfaceTokens: 450,
      }),
    ]);
    expect(withUsage.tokenAnchor).toEqual({
      messageId: 'a1',
      headerHash: 'h1',
      surfaceTokens: 450,
      usage: { promptTokens: 1000, completionTokens: 10, totalTokens: 1010 },
    });
  });

  it('带 usage 但缺少 tokenAnchor metadata（旧日志）→ 清空锚点，避免陈旧锚点继续生效', () => {
    const state = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, {
        headerHash: 'h1',
        surfaceTokens: 450,
      }),
      turnStart('t2', 3),
      assistantWithUsage('a2', 4, 700),
    ]);
    expect(state.tokenAnchor).toBeNull();
  });

  it('全零 promptTokens 的助手消息不设锚点', () => {
    const state = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 0, { headerHash: 'h1', surfaceTokens: 450 }),
    ]);
    expect(state.tokenAnchor).toBeNull();
  });

  it('压缩替换 surface → 旧 tokenAnchor 作废（不再拿旧请求总量外推）', () => {
    const state = foldEvents([
      turnStart('t1', 1),
      userMessage('u1', 2),
      assistantWithUsage('a1', 3, 1000, { headerHash: 'h1', surfaceTokens: 450 }),
      {
        type: 'compaction/summary' as const,
        seq: 4,
        time: 4,
        data: {
          summaryMessageId: 'sum1',
          shadowedEndId: 'u1',
          shadowedCount: 1,
          summary: 'S',
        },
      },
    ]);
    expect(state.tokenAnchor).toBeNull();
  });

  it('旧 compaction/end 与 context/stats 字段不再改变计量锚点（仅展示/历史）', () => {
    const anchor = { headerHash: 'h1', surfaceTokens: 450 };
    const state = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, anchor),
      compactionEnd(3, {
        usedTokens: 500,
        heuristicTokens: 300,
        effectiveContextWindow: 8000,
      }),
      {
        type: 'context/stats' as const,
        seq: 4,
        time: 4,
        data: {
          turnId: 't1',
          usedTokens: 500,
          heuristicTokens: 300,
          effectiveContextWindow: 8000,
        },
      },
    ]);
    expect(state.tokenAnchor).toEqual({
      messageId: 'a1',
      headerHash: 'h1',
      surfaceTokens: 450,
      usage: { promptTokens: 1000, completionTokens: 10, totalTokens: 1010 },
    });
  });

  it('compaction/error 只推进游标，不改消息视图与 token 锚点', () => {
    const before = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, { headerHash: 'h1', surfaceTokens: 450 }),
    ]);
    const after = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, { headerHash: 'h1', surfaceTokens: 450 }),
      ev({
        type: 'compaction/error',
        seq: 3,
        data: {
          errorKind: 'rate_limited',
          error: '429 inference exceeds tpm/rpm limit',
          trigger: 'manual',
          tier: 'llm',
        },
      }),
    ]);
    expect(after.messages).toEqual(before.messages);
    expect(after.tokenAnchor).toEqual(before.tokenAnchor);
    expect(after.lastProcessedSeq).toBe(3);
  });

  it('新回合带 tokenAnchor 的 assistant 接管锚点；压缩/裁剪遮蔽消息不丢锚点', () => {
    const state = foldEvents([
      turnStart('t1', 1),
      assistantWithUsage('a1', 2, 1000, { headerHash: 'h1', surfaceTokens: 450 }),
      compactionEnd(3, { usedTokens: 500, heuristicTokens: 300 }),
      {
        type: 'message/prune' as const,
        seq: 4,
        time: 4,
        data: {
          messageId: 'a1',
          newContent: [{ type: 'text', contentId: 'a1_c', text: 'p' }],
          strategy: 'head_tail_prune',
        },
      },
      turnStart('t2', 5),
      assistantWithUsage('a2', 6, 700, { headerHash: 'h2', surfaceTokens: 600 }),
    ]);
    expect(state.tokenAnchor).toEqual({
      messageId: 'a2',
      headerHash: 'h2',
      surfaceTokens: 600,
      usage: { promptTokens: 700, completionTokens: 10, totalTokens: 710 },
    });
  });
});

describe('replayer 折叠 - tool/result 图片引用', () => {
  it('tool/result.images 原样恢复到 tool-result 块（归属与 name/toolCallId 同块）', () => {
    const images: FileRef[] = [
      {
        mediaType: 'image/jpeg',
        bytes: 123,
        name: 'shot.jpg',
        url: 'sessions/s1/images/20261021/shot.jpg',
        previewUrl: 'sessions/s1/previews/20261021/shot.jpg',
        refType: 'session',
      },
    ];
    const state = foldEvents([
      turnStart('t1', 1),
      ev({
        type: 'tool/result',
        seq: 2,
        data: {
          messageId: 'tool1',
          toolCallId: 'call_1',
          name: 'image_view',
          content: 'loaded',
          images,
        },
      }),
      turnFinish('t1', 3),
    ]);

    const node = state.messages.find((m) => m.id === 'tool1')!;
    expect(node.role).toBe('tool');
    expect(node.source).toEqual({ kind: 'tool', toolCallId: 'call_1' });
    const block = node.content[0] as {
      type: string;
      name: string;
      images?: FileRef[];
    };
    expect(block.type).toBe('tool-result');
    expect(block.name).toBe('image_view');
    expect(block.images).toEqual(images);
  });

  it('tool/result.files 原样恢复到 tool-result 块（video/audio/pdf）', () => {
    const files: FileRef[] = [
      {
        mediaType: 'application/pdf',
        bytes: 456,
        name: 'doc.pdf',
        url: 'uploads/20261221/doc.pdf',
        refType: 'workspace',
      },
    ];
    const state = foldEvents([
      turnStart('t1', 1),
      ev({
        type: 'tool/result',
        seq: 2,
        data: {
          messageId: 'tool2',
          toolCallId: 'call_2',
          name: 'read',
          content: 'ok',
          files,
        },
      }),
      turnFinish('t1', 3),
    ]);
    const node = state.messages.find((m) => m.id === 'tool2')!;
    const block = node.content[0] as {
      type: string;
      files?: FileRef[];
    };
    expect(block.type).toBe('tool-result');
    expect(block.files).toEqual(files);
  });
});