/**
 * 检索的「语义可用性」判定 —— REST 两个端点与 Agent 工具共用，避免三处各写一套。
 *
 * ## 为什么需要它
 *
 * 以前检索入口在拿不到嵌入模型时直接 `throw`，结果是：
 * - REST 返回 **500**（`all-exceptions.filter` 把非 HttpException 的 message 换成
 *   `Internal server error`，用户只看到一个红 toast）；
 * - Agent 拿到 `Embedding model not found` 的工具错误。
 *
 * 而关键词（FTS5/BM25）这条链路**从不依赖模型**，`hybridSearch` 也早已支持"没有
 * 语义结果"（`adjustWeights` 会把权重全给关键词）。所以正确的行为是**降级**而不是失败。
 *
 * ## 两种降级原因要分开
 *
 * - `no-model`：库是「仅关键词」模式（`embeddingModelId` 为空）或模型被删/停用
 *   —— 这是**稳态**，不需要每次告警；
 * - `embedding-failed`：模型在，但取向量失败（网络/密钥/超时/维度不对）
 *   —— 这是**临时故障**，值得告警，且用户应该知道这次结果只用了关键词。
 */

export type SearchDegradedReason = "no-model" | "embedding-failed";

export interface QueryEmbeddingOutcome {
  /** 可用于语义召回的查询向量；null 表示本次只走关键词 */
  embedding: number[] | null;
  /** null 表示语义正常可用 */
  reason: SearchDegradedReason | null;
}

export interface ResolveQueryEmbeddingParams {
  /** 知识库配置（只需要 embeddingModelId） */
  kb: { embeddingModelId?: string | null };
  query: string;
  /** `providerStore.findModel` 的薄封装（传函数便于单测） */
  findModel: (
    modelId: string,
  ) => { provider: { apiUrl?: string; apiKey?: string }; modelName: string } | undefined;
  /** `embeddingService.getEmbedding` 的薄封装 */
  embed: (
    text: string,
    apiUrl: string,
    apiKey: string,
    modelName: string,
  ) => Promise<number[]>;
  /** 取向量失败时的回调（打日志用，不抛） */
  onError?: (error: unknown, reason: SearchDegradedReason) => void;
}

/** 判定并（可选地）取查询向量；永不抛错 */
export async function resolveQueryEmbedding(
  params: ResolveQueryEmbeddingParams,
): Promise<QueryEmbeddingOutcome> {
  const modelId = (params.kb.embeddingModelId ?? "").trim();
  if (!modelId) {
    // 仅关键词模式：稳态，不打日志
    return { embedding: null, reason: "no-model" };
  }

  const model = params.findModel(modelId);
  if (!model) {
    return { embedding: null, reason: "no-model" };
  }

  try {
    const embedding = await params.embed(
      params.query,
      model.provider.apiUrl || "",
      model.provider.apiKey || "",
      model.modelName,
    );
    if (!embedding || embedding.length === 0) {
      // 空向量等同上游没给结果：按"取向量失败"处理，避免把空数组喂给 vec0
      params.onError?.(new Error("embedding returned empty vector"), "embedding-failed");
      return { embedding: null, reason: "embedding-failed" };
    }
    return { embedding, reason: null };
  } catch (error) {
    params.onError?.(error, "embedding-failed");
    return { embedding: null, reason: "embedding-failed" };
  }
}

/** 库是否为「仅关键词」模式（无嵌入模型） */
export function isKeywordOnlyKb(kb: { embeddingModelId?: string | null }): boolean {
  return !(kb.embeddingModelId ?? "").trim();
}
