import { Module } from "@nestjs/common";
import {
  WorkSourceRegistry,
  registerCoreWorkSources,
} from "./work-source.registry";
import { WorkRegistryService } from "./work-registry.service";
import { WorkRecoveryService } from "./work-recovery.service";
import { WorkController } from "./work.controller";
import { WorkPlugin } from "./work.plugin";

/**
 * 后台 Work 控制面。
 *
 * 刻意不 import ChatModule / PluginsModule / RemoteWorkspaceModule：
 * - 通知由 ChatModule 的 WorkNotifierService 订阅 work.settled；
 * - 工具注册由 ShellModule（已 import PluginsModule）负责；
 * - 会话类 link 的懒恢复由 SubAgentManager / SessionOrchestration 注册 resolver。
 * 依赖方向仍是 producer → Work，Work 不反向依赖。
 */
@Module({
  controllers: [WorkController],
  providers: [
    {
      provide: WorkSourceRegistry,
      useFactory: () => {
        const registry = new WorkSourceRegistry();
        registerCoreWorkSources(registry);
        return registry;
      },
    },
    WorkRegistryService,
    WorkRecoveryService,
    WorkPlugin,
  ],
  exports: [WorkSourceRegistry, WorkRegistryService, WorkRecoveryService, WorkPlugin],
})
export class WorkModule {}
