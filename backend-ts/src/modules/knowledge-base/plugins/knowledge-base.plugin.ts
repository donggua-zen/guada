import { z } from "zod";
import { Logger, Injectable } from "@nestjs/common";
import * as path from "path";
import { PluginBase } from "../../plugins/base-plugin";
import { PluginContext } from "../../plugins/types/plugin.types";
import { ProviderFileStore } from '../../llm-core/provider-file.store';
import { KbMetaStore, normalizeFusionWeights } from "../kb-meta.store";
import { KBFileRepository } from "../kb-file.repository";
import { KBChunkRepository } from "../kb-chunk.repository";
import { KbSearchService } from "../kb-search.service";
import { EmbeddingService } from "../embedding.service";
import { resolveQueryEmbedding } from "../kb-search-mode";
import { KbFileService } from "../kb-file.service";
import { PluginApi } from "../../plugins/api/plugin-api";
import langZh from "./knowledge-base.lang.zh.json";
import langEn from "./knowledge-base.lang.en.json";

@Injectable()
export class KnowledgeBasePlugin extends PluginBase {
  private readonly logger = new Logger(KnowledgeBasePlugin.name);
  manifest = {
    id: "knowledge_base",
    name: "%knowledgeBase.name%",
    description: "%knowledgeBase.description%",
    version: "1.0.0",
    category: "core" as const,
    icon: "images/plugins/knowledge_base.svg",
  };

  constructor(
    private providerStore: ProviderFileStore,
    private kbMetaStore: KbMetaStore,
    private fileRepo: KBFileRepository,
    private chunkRepo: KBChunkRepository,
    private searchService: KbSearchService,
    private embeddingService: EmbeddingService,
    private kbFileService: KbFileService,
  ) {
    super();
  }

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const kbKit = api.registerToolKit({
      id: "knowledge_base",
      name: "%knowledgeBase.toolkitName%",
      description: "%knowledgeBase.toolkitDescription%",
      loadMode: "lazy",
      activator: "Use this toolkit to search knowledge base content when the user asks questions related to the knowledge base",
      handler: (ctx) => ({
        loadMode: ctx?.session?.sessionType === "bot" ? "eager" : ("lazy" as const),
      }),
    });

    kbKit.registerTool({
      name: "kb_search",
      description: "Search for relevant content in the knowledge base",
      inputSchema: z.object({
        knowledge_base_id: z.string().describe("Knowledge base ID"),
        query: z.string().describe("Search keyword or question"),
        top_k: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Number of results to return, default 5"),
        filter_file_id: z
          .string()
          .optional()
          .describe("Filter search scope by file ID"),
      }),
      execute: async (args, ctx) => {
        const { knowledge_base_id, query, top_k = 5, filter_file_id } = args;
        const kb = await this.kbMetaStore.getKb(knowledge_base_id);
        if (!kb) throw new Error("Knowledge base not found");

        // 构建过滤条件
        const filterOptions = filter_file_id
          ? { itemId: filter_file_id }
          : undefined;

        // 取查询向量；库未配模型或取向量失败都**降级为关键词检索**（不再抛错）。
        // 语义是增强项，关键词是底线——工具侧抛错会让 Agent 直接放弃这次检索。
        const { embedding: queryEmbedding, reason: degradedReason } =
          await resolveQueryEmbedding({
            kb,
            query,
            findModel: (id) => this.providerStore.findModel(id),
            embed: (text, apiUrl, apiKey, modelName) =>
              this.embeddingService.getEmbedding(text, apiUrl, apiKey, modelName),
            onError: (error) => {
              this.logger.warn(
                `kb_search 取向量失败，本次仅用关键词：${(error as any)?.message || error}`,
              );
            },
          });

        // 融合权重读知识库配置（此前硬编码 0.6/0.4，与 REST 的 0.3/0.7 分叉，
        // 同一次检索走 UI 与走 Agent 排序不同）。默认值见 kb-meta.store 的 DEFAULT_*_WEIGHT。
        const weights = normalizeFusionWeights(
          kb.semanticWeight,
          kb.keywordWeight,
        );

        // 执行混合搜索（当前库内检索，库即作用域）
        const results = await this.searchService.hybridSearch(
          knowledge_base_id,
          queryEmbedding,
          query,
          top_k,
          weights.semantic,
          weights.keyword,
          filterOptions,
        );

        // Agent 必须知道这次只有关键词命中，否则会把"没搜到"归因为内容不存在
        const degradedNote = degradedReason
          ? degradedReason === "no-model"
            ? "\n\n[semantic search unavailable: this knowledge base has no embedding model, results are keyword-only]"
            : "\n\n[semantic search unavailable: embedding request failed, results are keyword-only]"
          : "";

        if (results.length === 0) {
          return `No results found for: "${query}"${degradedNote}`;
        }

        const parts: string[] = [];
        results.forEach((result: any, i: number) => {
          const fileName = result.metadata?.fileName || "unknown";
          // file_id 必须给出来：否则 Agent 拿到一条命中后无法走到 kb_get_chunks
          // （它需要 file_id），只能先 kb_list_files 按文件名猜 id——多一跳，且常常不会做。
          const fileId = result.metadata?.fileId;
          const fileLabel = fileId ? `, file_id: ${fileId}` : "";
          // chunkIndex 可能为 null（老数据或 metadata 缺列），只在是数字时展示
          const chunkIndex = result.metadata?.chunkIndex;
          const chunkLabel =
            typeof chunkIndex === "number" ? `, chunk: ${chunkIndex}` : "";
          parts.push(
            `--- [${i + 1}] file: ${fileName}${fileLabel}${chunkLabel} ---`,
          );
          parts.push(result.content || "");
        });
        return parts.join("\n\n") + degradedNote;
      },
      display: {
        actionType: "kb_search",
        text: { executing: "%kb_search.executing%", completed: "%kb_search.completed%" },
        aggregate: { executing: "%kb_search.aggregate.executing%", completed: "%kb_search.aggregate.completed%" },
        argsKey: "query",
        icon: "search",
      },
      readOnly: true,
    });

