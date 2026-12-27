import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Res,
  Req,
  Headers,
  HttpException,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { Public } from "../auth/public.decorator";
import { PreviewTicketService, type PreviewScope } from "./preview-ticket.service";
import { SessionService } from "./session.service";
import { SideChatService } from "./side-chat.service";
import { WorkspaceService } from "../../common/services/workspace.service";
import { PlanHistoryService } from "./plan-history.service";
import { EventBusService } from "../../common/events/event-bus.service";
import { HOOKS } from "./types/hooks.contract";
import { UpdateSessionDto } from "./dto/update-session.dto";
import { CreateSessionDto } from "./dto/create-session.dto";
import { BranchSessionDto } from "./dto/branch-session.dto";
import * as path from 'path';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import { resolveSessionAttachmentPath } from '../../common/utils/session-path.util';
import { resolveAttachmentResponseHeaders } from '../../common/utils/attachment-serving.util';
import { resolveServingMimeType, isKnownExtension } from '../../common/utils/media-type.util';
import { sniffFileHead, decodeTextWithEncoding, type FileSniffResult } from '../../common/utils/file-sniff.util';
import { buildDirectoryTreeBounded } from './workspace-tree.util';
import { searchWorkspaceFilesBounded } from './workspace-file-search.util';
import { decodePreviewPath, isPreviewPath, resolvePreviewFile } from './desktop-preview-path';
import { injectHtmlPreviewStorage } from './html-preview-storage';

/** 预览类资源（位图/音视频/pdf）上限：浏览器按 Range 分块取，此处仅兜底防呆 */
const MAX_PREVIEW_ASSET_SIZE = 2 * 1024 * 1024 * 1024;
/** 其余二进制（.zip/.exe 之类不可预览的文件）上限，沿用原 10MB 策略 */
const MAX_BINARY_FILE_SIZE = 10 * 1024 * 1024;
/** 沙箱允许匿名跨源读取的预览依赖；不含 HTML、普通工作区文本及未知类型。 */
const PREVIEW_CORS_EXTENSIONS = new Set([
  '.css', '.js', '.mjs', '.json', '.woff', '.woff2', '.ttf', '.otf',
]);
/**
 * 可长期缓存的位图扩展名。
 * 会话 images|previews 是物化产物：文件名带随机短哈希且永不覆写，可安全 immutable。
 */
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);

@Controller()
export class SessionsController {
  constructor(
    private readonly sessionService: SessionService,
    private readonly workspaceService: WorkspaceService,
    private readonly eventBus: EventBusService,
    private readonly previewTicket: PreviewTicketService,
    private readonly planHistoryService: PlanHistoryService,
    private readonly sideChatService: SideChatService,
  ) { }

  @Get("sessions")
  async getSessions(
    @Query("skip") skip = 0,
    @Query("limit") limit = 20,
    @Query("groupId") groupId: string | undefined,
    @Query("keyword") keyword: string | undefined,
    @Query("includeArchived") includeArchived: string | undefined,
    @Query("projectGroupId") projectGroupId: string | undefined,
  ) {
    // 目录模式分页：按桶（分组 id 或 __general__）查询，与手工分组参数互斥
    if (projectGroupId !== undefined && projectGroupId !== "") {
      return this.sessionService.getSessionsByProjectGroup(
        projectGroupId,
        Number(skip),
        Number(limit),
      );
    }
    // groupId 特殊值处理："null"字符串表示查询未分组会话
    const parsedGroupId = groupId === "null" ? null : groupId;
    return this.sessionService.getSessions(
      Number(skip),
      Number(limit),
      parsedGroupId,
      keyword?.trim() || undefined,
      includeArchived === "true",
    );
  }

  @Get("sessions/search")
  async searchSessions(
    @Query("keyword") keyword: string | undefined,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("includeArchived") includeArchived: string | undefined,
  ) {
    // limit = 每批扫描的会话数（渐进扫描，前端循环拉取直到 hasMore=false）
    return this.sessionService.searchSessions(
      keyword?.trim() || "",
      cursor,
      limit ? parseInt(limit, 10) : 25,
      includeArchived === "true",
    );
  }

  @Get("sessions/archived")
  async getArchivedSessions(
    @Query("skip") skip = 0,
    @Query("limit") limit = 50,
    @Query("keyword") keyword: string | undefined,
    @Query("groupId") groupId: string | undefined,
  ) {
    return this.sessionService.getArchivedSessions(
      Number(skip),
      Number(limit),
      keyword?.trim() || undefined,
      groupId,
    );
  }

