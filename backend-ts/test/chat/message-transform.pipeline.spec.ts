/**
 * MessageTransformPipeline reasoning 策略直通测试
 *
 * 覆盖：
 * - 无思考能力：reasoning 块剥离，metadata.signature/redactedData 一并清理，
 *   其余字段（usage 等）保留——否则 anthropic.adapter 会依据 metadata 仍注入
 *   thinking/redacted_thinking（泄漏路径回归）
 * - 同身份（provider + protocol + model）：全部历史轮次保留，metadata 原样（保真回放）
 * - 跨模型/来源未知：从出站请求剥离思考文本与签名/加密元数据（不转正文）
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

const IDENTITY = {
  providerId: 'test',
  providerProtocol: 'openai',
  modelName: 'test-model',
};

function makeAssistantMsg(id: string, extra: any = {}): Message {
  const metadata = { ...IDENTITY, ...(extra.metadata || {}) };
  return {
    id,
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'test', model: 'test-model' },
    content: [
      { type: 'reasoning', summary: 'thought' },
      { type: 'text', text: 'answer' },
    ],
    ...extra,
    metadata,
  };
}

const baseCtx: TransformContext = {
  supportsImageInput: true,
  thinkingMode: true,
  reasoningCapable: true,
  providerId: 'test',
  providerProtocol: 'openai',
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
    expect(out[0].metadata).toEqual({ ...IDENTITY, usage: { totalTokens: 10 } });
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
    expect(out[0].metadata).toEqual({
      ...IDENTITY,
      signature: 'sig-old',
      redactedData: 'enc-old',
    });
    expect(out[1].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[1].metadata).toEqual({ ...IDENTITY, signature: 'sig-new' });
  });

  it('跨模型：从出站请求中剥离思考文本与签名/加密元数据', () => {
    const history = makeAssistantMsg('a1', {
      metadata: {
        modelName: 'other-model',
        signature: 'sig-old',
        redactedData: 'enc-old',
        usage: { totalTokens: 10 },
      },
    });
    (history as any).turnId = 't1';

    const out = reasoningPolicyStep.apply([history], baseCtx);

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata).toEqual({
      providerId: 'test',
      providerProtocol: 'openai',
      modelName: 'other-model',
      usage: { totalTokens: 10 },
    });
  });

  it('同名模型不同 provider：仍按跨模型剥离', () => {
    const history = makeAssistantMsg('a1', {
      metadata: { providerId: 'other-provider', signature: 'sig-old' },
    });
    (history as any).turnId = 't1';

    const out = reasoningPolicyStep.apply([history], baseCtx);

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata.signature).toBeUndefined();
  });

  it('同 provider 不同 protocol：仍按跨模型剥离', () => {
    const history = makeAssistantMsg('a1', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-old' },
    });
    (history as any).turnId = 't1';

    const out = reasoningPolicyStep.apply([history], baseCtx);

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata.signature).toBeUndefined();
  });

  it('来源未知（providerId/protocol/modelName 皆空）：按跨模型剥离', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: {
        providerId: undefined,
        providerProtocol: undefined,
        modelName: undefined,
        signature: 'sig-1',
      },
    });

    const out = reasoningPolicyStep.apply([msg], baseCtx);

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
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
    expect(out[0].metadata).toEqual({ ...IDENTITY });
    expect(out[1].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[1].metadata).toEqual({ ...IDENTITY, signature: 'sig-new' });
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
    expect(out[0].metadata).toEqual({ ...IDENTITY, signature: 'sig-old' });
  });

  it('无思考能力：reasoningItems 与工具 thoughtSignature 一并清理', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: {
        usage: { totalTokens: 10 },
        reasoningItems: [{ itemId: 'rs_1', encryptedContent: 'enc_1' }],
      },
      content: [
        { type: 'reasoning', summary: 'thought' },
        {
          type: 'tool-call',
          toolCallId: 'read',
          name: 'read',
          arguments: '{"path":"a"}',
          thoughtSignature: 'sig_1',
        },
      ],
    });

    const out = reasoningPolicyStep.apply([msg], {
      ...baseCtx,
      reasoningCapable: false,
    });

    expect(out[0].content).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'read',
        name: 'read',
        arguments: '{"path":"a"}',
        thoughtSignature: undefined,
      },
    ]);
    expect(out[0].metadata).toEqual({ ...IDENTITY, usage: { totalTokens: 10 } });
  });

  it('跨模型：剥离 reasoningItems 与工具 thoughtSignature，并移除思考块', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: {
        modelName: 'other-model',
        reasoningItems: [{ itemId: 'rs_1', encryptedContent: 'enc_1' }],
        usage: { totalTokens: 10 },
      },
      content: [
        { type: 'reasoning', summary: 'thought' },
        {
          type: 'tool-call',
          toolCallId: 'read',
          name: 'read',
          arguments: '{}',
          thoughtSignature: 'sig_1',
        },
      ],
    });

    const out = reasoningPolicyStep.apply([msg], baseCtx);

    expect(out[0].content).toHaveLength(1);
    expect(out[0].content[0]).toMatchObject({ type: 'tool-call' });
    expect((out[0].content[0] as any).thoughtSignature).toBeUndefined();
    expect(out[0].metadata).toEqual({
      providerId: 'test',
      providerProtocol: 'openai',
      modelName: 'other-model',
      usage: { totalTokens: 10 },
    });
  });

  it('同模型：reasoningItems 与工具 thoughtSignature 原样保留', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: {
        reasoningItems: [{ itemId: 'rs_1', encryptedContent: 'enc_1' }],
      },
      content: [
        { type: 'reasoning', summary: 'thought' },
        {
          type: 'tool-call',
          toolCallId: 'read',
          name: 'read',
          arguments: '{}',
          thoughtSignature: 'sig_1',
        },
      ],
    });

    const out = reasoningPolicyStep.apply([msg], baseCtx);

    expect(out[0]).toBe(msg);
  });

  it('无思考元数据的消息剥离后 metadata 引用不变（不额外复制）', () => {
    const msg = makeAssistantMsg('a1', {
      metadata: { usage: { totalTokens: 10 } },
    });
    const metadata = msg.metadata;

    const out = reasoningPolicyStep.apply([msg], { ...baseCtx, reasoningCapable: false });

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata).toBe(metadata);
  });

  it('复位标记：标记之前降级，标记及之后保留', () => {
    const before = makeAssistantMsg('a1', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-old' },
    });
    const marker = makeAssistantMsg('a2', {
      metadata: {
        providerProtocol: 'anthropic',
        signature: 'sig-mid',
        reasoningReplayReset: {
          protocol: 'anthropic',
          reason: 'invalid_signature',
        },
      },
    });
    const after = makeAssistantMsg('a3', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-new' },
    });

    const out = reasoningPolicyStep.apply([before, marker, after], {
      ...baseCtx,
      providerProtocol: 'anthropic',
    });

    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[0].content.some((b) => b.type === 'reasoning')).toBe(true);
    expect(out[1].metadata.signature).toBe('sig-mid');
    expect(out[2].metadata.signature).toBe('sig-new');
  });

  it('复位标记按协议门控：Anthropic 标记不影响其它协议', () => {
    const before = makeAssistantMsg('a1', {
      metadata: { providerProtocol: 'openai-response', signature: 'sig-old' },
    });
    const marker = makeAssistantMsg('a2', {
      metadata: {
        providerProtocol: 'openai-response',
        signature: 'sig-mid',
        reasoningReplayReset: {
          protocol: 'anthropic',
          reason: 'invalid_signature',
        },
      },
    });

    const out = reasoningPolicyStep.apply([before, marker], {
      ...baseCtx,
      providerProtocol: 'openai-response',
    });

    expect(out[0].metadata.signature).toBe('sig-old');
  });

  it('复位标记带 provider/model 作用域：不误伤其它供应商', () => {
    const before = makeAssistantMsg('a1', {
      metadata: { signature: 'sig-old' },
    });
    const marker = makeAssistantMsg('a2', {
      metadata: {
        signature: 'sig-mid',
        reasoningReplayReset: {
          protocol: 'openai',
          reason: 'invalid_encrypted_content',
          providerId: 'other-provider',
          modelName: 'other-model',
        },
      },
    });

    const out = reasoningPolicyStep.apply([before, marker], baseCtx);

    expect(out[0].metadata.signature).toBe('sig-old');
    expect(out[1].metadata.signature).toBe('sig-mid');
  });

  it('跨模型优先于复位水位：不同身份的思考直接剥离', () => {
    const other = makeAssistantMsg('a1', {
      metadata: { modelName: 'other-model', signature: 'sig-other' },
    });
    const marker = makeAssistantMsg('a2', {
      metadata: {
        signature: 'sig-mid',
        reasoningReplayReset: {
          protocol: 'openai',
          reason: 'invalid_encrypted_content',
        },
      },
    });

    const out = reasoningPolicyStep.apply([other, marker], baseCtx);

    expect(out[0].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[1].metadata.signature).toBe('sig-mid');
  });

  it('多个复位标记：最后一个生效', () => {
    const a1 = makeAssistantMsg('a1', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-1' },
    });
    const a2 = makeAssistantMsg('a2', {
      metadata: {
        providerProtocol: 'anthropic',
        signature: 'sig-2',
        reasoningReplayReset: { protocol: 'anthropic', reason: 'first' },
      },
    });
    const a3 = makeAssistantMsg('a3', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-3' },
    });
    const a4 = makeAssistantMsg('a4', {
      metadata: {
        providerProtocol: 'anthropic',
        signature: 'sig-4',
        reasoningReplayReset: { protocol: 'anthropic', reason: 'second' },
      },
    });
    const a5 = makeAssistantMsg('a5', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-5' },
    });

    const out = reasoningPolicyStep.apply([a1, a2, a3, a4, a5], {
      ...baseCtx,
      providerProtocol: 'anthropic',
    });

    expect(out.slice(0, 4).map((m) => m.metadata.signature)).toEqual([
      undefined,
      undefined,
      undefined,
      'sig-4',
    ]);
    expect(out[4].metadata.signature).toBe('sig-5');
  });

  it('legacy 布尔复位标记不做协议门控', () => {
    const before = makeAssistantMsg('a1', {
      metadata: { signature: 'sig-old' },
    });
    const marker = makeAssistantMsg('a2', {
      metadata: { reasoningReplayReset: true },
    });

    const out = reasoningPolicyStep.apply([before, marker], {
      ...baseCtx,
      providerProtocol: 'gemini',
    });

    expect(out[0].metadata.signature).toBeUndefined();
  });

  it('replayLast 与复位标记同轮：复位边界仍然生效', () => {
    const before = makeAssistantMsg('a1', {
      metadata: { providerProtocol: 'anthropic', signature: 'sig-1' },
    });
    (before as any).turnId = 't2';
    const marker = makeAssistantMsg('a2', {
      metadata: {
        providerProtocol: 'anthropic',
        signature: 'sig-2',
        reasoningReplayReset: { protocol: 'anthropic', reason: 'reset' },
      },
    });
    (marker as any).turnId = 't2';

    const out = reasoningPolicyStep.apply([before, marker], {
      ...baseCtx,
      providerProtocol: 'anthropic',
      replayReasoningHistory: false,
      currentTurnId: 't2',
    });

    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[1].metadata.signature).toBe('sig-2');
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
    expect(block.content).toContain('image_view');
  });
});