    kbKit.registerTool({
      name: "kb_list_files",

      description: "List all files in the knowledge base",
      inputSchema: z.object({
        knowledge_base_id: z.string().describe("Knowledge base ID"),
        skip: z.number().int().min(0).optional().describe("Number of items to skip, default 0"),
        limit: z.number().int().min(1).optional().describe("Number of items to return, default 50"),
      }),
      execute: async (args, ctx) => {
        const { knowledge_base_id, skip = 0, limit = 50 } = args;
        const kb = await this.kbMetaStore.getKb(knowledge_base_id);
        if (!kb) throw new Error("Knowledge base not found");
        const { items: files, total } = await this.fileRepo.findByKnowledgeBaseId(
          knowledge_base_id,
          skip,
          limit,
        );
        if (files.length === 0) {
          return `No files in knowledge base: ${knowledge_base_id}`;
        }

        const lines: string[] = [`${total} files:`];
        for (const f of files as any[]) {
          const status =
            f.processingStatus === "completed"
              ? "completed"
              : `${f.processingStatus} ${f.progressPercentage}%`;
          lines.push(
            `  ${f.displayName} (id: ${f.id}, type: ${f.fileType}, ${Number(f.fileSize)} bytes, ${status}, ${f.totalChunks} chunks)`,
          );
        }
        const hasMore = skip + files.length < total;
        if (hasMore) {
          lines.push(
            `(${total - skip - files.length} more files. To continue: skip=${skip + files.length}, limit=${limit})`,
          );
        }
        return lines.join("\n");
      },
      display: {
        actionType: "kb_list",
        text: { executing: "%kb_list_files.executing%", completed: "%kb_list_files.completed%" },
        icon: "search",
      },
      readOnly: true,
    });

    kbKit.registerTool({
      name: "kb_get_chunks",

      description: "Get the chunked content of a file",
      inputSchema: z.object({
        knowledge_base_id: z.string().describe("Knowledge base ID"),
        file_id: z.string().describe("File ID"),
        skip: z.number().int().min(0).optional().describe("Number of chunks to skip, default 0"),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Number of chunks to return, default 10"),
      }),
      execute: async (args, ctx) => {
        const { file_id, skip = 0, limit = 10 } = args;
        // 条目在哪个库由调用方给出（每库一个 kb.db，点查询需要 kbId）
        const knowledgeBaseId = (args as any).knowledge_base_id as
          | string
          | undefined;
        if (!knowledgeBaseId) {
          throw new Error("knowledge_base_id is required");
        }
        const file = await this.fileRepo.findById(knowledgeBaseId, file_id);
        if (!file) throw new Error("File not found");

        // 检查文件处理状态
        if (file.processingStatus !== "completed") {
          throw new Error(`File is not ready, current status: ${file.processingStatus}`);
        }

        const chunks = await this.chunkRepo.findByItemId(
          knowledgeBaseId,
          file_id,
          skip,
          limit,
        );
        if (chunks.length === 0) {
          return `No chunks found for file: ${file_id}`;
        }

        const parts: string[] = [];
        chunks.forEach((c: any) => {
          parts.push(`--- [${c.chunkIndex}] tokens: ${c.tokenCount} ---`);
          parts.push(c.content || "");
        });
        return parts.join("\n\n");
      },
      display: {
        actionType: "kb_get_chunks",
        text: { executing: "%kb_get_chunks.executing%", completed: "%kb_get_chunks.completed%" },
        argsKey: "file_id",
        icon: "search",
      },
      readOnly: true,
    });

