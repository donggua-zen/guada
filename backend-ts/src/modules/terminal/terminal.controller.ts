import { Controller, Delete, Param } from "@nestjs/common";
import { SessionService } from "../chat/session.service";
import { TerminalService } from "./terminal.service";

@Controller("terminal")
export class TerminalController {
  constructor(
    private readonly terminalService: TerminalService,
    private readonly sessionService: SessionService,
  ) {}

  /** 显式关闭标签对应的 PTY；鉴权由全局 AuthGuard 提供 */
  @Delete(":terminalId")
  async dispose(
    @Param("terminalId") terminalId: string,
  ) {
    const handle = this.terminalService.get(terminalId);
    const session = await this.sessionService.getSessionById(handle.sessionId);
    if (!session) throw new Error("Terminal not found or unauthorized");
    this.terminalService.disposeForSession(terminalId, handle.sessionId);
    return { success: true, terminalId };
  }
}
