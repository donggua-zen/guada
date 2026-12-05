import { Module } from "@nestjs/common";
import { JobRegistryService } from "./job-registry.service";
import { JobRecoveryService } from "./job-recovery.service";
import { JobsPlugin } from "./jobs.plugin";
import { JobsController } from "./jobs.controller";

/**
 * 通用后台作业控制面。
 *
 * 刻意不 import ChatModule / PluginsModule / RemoteWorkspaceModule：
 * - 通知由 ChatModule 的 JobNotifierService 订阅 job.settled；
 * - 工具注册由 ShellModule（已 import PluginsModule）负责；
 * - 无状态恢复由 SubAgentModule 在 onModuleInit 向 JobRecoveryService 注册处理器
 *   （依赖方向仍是 SubAgent → Jobs，Jobs 不反向依赖）。
 * 这样可避免 JobsModule ↔ ChatModule ↔ RemoteWorkspaceModule 的循环依赖。
 */
@Module({
  controllers: [JobsController],
  providers: [JobRegistryService, JobRecoveryService, JobsPlugin],
  exports: [JobRegistryService, JobRecoveryService, JobsPlugin],
})
export class JobsModule {}
