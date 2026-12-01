/**
 * provider prompt usage 的可信判据（上下文占用锚点）。
 *
 * 全零 usage 不是可信真值：上游可能没填字段，或聚合层在终止事件先发出去后
 * 才拿到 usage（chat 上游按 include_usage 规范把 usage 放在 finish_reason 之后），
 * 客户端收到的就是 0。把 0 当占用锚点会让上下文占用塌成 0（history 68 万、
 * usedTokens 0），所以锚点判据必须是「有限且 > 0」。
 *
 * 本判据有三处消费：实时快照（jsonl-session-context）、冷回放（replayer）、
 * 历史视图锚点查找（findUsageAnchor）。三处必须同式，否则冷启动会重新塌陷。
 */

/** provider promptTokens 是否可信：有限且 > 0。 */
export function isUsablePromptTokens(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/** 消息 metadata 是否携带可信的 provider prompt usage。 */
export function hasProviderPromptUsage(metadata: unknown): boolean {
  const usage = (
    metadata as { usage?: { promptTokens?: unknown } } | null | undefined
  )?.usage;
  return isUsablePromptTokens(usage?.promptTokens);
}
