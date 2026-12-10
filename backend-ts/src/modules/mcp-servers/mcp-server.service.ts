import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { McpClientService } from "../../common/mcp/mcp-client.service";
import { McpConnectionManager } from "../../common/mcp/mcp-connection-manager.service";
import {
  classifyMcpSpawnError,
  describeMcpSpawnError,
} from "../../common/mcp/mcp-spawn-error";
import {
  McpFileStore,
  type McpLoadError,
  type McpServerConfig,
} from "./mcp-file.store";
import { PluginManager } from "../plugins/plugin.manager";
import { findToolNameConflicts } from "./mcp-tool-name";

/** 外部手改 YAML 后重载配置的结果 */
export interface McpReloadResult {
  servers: number;
  enabled: number;
  /** 已释放连接（删除、禁用或传输配置变化）的服务器 id */
  invalidated: string[];
  /** 需要重新抓取工具列表的服务器 id */
  needsRefresh: string[];
  /** 无法解析的 YAML 文件 */
  errors: McpLoadError[];
}

/**
 * 传输配置签名：只有影响连接/工具集合的字段变化才需要释放连接并重抓工具。
 * 名称、描述、enabled、timeoutMs 不影响工具集合。
 */
function transportSignature(config: McpServerConfig): string {
  return JSON.stringify({
    url: config.url,
    type: config.type,
    headers: config.headers,
    command: config.command,
    args: config.args,
    env: config.env,
    cwd: config.cwd,
  });
}

@Injectable()
export class McpServerService {
  private readonly logger = new Logger(McpServerService.name);

  constructor(
    private mcpStore: McpFileStore,
    private mcpClient: McpClientService,
    private pluginManager: PluginManager,
    private connections: McpConnectionManager,
  ) {}

