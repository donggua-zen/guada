import { Injectable } from '@nestjs/common';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  isValidMcpServerId,
  McpFileStore,
  type McpServerRow,
} from '../../mcp-servers/mcp-file.store';
import { McpServerService } from '../../mcp-servers/mcp-server.service';
import { validateMcpServerYaml } from '../../mcp-servers/mcp-config.validator';
import {
  formatMcpApplyResult,
  formatMcpRefreshResult,
  formatMcpServerDetail,
  formatMcpServerList,
  formatMcpTestResult,
  formatMcpValidation,
  MCP_ADMIN_ERROR_MAX_CHARS,
  truncateText,
} from './mcp-admin.format';

/** 工具层错误：插件统一转成 `ERROR <code>: message` 文本 */
export class McpAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'McpAdminError';
  }
}

function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? 'unknown error');
  return truncateText(message, MCP_ADMIN_ERROR_MAX_CHARS);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * 个人助理 MCP 管理工具的服务层。
 *
 * 配置增删改仍由模型直接编辑 YAML；这里只做校验、应用、刷新工具与测试连接。
 * 所有输出都脱敏并限制长度，避免把 headers/env/args 中的密钥带进上下文。
 */
@Injectable()
export class AssistantMcpAdminService {
  constructor(
    private readonly mcpServer: McpServerService,
    private readonly store: McpFileStore,
  ) {}

  async listServers(): Promise<string> {
    try {
      await this.store.initialize();
      await this.store.reload();
      return formatMcpServerList(
        this.store.list(),
        this.store.getDirectory(),
        this.store.listLoadErrors(),
      );
    } catch (error) {
      throw new McpAdminError(
        'INTERNAL',
        `读取 MCP 配置目录失败：${errorMessage(error)}`,
      );
    }
  }

  async getServer(id: string): Promise<string> {
    this.assertId(id);
    await this.store.initialize();
    await this.store.reload();
    const row = this.store.getRow(id);
    if (!row) {
      throw new McpAdminError('NOT_FOUND', `MCP 服务器 "${id}" 不存在`);
    }
    return formatMcpServerDetail(row);
  }

  async validateServer(id?: string): Promise<string> {
    if (id !== undefined) {
      this.assertId(id);
      const file = await this.readConfigFile(id);
      const result = validateMcpServerYaml(file.content, id);
      if (file.extraWarning) result.warnings.push(file.extraWarning);
      return formatMcpValidation(id, result);
    }

    const dir = this.store.getDirectory();
    let entries: string[];
    try {
      const dirents = await fsp.readdir(dir, { withFileTypes: true });
      entries = dirents
        .filter((entry) => {
          if (!entry.isFile()) return false;
          const ext = path.extname(entry.name).toLowerCase();
          return ext === '.yaml' || ext === '.yml';
        })
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (isEnoent(error)) {
        return formatMcpValidation(
          undefined,
          { ok: true, errors: [], warnings: [] },
          0,
        );
      }
      throw new McpAdminError(
        'INTERNAL',
        `读取 MCP 配置目录失败：${errorMessage(error)}`,
      );
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    for (const file of entries) {
      const fileId = path.basename(file, path.extname(file));
      try {
        const content = await fsp.readFile(path.join(dir, file), 'utf8');
        const result = validateMcpServerYaml(content, fileId);
        errors.push(...result.errors.map((item) => `${file}: ${item}`));
        warnings.push(...result.warnings.map((item) => `${file}: ${item}`));
      } catch (error) {
        errors.push(`${file}: 读取失败（${errorMessage(error)}）`);
      }
    }

    return formatMcpValidation(
      undefined,
      { ok: errors.length === 0, errors, warnings },
      entries.length,
    );
  }

  async applyConfig(): Promise<string> {
    try {
      return formatMcpApplyResult(await this.mcpServer.reloadFromDisk());
    } catch (error) {
      throw new McpAdminError(
        'APPLY_FAILED',
        `应用 MCP 配置失败：${errorMessage(error)}`,
      );
    }
  }

  async refreshTools(id: string): Promise<string> {
    this.assertId(id);
    await this.reloadStore();
    this.assertExists(id);
    try {
      const row = await this.mcpServer.refreshTools(id);
      if (!row) {
        throw new Error('refreshTools returned no row');
      }
      return formatMcpRefreshResult(row);
    } catch (error) {
      throw new McpAdminError(
        'REFRESH_FAILED',
        `刷新 MCP 工具失败：${errorMessage(error)}`,
      );
    }
  }

  async testConnection(id: string): Promise<string> {
    this.assertId(id);
    await this.reloadStore();
    this.assertExists(id);
    try {
      const result = await this.mcpServer.testConnection(id);
      return formatMcpTestResult(id, result);
    } catch (error) {
      throw new McpAdminError(
        'CONNECTION_FAILED',
        `测试 MCP 连接失败：${errorMessage(error)}`,
      );
    }
  }

  private async reloadStore(): Promise<void> {
    await this.store.initialize();
    await this.store.reload();
  }

  private assertId(id: string): void {
    if (!isValidMcpServerId(id)) {
      throw new McpAdminError(
        'INVALID_ARGS',
        `非法 MCP 服务器 id：${id || '(empty)'}`,
      );
    }
  }

  private assertExists(id: string): McpServerRow {
    const row = this.store.getRow(id);
    if (!row) {
      throw new McpAdminError('NOT_FOUND', `MCP 服务器 "${id}" 不存在`);
    }
    return row;
  }

  /**
   * 按 id 找配置文件。同时存在 .yaml/.yml 时优先 .yaml 并给出 warning。
   */
  private async readConfigFile(
    id: string,
  ): Promise<{ content: string; extraWarning?: string }> {
    const dir = this.store.getDirectory();
    const yamlPath = path.join(dir, `${id}.yaml`);
    const ymlPath = path.join(dir, `${id}.yml`);

    let yamlContent: string | null = null;
    let ymlContent: string | null = null;

    try {
      yamlContent = await fsp.readFile(yamlPath, 'utf8');
    } catch (error) {
      if (!isEnoent(error)) {
        throw new McpAdminError(
          'INTERNAL',
          `读取 ${id}.yaml 失败：${errorMessage(error)}`,
        );
      }
    }

    try {
      ymlContent = await fsp.readFile(ymlPath, 'utf8');
    } catch (error) {
      if (!isEnoent(error)) {
        throw new McpAdminError(
          'INTERNAL',
          `读取 ${id}.yml 失败：${errorMessage(error)}`,
        );
      }
    }

    if (yamlContent !== null) {
      return {
        content: yamlContent,
        ...(ymlContent !== null
          ? { extraWarning: `同时存在 ${id}.yml；请只保留一个配置文件` }
          : {}),
      };
    }
    if (ymlContent !== null) {
      return { content: ymlContent };
    }
    throw new McpAdminError('NOT_FOUND', `MCP 服务器 "${id}" 的配置文件不存在`);
  }
}
