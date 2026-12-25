/**
 * 压缩失败分类：摘要调用自己的稳定码必须能映射到 errorKind，
 * 否则前端只能落到 unknown（本次 "empty content" 排查就因为分类缺失而误判为瞬时失败）。
 */
import { buildCompactionErrorRecord } from '../../src/modules/chat/compaction/compaction-error.util';
import {
  SummaryEmptyError,
  SummaryMaxTokensError,
  SummaryUpstreamEmptyError,
} from '../../src/modules/chat/compaction/summary-errors';
import { UpstreamRateLimitError } from '../../src/modules/llm-core/utils/upstream-errors';

/// <reference types="jest" />

describe('buildCompactionErrorRecord', () => {
  const opts = { trigger: 'auto' as const, tier: 'llm' as const };

  it.each([
    [new SummaryMaxTokensError('finishReason=length'), 'summary_truncated'],
    [new SummaryEmptyError('completionTokens=300'), 'summary_empty'],
    [new SummaryUpstreamEmptyError('usage=none'), 'summary_upstream_empty'],
  ])('摘要错误码映射到 errorKind：%#', (error, expected) => {
    const record = buildCompactionErrorRecord(error, opts);
    expect(record.errorKind).toBe(expected);
    expect(record.error).toContain((error as { code: string }).code);
  });

  it('上游错误分类不受影响（429 → rate_limited）', () => {
    const record = buildCompactionErrorRecord(
      new UpstreamRateLimitError('429 rate limited'),
      opts,
    );
    expect(record.errorKind).toBe('rate_limited');
    expect(record.status).toBe(429);
  });

  it('未知错误保持 unknown', () => {
    expect(buildCompactionErrorRecord(new Error('boom'), opts).errorKind).toBe('unknown');
  });
});
