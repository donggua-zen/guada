import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SESSION_STORE_TOKEN } from '../chat/session-store.facade';
import type { SessionStoreFacade } from '../chat/session-store.facade';
import { SessionService } from '../chat/session.service';
import { ChatRunnerService } from '../chat/chat-runner.service';
import { MESSAGE_STORE_TOKEN } from '../../common/persistence/message-store.interface';
import type { IMessageStore } from '../../common/persistence/message-store.interface';
import { WorkspaceService } from '../../common/services/workspace.service';
import { UrlService } from '../../common/services/url.service';
import { AgentFileStore } from '../agents/agent-file.store';
import type { AgentDefinition } from '../agents/agent-file.store';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_AVATAR_SOURCE,
  ASSISTANT_AVATAR_STORAGE_PATH,
  ASSISTANT_DESCRIPTION,
  ASSISTANT_SESSION_ID,
  ASSISTANT_SESSION_TYPE,
  ASSISTANT_TITLE,
  ASSISTANT_WORKSPACE_DIRNAME,
} from './personal-assistant.constants';
import {
  ASSISTANT_PROMPT_VERSION,
  ASSISTANT_SYSTEM_PROMPT,
} from './personal-assistant.prompt';
import { applyAssistantCapabilityDefaults } from './personal-assistant.capability-defaults';

export interface AssistantSnapshot {
  session: any;
  agent: AgentDefinition;
  workspacePath: string;
  needsModel: boolean;
}

/**
 * 个人助理的固定会话 / 隐藏智能体生命周期。
 *
 * 与普通会话不同，助理会话总是存在且 id 固定：
 * - 不存在则创建（sessionType='assistant'，普通会话列表天然看不到）；
 * - 已存在则校正 agentId / workspacePath（老数据自愈）；
 * - 智能体的提示词按版本刷新，用户配置（模型/技能/工具/MCP/子代理）保留。
 */
