import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { ChatModule } from '../chat/chat.module';
import { AgentsModule } from '../agents/agents.module';
import { SharedModule } from '../../common/services/shared.module';
import { PluginManager } from '../plugins/plugin.manager';
import { WorkModule } from '../work/work.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { SkillsModule } from '../skills/skills.module';
import { PersonalAssistantController } from './personal-assistant.controller';
import { PersonalAssistantService } from './personal-assistant.service';
import { PlatformUtilsService } from '../bot-gateway/services/platform-utils.service';
import { AssistantChannelService } from './channels/assistant-channel.service';
import { AssistantChannelStore } from './channels/assistant-channel.store';
import { FeishuAppRegistrationService } from './channels/feishu-app-registration.service';
import { SessionInsightsService } from './butler/session-insights.service';
import { SessionOrchestrationService } from './butler/session-orchestration.service';
import { AssistantMcpAdminService } from './butler/mcp-admin.service';
import { AssistantAgentAdminService } from './butler/agent-admin.service';
import { AssistantMemoryService } from './butler/assistant-memory.service';
import { PersonalAssistantCapabilitiesPlugin } from './butler/personal-assistant-capabilities.plugin';
import { AssistantProactiveStore } from './proactive/assistant-proactive.store';
import { AssistantDeliveryService } from './proactive/assistant-delivery.service';
import { AssistantProactiveService } from './proactive/assistant-proactive.service';

/**
 * 个人助理模块：固定会话 + 隐藏智能体 + 独立通道。
 *
 * 注意：本模块不导入 BotGatewayModule——产品上不是机器人中心的一部分，
 * 通道适配器按需直接实例化（详见 channels/）。ChatModule 提供 SessionService /
 * ChatRunnerService；PersistenceModule 是全局模块，MESSAGE_STORE_TOKEN 可直接注入。
 *
 * 助理能力包（会话管家 + MCP 管理）是内置插件（assistant_capabilities），
 * 只对助理智能体可见；在 onModuleInit 注册，此时全局 PluginsModule 与
 * SkillsRegistry 已初始化。
 */
@Module({
  imports: [
    ChatModule,
    AgentsModule,
    SharedModule,
    WorkModule,
    McpServersModule,
    SkillsModule,
  ],
  controllers: [PersonalAssistantController],
  providers: [
    PersonalAssistantService,
    AssistantChannelStore,
    FeishuAppRegistrationService,
    AssistantChannelService,
    // 通道适配器复用机器人中心的平台工具（文件下载/唯一文件名），
    // 但本模块不导入 BotGatewayModule，不会启动任何 Bot 实例。
    PlatformUtilsService,
    SessionInsightsService,
    SessionOrchestrationService,
    AssistantMcpAdminService,
    AssistantAgentAdminService,
    AssistantMemoryService,
    PersonalAssistantCapabilitiesPlugin,
    AssistantProactiveStore,
    AssistantDeliveryService,
    AssistantProactiveService,
  ],
  exports: [
    PersonalAssistantService,
    AssistantChannelService,
    AssistantProactiveService,
  ],
})
export class PersonalAssistantModule implements OnModuleInit {
  private readonly logger = new Logger(PersonalAssistantModule.name);

  constructor(
    private readonly pluginManager: PluginManager,
    private readonly capabilitiesPlugin: PersonalAssistantCapabilitiesPlugin,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.pluginManager.registerPlugin(this.capabilitiesPlugin);
    this.logger.log('个人助理能力包已注册');
  }
}
