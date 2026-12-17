/// <reference types="jest" />

import { resolveQueryEmbedding, isKeywordOnlyKb } from '../../src/modules/knowledge-base/kb-search-mode';

/**
 * 检索的语义可用性判定（纯函数）
 *
 * 这是「无模型 / 取向量失败 → 只用关键词」的唯一判定点，REST 与工具共用。
 * 三种情况必须区分干净：仅关键词（稳态）、模型不可用（稳态）、调用失败（临时故障）。
 */
describe('resolveQueryEmbedding', () => {
  const model = {
    provider: { apiUrl: 'http://x', apiKey: 'k' },
    modelName: 'm1',
  };

  it('库没配模型 → no-model，且不调用 embed', async () => {
    const embed = jest.fn();
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: '' },
      query: 'q',
      findModel: () => model,
      embed,
    });
    expect(out).toEqual({ embedding: null, reason: 'no-model' });
    expect(embed).not.toHaveBeenCalled();
  });

  it('模型解析不到（被删/停用）→ no-model', async () => {
    const embed = jest.fn();
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: 'p:gone' },
      query: 'q',
      findModel: () => undefined,
      embed,
    });
    expect(out).toEqual({ embedding: null, reason: 'no-model' });
    expect(embed).not.toHaveBeenCalled();
  });

  it('正常返回向量 → reason 为 null', async () => {
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: 'p:m1' },
      query: 'q',
      findModel: () => model,
      embed: async () => [0.1, 0.2, 0.3],
    });
    expect(out.reason).toBeNull();
    expect(out.embedding).toEqual([0.1, 0.2, 0.3]);
  });

  it('embed 抛错（网络/密钥/超时）→ embedding-failed 且不抛', async () => {
    const onError = jest.fn();
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: 'p:m1' },
      query: 'q',
      findModel: () => model,
      embed: async () => {
        throw new Error('502 bad gateway');
      },
      onError,
    });
    expect(out).toEqual({ embedding: null, reason: 'embedding-failed' });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'embedding-failed');
  });

  it('返回空向量也按失败处理（不能把空数组喂给 vec0）', async () => {
    const onError = jest.fn();
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: 'p:m1' },
      query: 'q',
      findModel: () => model,
      embed: async () => [],
      onError,
    });
    expect(out.reason).toBe('embedding-failed');
    expect(onError).toHaveBeenCalled();
  });

  it('modelId 只有空白字符也当成未配置（避免 `" "` 触发一次无效请求）', async () => {
    const embed = jest.fn();
    const out = await resolveQueryEmbedding({
      kb: { embeddingModelId: '   ' },
      query: 'q',
      findModel: () => model,
      embed,
    });
    expect(out.reason).toBe('no-model');
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('isKeywordOnlyKb', () => {
  it('空串 / null / undefined 都算仅关键词', () => {
    expect(isKeywordOnlyKb({ embeddingModelId: '' })).toBe(true);
    expect(isKeywordOnlyKb({ embeddingModelId: null })).toBe(true);
    expect(isKeywordOnlyKb({})).toBe(true);
  });

  it('有值则不是', () => {
    expect(isKeywordOnlyKb({ embeddingModelId: 'p:m' })).toBe(false);
  });
});
