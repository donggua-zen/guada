import { Module } from "@nestjs/common";
import { MobileAccessController } from "./mobile-access.controller";
import { MobileAccessService } from "./mobile-access.service";
import { SshTunnelService } from "./ssh-tunnel.service";
import { RelayTunnelService } from "./relay/relay-tunnel.service";

/**
 * 移动访问模块：局域网 + 公网（relay 代理服务 / 旧 SSH 反向隧道）。
 * SettingsStorage 由全局 SharedModule 提供，AUTH_PROVIDER_PORT 由全局 AuthModule 提供，无需显式 import。
 */
@Module({
  controllers: [MobileAccessController],
  providers: [MobileAccessService, SshTunnelService, RelayTunnelService],
  exports: [MobileAccessService],
})
export class MobileAccessModule {}