  /**
   * 侧边栏批量加载：一次请求返回所有分组 + 各分组前 N 条会话
   */
  @Get("sessions/sidebar")
  async getSidebarSessions(
    @Query("limit") limit: string = "10",
    @Query("groupBy") groupBy: string | undefined,
  ) {
    // 目录模式：按 project_groups + 虚拟「通用」桶返回；缺省保持手工分组行为
    if (groupBy === "workspace") {
      return this.sessionService.getSidebarSessionsByProject(Number(limit));
    }
    return this.sessionService.getSidebarSessions(Number(limit));
  }

  /**
   * 置顶会话清单（侧边栏顶部「已置顶」分区）。
   * 注意：必须声明在 `GET sessions/:id` 之前，否则会被 `:id` 路由吞掉。
   */
  @Get("sessions/pinned")
  async getPinnedSessions() {
    return this.sessionService.getPinnedSessions();
  }

  @Put("sessions/:id/archive")
  async archiveSession(
    @Param("id") id: string,
    @Body() data: { archived: boolean },
    @Headers("x-client-id") clientId: string,
  ) {
    const result = await this.sessionService.archiveSession(id, data.archived);
    if (result.session) {
      this.eventBus.emit("session.updated", {
        sessionId: id,
        timestamp: new Date().toISOString(),
        source: clientId || undefined,
        payload: { session: result.session },
      });
    }
    return result;
  }

  @Post("sessions/batch-archive")
  async batchArchiveSessions(
    @Body() data: { sessionIds: string[]; archived: boolean },
    @Headers("x-client-id") clientId: string,
  ) {
    const result = await this.sessionService.batchArchiveSessions(data.sessionIds, data.archived);
    for (const id of data.sessionIds) {
      if (result.skipped.includes(id)) continue;
      const session = await this.sessionService.getSessionById(id);
      if (session) {
        this.eventBus.emit("session.updated", {
          sessionId: id,
          timestamp: new Date().toISOString(),
          source: clientId || undefined,
          payload: { session },
        });
      }
    }
    return result;
  }

  @Post("sessions")
  async createSession(
    @Body() data: CreateSessionDto,
    @Headers("x-client-id") clientId: string,
  ) {
    const session = await this.sessionService.createSession(data);

    // 广播会话创建事件，携带 source 使前端能过滤自身事件
    this.eventBus.emit(HOOKS.SESSION_CREATED, {
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      source: clientId || undefined,
      payload: { session },
    });

    return session;
  }

  @Get("sessions/:id")
  async getSession(@Param("id") id: string) {
    return this.sessionService.getSessionById(id);
  }

  /**
   * 分支会话：以指定回合（助手消息所在回合）为节点，完整复制源会话为新会话
   */
  @Post("sessions/:id/branch")
  async branchSession(
    @Param("id") id: string,
    @Body() data: BranchSessionDto,
    @Headers("x-client-id") clientId: string,
  ) {
    const session = await this.sessionService.branchSession(id, {
      turnId: data.turnId,
      title: data.title,
    });

    // 广播会话创建事件，携带 source 使前端能过滤自身事件（其他客户端侧边栏同步出现分支会话）
    this.eventBus.emit(HOOKS.SESSION_CREATED, {
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      source: clientId || undefined,
      payload: { session },
    });

    return session;
  }

  /**
   * 辅助对话：从主会话派生一个继承历史（模型可见、UI 隐藏）的可写子会话
   */
  @Post("sessions/:id/side-chat")
  async createSideChatSession(
    @Param("id") id: string,
    @Headers("x-client-id") clientId: string,
  ) {
    const session = await this.sessionService.createSideChatSession(id);

    // 携带 source 使前端能过滤自身事件；其他客户端也不会把它当主会话入侧栏
    this.eventBus.emit(HOOKS.SESSION_CREATED, {
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      source: clientId || undefined,
      payload: { session },
    });

    return session;
  }

  /**
   * 关闭辅助对话：终止当前运行、清空队列与后台作业，保留会话历史
   */
  @Post("sessions/:id/side-chat/close")
  async closeSideChatSession(@Param("id") id: string) {
    return this.sideChatService.close(id);
  }

