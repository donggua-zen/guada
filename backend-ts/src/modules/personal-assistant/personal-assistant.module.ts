import { Module } from '@nestjs/common';
import { ChatModule } from '../chat/chat.module';
import { AgentsModule } from '../agents/agents.module';
import { SharedModule } from '../../common/services/shared.module';
import { PersonalAssistantController } from './personal-assistant.controller';
import { PersonalAssistantService } from './personal-assistant.service';
import { PlatformUtilsService } from '../bot-gateway/services/platform-utils.service';
import { AssistantChannelService } from './channels/assistant-channel.service';
import { AssistantChannelStore } from './channels/assistant-channel.store';
import { FeishuAppRegistrationService } from './channels/feishu-app-registration.service';

/**
 * 个人助理模块：固定会话 + 隐藏智能体 + 独立通道。
 *
 * 注意：本模块不导入 BotGatewayModule——产品上不是机器人中心的一部分，
 * 通道适配器按需直接实例化（详见 channels/）。ChatModule 提供 SessionService /
 * ChatRunnerService；PersistenceModule 是全局模块，MESSAGE_STORE_TOKEN 可直接注入。
 */
@Module({
  imports: [ChatModule, AgentsModule, SharedModule],
  controllers: [PersonalAssistantController],
  providers: [
    PersonalAssistantService,
    AssistantChannelStore,
    FeishuAppRegistrationService,
    AssistantChannelService,
    // 通道适配器复用机器人中心的平台工具（文件下载/唯一文件名），
    // 但本模块不导入 BotGatewayModule，不会启动任何 Bot 实例。
    PlatformUtilsService,
  ],
  exports: [PersonalAssistantService],
})
export class PersonalAssistantModule {}
