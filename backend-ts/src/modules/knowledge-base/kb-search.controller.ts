import {
  Controller,
  Post,
  Get,
  Param,
  Query,
  Body,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ProviderFileStore } from '../llm-core/provider-file.store';
import { KbMetaStore, normalizeFusionWeights } from "./kb-meta.store";
import { KbSearchService, SearchResult } from "./kb-search.service";
import { EmbeddingService } from "./embedding.service";
import { resolveQueryEmbedding, type SearchDegradedReason } from "./kb-search-mode";

@Controller("knowledge-bases/:kb_id/search")
export class KbSearchController {
  private readonly logger = new Logger(KbSearchController.name);

  constructor(
    private providerStore: ProviderFileStore,
    private kbMetaStore: KbMetaStore,
    private searchService: KbSearchService,
    private embeddingService: EmbeddingService,
  ) {}

  /**
   * 取查询向量，**失败即降级**（不再 500）。
   *
   * 语义召回是增强项，关键词是底线：库没配模型、模型被删、或嵌入接口超时，
   * 都应该继续用关键词出结果，并通过 `degraded/degradedReason` 告诉调用方。
   */
  private async resolveEmbedding(
    kb: { embeddingModelId?: string | null },
    query: string,
  ) {
    return resolveQueryEmbedding({
      kb,
      query,
      findModel: (id) => this.providerStore.findModel(id),
      embed: (text, apiUrl, apiKey, modelName) =>
        this.embeddingService.getEmbedding(text, apiUrl, apiKey, modelName),
      onError: (error, reason) => {
        if (reason === "embedding-failed") {
          this.logger.warn(
            `取查询向量失败，本次仅用关键词：${(error as any)?.message || error}`,
          );
        }
      },
    });
  }

  @Post()
  async searchKnowledgeBase(
    @Param("kb_id") kbId: string,
    @Body() searchRequest: any,
  ) {
    const kb = await this.kbMetaStore.getKb(kbId);
    if (!kb) {
      throw new NotFoundException("知识库不存在");
    }

    // 按文件过滤的字段名兼容：
    // 前端 `knowledge-base.api.ts` 一直发 camelCase `filterFileId`，而这里历史实现读
    // snake_case `filter_file_id` —— 两边对不上，导致「按文件过滤」这个功能端到端失效
    // （静默不生效，不报错）。两个名字都认，且以 camelCase 为准。
    const filterFileId =
      searchRequest.filterFileId ?? searchRequest.filter_file_id;
    const filterOptions = filterFileId ? { itemId: filterFileId } : undefined;

    const { embedding: queryEmbedding, reason } = await this.resolveEmbedding(
      kb,
      searchRequest.query,
    );

    // 融合权重：**以知识库配置为默认**，请求体可覆盖。
    // 此前这里写死 0.3/0.7，而 Agent 工具写死 0.6/0.4，同一次检索走 UI 与走 Agent
    // 会得到不同排序。现在两处都读 kb.json，默认值来自 DEFAULT_*_WEIGHT。
    const weights = normalizeFusionWeights(
      searchRequest.semanticWeight ?? kb.semanticWeight,
      searchRequest.keywordWeight ?? kb.keywordWeight,
    );

    const results = await this.searchService.hybridSearch(
      kbId,
      queryEmbedding,
      searchRequest.query,
      searchRequest.topK || 5,
      weights.semantic,
      weights.keyword,
      filterOptions,
      searchRequest.enableBM25Rerank ?? true, // 是否启用 BM25 重排，默认 true
    );

    const formattedResults = results.map((result: SearchResult) => ({
      content: result.content,
      metadata: result.metadata,
      similarity: result.score || 0.0, // 最终融合分数
      fileName: result.metadata?.fileName,
      semanticScore: result.semanticScore || 0, // 语义分数（仅关键词模式下恒 0）
      keywordScore: result.bm25Score || 0, // 关键词分数
      finalScore: result.score || 0, // 最终分数
    }));

    return {
      query: searchRequest.query,
      results: formattedResults,
      total: formattedResults.length,
      /** 本次是否只用了关键词（true 时 semanticScore 无意义） */
      degraded: reason !== null,
      degradedReason: reason as SearchDegradedReason | null,
    };
  }

  /**
   * 语义检索自检端点（仅供排查，前端未使用）。
   *
   * 保持"只看语义"的语义：降级时返回空结果 + 原因，而不是 500。
   */
  @Get("test")
  async testSearch(
    @Param("kb_id") kbId: string,
    @Query("query") query: string,
  ) {
    const kb = await this.kbMetaStore.getKb(kbId);
    if (!kb) {
      throw new NotFoundException("知识库不存在");
    }

    const { embedding: queryEmbedding, reason } = await this.resolveEmbedding(
      kb,
      query,
    );

    const results = queryEmbedding
      ? await this.searchService.semanticSearch(kbId, queryEmbedding, 5)
      : [];

    return {
      query,
      results_count: results.length,
      results,
      degraded: reason !== null,
      degradedReason: reason as SearchDegradedReason | null,
    };
  }
}
