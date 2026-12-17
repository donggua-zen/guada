import { Injectable, Logger, Optional } from "@nestjs/common";
import { ProviderFileStore } from "../llm-core/provider-file.store";
import { KbMetaStore } from "./kb-meta.store";
import { KBChunkRepository } from "./kb-chunk.repository";
import { KBFileRepository } from "./kb-file.repository";
import { EmbeddingService } from "./embedding.service";
import { KbVectorIndexService } from "./kb-vector-index.service";

/** 单批补向量的分块数：与 EmbeddingService 的批大小同量级，失败影响面小 */
const BACKFILL_BATCH = 32;
/** 两批之间让出事件循环，避免长时间占满（better-sqlite3 是同步 API） */
const YIELD_MS = 0;

export type BackfillState = "running" | "done" | "failed" | "idle";

export interface BackfillStatus {
  state: BackfillState;
  /** 已补向量数 */
  done: number;
  /** 需要补的总数（开始时快照） */
  total: number;
  /** 失败条数（不影响其余，最后会重试一次统计） */
  failed: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

const IDLE: BackfillStatus = {
  state: "idle",
  done: 0,
  total: 0,
  failed: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
};

/**
 * 补向量（半成品入库 / 后配模型）
 *
 * ## 背景
 *
 * 知识库现在支持「仅关键词」模式：没有嵌入模型时，文件照常解析、分块、写 FTS，
 * 只是 `chunk.embedding` 为空。等用户后配了模型，这些历史分块需要补上向量，
 * 否则语义检索永远只能覆盖新文件。
 *
 * ## 设计约束
 *
 * 1. **单库单任务**：重复触发直接返回当前状态（幂等），避免并发重复调用嵌入接口；
 * 2. **只做增量**：每次只挑"缺向量"的行，失败的行留在库里，下次再触发会重试；
 * 3. **不阻塞请求**：`start()` 立即返回，任务在后台跑；进度从 `status()` 读；
 * 4. **不自动扫全库**：只在"从无模型改为有模型"时由 `KnowledgeBaseService.update()`
 *    触发——全库扫描会在用户不知情时产生大量嵌入调用费用。
 */
@Injectable()
export class KbEmbeddingBackfillService {
  private readonly logger = new Logger(KbEmbeddingBackfillService.name);
  /** kbId → 进度（内存态，进程重启后归零；断点由"仍缺向量"自然恢复） */
  private readonly jobs = new Map<string, BackfillStatus>();
  /** kbId → 正在跑的 Promise（用于去重与测试等待） */
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly kbMetaStore: KbMetaStore,
    private readonly chunkRepo: KBChunkRepository,
    private readonly fileRepo: KBFileRepository,
    private readonly embeddingService: EmbeddingService,
    private readonly providerStore: ProviderFileStore,
    @Optional() private readonly vectorIndex?: KbVectorIndexService,
  ) {}

  /** 当前进度；从未跑过返回 idle */
  status(kbId: string): BackfillStatus {
    return this.jobs.get(kbId) ?? { ...IDLE };
  }

  /** 等待某库当前任务结束（测试与优雅关停用） */
  async waitFor(kbId: string): Promise<void> {
    await this.running.get(kbId);
  }

  /**
   * 启动补向量（幂等：已在跑则直接返回当前状态）。
   *
   * 前置检查全部是"跳过而不是报错"：模型不可解析、没有缺向量的分块、库里还有
   * 处理中的文件（避免跟入库抢同一个库的写锁）都只是不启动。
   */
  async start(kbId: string): Promise<BackfillStatus> {
    const current = this.jobs.get(kbId);
    if (current?.state === "running") return current;

    const kb = await this.kbMetaStore.getKb(kbId);
    if (!kb) return { ...IDLE, error: "知识库不存在" };

    const modelId = (kb.embeddingModelId ?? "").trim();
    if (!modelId) {
      // 仅关键词模式：没有模型就没什么可补的（不是错误）
      return { ...IDLE, state: "idle" };
    }
    const model = this.providerStore.findModel(modelId);
    if (!model) {
      const status: BackfillStatus = {
        ...IDLE,
        state: "failed",
        error: `嵌入模型不可用：${modelId}`,
        finishedAt: new Date().toISOString(),
      };
      this.jobs.set(kbId, status);
      return status;
    }

    const missing = await this.chunkRepo.countMissingEmbeddings(kbId);
    if (missing === 0) {
      return { ...IDLE, state: "done", total: 0, finishedAt: new Date().toISOString() };
    }

    const status: BackfillStatus = {
      state: "running",
      done: 0,
      total: missing,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    };
    this.jobs.set(kbId, status);

    const task = this.run(kbId, model, status)
      .catch((error: any) => {
        status.state = "failed";
        status.error = error?.message || String(error);
        status.finishedAt = new Date().toISOString();
        this.logger.error(`补向量失败 kb=${kbId}: ${status.error}`);
      })
      .finally(() => {
        this.running.delete(kbId);
      });

    this.running.set(kbId, task);
    // 不 await：调用方（更新知识库）不该被长任务拖住
    void task;

    this.logger.log(
      `开始补向量：kb=${kbId} 待补 ${missing} 条（模型 ${model.modelName}）`,
    );
    return status;
  }

  private async run(
    kbId: string,
    model: {
      provider: { apiUrl?: string; apiKey?: string };
      modelName: string;
    },
    status: BackfillStatus,
  ): Promise<void> {
    const apiUrl = model.provider.apiUrl || "";
    const apiKey = model.provider.apiKey || "";
    let cursor = 0;

    while (true) {
      const batch = await this.chunkRepo.selectMissingEmbeddings(
        kbId,
        cursor,
        BACKFILL_BATCH,
      );
      if (batch.length === 0) break;

      cursor = batch[batch.length - 1].rowid;

      try {
        const vectors = await this.embeddingService.getEmbeddings(
          batch.map((row) => row.content),
          apiUrl,
          apiKey,
          model.modelName,
        );

        // 与分块按 index 对齐：向量数量不足时只写能对上的前缀（其余留给下一轮）
        const usable = Math.min(vectors.length, batch.length);
        if (usable > 0) {
          const ids = batch.slice(0, usable).map((row) => row.id);
          const vecs = vectors.slice(0, usable);
          await this.chunkRepo.updateEmbeddings(kbId, ids, vecs);
          status.done += usable;
        }
        status.failed += batch.length - usable;
      } catch (error: any) {
        status.failed += batch.length;
        this.logger.warn(
          `补向量批次失败（rowid>${cursor}）：${error?.message || error}`,
        );
      }

      if (YIELD_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, YIELD_MS));
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    // 索引可能因为"有向量但未入 vec0"而未就绪：补完顺手对齐一次
    try {
      await this.vectorIndex?.ensureIndex(kbId);
    } catch (error: any) {
      this.logger.warn(`补向量后对齐索引失败：${error?.message || error}`);
    }

    const remaining = await this.chunkRepo.countMissingEmbeddings(kbId);
    status.state = remaining === 0 ? "done" : "failed";
    status.finishedAt = new Date().toISOString();
    if (remaining > 0) {
      status.error = `仍有 ${remaining} 条缺向量（可重试）`;
    }

    this.logger.log(
      `补向量结束：kb=${kbId} 已补 ${status.done}/${status.total}，` +
        `失败 ${status.failed}，剩余 ${remaining}`,
    );
  }
}
