import { Global, Module, OnModuleInit } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { PluginManager } from "./plugin.manager";
import { PluginsController } from "./plugins.controller";
import { ExternalPluginLoader } from "./external/external-plugin-loader";
import { FilePlugin } from "./builtins/file.plugin";
import { ImageRecognitionPlugin } from "./builtins/image-recognition.plugin";
import { MemoryPlugin } from "./builtins/memory.plugin";
import { TimePlugin } from "./builtins/time.plugin";
import { BrowserScriptPlugin } from "./builtins/browser-script.plugin";
import { ComputerPlugin } from "./builtins/computer.plugin";
import { TodoPlugin } from "./builtins/todo.plugin";
import { WebSearchPlugin } from "./builtins/web-search.plugin";
import { PlanModePlugin } from "./builtins/plan-mode.plugin";
import { AskUserPlugin } from "./builtins/ask-user.plugin";
import { RemoteWorkspaceModule } from "../remote-workspace/remote-workspace.module";
import { MetasoProvider } from "./builtins/search-providers/metaso.provider";
import { TavilyProvider } from "./builtins/search-providers/tavily.provider";
import { BochaProvider } from "./builtins/search-providers/bocha.provider";
import { DeepSeekProvider } from "./builtins/search-providers/deepseek.provider";
import { AgentHomeProvider } from "./builtins/search-providers/agenthome.provider";
import { PromptCollector } from "./prompt-collector.service";
import { PromptAssembler } from "./prompt-assembler.service";
import { NlsService } from "./i18n/nls.service";
import { TurnReminderRegistry } from "./turn-reminders/turn-reminder.registry";
import { PluginPathsService } from "./paths/plugin-paths.service";
import { PluginHookRegistry } from "./hooks/plugin-hook.registry";
import { LocalSlashCommandRegistry } from "../chat/commands/local-slash-command.registry";
import { WorkModule } from "../work/work.module";
import { PluginHttpRegistry } from "./http/plugin-http.registry";
import { PluginHttpController } from "./http/plugin-http.controller";
import { PluginLlmService } from "./llm/plugin-llm.service";
import { PluginMarketModule } from "./market/market.module";
import { DefaultAssistantPlugin } from "../agents/default-assistant.plugin";

@Global()
@Module({
  imports: [RemoteWorkspaceModule, WorkModule, PluginMarketModule],
  controllers: [PluginsController, PluginHttpController],
  providers: [
    PluginManager,
    PromptCollector,
    PromptAssembler,
    NlsService,
    TurnReminderRegistry,
    PluginPathsService,
    PluginHookRegistry,
    // v3：插件 HTTP 路由注册表 + 模型调用服务
    PluginHttpRegistry,
    PluginLlmService,
    // v2：动作型本地命令注册表上移到全局插件模块，
    // 避免 PluginsModule ↔ ChatModule 的模块循环（ChatController 仍直接注入）。
    LocalSlashCommandRegistry,
    // ExternalPluginLoader 放在内建插件之后，确保 onModuleInit 顺序
    ExternalPluginLoader,
    DefaultAssistantPlugin,
    FilePlugin,
    ImageRecognitionPlugin,
    MemoryPlugin,
    TimePlugin,
    BrowserScriptPlugin,
    ComputerPlugin,
    TodoPlugin,
    WebSearchPlugin,
    PlanModePlugin,
    AskUserPlugin,
    MetasoProvider,
    TavilyProvider,
    BochaProvider,
    DeepSeekProvider,
    AgentHomeProvider,
  ],
  exports: [
    PluginManager,
    PromptCollector,
    PromptAssembler,
    ExternalPluginLoader,
    NlsService,
    TurnReminderRegistry,
    PluginPathsService,
    PluginHookRegistry,
    LocalSlashCommandRegistry,
    PluginHttpRegistry,
  ],
})
export class PluginsModule implements OnModuleInit {
  constructor(
    private readonly pluginManager: PluginManager,
    private readonly moduleRef: ModuleRef,
  ) {}

  async onModuleInit() {
    // 由 NestJS DI 容器自动注入依赖，通过 ModuleRef 获取已实例化的插件
    await this.pluginManager.registerPlugin(
      this.moduleRef.get(DefaultAssistantPlugin),
    );
    await this.pluginManager.registerPlugin(this.moduleRef.get(FilePlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(ImageRecognitionPlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(MemoryPlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(TimePlugin));

    await this.pluginManager.registerPlugin(this.moduleRef.get(TodoPlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(WebSearchPlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(PlanModePlugin));
    await this.pluginManager.registerPlugin(this.moduleRef.get(AskUserPlugin));

    if (process.env.ELECTRON_APP === "true") {
      await this.pluginManager.registerPlugin(this.moduleRef.get(BrowserScriptPlugin));
      // Windows x64 + macOS arm64 are the platforms with a pinned sidecar binary.
      // Intel macs have no pinned binary, so the toolkit stays hidden there.
      if (
        process.platform === "win32" ||
        (process.platform === "darwin" && process.arch === "arm64")
      ) {
        await this.pluginManager.registerPlugin(this.moduleRef.get(ComputerPlugin));
      }
    }

    // ExternalPluginLoader.onModuleInit 会自动扫描并加载外部插件
    // NestJS 保证 module 的 onModuleInit 在 providers 之前执行
    // 内建插件已在上方注册完毕，外部插件加载时可正确检测 id 冲突
  }
}
