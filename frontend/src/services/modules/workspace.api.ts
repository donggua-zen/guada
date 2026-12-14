import type { ApiContext } from "./api-context";
import type { WorkspaceNode } from "@/types/workspace";

export interface WorkspaceFileResponse {
  path: string;
  name: string;
  extension: string;
  size: number;
  content: string;
  mimeType: string;
  /** 是否为二进制（仅 sniff 请求会真正判定；普通请求恒为 false） */
  isBinary: boolean;
  /** 嗅探出的文本编码（iconv-lite 名称），未嗅探时为 'utf-8' */
  encoding?: string;
  /** 嗅探出的真实后缀（带点，如 '.png'）；未命中为 '' */
  detectedExtension?: string;
}

export interface WorkspaceApi {
  getWorkspaceTree(sessionId: string): Promise<{ tree: WorkspaceNode[]; truncated?: boolean }>;
  getWorkspaceChildren(sessionId: string, dirPath: string): Promise<{ children: WorkspaceNode[]; truncated?: boolean }>;
  getWorkspaceFile(
    sessionId: string,
    filePath: string,
    options?: { sniff?: boolean },
  ): Promise<WorkspaceFileResponse>;
  getWorkspaceRawFileUrl(sessionId: string, filePath: string): string;
  getWorkspaceHtmlPreviewUrl(sessionId: string, filePath: string): Promise<string>;
  deleteWorkspaceFile(sessionId: string, filePath: string): Promise<{ success: boolean; isDirectory?: boolean }>;
  saveWorkspaceFile(sessionId: string, filePath: string, content: string): Promise<{ success: boolean; path: string }>;
  disposeTerminal(terminalId: string): Promise<{ success: boolean; terminalId: string }>;
  renameWorkspaceFile(sessionId: string, filePath: string, newName: string): Promise<{ success: boolean; isDirectory?: boolean; newPath?: string }>;
}

export const workspaceApi: WorkspaceApi = {
  async getWorkspaceTree(this: ApiContext, sessionId: string) {
    return await this._request<{ tree: WorkspaceNode[]; truncated?: boolean }>(
      `/sessions/${sessionId}/workspace/tree`,
    );
  },

  async getWorkspaceChildren(this: ApiContext, sessionId: string, dirPath: string) {
    return await this._request<{ children: WorkspaceNode[]; truncated?: boolean }>(
      `/sessions/${sessionId}/workspace/children?path=${encodeURIComponent(dirPath)}`,
    );
  },

  async getWorkspaceFile(
    this: ApiContext,
    sessionId: string,
    filePath: string,
    options?: { sniff?: boolean },
  ) {
    // 相对路径 + 会话 Cookie：Web 与桌面协议（guada-app://app）都是同源
    // sniff=1：后缀不可信时让后端读文件头判定文本/二进制与真实格式（见 file-sniff.util）
    const sniffQuery = options?.sniff ? '&sniff=1' : '';
    return await this._request<WorkspaceFileResponse>(
      `/sessions/${sessionId}/workspace/file?path=${encodeURIComponent(filePath)}${sniffQuery}`,
    );
  },

  getWorkspaceRawFileUrl(this: ApiContext, sessionId: string, filePath: string) {
    // 浏览器自动携带 HttpOnly 会话 Cookie；URL 里没有凭据
    const baseUrl = this.baseURL.replace(/\/$/, '');
    return `${baseUrl}/sessions/${sessionId}/workspace/raw-file?path=${encodeURIComponent(filePath)}`;
  },

  /**
   * HTML 预览的 iframe 地址：iframe 拿不到会话 Cookie（也不该拿到），
   * 因此先用受保护的 preview-ticket 端点换一张短时效票据，再拼进路径。
   */
  async getWorkspaceHtmlPreviewUrl(this: ApiContext, sessionId: string, filePath: string) {
    const baseUrl = this.baseURL.replace(/\/$/, '');
    const { ticket } = await this._request<{ ticket: string; expiresAt: number }>(
      `/sessions/${sessionId}/workspace/preview-ticket`,
      { method: 'POST' },
    );
    // 保留目录分隔符（包括 Windows 工作区路径），相对引用会自然继承票据和文件所在目录。
    const encodedPath = filePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    // 静态桌面使用只代理预览文件、不带会话的独立协议。Web / Vite 仍走同源 HTTP。
    const previewOrigin = typeof window !== 'undefined' && window.location.protocol === 'guada-app:'
      ? 'guada-preview://app'
      : '';
    return `${previewOrigin}${baseUrl}/sessions/${sessionId}/workspace/html-preview/${encodeURIComponent(ticket)}/${encodedPath}`;
  },

  async deleteWorkspaceFile(this: ApiContext, sessionId: string, filePath: string) {
    return await this._request<{ success: boolean; isDirectory?: boolean }>(
      `/sessions/${sessionId}/workspace/file?path=${encodeURIComponent(filePath)}`,
      { method: "DELETE" },
    );
  },

  async renameWorkspaceFile(this: ApiContext, sessionId: string, filePath: string, newName: string) {
    return await this._request<{ success: boolean; isDirectory?: boolean; newPath?: string }>(
      `/sessions/${sessionId}/workspace/rename`,
      {
        method: "POST",
        data: { path: filePath, newName },
      },
    );
  },
  async saveWorkspaceFile(this: ApiContext, sessionId: string, filePath: string, content: string) {
    return await this._request<{ success: boolean; path: string }>(
      `/sessions/${sessionId}/workspace/file?path=${encodeURIComponent(filePath)}`,
      {
        method: "POST",
        data: { content },
      },
    );
  },

  async disposeTerminal(this: ApiContext, terminalId: string) {
    return await this._request<{ success: boolean; terminalId: string }>(`/terminal/${encodeURIComponent(terminalId)}`, {
      method: "DELETE",
    });
  },
};
