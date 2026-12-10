import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { UploadModule } from "./common/upload/upload.module";
import { SharedModule } from "./common/services/shared.module";
import { WorkspaceModule } from "./common/workspace/workspace.module";
import { ChatModule } from "./modules/chat/chat.module";
import { GoalModule } from "./modules/goal/goal.module";
import { ModelsModule } from "./modules/models/models.module";
import { AuthModule } from "./modules/auth/auth.module";
import { AgentsModule } from "./modules/agents/agents.module";
import { FilesModule } from "./modules/files/files.module";
import { McpServersModule } from "./modules/mcp-servers/mcp-servers.module";
import { McpMarketModule } from "./modules/mcp-market/mcp-market.module";
import { SkillMarketModule } from "./modules/skill-market/skill-market.module";
import { SettingsModule } from "./modules/settings/settings.module";
import { PolicyModule } from "./modules/policy/policy.module";
import { UsersModule } from "./modules/users/users.module";
import { ToolsModule } from "./modules/tools/tools.module";
import { KnowledgeBaseModule } from "./modules/knowledge-base/knowledge-base.module";
import { SearchModule } from "./common/search/search.module";
import { McpClientModule } from "./common/mcp/mcp-client.module";
import { BotGatewayModule } from "./modules/bot-gateway/bot-gateway.module";
import { PersonalAssistantModule } from "./modules/personal-assistant/personal-assistant.module";
import { SkillsModule } from './modules/skills/skills.module';
import { LlmCoreModule } from './modules/llm-core/providers.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
import { SubAgentModule } from './modules/sub-agent/sub-agent.module';
import { WorkflowModule } from './modules/workflow/workflow.module';
import { ShellModule } from './modules/shell/shell.module';
import { CommandsModule } from './modules/commands/commands.module';
import { BridgeModule } from './modules/bridge/bridge.module';
import { RuntimeModule } from './modules/runtime/runtime.module';
import { GitModule } from './modules/git/git.module';
import { TerminalModule } from './modules/terminal/terminal.module';
import { PersistenceModule } from './common/persistence/persistence.module';
import { StoreModule } from './common/store/store.module';
import { HealthModule } from './modules/health/health.module';
import { UsageModule } from './modules/usage/usage.module';
import { TrajectoryModule } from './modules/trajectory/trajectory.module';
import { MobileAccessModule } from './modules/mobile-access/mobile-access.module';
import { SpeechModule } from './modules/speech/speech.module';
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    EventEmitterModule.forRoot({
      // 全局事件发射器，供模块间解耦通信
      wildcard: false,
      delimiter: '.',
      maxListeners: 20,
    }),
    LlmCoreModule, // LLM 核心模块（全局）
    // 持久化机制层（@Global）：事件日志介质（MESSAGE_EVENT_LOG）+ 业务存储（MESSAGE_STORE_TOKEN）。
    // 各域 store 的初始化顺序由所属模块的 onModuleInit 自行负责。
    PersistenceModule,
    // 存储端口层（@Global）：会话元信息/分组/目录分组/用量/资产 → 按驱动装配门面。
    // 必须先于 UsageModule：UsageModule 的 UsageService 依赖 USAGE_PORT 与 SESSION_META_PORT。
    StoreModule,
    UsageModule, // Token 用量统计（@Global；LLMService 经全局导出注入 UsageService）
    TrajectoryModule, // 模型调用轨迹（JSONL 即轨迹 + 拉式投影）
    SharedModule, // 全局共享服务（UploadPathService, UrlService）
    WorkspaceModule, // 全局 WorkspaceProvider 抽象层
    UploadModule, // 全局上传路径模块
    SearchModule, // 会话内容搜索（JSONL 实时批扫描，无索引库）
    McpClientModule, // MCP 客户端模块（全局）
    SkillsModule, // Skills 集成框架模块
    ChatModule,
    GoalModule,      // 会话目标（事实源 = JSONL 事件日志，零 DB 改动）
    ModelsModule,
    AuthModule,
    AgentsModule,
    FilesModule,
    McpServersModule,
    McpMarketModule, // MCP 市场（消费端：榜单 + 配置解析 + 导入）
    SkillMarketModule, // 技能市场（消费端：SkillHub 列表/详情/安装）
    SettingsModule,
    PolicyModule, // 命令策略规则（policy.yaml 的读写 API）
    UsersModule,
    SpeechModule, // 语音输入 / 朗读引擎注册表（@Global；默认关闭）
    ToolsModule,
    KnowledgeBaseModule,
    BotGatewayModule, // 机器人网关模块
    PersonalAssistantModule, // 个人助理（固定会话 + 独立微信/飞书通道）
    SchedulerModule,  // 定时任务模块
    SubAgentModule,   // 子 Agent 模块
    WorkflowModule,   // Workflow 子代理编排模块
    ShellModule,      // Shell 命令行模块
    CommandsModule,   // 命令提供者注册 & 聚合接口
    BridgeModule,     // Electron ↔ Backend 通信桥（全局）
    RuntimeModule,    // 运行态广播（keep-awake 忙碌状态 → Electron）
    GitModule,        // Git 源码管理模块
    TerminalModule,   // 终端模块（后端 PTY + WebSocket）
    HealthModule,      // 健康检查端点（Electron 看门狗探测用）
    MobileAccessModule, // 移动访问：局域网 + 公网 SSH 隧道
  ],
})
export class AppModule {}
