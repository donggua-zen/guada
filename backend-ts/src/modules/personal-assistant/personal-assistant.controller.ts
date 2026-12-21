import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { PersonalAssistantService } from './personal-assistant.service';
import { AssistantChannelService } from './channels/assistant-channel.service';
import type { AssistantChannelId } from './channels/assistant-channel.types';
import type { AssistantProactiveSettingsPatch } from './channels/assistant-channel.types';
import { AssistantProactiveService } from './proactive/assistant-proactive.service';
import type { AssistantProactiveTriggerKind } from './proactive/assistant-proactive.types';
import {
  FeishuManualCredentialsDto,
  FeishuRegisterStartDto,
  WechatVerificationDto,
} from './dto/channel.dto';

/**
 * 个人助理 HTTP 入口（全局前缀 /api/v1）。
 *
 * 助理通道与机器人中心完全独立：这里没有 bot 实例，也不创建 bot session；
 * 所有消息最终进入固定会话 `assistant`。
 */
@Controller('assistant')
export class PersonalAssistantController {
  constructor(
    private readonly assistant: PersonalAssistantService,
    private readonly channels: AssistantChannelService,
    private readonly proactive: AssistantProactiveService,
  ) {}

  /** 固定会话 + 隐藏智能体快照（必要时创建/自愈） */
  @Get()
  async getAssistant() {
    const snapshot = await this.assistant.ensureAssistant();
    return {
      ...snapshot,
      session: sanitizeAssistantSession(snapshot.session),
      agent: sanitizeAssistantAgent(snapshot.agent),
      channels: await this.channels.getChannels(),
      proactive: await this.proactive.getStatus(),
      sessionId: snapshot.session?.id ?? 'assistant',
    };
  }

  /** 助理设置页读取隐藏智能体（不返回固定提示词本体） */
  @Get('agent')
  async getAssistantAgent() {
    const snapshot = await this.assistant.ensureAssistant();
    return sanitizeAssistantAgent(snapshot.agent);
  }

  /** 开启新对话：写入 assistant/segment 边界事件 */
  @Post('segments')
  async startNewSegment() {
    const result = await this.assistant.startNewSegment();
    return { success: true, ...result };
  }

  // ============ 通道 ============

  @Get('channels')
  getChannels() {
    return this.channels.getChannels();
  }

  @Post('channels/wechat/login')
  startWechatLogin() {
    return this.channels.startWechatLogin();
  }

  @Get('channels/wechat/qr')
  getWechatQr() {
    return this.channels.getChannel('wechat');
  }

  @Post('channels/wechat/verification')
  async submitWechatVerification(@Body() dto: WechatVerificationDto) {
    await this.channels.submitWechatVerification(dto.code);
    return this.channels.getChannel('wechat');
  }

  @Delete('channels/wechat')
  async logoutWechat() {
    await this.channels.logoutWechat();
    return { success: true, channel: await this.channels.getChannel('wechat') };
  }

  @Post('channels/feishu/register/start')
  startFeishuRegistration(@Body() dto: FeishuRegisterStartDto) {
    return this.channels.startFeishuRegistration(dto.domain);
  }

  @Get('channels/feishu/register/status')
  pollFeishuRegistration(@Query('sessionId') sessionId: string) {
    return this.channels.pollFeishuRegistration(String(sessionId ?? ''));
  }

  @Post('channels/feishu/manual')
  saveFeishuManual(@Body() dto: FeishuManualCredentialsDto) {
    return this.channels.saveFeishuManual(dto);
  }

  @Delete('channels/feishu')
  async logoutFeishu() {
    await this.channels.logoutFeishu();
    return { success: true, channel: await this.channels.getChannel('feishu') };
  }

  /** 重新生成绑定码（同时解除当前 owner） */
  @Post('channels/:channel/bind-code')
  async regenerateBindCode(@Param('channel') channel: string) {
    const id = assertChannelId(channel);
    const bindCode = await this.channels.regenerateBindCode(id);
    return { success: true, bindCode, channel: await this.channels.getChannel(id) };
  }

  /** 解除 owner（重新生成绑定码，保留通道连接） */
  @Delete('channels/:channel/owner')
  async clearOwner(@Param('channel') channel: string) {
    const id = assertChannelId(channel);
    const bindCode = await this.channels.clearOwner(id);
    return { success: true, bindCode, channel: await this.channels.getChannel(id) };
  }

  // ============ 主动消息 ============

  @Get('proactive/status')
  async getProactiveStatus() {
    return this.proactive.getStatus();
  }

  @Get('proactive/settings')
  async getProactiveSettings() {
    return this.proactive.getSettings();
  }

  @Put('proactive/settings')
  async updateProactiveSettings(
    @Body() patch: AssistantProactiveSettingsPatch,
  ) {
    return this.proactive.updateSettings(patch ?? {});
  }

  @Post('proactive/read')
  async markProactiveRead(@Body() body?: { messageId?: string }) {
    const result = await this.proactive.markRead(body?.messageId ?? null);
    return { success: true, ...result };
  }

  /** 兼容计划接口命名：/assistant/read 与 /assistant/proactive/read 等价 */
  @Post('read')
  async markProactiveReadAlias(@Body() body?: { messageId?: string }) {
    const result = await this.proactive.markRead(body?.messageId ?? null);
    return { success: true, ...result };
  }

  @Get('proactive/triggers')
  async listProactiveTriggers(@Query('limit') limit?: string) {
    const parsed = Number(limit);
    return {
      items: await this.proactive.listTriggers(
        Number.isFinite(parsed) && parsed > 0 ? parsed : 50,
      ),
    };
  }

  @Post('proactive/trigger')
  async triggerProactive(
    @Body()
    body: {
      content?: string;
      prompt?: string;
      title?: string;
      channels?: AssistantChannelId[];
      kind?: AssistantProactiveTriggerKind;
    },
  ) {
    const content = String(body?.content ?? body?.prompt ?? '').trim();
    if (!content) {
      throw new BadRequestException('content is required');
    }
    return this.proactive.triggerManual({
      content,
      title: body?.title,
      channels: body?.channels,
    });
  }
}

function assertChannelId(value: string): AssistantChannelId {
  if (value === 'wechat' || value === 'feishu') return value;
  throw new BadRequestException(`未知通道: ${value}`);
}

/** 助理智能体对外视图：固定提示词不下发（设置页只编辑技能/工具/模型等） */
function sanitizeAssistantAgent(agent: any) {
  if (!agent) return agent;
  const settings = agent.settings && typeof agent.settings === 'object'
    ? { ...agent.settings }
    : {};
  delete settings.systemPrompt;
  return { ...agent, settings };
}

/** 会话里挂载的 agent 视图同样去掉固定提示词 */
function sanitizeAssistantSession(session: any) {
  if (!session?.agent) return session;
  return { ...session, agent: sanitizeAssistantAgent(session.agent) };
}