@Injectable()
export class PersonalAssistantService {
  private readonly logger = new Logger(PersonalAssistantService.name);
  private ensurePromise: Promise<void> | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly workspaceService: WorkspaceService,
    private readonly agentStore: AgentFileStore,
    private readonly sessionService: SessionService,
    private readonly chatRunner: ChatRunnerService,
    @Inject(SESSION_STORE_TOKEN)
    private readonly sessionStore: SessionStoreFacade,
    @Inject(MESSAGE_STORE_TOKEN)
    private readonly messageStore: IMessageStore,
    private readonly urlService: UrlService,
  ) {}

  /**
   * 幂等 ensure（并发请求共享创建过程），返回**实时快照**。
   *
   * 创建/修正会话只需要发生一次；但智能体模型、技能、会话设置都可能被设置页
   * 或聊天输入区修改，因此快照必须每次重新读取，不能缓存整个对象。
   */
  async ensureAssistant(): Promise<AssistantSnapshot> {
    if (!this.ensurePromise) {
      this.ensurePromise = this.ensureAssistantInternal().catch((err) => {
        // 失败不缓存：下次请求重试（启动期失败不应让助理永久不可用）
        this.ensurePromise = null;
        throw err;
      });
    }
    await this.ensurePromise;
    return this.buildSnapshot();
  }

  /** 读取实时助理快照（agent / session 都重新水合） */
  private async buildSnapshot(): Promise<AssistantSnapshot> {
    const agent = await this.agentStore.findById(ASSISTANT_AGENT_ID);
    if (!agent) {
      this.ensurePromise = null;
      throw new Error(`个人助理智能体不存在: ${ASSISTANT_AGENT_ID}`);
    }
    const session = await this.sessionService.getSessionById(ASSISTANT_SESSION_ID);
    if (!session) {
      this.ensurePromise = null;
      throw new Error(`个人助理会话不存在: ${ASSISTANT_SESSION_ID}`);
    }
    const workspacePath =
      session.workspacePath ?? (await this.resolveWorkspacePath());
    // 助理不配置智能体模型（设置页不暴露模型项，模型由输入区写入会话），
    // 所以「缺模型」只看会话自选。
    return {
      session,
      agent: agent.avatarUrl
        ? {
            ...agent,
            avatarUrl: this.urlService.toResourceAbsoluteUrl(agent.avatarUrl),
          }
        : agent,
      workspacePath,
      needsModel: !session.modelId,
    };
  }

  /**
   * 「新对话」：写入模型可见性边界事件。
   *
   * 流式进行中拒绝，避免把正在生成的回合从上下文中切掉；
   * 当前段为空时 message store 返回 noop，不产生重复分隔线。
   */
  async startNewSegment(): Promise<{
    seq: number;
    segmentId: string;
    noop?: boolean;
  }> {
    await this.ensureAssistant();
    if (this.chatRunner.hasActiveStream(ASSISTANT_SESSION_ID)) {
      throw new HttpException(
        {
          error: '当前正在回复中，请等待本轮结束后再开启新对话',
          code: 'ASSISTANT_BUSY',
        },
        HttpStatus.CONFLICT,
      );
    }
    return this.messageStore.startAssistantSegment(ASSISTANT_SESSION_ID);
  }

  private async ensureAssistantInternal(): Promise<void> {
    await this.ensureAssistantAgent();
    const workspacePath = await this.resolveWorkspacePath();
    await fs.mkdir(workspacePath, { recursive: true });

    let session = await this.sessionStore.get(ASSISTANT_SESSION_ID);
    if (!session) {
      session = await this.sessionStore.create({
        id: ASSISTANT_SESSION_ID,
        title: ASSISTANT_TITLE,
        agentId: ASSISTANT_AGENT_ID,
        sessionType: ASSISTANT_SESSION_TYPE,
        // 助理默认允许在工作区内读写；用户仍可在输入区切换档位。
        settings: { sandboxMode: 'workspace-write' },
        workspacePath,
        data: { assistant: { conversationMode: 'segment' } },
      });
    } else {
      const patch: Record<string, any> = {};
      if (session.agentId !== ASSISTANT_AGENT_ID) patch.agentId = ASSISTANT_AGENT_ID;
      if (session.sessionType !== ASSISTANT_SESSION_TYPE) {
        patch.sessionType = ASSISTANT_SESSION_TYPE;
      }
      if (!session.workspacePath) patch.workspacePath = workspacePath;
      // 固定会话标题跟随产品名称（豆豆 / bean），老数据自愈
      if (session.title !== ASSISTANT_TITLE) patch.title = ASSISTANT_TITLE;
      // 清理历史遗留的会话级能力字段，避免旧数据与固定策略不一致。
      if (session.settings && typeof session.settings === 'object') {
        const nextSettings = { ...session.settings };
        let cleaned = false;
        for (const key of ['plugins', 'skills', 'agents', 'systemPrompt']) {
          if (key in nextSettings) {
            delete nextSettings[key];
            cleaned = true;
          }
        }
        if (cleaned) patch.settings = nextSettings;
      }
      if (Object.keys(patch).length > 0) {
        session = (await this.sessionStore.update(ASSISTANT_SESSION_ID, patch)) ?? session;
      }
    }

    // JSONL 事件存储：启动期 eager 初始化，后续首条消息免懒创建竞态
    await this.messageStore.ensureSession(ASSISTANT_SESSION_ID, {
      title: ASSISTANT_TITLE,
    });
  }

  /**
   * 固定智能体：创建时写入固定提示词；已存在则按版本刷新提示词，
   * 同时强制 hidden=true（防止用户通过 API 把助理暴露到 Agents 列表）。
   */
  private async ensureAssistantAgent(): Promise<AgentDefinition> {
    let agent = await this.agentStore.findById(ASSISTANT_AGENT_ID);
    if (!agent) {
      const { settings } = applyAssistantCapabilityDefaults({
        hidden: true,
        __personalAssistant: true,
        systemPrompt: ASSISTANT_SYSTEM_PROMPT,
        assistantPromptVersion: ASSISTANT_PROMPT_VERSION,
        memory: { summaryMode: 'memory_sync' },
        agents: { __default: false, generic: true },
      });
      agent = await this.agentStore.create({
        id: ASSISTANT_AGENT_ID,
        name: ASSISTANT_TITLE,
        description: ASSISTANT_DESCRIPTION,
        settings,
      });
      agent = await this.syncAssistantAvatar(agent);
      this.logger.log(`已创建${ASSISTANT_TITLE}智能体: ${ASSISTANT_AGENT_ID}`);
      return agent;
    }

    // 防误伤：id 是系统保留命名空间，但仍要确认它确实是本模块创建的，
    // 绝不覆盖一个同 id 的用户智能体的提示词/名称。
    // 兼容早期版本：当时没有 __personalAssistant 标记，但已有 hidden + 版本号；
    // 提示词版本会随升级递增，所以这里只要求存在数值版本号。
    const settings = agent.settings ?? {};
    const ownedByAssistant =
      settings.__personalAssistant === true ||
      (settings.hidden === true &&
        typeof settings.assistantPromptVersion === 'number');
    if (!ownedByAssistant) {
      throw new Error(
        `智能体 id「${ASSISTANT_AGENT_ID}」已被占用且不是个人助理，请移除该智能体后重试`,
      );
    }
    // 豆豆能力由宿主固定策略决定：每次 ensure 将持久化字段归一化为当前固定值。
    const capability = applyAssistantCapabilityDefaults(settings);
    const needsPromptRefresh =
      settings.systemPrompt !== ASSISTANT_SYSTEM_PROMPT ||
      settings.assistantPromptVersion !== ASSISTANT_PROMPT_VERSION;
    const needsHiddenFlag = settings.hidden !== true;
    const needsMarker = settings.__personalAssistant !== true;
    const needsCapabilityDefaults = capability.changed;
    const needsIdentityRefresh =
      agent.name !== ASSISTANT_TITLE || agent.description !== ASSISTANT_DESCRIPTION;
    if (
      needsPromptRefresh ||
      needsHiddenFlag ||
      needsMarker ||
      needsCapabilityDefaults ||
      needsIdentityRefresh
    ) {
      agent =
        (await this.agentStore.update(ASSISTANT_AGENT_ID, {
          name: ASSISTANT_TITLE,
          description: ASSISTANT_DESCRIPTION,
          settings: {
            ...capability.settings,
            hidden: true,
            __personalAssistant: true,
            systemPrompt: ASSISTANT_SYSTEM_PROMPT,
            assistantPromptVersion: ASSISTANT_PROMPT_VERSION,
          },
        })) ?? agent;
    }
    return this.syncAssistantAvatar(agent);
  }

  /**
   * 使用现有智能体头像机制写入豆豆机头像：落到 `<AGENTS_DATA_DIR>/<id>/avatar.png`，
   * AgentFileStore 会自动生成 `avatarUrl`，所有会话/概览/设置视图复用同一 URL。
   * 不匹配固定路径时覆盖旧头像，避免历史自定义头像残留。
   */
  private async syncAssistantAvatar(
    agent: AgentDefinition,
  ): Promise<AgentDefinition> {
    if (agent.avatarUrl === ASSISTANT_AVATAR_STORAGE_PATH) return agent;
    try {
      const sourcePath = path.join(
        process.env.STATIC_DIR || path.resolve(__dirname, '../../..', 'static'),
        ASSISTANT_AVATAR_SOURCE,
      );
      const avatar = await fs.readFile(sourcePath);
      const saved = await this.agentStore.saveAvatar(
        ASSISTANT_AGENT_ID,
        avatar,
        'png',
      );
      if (!saved) return agent;
      return (await this.agentStore.findById(ASSISTANT_AGENT_ID)) ?? {
        ...agent,
        avatarUrl: saved,
      };
    } catch (err: any) {
      this.logger.warn(`写入${ASSISTANT_TITLE}头像失败: ${err?.message ?? err}`);
      return agent;
    }
  }

  /**
   * 助理默认工作区：<USERDATA_DIR>/workspaces/assistant。
   * Electron 的 USERDATA_DIR 即 ~/.guada（dev 为 ~/.guada-dev）；
   * Web/Docker 未注入时回退到当前工作区根下的 assistant。
   */
  private async resolveWorkspacePath(): Promise<string> {
    const userData = this.config.get<string>('USERDATA_DIR');
    if (userData) {
      return path.join(userData, 'workspaces', ASSISTANT_WORKSPACE_DIRNAME);
    }
    const baseDir = await this.workspaceService.getEffectiveBaseDir();
    return path.join(baseDir, ASSISTANT_WORKSPACE_DIRNAME);
  }
}