  @Put("sessions/:id")
  async updateSession(
    @Param("id") id: string,
    @Body() data: UpdateSessionDto,
    @Headers("x-client-id") clientId: string,
  ) {
    const session = await this.sessionService.updateSession(id, data);

    // 广播会话更新事件，携带 source 使前端能过滤自身事件
    this.eventBus.emit("session.updated", {
      sessionId: id,
      timestamp: new Date().toISOString(),
      source: clientId || undefined,
      payload: { session },
    });

    return session;
  }

  @Delete("sessions/:id")
  async deleteSession(
    @Param("id") id: string,
    @Query("deleteWorkspace") deleteWorkspace: string,
    @Headers("x-client-id") clientId: string,
  ) {
    const shouldDeleteWorkspace = deleteWorkspace === 'true';
    await this.sessionService.deleteSession(id, shouldDeleteWorkspace);

    // 广播会话删除事件，携带 source 使前端能过滤自身事件
    this.eventBus.emit("session.deleted", {
      sessionId: id,
      timestamp: new Date().toISOString(),
      source: clientId || undefined,
    });

    return { success: true };
  }

  @Post("sessions/:id/generate-title")
  async generateTitle(@Param("id") id: string) {
    return this.sessionService.generateTitle(id);
  }

  @Get("sessions/:id/summaries")
  async getSessionSummaries(
    @Param("id") id: string,
    @Query("limit") limit?: string,
  ) {
    return this.sessionService.getSessionSummaries(id, limit ? parseInt(limit, 10) : undefined);
  }