  /**
   * 验证 MCP 服务器配置
   */
  private validateServerConfig(
    url: string,
    headers?: Record<string, any>,
    type?: string,
    command?: string,
    timeoutMs?: any,
  ): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];

    // 推断传输类型：当 type 未设置但 command 存在时，推断为 stdio
    // 兼容标准 MCP 配置格式（Claude Desktop / Cursor 不写 type 字段）
    const effectiveType = type || (command ? "stdio" : undefined);

    if (effectiveType === "stdio") {
      // stdio 协议：验证 command
      if (!command) {
        errors.push("Command is required for stdio protocol");
      }
    } else {
      // HTTP 协议（sse / streamableHttp）：验证 URL
      if (!url) {
        errors.push("URL is required");
      } else {
        try {
          new URL(url);
        } catch {
          errors.push("Invalid URL format");
        }
      }
    }

    // 验证 headers 格式
    if (headers && typeof headers === "object") {
      for (const [key, value] of Object.entries(headers)) {
        if (typeof value !== "string") {
          errors.push(`Header '${key}' value must be a string`);
        }
      }
    }

    // 验证单次调用超时：仅在显式给出时校验，未设置（null/undefined/空串）= 用 SDK 默认
    if (timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== "") {
      const n = typeof timeoutMs === "string" ? Number(timeoutMs) : timeoutMs;
      if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
        errors.push("timeoutMs must be a positive number of milliseconds");
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * 从 MCP 服务器获取工具列表
   *
   * @param serverId 已落盘的服务器 id；创建流程中尚未落盘时为 undefined
   */
  private async fetchToolsFromServer(
    serverUrl: string | null,
    headers: Record<string, any> | null,
    type?: string,
    command?: string,
    args?: any[],
    env?: Record<string, string>,
    cwd?: string,
    serverId?: string,
  ): Promise<Record<string, any>> {
    try {
      this.logger.log(
        `Attempting to fetch tools from: ${serverUrl || command}`,
      );

      const toolsDict = await this.mcpClient.listTools(
        {
          url: serverUrl || undefined,
          headers: headers || undefined,
          type: type as "sse" | "streamableHttp" | "stdio" | undefined,
          command,
          args,
          env,
          cwd,
        },
        { serverId },
      );

      if (Object.keys(toolsDict).length > 0) {
        this.logger.log(
          `Successfully fetched ${Object.keys(toolsDict).length} tools from ${serverUrl || command}`,
        );
      } else {
        this.logger.warn(
          `No tools found at ${serverUrl || command}. You can manually configure tools later.`,
        );
      }

      return toolsDict;
    } catch (error: any) {
      // spawn ENOENT（命令不存在）单独成类：错误被吞成空表后 refreshTools 只会抛
      // 一段与真实原因无关的 4 条文案。这里转抛 BadRequestException——它的 message
      // 能穿过全局异常过滤器原样到达前端，且 openConnection 已在 message 里追加了
      // 可读安装提示（见 mcp-spawn-error.ts）。
      const spawnInfo = classifyMcpSpawnError(error);
      if (spawnInfo) {
        throw new BadRequestException(
          `Failed to fetch tools: ${describeMcpSpawnError(spawnInfo)}`,
        );
      }

      // 提取更详细的错误信息
      let errorMessage = error.message;
      const originalError = (error as any).originalError;
      
      if (originalError) {
        // 检查是否是认证错误
        if (errorMessage.includes("InvalidApiKey") || 
            errorMessage.includes("401") || 
            errorMessage.includes("Unauthorized")) {
          this.logger.error(
            `Authentication failed for ${serverUrl || command}. Please check your API key in headers.`,
          );
        } else if (errorMessage.includes("content type") || 
                   errorMessage.includes("Unexpected")) {
          this.logger.warn(
            `Server ${serverUrl || command} returned an unexpected response format. This may be a compatibility issue.`,
          );
        } else {
          this.logger.warn(
            `Failed to automatically fetch tools from ${serverUrl || command}: ${errorMessage}`,
          );
        }
      } else {
        this.logger.warn(
          `Failed to automatically fetch tools from ${serverUrl || command}: ${errorMessage}`,
        );
      }
      
      this.logger.log(
        "Server will be created without tools. You can refresh tools manually later via API.",
      );
      return {};
    }
  }

  async getAllServers() {
    await this.mcpStore.initialize();
    const servers = this.mcpStore.list();
    return {
      items: servers,
      size: servers.length,
    };
  }

  async getServerById(id: string) {
    await this.mcpStore.initialize();
    const server = this.mcpStore.getRow(id);
    if (!server) throw new Error("MCP Server not found");
    return server;
  }

  /**
   * 外部手改 YAML 后重载配置并应用。
   *
   * 与 create/update/delete 的写路径不同：这里不回写 YAML，只让磁盘上的改动
   * 进入内存缓存并刷新插件注册。删除、禁用、传输配置变化会立刻释放旧连接；
   * 传输配置变化还会清掉 tools 缓存，避免插件继续暴露旧工具，直到显式 refresh。
   */
  async reloadFromDisk(): Promise<McpReloadResult> {
    await this.mcpStore.initialize();

    const beforeRows = this.mcpStore.list();
    const before = new Map(
      beforeRows.map((row) => [
        row.id,
        { enabled: row.enabled, signature: transportSignature(row) },
      ]),
    );

    await this.mcpStore.reload();

    const afterRows = this.mcpStore.list();
    const afterById = new Map(afterRows.map((row) => [row.id, row]));
    const invalidated = new Set<string>();
    const needsRefresh = new Set<string>();

    for (const [id, prev] of before) {
      const next = afterById.get(id);
      if (!next) {
        invalidated.add(id);
        await this.mcpStore.clearTools(id);
        continue;
      }

      if (prev.enabled && !next.enabled) {
        invalidated.add(id);
      }

      if (prev.signature !== transportSignature(next)) {
        invalidated.add(id);
        await this.mcpStore.clearTools(id);
        needsRefresh.add(id);
      }
    }

    for (const next of afterRows) {
      if (!next.tools || Object.keys(next.tools).length === 0) {
        needsRefresh.add(next.id);
      }
    }

    for (const id of invalidated) {
      await this.connections.invalidate(id);
    }

    await this.pluginManager.reloadPlugin("mcp");

    return {
      servers: afterRows.length,
      enabled: afterRows.filter((row) => row.enabled).length,
      invalidated: Array.from(invalidated),
      needsRefresh: Array.from(needsRefresh),
      errors: this.mcpStore.listLoadErrors(),
    };
  }

  async createServer(data: any) {
    // 推断传输类型：当 type 未设置但 command 存在时，推断为 stdio
    const effectiveType = data.type || (data.command ? "stdio" : undefined);

    // 验证配置
    const validation = this.validateServerConfig(data.url, data.headers, effectiveType, data.command, data.timeoutMs);
    if (!validation.valid) {
      throw new Error(`Invalid server configuration: ${validation.errors.join(", ")}`);
    }

    // 1. 先抓工具列表（失败不阻塞创建，见 fetchToolsFromServer）。
    //    放在落盘之前，是为了能在写入前做工具名冲突校验并直接报错。
    const toolsDict = await this.fetchToolsForCreate(data, effectiveType);

    // 2. 工具名冲突校验：工具名不含服务器命名空间，与已有服务器重名时无法共存
    this.assertNoToolNameConflicts(null, toolsDict);

    // 3. 创建服务器记录
    const server = await this.mcpStore.create({
      name: data.name,
      url: data.url || null,
      type: effectiveType || null, // 保存协议类型（含推断结果）
      description: data.description ?? null,
      headers: data.headers || null,
      command: data.command || null,
      args: data.args || null,
      env: data.env || null,
      cwd: data.cwd || null,
      timeoutMs: data.timeoutMs ?? null,
      enabled: data.enabled !== undefined ? data.enabled : true,
    });

    // 4. 落工具缓存
    if (Object.keys(toolsDict).length > 0) {
      await this.mcpStore.writeTools(server.id, toolsDict);
      this.logger.log(
        `Fetched ${Object.keys(toolsDict).length} tools for MCP server: ${server.name}`,
      );
    }

    // 5. 刷新插件注册，使新工具立即可用
    await this.pluginManager.reloadPlugin("mcp");

    return this.mcpStore.getRow(server.id) ?? server;
  }

  /**
   * 取待创建服务器的工具列表（按传输类型分支）。
   *
   * `fetchToolsFromServer` 自身吞掉错误并返回 `{}`——抓取失败只记日志、不阻塞创建，
   * 所以这里不重复兜错。返回 `{}` 时后续的冲突校验自然无命中。
   */
  private async fetchToolsForCreate(
    data: any,
    effectiveType?: string,
  ): Promise<Record<string, any>> {
    if (effectiveType === "stdio" && data.command) {
      // stdio 协议
      return this.fetchToolsFromServer(
        null,
        null,
        data.type,
        data.command,
        data.args,
        data.env,
        data.cwd,
      );
    }
    if (data.url) {
      // HTTP 协议
      const headers = (data.headers as Record<string, any>) || {};
      return this.fetchToolsFromServer(data.url, headers, data.type);
    }
    return {};
  }

  /**
   * 校验待写入的工具名是否已被其它**已启用**服务器占用。
   *
   * 重名工具无法共存：模型可见的工具名不含服务器命名空间，两条同名 function 会让
   * 发给供应商的 tools 数组非法，整轮请求被拒——所以在配置阶段就拦住。
   *
   * @param selfId 自身服务器 id（创建时为 null，尚未落盘）
   * @param tools 待写入的工具表（原始名 → schema）
   */
  private assertNoToolNameConflicts(
    selfId: string | null,
    tools: Record<string, any>,
  ): void {
    const others = this.mcpStore
      .list()
      .filter((s) => s.enabled && s.id !== selfId);
    const conflicts = findToolNameConflicts(tools, others);
    if (conflicts.length === 0) return;

    const detail = conflicts
      .map((c) => `「${c.tool}」已由服务器 ${c.ownerServerId} 提供`)
      .join("；");
    throw new BadRequestException(
      `MCP 工具名与已有服务器冲突：${detail}。工具名不含服务器命名空间，同名工具无法共存；请先在其中一个服务器上重命名该工具。`,
    );
  }

  async updateServer(id: string, data: any) {
    await this.mcpStore.initialize();
    // 获取当前服务器信息并验证归属权
    const currentServer = this.mcpStore.getRow(id);
    if (!currentServer) {
      throw new Error("MCP Server not found or unauthorized");
    }

    // 如果更新了 URL、headers 或 type，验证新配置
    if (data.url !== undefined || data.headers !== undefined || data.type !== undefined || data.timeoutMs !== undefined) {
      const urlToValidate = data.url !== undefined ? data.url : currentServer.url;
      const headersToValidate = data.headers !== undefined ? data.headers : currentServer.headers;
      const typeToValidate = data.type !== undefined ? data.type : currentServer.type;
      const commandToValidate = data.command !== undefined ? data.command : currentServer.command;
      const timeoutToValidate = data.timeoutMs !== undefined ? data.timeoutMs : currentServer.timeoutMs;
      const validation = this.validateServerConfig(urlToValidate, headersToValidate, typeToValidate, commandToValidate, timeoutToValidate);
      if (!validation.valid) {
        throw new Error(`Invalid server configuration: ${validation.errors.join(", ")}`);
      }
    }

    // 检查是否需要重新获取工具列表
    let needRefreshTools = false;

    // 计算合并后的有效值（用于后续工具刷新）
    const effectiveCommand = data.command !== undefined ? data.command : currentServer.command;
    // 推断传输类型：当 type 未设置但 command 存在时，推断为 stdio
    const effectiveType = (data.type !== undefined ? data.type : currentServer.type) || (effectiveCommand ? "stdio" : undefined);
    const effectiveArgs = data.args !== undefined ? data.args : currentServer.args;
    const effectiveEnv = data.env !== undefined ? data.env : currentServer.env;
    const effectiveCwd = data.cwd !== undefined ? data.cwd : currentServer.cwd;
    let serverUrl = currentServer.url;
    let headers = (currentServer.headers as Record<string, any>) || {};

    if (data.url !== undefined && data.url !== currentServer.url) {
      needRefreshTools = true;
      serverUrl = data.url;
    }

    if (data.headers !== undefined) {
      const newHeaders = data.headers || {};
      const oldHeaders = (currentServer.headers as Record<string, any>) || {};
      if (JSON.stringify(newHeaders) !== JSON.stringify(oldHeaders)) {
        needRefreshTools = true;
        headers = newHeaders;
      }
    }

    // stdio 协议：检测 command/args/env/cwd 变更
    if (data.command !== undefined && data.command !== currentServer.command) {
      needRefreshTools = true;
    }
    if (data.args !== undefined && JSON.stringify(data.args) !== JSON.stringify(currentServer.args)) {
      needRefreshTools = true;
    }
    if (data.env !== undefined && JSON.stringify(data.env) !== JSON.stringify(currentServer.env)) {
      needRefreshTools = true;
    }
    if (data.cwd !== undefined && data.cwd !== currentServer.cwd) {
      needRefreshTools = true;
    }

    // 准备更新数据
    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.url !== undefined) updateData.url = data.url || null;
    if (data.type !== undefined) updateData.type = data.type || null;
    if (data.description !== undefined)
      updateData.description = data.description;
    if (data.headers !== undefined) updateData.headers = data.headers;
    if (data.command !== undefined) updateData.command = data.command || null;
    if (data.args !== undefined) updateData.args = data.args || null;
    if (data.env !== undefined) updateData.env = data.env || null;
    if (data.cwd !== undefined) updateData.cwd = data.cwd || null;
    if (data.timeoutMs !== undefined) updateData.timeoutMs = data.timeoutMs || null;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;

    // 执行更新（带权限校验）
    const server = await this.mcpStore.update(id, updateData);
    if (!server) {
      throw new Error("MCP Server not found or unauthorized");
    }

    // 配置已变 → 旧连接必然失效（连接键含传输参数哈希，取用时也会自然换代）。
    // 这里显式释放是为了立刻回收 stdio 子进程，而不是等空闲 TTL 到期。
    await this.connections.invalidate(id);

    // 如果需要且提供了必要的信息，重新获取工具列表
    if (needRefreshTools) {
      try {
        let toolsDict: Record<string, any>;
        
        if (effectiveType === "stdio" && effectiveCommand) {
          // stdio 协议
          toolsDict = await this.fetchToolsFromServer(
            null,
            null,
            effectiveType,
            effectiveCommand,
            effectiveArgs as any[],
            effectiveEnv as Record<string, string>,
            effectiveCwd || undefined,
            id,
          );
        } else if (serverUrl) {
          // HTTP 协议
          toolsDict = await this.fetchToolsFromServer(
            serverUrl,
            headers,
            effectiveType,
            undefined,
            undefined,
            undefined,
            undefined,
            id,
          );
        } else {
          return server;
        }

        if (Object.keys(toolsDict).length > 0) {
          await this.mcpStore.writeTools(id, toolsDict);
          this.logger.log(
            `Refreshed ${Object.keys(toolsDict).length} tools for MCP server: ${server.name}`,
          );
        }
      } catch (error: any) {
        this.logger.error(
          `Failed to refresh tools during update: ${error.message}`,
        );
      }
    }

    // 刷新插件注册，使变更立即可用（始终执行，包括名称/启用等变更）
    await this.pluginManager.reloadPlugin("mcp");

    return this.mcpStore.getRow(id) ?? server;
  }

  async deleteServer(id: string) {
    const success = await this.mcpStore.delete(id);
    if (!success) {
      throw new Error("MCP Server not found or unauthorized");
    }
    this.logger.log(`Deleted MCP server: ${id}`);

    // 先释放连接再重载插件：否则已删服务器的 stdio 子进程会活到空闲 TTL 才被回收
    await this.connections.invalidate(id);

    // 刷新插件注册，清除已删除服务器的工具
    await this.pluginManager.reloadPlugin("mcp");

    return true;
  }

  async toggleServerStatus(id: string, enabled: boolean) {
    const server = await this.mcpStore.update(id, { enabled });
    if (!server) {
      throw new Error("MCP Server not found or unauthorized");
    }
    this.logger.log(
      `Toggled MCP server status: ${id} -> ${enabled ? "enabled" : "disabled"}`,
    );

    // 禁用时立刻断开（不留后台连接）；启用时无需预连——首次工具调用会按需建立
    if (!enabled) {
      await this.connections.invalidate(id);
    }

    // 刷新插件注册，使启禁用状态生效
    await this.pluginManager.reloadPlugin("mcp");

    return server;
  }

  async refreshTools(id: string) {
    await this.mcpStore.initialize();
    const server = this.mcpStore.getRow(id);
    if (!server) {
      throw new Error("MCP Server not found or unauthorized");
    }

    const headers = (server.headers as Record<string, any>) || {};
    
    try {
      let toolsDict: Record<string, any>;

      if (server.type === "stdio" && server.command) {
        // stdio 协议
        toolsDict = await this.fetchToolsFromServer(
          null,
          null,
          server.type,
          server.command,
          server.args as any[],
          server.env as Record<string, string>,
          server.cwd || undefined,
          id,
        );
      } else {
        // HTTP 协议
        if (!server.url) {
          throw new Error("Server URL is required");
        }
        toolsDict = await this.fetchToolsFromServer(
          server.url,
          headers,
          server.type,
          undefined,
          undefined,
          undefined,
          undefined,
          id,
        );
      }

      if (Object.keys(toolsDict).length === 0) {
        // 提供更详细的错误提示
        const errorMsg = `Failed to fetch tools from server. This could be due to:\n` +
          `1. Invalid API key or authentication credentials\n` +
          `2. Server returned an incompatible response format\n` +
          `3. Network connectivity issues\n` +
          `4. Server is temporarily unavailable\n\n` +
          `Please check your server configuration and try again.`;
        throw new Error(errorMsg);
      }

      await this.mcpStore.writeTools(id, toolsDict);
      this.logger.log(
        `Manually refreshed ${Object.keys(toolsDict).length} tools for MCP server: ${server.name}`,
      );

      // 返回更新后的服务器信息前，刷新插件注册
      await this.pluginManager.reloadPlugin("mcp");

      return this.mcpStore.getRow(id);
    } catch (error: any) {
      // 如果是自定义的错误消息，直接抛出
      if (error.message.includes("Failed to fetch tools from server")) {
        throw error;
      }
      // 否则包装错误
      throw new Error(`Failed to refresh tools: ${error.message}`);
    }
  }

  /**
   * 连通性测试（设置页「测试连接」按钮）
   *
   * 与 refreshTools 的关键差别：**不改任何状态**。抓工具失败会被包装成异常，
   * 且空工具列表也算失败；而「服务器连得上但没暴露工具」是完全合法的状态，
   * 用户需要能和「连不上」区分开。所以这里只做 ping，结果如实返回。
   */
  async testConnection(
    id: string,
  ): Promise<{ ok: boolean; error?: string; reason?: string }> {
    await this.mcpStore.initialize();
    const server = this.mcpStore.getRow(id);
    if (!server) {
      throw new Error("MCP Server not found or unauthorized");
    }

    const result = await this.mcpClient.healthCheck(
      {
        url: server.url || undefined,
        headers: (server.headers as Record<string, any>) || undefined,
        type: server.type as "sse" | "streamableHttp" | "stdio" | undefined,
        command: server.command || undefined,
        args: (server.args as string[]) || undefined,
        env: (server.env as Record<string, string>) || undefined,
        cwd: server.cwd || undefined,
      },
      { serverId: id },
    );

    if (result.ok) return { ok: true };
    return {
      ok: false,
      // healthCheck 的 error 已含 openConnection 追加的可读安装提示，不再写死 "Connection failed"
      error: result.error || "Connection failed",
      ...(result.reason ? { reason: result.reason } : {}),
    };
  }
}
