import { createInitialState, foldEvent } from './replayer';
import type { BaseEvent } from './types';

function event(
  type: BaseEvent['type'],
  seq: number,
  data: Record<string, unknown>,
): BaseEvent {
  return { type, seq, time: Date.now(), data };
}

describe('replayer assistant/segment', () => {
  it('清空模型可见态但保留后续消息', () => {
    const state = createInitialState();
    state.messages = [
      { id: 'm-old', role: 'user', content: [], kind: 'model' } as any,
    ];
    state.currentTurnId = 'turn-old';
    state.tokenAnchor = {
      messageId: 'm-old',
      headerHash: 'h',
      surfaceTokens: 1,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    state.openCompactionSeq = 7;
    state.goal = { goalId: 'g1', phase: 'active' } as any;
    state.goalFailure = 'stale';

    foldEvent(
      state,
      event('assistant/segment', 10, {
        segmentId: 'seg-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    expect(state.messages).toEqual([]);
    expect(state.currentTurnId).toBeNull();
    expect(state.tokenAnchor).toBeNull();
    expect(state.openCompactionSeq).toBeNull();
    expect(state.goal).toBeNull();
    expect(state.goalFailure).toBeNull();

    foldEvent(state, event('turn/start', 11, { turnId: 'turn-new' }));
    foldEvent(
      state,
      event('user/message', 12, {
        messageId: 'm-new',
        kind: 'user',
        blocks: [{ type: 'text', text: '你好' }],
      }),
    );

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].id).toBe('m-new');
    expect(state.currentTurnId).toBe('turn-new');
  });

  it('普通会话不受影响（无该事件时不改变消息）', () => {
    const state = createInitialState();
    state.messages = [
      { id: 'm-keep', role: 'user', content: [], kind: 'model' } as any,
    ];
    state.currentTurnId = 'turn-keep';

    foldEvent(state, event('session/mode_changed', 3, { planEnabled: true }));

    expect(state.messages).toHaveLength(1);
    expect(state.currentTurnId).toBe('turn-keep');
  });
});