  /**
   * 上下文窗口预算（只读）：调整 Token 上限 / 切换模型后，前端据此即时换算环形指示器分母。
   * maxTokensLimit 传入尚未落库的滑块新值（0 = 不限）；缺省用会话已存设置。
   */
  @Get("sessions/:id/context-budget")
  async getSessionContextBudget(
    @Param("id") id: string,
    @Query("maxTokensLimit") maxTokensLimit?: string,
  ) {
    let override: number | undefined;
    if (maxTokensLimit !== undefined) {
      const parsed = Number(maxTokensLimit);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new BadRequestException({
          error: "maxTokensLimit must be a non-negative number",
          code: "INVALID_MAX_TOKENS_LIMIT",
        });
      }
      override = parsed;
    }
    return this.sessionService.getSessionContextWindowBudget(id, override);
  }

  @Post("sessions/:id/compress")
  async compressSession(
    @Param("id") id: string,
    @Body() body?: { instructions?: string },
  ) {
    const instructions =
      typeof body?.instructions === "string" ? body.instructions : undefined;
    return this.sessionService.compressSession(
      id,
      instructions === undefined ? {} : { instructions },
    );
  }

  @Post("sessions/:id/prune-tool-images")
  async pruneToolImages(
    @Param("id") id: string,
    @Body() body?: { keepTurns?: number },
  ) {
    const keepTurns = Number(body?.keepTurns);
    if (!Number.isInteger(keepTurns) || keepTurns < 1 || keepTurns > 1000) {
      throw new BadRequestException({
        error: "keepTurns must be an integer in 1..1000",
        code: "INVALID_KEEP_TURNS",
      });
    }
    return this.sessionService.pruneToolImages(id, keepTurns);
  }

  @Get("sessions/:id/workspace-path")
  async getWorkspacePath(@Param("id") id: string) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    // 解析会话工作目录路径（已自动确保目录存在）
    const workspacePath = await this.workspaceService.resolveSessionWorkspaceDir(session);

    return { workspacePath };
  }

  @Get("sessions/:id/todo")
  async getSessionTodo(@Param("id") id: string) {
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    const workspacePath = await this.workspaceService.resolveSessionWorkspaceDir(session);
    const todoFile = path.join(workspacePath, ".guada", "todo", `${id}.json`);

    try {
      const raw = await fsPromises.readFile(todoFile, "utf-8");
      const store = JSON.parse(raw);
      return { items: store.items || [] };
    } catch (e: any) {
      if (e.code === "ENOENT") {
        return { items: [] };
      }
      throw e;
    }
  }

  /**
   * 会话计划历史（计划模式产物）。
   *
   * 列表来自转录（计划身份 = submit_plan 的 toolCallId），每项含状态（待审/已批准/已拒绝）
   * 与正文；item.path 为已落盘文件的工作区相对路径（未落盘为 null）——前端打开文件走
   * workspace/file 接口，绝对路径会被路径牢笼拒绝，故只回传相对路径。
   */
  @Get("sessions/:id/plans")
  async getSessionPlans(@Param("id") id: string) {
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    const workspacePath = await this.workspaceService.resolveSessionWorkspaceDir(session);
    return { plans: await this.planHistoryService.listPlans(id, workspacePath) };
  }

  @Get("sessions/:id/workspace/tree")
  async getWorkspaceTree(@Param("id") id: string) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    const workspacePath = await this.workspaceService.resolveSessionWorkspaceDir(session);

    const { nodes, truncated } = await buildDirectoryTreeBounded(
      workspacePath,
      '',
      0,
      0,
    );
    return { tree: nodes, truncated };
  }

  @Get("sessions/:id/workspace/search")
  async searchWorkspaceFiles(
    @Param("id") id: string,
    @Query("q") query: unknown,
    @Req() req?: Request,
  ) {
    const { workspacePath } = await this.getWorkspacePath(id);
    // 输入变化时前端会取消旧请求；连接断开后无需继续扫描。
    return searchWorkspaceFilesBounded(workspacePath, query, () => req?.socket?.destroyed);
  }

  @Get("sessions/:id/workspace/file")
  async getWorkspaceFile(
    @Param("id") id: string,
    @Query("path") filePath: string,
    @Query("sniff") sniff: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    if (!filePath) {
      throw new BadRequestException("File path is required");
    }

    // 确定工作目录路径（已自动确保目录存在）
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析文件路径并安全检查
    const resolvedPath = this.workspaceService.resolveFilePath(filePath, workspaceDir);

    // 确保文件在工作目录内
    if (!resolvedPath.startsWith(workspaceDir + path.sep) && resolvedPath !== workspaceDir) {
      throw new ForbiddenException("Access denied: File is outside workspace directory");
    }

    // statSync 同时覆盖「文件不存在」与 existsSync→statSync 之间的 TOCTOU，
    // 统一映射为 404/403，避免文件消失时冒泡成 500
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch (error: any) {
      if (error?.code === "ENOENT") throw new NotFoundException("File not found");
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        throw new ForbiddenException("Access denied: File is not readable");
      }
      throw error;
    }

    // 如果是目录，返回错误
    if (stat.isDirectory()) {
      throw new BadRequestException("Cannot read directory as file");
    }

    // 检查文件大小（限制为 5MB）
    const MAX_FILE_SIZE = 5 * 1024 * 1024;

    const ext = path.extname(filePath).toLowerCase();

    // 后缀未知（前端探针请求 sniff=1）→ 先嗅探文件头，判断文本/二进制与真实格式。
    // 已知后缀不走嗅探，热路径行为与 I/O 完全不变。
    const wantSniff = sniff === '1' || sniff === 'true';
    let isBinary = false;
    let encoding: FileSniffResult['encoding'] = 'utf-8';
    let detectedExtension = '';
    let mimeType = this.getMimeType(ext);

    // 只有文本才读内容：二进制直接返回元数据，既不再把 mojibake 当文本传出去，
    // 也避免超大二进制先撞上 5MB 上限（前端据此显示「二进制不可预览」而不是报错）
    let content = '';
    try {
      if (wantSniff) {
        const sniffResult = await sniffFileHead(resolvedPath);
        isBinary = sniffResult.isBinary;
        encoding = sniffResult.encoding;
        detectedExtension = sniffResult.detectedExtension;
        if (sniffResult.mimeType) {
          mimeType = sniffResult.mimeType;
        } else if (!isBinary) {
          // 无后缀/未登记后缀的纯文本：报 text/plain，而不是扩展名表的 octet-stream 兜底
          mimeType = 'text/plain';
        }
      }

      if (!isBinary) {
        if (stat.size > MAX_FILE_SIZE) {
          throw new PayloadTooLargeException("File too large to preview (max 5MB)");
        }
        content = wantSniff
          ? decodeTextWithEncoding(await fsPromises.readFile(resolvedPath), encoding)
          : await fsPromises.readFile(resolvedPath, 'utf-8');
      }
    } catch (error: any) {
      // 嗅探/读取阶段文件被删除或不可读：与 stat 阶段保持一致的错误语义
      if (error instanceof HttpException) throw error;
      if (error?.code === "ENOENT") throw new NotFoundException("File not found");
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        throw new ForbiddenException("Access denied: File is not readable");
      }
      throw error;
    }

    // 预览通过票据自鉴权（见 html-preview），这里不再向浏览器种任何 Cookie
    return res.json({
      path: filePath,
      name: path.basename(filePath),
      extension: ext,
      size: stat.size,
      content: content,
      mimeType,
      isBinary,
      encoding,
      detectedExtension,
    });
  }

  /**
   * 保存工作区文件内容
   */
  @Post("sessions/:id/workspace/file")
  async saveWorkspaceFile(
    @Param("id") id: string,
    @Query("path") filePath: string,
    @Body() body: { content: string },
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.FORBIDDEN);
    }

    if (!filePath) {
      throw new HttpException("File path is required", HttpStatus.BAD_REQUEST);
    }

    if (typeof body.content !== 'string') {
      throw new HttpException("Content must be a string", HttpStatus.BAD_REQUEST);
    }

    // 确定工作目录路径
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析文件路径并安全检查
    const resolvedPath = this.workspaceService.resolveFilePath(filePath, workspaceDir);

    // 确保文件在工作目录内
    if (!resolvedPath.startsWith(workspaceDir + path.sep) && resolvedPath !== workspaceDir) {
      throw new HttpException("Access denied: File is outside workspace directory", HttpStatus.FORBIDDEN);
    }

    // 确保目标目录存在
    const dir = path.dirname(resolvedPath);
    await fsPromises.mkdir(dir, { recursive: true });

    // 写入文件
    await fsPromises.writeFile(resolvedPath, body.content, 'utf-8');

    // 触发文件变更事件（通知前端刷新）
    this.eventBus.emit('workspace.file.changed', { sessionId: id, path: filePath });

    return { success: true, path: filePath };
  }

  @Get("sessions/:id/workspace/children")
  async getWorkspaceChildren(
    @Param("id") id: string,
    @Query("path") dirPath: string,
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    if (!dirPath) {
      throw new Error("Directory path is required");
    }

    // 确定工作目录路径（已自动确保目录存在）
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析目录路径并安全检查
    const resolvedDirPath = this.workspaceService.resolveFilePath(dirPath, workspaceDir);

    // 确保目录在工作目录内
    if (!resolvedDirPath.startsWith(workspaceDir + path.sep) && resolvedDirPath !== workspaceDir) {
      throw new Error("Access denied: Directory is outside workspace directory");
    }

    // 检查目录是否存在
    if (!fs.existsSync(resolvedDirPath)) {
      throw new Error("Directory not found");
    }

    const stat = fs.statSync(resolvedDirPath);
    if (!stat.isDirectory()) {
      throw new Error("Path is not a directory");
    }

    // 获取子节点（只加载一层，递归深度为 0）
    const { nodes, truncated } = await buildDirectoryTreeBounded(
      resolvedDirPath,
      dirPath,
      0,
      0,
    );
    return { children: nodes, truncated };
  }

  @Get("sessions/:id/workspace/raw-file")
  async getWorkspaceRawFile(
    @Param("id") id: string,
    @Query("path") filePath: string,
    @Res() res: Response,
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    if (!filePath) {
      throw new BadRequestException("File path is required");
    }

    // 确定工作目录路径（已自动确保目录存在）
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析文件路径并安全检查
    const resolvedPath = this.workspaceService.resolveFilePath(filePath, workspaceDir);

    // 确保文件在工作目录内
    // 用 HttpException 子类而不是裸 Error：AllExceptionsFilter 只认 HttpException，
    // 裸 Error 会被压成 500，前端取图时无法区分「图不存在」与「服务异常」。
    if (!resolvedPath.startsWith(workspaceDir + path.sep) && resolvedPath !== workspaceDir) {
      throw new ForbiddenException("Access denied: File is outside workspace directory");
    }

    if (!fs.existsSync(resolvedPath)) {
      throw new NotFoundException("File not found");
    }

    const stat = fs.statSync(resolvedPath);
    if (stat.isDirectory()) {
      throw new BadRequestException("Cannot read directory as file");
    }

    // 根据扩展名设置 Content-Type（音视频/位图/pdf 走前后端契约表，否则 .mp4 会发成
    // application/octet-stream，<video>/<audio> 认不出容器）
    const ext = path.extname(filePath).toLowerCase();
    let mimeType = this.getMimeType(ext);
    // 后缀未知（无后缀/未登记）→ 嗅探文件头拿真实格式，否则无后缀的 png/pdf/mp4
    // 会被发成 application/octet-stream，<img>/<video>/iframe 全都认不出来；
    // assertServableSize 的分层上限也依赖这个 MIME 才判得对
    if (!isKnownExtension(ext)) {
      const sniffResult = await sniffFileHead(resolvedPath);
      if (sniffResult.mimeType) mimeType = sniffResult.mimeType;
    }
    this.assertServableSize(mimeType, stat.size);
    res.setHeader('Content-Type', mimeType);

    // 用 sendFile 而非 createReadStream().pipe：express/send 自带 Range/206、Accept-Ranges、
    // ETag/Last-Modified —— <video>/<audio> 拖进度条、按块加载都依赖它；Content-Length 由 send
    // 按实际区间写入，故不再手动设置（预设全量长度会让 206 的响应头对不上）。
    // dotfiles: 'allow' 维持与原 createReadStream 相同的可见性（工作区内可能有 .xxx 目录）。
    res.sendFile(resolvedPath, { dotfiles: 'allow' }, (err) => {
      if (!err || res.headersSent) return;
      const status = (err as any).status || ((err as any).code === 'ENOENT' ? 404 : undefined);
      if (status === 404) {
        res.status(404).json({ message: 'File not found' });
      } else if (status === 403) {
        res.status(403).json({ message: 'Access denied: File is outside workspace directory' });
      } else {
        console.error(`[workspace/raw-file] sendFile failed: ${resolvedPath}: ${err.message}`);
        res.status(500).json({ message: 'File read failed' });
      }
    });
  }

  /**
   * 会话附件取图端点（sessions/<id>/images|previews/... 的字节）。
   *
   * 图片随会话数据目录存储（refType='session'，url 自包含），不再经过 /uploads
   * 静态挂载（那个挂载点也绝不能覆盖 sessions 根——里面是 JSONL 对话记录）。
   * 本端点受全局 AuthGuard 保护；`<img>` 无法带 Authorization 头，
   * 走 query `?token=` 通道（auth.guard 已支持，workspace raw-file 同款）。
   *
   * 安全：路径解析全部收敛在 resolveSessionAttachmentPath（id 合法性 + 会话目录
   * 前缀校验），越界/穿越一律拒绝；大小上限与 workspace raw-file 一致（10MB）。
   */
  @Get("sessions/:id/attachments/raw-file")
  async getSessionAttachmentRawFile(
    @Param("id") id: string,
    @Query("path") filePath: string,
    @Res() res: Response,
  ) {
    const resolvedPath = resolveSessionAttachmentPath(id, filePath);
    if (!resolvedPath) {
      throw new Error("Access denied: invalid attachment path");
    }

    if (!fs.existsSync(resolvedPath)) {
      throw new Error("File not found");
    }

    const stat = fs.statSync(resolvedPath);
    if (stat.isDirectory()) {
      throw new Error("Cannot read directory as file");
    }

    // 图片原图/缩略图都 ≤1024px JPEG（上传时已压），10MB 上限纯属防御
    const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
    if (stat.size > MAX_ATTACHMENT_SIZE) {
      throw new Error("File too large (max 10MB)");
    }

    // 位图 inline（<img> 需要渲染），其余类型一律强制下载（复用附件静态服务策略）
    const headers = resolveAttachmentResponseHeaders(resolvedPath);
    for (const [key, value] of Object.entries(headers)) {
      res.setHeader(key, value);
    }
    res.setHeader('Content-Length', stat.size);
    // 会话图片文件名唯一且永不覆写（物化时带随机短哈希）→ 可安全长缓存。
    // 否则每次打开会话都会重新拉一遍全部缩略图，「一张图一次 IO」被反复放大。
    const ext = path.extname(resolvedPath).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) {
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    }

    const stream = fs.createReadStream(resolvedPath);
    stream.pipe(res);
  }

  /**
   * 预览地址只认路径中的短期票据，不使用会话 Cookie 或登录令牌。
   * 票据后保留完整工作区相对路径，让页面、相对导航和子资源天然共用一份授权。
   * 新标签和 iframe 一样由响应 CSP 强制不透明源；仅 Web HTML 票据额外允许弹窗。
   */
  @Get("sessions/:id/workspace/html-preview/:ticket/*filePath")
  @Public()
  async htmlPreview(
    @Param("id") id: string,
    @Param("ticket") ticket: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const grant = this.previewTicket.verifyAndRead(ticket, id);
    if (!grant) {
      throw new HttpException("Invalid or expired preview ticket", HttpStatus.UNAUTHORIZED);
    }

    // 从原始 URL 提取完整路径，校验前不能让路径归一化丢失段信息。
    const marker = `/workspace/html-preview/${ticket}/`;
    const urlPath = (req.originalUrl || req.url || '').split('?')[0];
    const markerIdx = urlPath.indexOf(marker);
    const filePath = markerIdx !== -1
      ? decodePreviewPath(urlPath.substring(markerIdx + marker.length))
      : '';
    if (!filePath) throw new BadRequestException('File path is required');

    const session = await this.sessionService.getSessionById(id);
    if (!session) throw new NotFoundException('Session not found');
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);
    const { resolvedPath, stat } = await resolvePreviewFile(
      workspaceDir, filePath, grant.scope, req.headers['x-guada-preview-root'],
    );

    // 检查文件大小（媒体/位图/pdf 按预览上限放行，其余维持 10MB）
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = this.getMimeType(ext);
    this.assertServableSize(mimeType, stat.size);

    // 禁止嗅探；HTML 再叠一层 sandbox CSP——即使 iframe 的 sandbox 属性被改动，
    // 文档仍以不透明源运行，预览内容因此拿不到会话 Cookie。
    // Referrer-Policy：票据在路径里，禁止预览内容把完整 URL 带到外部资源请求上。
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (mimeType === 'text/html') {
      const web = grant.scope?.mode === 'web';
      res.setHeader('Content-Security-Policy', web ? 'sandbox allow-scripts allow-popups' : 'sandbox allow-scripts');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      // 每份 Web 文档独立安装内存 Storage，不修改源文件、作者的 base 或 CSP。
      if (web) {
        const html = await fsPromises.readFile(resolvedPath, 'utf8');
        res.send(injectHtmlPreviewStorage(html));
        return;
      }
    } else {
      res.setHeader('Content-Type', mimeType);
      // SVG / XML 也可能被作为独立的可执行文档打开，不能取得应用同源权限。
      if (mimeType === 'image/svg+xml' || mimeType === 'application/xml') {
        res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
      }
      // 模块、字体、crossorigin 资源等由不透明源加载。只在票据和路径校验通过后
      // 为预览资源允许匿名读取，不修改全局 CORS，也不允许携带凭据。
      if (PREVIEW_CORS_EXTENSIONS.has(ext) || /^(image|audio|video)\//.test(mimeType)) {
        res.vary('Origin');
        if (req.headers.origin === 'null') {
          res.removeHeader('Access-Control-Allow-Credentials');
          res.setHeader('Access-Control-Allow-Origin', 'null');
        }
      }
    }

    // 同 raw-file：sendFile 自带 Range/206/ETag，预览页里嵌的视频/大图才能按块加载；
    // Content-Length 由 send 按实际区间写入，不再手动设置。
    res.sendFile(resolvedPath, { dotfiles: 'allow' }, (err) => {
      if (!err || res.headersSent) return;
      const status = (err as any).status || ((err as any).code === 'ENOENT' ? 404 : undefined);
      if (status === 404) {
        res.status(404).end();
      } else {
        console.error(`[workspace/html-preview] sendFile failed: ${resolvedPath}: ${err.message}`);
        res.status(500).end();
      }
    });
  }

  /** 由全局守卫保护。HTML 只接受实际入口，不能直接指定授权目录或有效期。 */
  @Post("sessions/:id/workspace/preview-ticket")
  async createPreviewTicket(
    @Param("id") id: string,
    @Body() body?: { mode: PreviewScope['mode']; path: string },
    @Headers('content-length') contentLength?: string,
  ) {
    const session = await this.sessionService.getSessionById(id);
    if (!session) throw new NotFoundException('Session not found');

    // Markdown 的空 POST 在 express.json 下可能被读成 {}；显式提交的 {} 或残缺参数不回退旧票据。
    if ((body === undefined && contentLength === undefined) ||
        (contentLength === '0' && Object.keys(body ?? {}).length === 0)) {
      return this.previewTicket.mint(id);
    }
    if (!body || (body.mode !== 'web' && body.mode !== 'desktop') || Object.keys(body).length !== 2 ||
        !isPreviewPath(body.path) || !/\.html?$/i.test(body.path)) {
      throw new BadRequestException('Expected a preview mode and a relative HTML file path');
    }
    const { mode, path: entry } = body;
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);
    const { stat, workspaceId } = await resolvePreviewFile(workspaceDir, entry);
    this.assertServableSize('text/html', stat.size);
    return this.previewTicket.mint(id, { mode, root: path.posix.dirname(entry), workspaceId });
  }

  @Delete("sessions/:id/workspace/file")
  async deleteWorkspaceFile(
    @Param("id") id: string,
    @Query("path") filePath: string,
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    if (!filePath) {
      throw new HttpException("File path is required", HttpStatus.BAD_REQUEST);
    }

    // 确定工作目录路径
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析文件路径并安全检查
    const resolvedPath = this.workspaceService.resolveFilePath(filePath, workspaceDir);

    // 确保文件在工作目录内
    if (!resolvedPath.startsWith(workspaceDir + path.sep) && resolvedPath !== workspaceDir) {
      throw new HttpException("Access denied: Path is outside workspace directory", HttpStatus.FORBIDDEN);
    }

    if (!fs.existsSync(resolvedPath)) {
      throw new HttpException("File or directory not found", HttpStatus.NOT_FOUND);
    }

    // 防止删除工作目录本身
    if (resolvedPath === workspaceDir) {
      throw new HttpException("Cannot delete workspace root directory", HttpStatus.BAD_REQUEST);
    }

    try {
      const stat = fs.statSync(resolvedPath);
      await fsPromises.rm(resolvedPath, { recursive: true, force: true });
      return { success: true, isDirectory: stat.isDirectory() };
    } catch (error: any) {
      throw new HttpException("Failed to delete: " + error.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Post("sessions/:id/workspace/rename")
  async renameWorkspaceFile(
    @Param("id") id: string,
    @Body() body: { path: string; newName: string },
  ) {
    // 验证会话归属权
    const session = await this.sessionService.getSessionById(id);
    if (!session) {
      throw new HttpException("Session not found or unauthorized", HttpStatus.NOT_FOUND);
    }

    if (!body.path || !body.newName) {
      throw new HttpException("Both path and newName are required", HttpStatus.BAD_REQUEST);
    }

    // 禁止非法文件名（包含路径分隔符）
    if (body.newName.includes('/') || body.newName.includes('\\')) {
      throw new HttpException("newName must not contain path separators", HttpStatus.BAD_REQUEST);
    }

    // 确定工作目录路径
    const workspaceDir = await this.workspaceService.resolveSessionWorkspaceDir(session);

    // 解析原文件路径并安全检查
    const resolvedPath = this.workspaceService.resolveFilePath(body.path, workspaceDir);

    // 确保文件在工作目录内
    if (!resolvedPath.startsWith(workspaceDir + path.sep) && resolvedPath !== workspaceDir) {
      throw new HttpException("Access denied: Path is outside workspace directory", HttpStatus.FORBIDDEN);
    }

    if (!fs.existsSync(resolvedPath)) {
      throw new HttpException("File or directory not found", HttpStatus.NOT_FOUND);
    }

    // 构造新路径（同级目录下改名）
    const parentDir = path.dirname(resolvedPath);
    const newPath = path.join(parentDir, body.newName);

    if (fs.existsSync(newPath)) {
      throw new HttpException("Target name already exists", HttpStatus.CONFLICT);
    }

    try {
      await fsPromises.rename(resolvedPath, newPath);
      const stat = fs.statSync(newPath);
      return {
        success: true,
        isDirectory: stat.isDirectory(),
        newPath: path.relative(workspaceDir, newPath).replace(/\\/g, '/'),
      };
    } catch (error: any) {
      throw new HttpException("Failed to rename: " + error.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /** 直出响应 MIME（文本/代码 + 契约表兜底，见 media-type.util） */
  private getMimeType(extension: string): string {
    return resolveServingMimeType(extension);
  }

  /**
   * 直出大小上限分层：预览类资源（位图/音视频/pdf）由浏览器按 Range 分块取，
   * 上限仅作兜底；其余二进制沿用 10MB。
   */
  private assertServableSize(mimeType: string, size: number): void {
    const isPreviewAsset =
      mimeType.startsWith('image/') ||
      mimeType.startsWith('audio/') ||
      mimeType.startsWith('video/') ||
      mimeType === 'application/pdf';
    const maxSize = isPreviewAsset ? MAX_PREVIEW_ASSET_SIZE : MAX_BINARY_FILE_SIZE;
    if (size > maxSize) {
      throw new HttpException(
        `File too large (max ${Math.floor(maxSize / 1024 / 1024)}MB)`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
  }
}

