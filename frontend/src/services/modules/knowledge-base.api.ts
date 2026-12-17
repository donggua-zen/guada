import type { ApiContext } from "./api-context";
import type { PaginatedResponse } from "@/types/common";
import type { KnowledgeBase, KBFile } from "@/stores/knowledgeBase";

export interface KnowledgeBaseApi {
  fetchKnowledgeBases(): Promise<PaginatedResponse<KnowledgeBase>>;
  createKnowledgeBase(data: {
    name: string;
    description?: string;
    embeddingModelId: string;
    chunkMaxSize?: number;
    chunkOverlapSize?: number;
    chunkMinSize?: number;
    semanticWeight?: number;
    keywordWeight?: number;
  }): Promise<KnowledgeBase>;
  updateKnowledgeBase(kbId: string, data: Partial<KnowledgeBase>): Promise<KnowledgeBase>;
  deleteKnowledgeBase(kbId: string): Promise<{ success: boolean }>;
  getKnowledgeBase(kbId: string): Promise<KnowledgeBase>;
  fetchKBFiles(kbId: string, skip?: number, limit?: number): Promise<PaginatedResponse<KBFile>>;
  fetchKBFilesByParent(kbId: string, parentFolderId: string | null, skip?: number, limit?: number): Promise<PaginatedResponse<KBFile>>;
  fetchKBFilesByPath(kbId: string, relativePath: string | null, skip?: number, limit?: number): Promise<PaginatedResponse<KBFile>>;
  uploadKBFile(kbId: string, file: File): Promise<KBFile>;
  getKBFile(kbId: string, fileId: string): Promise<KBFile>;
  deleteKBFile(kbId: string, fileId: string): Promise<{ success: boolean }>;
  renameKBFile(kbId: string, fileId: string, newName: string): Promise<{ success: boolean; message: string; data: KBFile }>;
  moveKBFile(kbId: string, fileId: string, targetParentFolderId: string | null): Promise<{ success: boolean; message: string; data: KBFile }>;
  createKBFolder(kbId: string, folderName: string, parentFolderId?: string | null): Promise<KBFile>;
  getFileProcessingStatus(kbId: string, fileId: string): Promise<KBFile>;
  batchGetFileProcessingStatus(kbId: string, fileIds: string[]): Promise<KBFile[]>;
  retryKBFile(kbId: string, fileId: string): Promise<{ success: boolean; message: string }>;
  getKBFileChunks(kbId: string, fileId: string, skip?: number, limit?: number): Promise<KBChunk[]>;
  /** 原件直出 URL（原文预览 Tab 的 iframe/<img>/fetch 数据源；浏览器自动带会话 Cookie） */
  getKBFileRawUrl(kbId: string, fileId: string): string;
  /**
   * 按**相对路径**直出原件（后缀可带目录，逐段编码）。
   *
   * 用途：Markdown 预览的 `<base href>` —— 相对图片/链接交给浏览器解析，
   * 不需要"路径 → 条目 id"的反查。传空串得到的是库根目录地址（末尾带 `/`）。
   */
  getKBFileRawByPathUrl(kbId: string, relativePath?: string | null): string;
  /** 去重叠解析全文（docx/xlsx/OCR 图片等无原版面格式的回退预览数据源） */
  getKBFilePreviewText(kbId: string, fileId: string): Promise<KBPreviewText>;
  searchKnowledgeBase(kbId: string, query: string, topK?: number, filterFileId?: string): Promise<KBSearchResponse>;
  /** 补向量进度（从「仅关键词」启用模型后，后台为历史分块补向量） */
  getKBEmbeddingBackfill(kbId: string): Promise<KBBackfillStatus>;
}

/** 文件分块条目（GET files/:id/chunks） */
export interface KBChunk {
  id: string
  chunkIndex: number
  tokenCount?: number
  content: string
}

/** 去重叠解析全文（GET files/:id/preview-text） */
export interface KBPreviewText {
  text: string
  chunkCount: number
}

/** 搜索结果 metadata（后端 mergeMetadata 产物：分块快照元信息 + 条目当前信息 + chunkId/chunkIndex 定位列，其余键动态） */
export type KBSearchResultMetadata = {
  fileId?: string
  knowledgeBaseId?: string
  fileName?: string
  chunkIndex?: number | null
  [key: string]: unknown
}

