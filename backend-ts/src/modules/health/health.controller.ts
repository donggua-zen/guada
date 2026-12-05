import { Controller, Get } from "@nestjs/common";
import { Public } from "../auth/public.decorator";

/**
 * 轻量健康检查端点：供 Electron 看门狗探测后端存活。
 * 故障判读在 Electron 侧完成：连接被拒 = 进程死亡；请求超时 = 事件循环阻塞。
 * 必须匿名可访问：看门狗不持有登录凭据。
 */
@Controller("health")
export class HealthController {
  @Public()
  @Get()
  check() {
    return {
      status: "ok",
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }
}
