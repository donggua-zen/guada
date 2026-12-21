/**
 * 会话上下文工厂
 *
 * 生产 JsonlSessionContext 实例。消息存储经 MESSAGE_STORE_TOKEN 注入（不感知具体后端）。
 * 注入补齐能力所需的全部依赖（设置合并/模型解析/插件决议/提示词拼接/token 统计/压缩/摘要 LLM）。
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { JsonlSessionContext } from './jsonl-session-context';
import {
  IMessageStore,
  MESSAGE_STORE_TOKEN,
} from '../../common/persistence/message-store.interface';
import { ProviderFileStore } from '../llm-core/provider-file.store';
import { PluginManager } from '../plugins/plugin.manager';
import { PromptAssembler } from '../plugins/prompt-assembler.service';
import { WorkspaceService } from '../../common/services/workspace.service';
import { TokenMeterService } from './token-meter.service';
import { SessionStreamManager } from './session-stream.manager';
import { KnowledgeBaseService } from '../knowledge-base/knowledge-base.service';
import { RemoteBindingStateService } from '../remote-workspace/remote-binding-state.service';
import { SESSION_STORE_TOKEN } from './session-store.facade';
import type { SessionStoreFacade } from './session-store.facade';
import { SessionEventsService } from './session-events.service';
import { AdapterRegistry } from '../llm-core/adapter-registry.service';

@Injectable()
export class JsonlSessionContextFactory {
  constructor(
    @Inject(MESSAGE_STORE_TOKEN) private readonly messageStore: IMessageStore,
    private readonly modelStore: ProviderFileStore,
    private readonly pluginManager: PluginManager,
    private readonly promptAssembler: PromptAssembler,
    private readonly workspaceService: WorkspaceService,
    private readonly tokenMeter: TokenMeterService,
    private readonly streamManager: SessionStreamManager,
    private readonly knowledgeBaseService: KnowledgeBaseService,
    private readonly bindingState: RemoteBindingStateService,
    @Inject(SESSION_STORE_TOKEN) private readonly sessionMetaStore: SessionStoreFacade,
    /**
     * 前端事件连接在线探测（命令策略层"有人能应答审批"的判据；见 JsonlSessionContext.hasAnswerSurface）。
     * 只判"有任一连接在线"：审批卡走 `ask_requested` 全局广播，任何在线连接都能收到并应答，
     * 不要求它正 watch 本会话（否则用户切走会话后，回合中段的审批会被误判成"无人可批"）。
     */
    private readonly sessionEvents: SessionEventsService,
    /** 协议能力来源（解析工具结果原生媒体能力）；可选兼容单测手工构造 */
    @Optional()
    private readonly adapterRegistry?: AdapterRegistry,
  ) {}

  async createFromSession(session: any): Promise<JsonlSessionContext> {
    const context = new JsonlSessionContext(
      session,
      this.messageStore,
      this.modelStore,
      this.pluginManager,
      this.promptAssembler,
      this.workspaceService,
      this.tokenMeter,
      this.streamManager,
      this.knowledgeBaseService,
      this.bindingState,
      this.sessionMetaStore,
      () => this.sessionEvents.hasConnectedClients(),
      this.adapterRegistry,
    );
    await context.initialize();
    return context;
  }
}