/** 语义搜索结果条目（POST /:kbId/search；type 别名以获得隐式索引签名，可赋给索引签名消费方） */
export type KBSearchResult = {
  id?: string
  content: string
  fileName?: string
  fileId?: string
  semanticScore?: number
  keywordScore?: number
  finalScore?: number
  similarity?: number
  metadata?: KBSearchResultMetadata
}

/**
 * 检索响应。
 *
 * `degraded = true` 表示这次**只用了关键词**：知识库没配嵌入模型（`no-model`），
 * 或取查询向量失败（`embedding-failed`）。此时 `semanticScore` 无意义（恒 0）。
 */
export interface KBSearchResponse {
  results: KBSearchResult[]
  total?: number
  degraded?: boolean
  degradedReason?: 'no-model' | 'embedding-failed' | null
}

/** 补向量任务进度 */
export interface KBBackfillStatus {
  state: 'idle' | 'running' | 'done' | 'failed'
  done: number
  total: number
  failed: number
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

export const knowledgeBaseApi: KnowledgeBaseApi = {
  async fetchKnowledgeBases(this: ApiContext) {
    return await this._request("/knowledge-bases");
  },

  async createKnowledgeBase(this: ApiContext, data: {
    name: string;
    description?: string;
    embeddingModelId: string;
    chunkMaxSize?: number;
    chunkOverlapSize?: number;
    chunkMinSize?: number;
    semanticWeight?: number;
    keywordWeight?: number;
  }) {
    return await this._request("/knowledge-bases", {
      method: "POST",
      data: data,
    });
  },

  async updateKnowledgeBase(this: ApiContext, kbId: string, data: Partial<KnowledgeBase>) {
    return await this._request(`/knowledge-bases/${kbId}`, {
      method: "PUT",
      data,
    });
  },

  async deleteKnowledgeBase(this: ApiContext, kbId: string) {
    return await this._request(`/knowledge-bases/${kbId}`, {
      method: "DELETE",
    });
  },

  async getKnowledgeBase(this: ApiContext, kbId: string) {
    return await this._request(`/knowledge-bases/${kbId}`);
  },

  async fetchKBFiles(this: ApiContext, kbId: string, skip?: number, limit?: number) {
    const params = new URLSearchParams();
    if (skip !== undefined) params.append("skip", skip.toString());
    if (limit !== undefined) params.append("limit", limit.toString());

    const queryString = params.toString();
    const url = queryString
      ? `/knowledge-bases/${kbId}/files?${queryString}`
      : `/knowledge-bases/${kbId}/files`;

    return await this._request(url);
  },

  async fetchKBFilesByParent(this: ApiContext, kbId: string, parentFolderId: string | null, skip?: number, limit?: number) {
    const params = new URLSearchParams();
    if (parentFolderId !== null && parentFolderId !== undefined) {
      params.append("parentFolderId", parentFolderId);
    }
    if (skip !== undefined) params.append("skip", skip.toString());
    if (limit !== undefined) params.append("limit", limit.toString());

    const queryString = params.toString();
    const url = queryString
      ? `/knowledge-bases/${kbId}/files/by-parent?${queryString}`
      : `/knowledge-bases/${kbId}/files/by-parent`;

    return await this._request(url);
  },

  async fetchKBFilesByPath(this: ApiContext, kbId: string, relativePath: string | null, skip?: number, limit?: number) {
    const params = new URLSearchParams();
    if (relativePath !== null && relativePath !== undefined && relativePath !== "") {
      params.append("path", relativePath);
    }
    if (skip !== undefined) params.append("skip", skip.toString());
    if (limit !== undefined) params.append("limit", limit.toString());

    const queryString = params.toString();
    const url = queryString
      ? `/knowledge-bases/${kbId}/files/by-path?${queryString}`
      : `/knowledge-bases/${kbId}/files/by-path`;

    return await this._request(url);
  },

  async uploadKBFile(this: ApiContext, kbId: string, file: File) {
    const formData = new FormData();
    formData.append("file", file);

    try {
      return await this._request(`/knowledge-bases/${kbId}/files/upload`, {
        method: "POST",
        data: formData,
        headers: {
          "Content-Type": "multipart/form-data",
        },
      });
    } catch (error) {
      console.error("上传文件失败:", error);
      throw error;
    }
  },

  async getKBFile(this: ApiContext, kbId: string, fileId: string) {
    return await this._request(`/knowledge-bases/${kbId}/files/${fileId}`);
  },

  async deleteKBFile(this: ApiContext, kbId: string, fileId: string) {
    return await this._request(`/knowledge-bases/${kbId}/files/${fileId}`, {
      method: "DELETE",
    });
  },

  async renameKBFile(this: ApiContext, kbId: string, fileId: string, newName: string) {
    return await this._request<{ success: boolean; message: string; data: KBFile }>(
      `/knowledge-bases/${kbId}/files/${fileId}/rename`,
      {
        method: "POST",
        data: { newName },
      },
    );
  },

  async moveKBFile(this: ApiContext, kbId: string, fileId: string, targetParentFolderId: string | null) {
    return await this._request<{ success: boolean; message: string; data: KBFile }>(
      `/knowledge-bases/${kbId}/files/${fileId}/move`,
      {
        method: "POST",
        data: { targetParentFolderId },
      },
    );
  },

  async createKBFolder(this: ApiContext, kbId: string, folderName: string, parentFolderId: string | null = null) {
    return await this._request<KBFile>(`/knowledge-bases/${kbId}/files/folder`, {
      method: "POST",
      data: { folderName, parentFolderId },
    });
  },

  async getFileProcessingStatus(this: ApiContext, kbId: string, fileId: string) {
    return await this._request(
      `/knowledge-bases/${kbId}/files/${fileId}/status`,
    );
  },

  async batchGetFileProcessingStatus(this: ApiContext, kbId: string, fileIds: string[]) {
    return await this._request(`/knowledge-bases/${kbId}/files/status/batch`, {
      method: "POST",
      data: { fileIds: fileIds },
    });
  },

  async retryKBFile(this: ApiContext, kbId: string, fileId: string) {
    return await this._request(
      `/knowledge-bases/${kbId}/files/${fileId}/retry`,
      {
        method: "POST",
      },
    );
  },

  async getKBFileChunks(this: ApiContext, kbId: string, fileId: string, skip: number = 0, limit: number = 10) {
    return await this._request<KBChunk[]>(
      `/knowledge-bases/${kbId}/files/${fileId}/chunks?skip=${skip}&limit=${limit}`,
    );
  },

  async getKBEmbeddingBackfill(this: ApiContext, kbId: string) {
    return await this._request<KBBackfillStatus>(
      `/knowledge-bases/${kbId}/embedding-backfill`,
    );
  },

  getKBFileRawUrl(this: ApiContext, kbId: string, fileId: string) {
    const baseUrl = this.baseURL.replace(/\/$/, '');
    // 浏览器自动携带 HttpOnly 会话 Cookie；URL 里没有凭据
    return `${baseUrl}/knowledge-bases/${kbId}/files/${fileId}/raw`;
  },

  /**
   * 相对路径 → 原件 URL。
   *
   * **逐段编码**：目录分隔符不能编码（否则整串变成一个文件名），而每段里的
   * 空格/中文/# 必须编码，否则 base href 拼出来的地址会被浏览器截断。
   * 末尾恒带 `/`：这个地址是用作 `<base href>` 的**目录**基准。
   */
  getKBFileRawByPathUrl(this: ApiContext, kbId: string, relativePath?: string | null) {
    const baseUrl = this.baseURL.replace(/\/$/, '');
    const encoded = String(relativePath ?? '')
      .replace(/\\/g, '/')
      .split('/')
      .filter((segment) => segment && segment !== '.')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    return `${baseUrl}/knowledge-bases/${kbId}/files/raw/${encoded ? `${encoded}/` : ''}`;
  },

  async getKBFilePreviewText(this: ApiContext, kbId: string, fileId: string) {
    return await this._request<KBPreviewText>(
      `/knowledge-bases/${kbId}/files/${fileId}/preview-text`,
    );
  },

  async searchKnowledgeBase(this: ApiContext, kbId: string, query: string, topK: number = 5, filterFileId?: string) {
    return await this._request<KBSearchResponse>(`/knowledge-bases/${kbId}/search`, {
      method: "POST",
      data: {
        query,
        topK: topK,
        filterFileId: filterFileId,
      },
    });
  },
};
