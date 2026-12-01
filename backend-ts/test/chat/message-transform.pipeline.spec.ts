/**
 * MessageTransformPipeline reasoning 策略直通测试（DSH 对齐版）
 *
 * 覆盖：
 * - 无思考能力：reasoning 块剥离，metadata.signature/redactedData 一并清理，
 *   其余字段（usage 等）保留——否则 anthropic.adapter 会依据 metadata 仍注入
 *   thinking/redacted_thinking（泄漏路径回归）
 * - 同模型（产出模型 == 当前模型）：全部历史轮次保留，metadata 原样（保真回放）
 * - 跨模型/来源未知：保留思考文本，剥离签名/加密元数据（降级回放）
 * - replayReasoningHistory=false：仅当前轮保留，历史轮剥离+清理
 * - currentTurnId 缺省：保守回退全量携带
 * - 纯函数契约：入参消息对象不被修改
 */
import * as os from 'os';
import * as path from 'path';
import {
  imageProjectionStep,
  reasoningPolicyStep,
  type TransformContext,
} from '../../src/modules/chat/message-transform.pipeline';
import type { Message } from '../../src/common/types/conversation.types';

/// <reference types="jest" />

function makeAssistantMsg(id: string, extra: any = {}): Message {
  return {
    id,
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'test', model: 'test-model' },
    metadata: {},
    content: [
      { type: 'reasoning', summary: 'thought' },
      { type: 'text', text: 'answer' },
    ],
    ...extra,
  };
}

const baseCtx: TransformContext = {
  supportsImageInput: true,
  thinkingMode: true,
  reasoningCapable: true,
  modelName: 'test-model',
  currentTurnId: 't2',
};

describe('reasoningPolicyStep', () => {
  it('无思考能力：剥离 reasoning 块并清理思考私有元数据，其余 metadata 字段保留', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: { usage: { totalTokens: 10 }, signature: 'sig-1', redactedData: 'enc-1' },
    });

    const out = reasoningPolicyStep.apply([msg], { ...baseCtx, reasoningCapable: false });

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata).toEqual({ usage: { totalTokens: 10 } });
  });

  it('同模型：历史轮全部保留、metadata 原样（保真回放）', () => {
    const history = makeAssistantMsg('a1', {
      metadata: { signature: 'sig-old', redactedData: 'enc-old' },
    });
    (history as any).turnId = 't1';
    const current = makeAssistantMsg('a2', { metadata: { signature: 'sig-new' } });
    (current as any).turnId = 't2';

    const out = reasoningPolicyStep.apply([history, current], baseCtx);

    expect(out[0].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[0].metadata).toEqual({ signature: 'sig-old', redactedData: 'enc-old' });
    expect(out[1].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[1].metadata).toEqual({ signature: 'sig-new' });
  });

  it('跨模型：保留思考文本，剥离签名/加密元数据（降级回放）', () => {
    const history = makeAssistantMsg('a1', {
      source: { kind: 'model', provider: 'test', model: 'other-model' },
      metadata: { signature: 'sig-old', redactedData: 'enc-old', usage: { totalTokens: 10 } },
    });
    (history as any).turnId = 't1';

    const out = reasoningPolicyStep.apply([history], baseCtx);

    expect(out[0].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[0].metadata).toEqual({ usage: { totalTokens: 10 } });
  });

  it('来源未知（source.model 为空）：按跨模型降级', () => {
    const msg = makeAssistantMsg('a1', {
      source: { kind: 'model', provider: 'test', model: '' },
      metadata: { signature: 'sig-1' },
    });

    const out = reasoningPolicyStep.apply([msg], baseCtx);

    expect(out[0].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[0].metadata).toEqual({});
  });

  it('replayReasoningHistory=false：历史轮剥离+清理元数据，当前轮保留', () => {
    const history = makeAssistantMsg('a1', {
      metadata: { signature: 'sig-old', redactedData: 'enc-old' },
    });
    (history as any).turnId = 't1';
    const current = makeAssistantMsg('a2', { metadata: { signature: 'sig-new' } });
    (current as any).turnId = 't2';

    const out = reasoningPolicyStep.apply([history, current], {
      ...baseCtx,
      replayReasoningHistory: false,
    });

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata).toEqual({});
    expect(out[1].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[1].metadata).toEqual({ signature: 'sig-new' });
  });

  it('replayReasoningHistory=false 且 currentTurnId 缺省：保守回退全量携带', () => {
    const history = makeAssistantMsg('a1', { metadata: { signature: 'sig-old' } });
    (history as any).turnId = 't1';

    const out = reasoningPolicyStep.apply([history], {
      ...baseCtx,
      replayReasoningHistory: false,
      currentTurnId: null,
    });

    expect(out[0].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[0].metadata).toEqual({ signature: 'sig-old' });
  });

  it('无思考元数据的消息剥离后 metadata 引用不变（不额外复制）', () => {
    const metadata = { usage: { totalTokens: 10 } };
    const msg = makeAssistantMsg('a1', { metadata });

    const out = reasoningPolicyStep.apply([msg], { ...baseCtx, reasoningCapable: false });

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata).toBe(metadata);
  });

  it('剥离不修改入参消息（纯函数契约，不污染 store 缓存）', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: { signature: 'sig-1', redactedData: 'enc-1' },
    });

    reasoningPolicyStep.apply([msg], { ...baseCtx, reasoningCapable: false });

    expect(msg.metadata.signature).toBe('sig-1');
    expect(msg.metadata.redactedData).toBe('enc-1');
    expect(msg.content.some((b) => b.type === 'reasoning')).toBe(true);
  });
});

describe('imageProjectionStep', () => {
  it('非多模态：prunedImages 与 images 一起投影为路径文案并删除字段', () => {
    const ref = {
      mediaType: 'image/png',
      bytes: 10,
      name: 'old.png',
      url: path.join(os.tmpdir(), 'old.png'),
      refType: 'local' as const,
    };
    const msg: Message = {
      id: 't1',
      role: 'tool',
      kind: 'model',
      source: { kind: 'tool', toolCallId: 'c1' },
      metadata: {},
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          name: 'browser',
          content: 'ok',
          images: [],
          prunedImages: [ref],
        },
      ],
    };

    const out = imageProjectionStep.apply([msg], {
      ...baseCtx,
      supportsImageInput: false,
    });
    const block = out[0].content[0] as {
      content: string;
      images?: unknown;
      prunedImages?: unknown;
    };
    expect(block.prunedImages).toBeUndefined();
    expect(block.images).toBeUndefined();
    expect(block.content).toContain('old.png');
    expect(block.content).toContain('image_recognize');
  });
});
