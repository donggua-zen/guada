/**
 * 摘要调用失败分类（供压缩事件 errorKind 与重试分派共用）。
 *
 * 三类失败的重试语义完全不同（半截检查点不可用 → 直接判死；上游空响应 → 才值得重试）：
 * - SUMMARY_MAX_TOKENS：输出预算被打满（思考与正文共用 max_tokens）→ 半截检查点不可用，不重试。
 * - SUMMARY_EMPTY：上游确实产出了 token 但没有正文（如只有思考）→ 参数问题，不重试。
 * - SUMMARY_UPSTREAM_EMPTY：上游没给任何输出（无 usage / completionTokens=0，中转吞请求）→ 瞬时类，可重试。
 *
 * message 内保留 code，便于日志/事件检索（`toStepErrorInfo` 只透出 name/message）。
 */

/** 输出预算打满：截断的检查点不能落库 */
export class SummaryMaxTokensError extends Error {
  readonly code = 'SUMMARY_MAX_TOKENS';

  constructor(detail?: string) {
    super(
      `LLM summary truncated at the token cap (SUMMARY_MAX_TOKENS)` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'SummaryMaxTokensError';
  }
}

/** 有输出 token 但没有正文（持久类，重试同样结果） */
export class SummaryEmptyError extends Error {
  readonly code = 'SUMMARY_EMPTY';

  constructor(detail?: string) {
    super(
      `LLM summary provider returned empty content (SUMMARY_EMPTY)` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'SummaryEmptyError';
  }
}

/** 上游没有任何输出（瞬时类：中转吞请求/连接被提前关闭），可重试 */
export class SummaryUpstreamEmptyError extends Error {
  readonly code = 'SUMMARY_UPSTREAM_EMPTY';

  constructor(detail?: string) {
    super(
      `LLM summary provider returned empty content (SUMMARY_UPSTREAM_EMPTY)` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'SummaryUpstreamEmptyError';
  }
}