    kbKit.registerTool({
      name: "kb_add_document",

      description:
        "Add a text file at the specified path to the knowledge base, automatically performing chunking, vectorization, and storage",
      inputSchema: z.object({
        knowledge_base_id: z.string().describe("Knowledge base ID"),
        source_file_path: z
          .string()
          .describe("Source file path, can be an absolute path or a path relative to the working directory"),
        target_path: z.string().describe("Target storage path in the knowledge base, including the file name"),
      }),
      execute: async (args, ctx) => {
        const { knowledge_base_id, source_file_path, target_path } = args;

        // 解析源文件路径（支持相对路径和绝对路径）
        let resolvedSourcePath = source_file_path;
        if (!path.isAbsolute(source_file_path)) {
          resolvedSourcePath = path.resolve(process.cwd(), source_file_path);
        }

        try {
          const fileRecord = await this.kbFileService.addTextDocument(
            knowledge_base_id,
            resolvedSourcePath,
            target_path,
          );

          return `Document submitted for processing. file_id: ${fileRecord.id}, file_name: ${fileRecord.displayName}, status: ${fileRecord.processingStatus}`;
        } catch (error: any) {
          this.logger.error(`Failed to add document: ${error.message}`);
          throw new Error(`Failed to add document: ${error.message}`);
        }
      },
      display: {
        actionType: "kb_add_document",
        text: { executing: "%kb_add_document.executing%", completed: "%kb_add_document.completed%" },
        argsKey: "source_file_path",
        icon: "edit",
      },
      dangerLevel: "high",
    });

    // 知识库使用说明提示词（对应原 getPrompt 的详细说明），绑定到知识库工具包
    kbKit.registerPrompt({
      frequency: "REGULAR",

      description: "知识库工具使用说明",
      content: (context: PluginContext) => {
        const sessionType = context?.session.sessionType;
        // 辅助对话（side_chat）与主会话一样是可交互会话：保留知识库管理提示
        const isWebSession =
          !sessionType || sessionType === "web" || sessionType === "side_chat";
        const parts: string[] = [];

        parts.push(`# Knowledge Base Tool Instructions

You have the following knowledge base management tools available. You can proactively call them to query and utilize knowledge base content:

### 1. Knowledge Base Semantic Search (kb_search)
**When to use**:
- When the user asks questions related to the knowledge base
- When you need to find information on a specific topic
- When you want to verify whether relevant information exists in the knowledge base

### 2. Knowledge Base File List (kb_list_files)
**When to use**:
- When the user wants to know what files are in the knowledge base
- When you need to check the processing status of files
- When you need to obtain a file ID for further operations

### 3. Knowledge Base File Chunk Details (kb_get_chunks)
**When to use**:
- When the user wants to view the specific content of a file
- When you need to check chunk quality
- When you want to dive deeper into file details`);

        const usageSuggestions = `**Usage Suggestions**:
1. **Search first, then view**: Use \`kb_search\` first to find relevant content, then use \`kb_get_chunks\` to view the full chunks if necessary
2. **Pagination**: Use the \`limit\` and \`skip\` parameters of \`kb_get_chunks\` to page through chunks
3. **Error Handling**: If an error is returned, check whether the parameters are correct and whether the knowledge base/file exists`;

        if (isWebSession) {
          parts.push(`### 4. Add Document to Knowledge Base (kb_add_document)
**When to use**:
- When the user provides a file path and asks to save its content to the knowledge base
- When you need to add local documents (e.g., .txt, .md files) to the knowledge base
- When the user says something like "add this file to the knowledge base"

${usageSuggestions}
4. **Path Specification**: target_path should include the full relative path and file name. The system will automatically create the corresponding folder structure`);
        } else {
          parts.push(usageSuggestions);
        }

        return parts.join("\n");
      },
    });
  }
}
