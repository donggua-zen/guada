import { Injectable } from "@nestjs/common";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * HTML 预览票据
 *
 * 预览内容不可信，不应依赖会话 Cookie 或可伪造的请求头。票据放在预览 URL 路径里：
 * - 由受保护的 POST 端点签发（只有已登录的浏览器拿得到）；
 * - 每次预览重新签发，30 分钟过期；服务重启即失效（密钥为进程级随机值）；
 * - 必须匹配会话。HTML 入口另签入预览模式和目录；无 scope 的旧用法供 Markdown 引用资源。
 *
 * 形状：`v1.<base64url(payload)>.<base64url(HMAC-SHA256)>`，签名覆盖 payload。
 */

const TICKET_VERSION = "v1";
const TICKET_TTL_MS = 30 * 60 * 1000;
/** 票据路径段的合法形状（base64url），用于快速拒绝明显非法的输入 */
const TICKET_PATTERN = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export interface PreviewTicket {
  ticket: string;
  /** 过期时间（epoch ms），前端可用于提前续签 */
  expiresAt: number;
}

export interface PreviewScope {
  mode: "web" | "desktop";
  /** 服务端从已验证的入口推导的相对目录；工作区根为 . */
  root: string;
  /** 绑定真实工作区，避免会话换目录后复用；票据不包含本机绝对路径。 */
  workspaceId: string;
}

interface TicketPayload {
  v: 1;
  /** 会话 id：票据只对该会话有效 */
  sid: string;
  /** 过期时间（epoch ms） */
  exp: number;
  scope?: PreviewScope;
}

@Injectable()
export class PreviewTicketService {
  /** 进程级随机密钥：重启后旧票据全部失效（预览本身就是短生命周期资源） */
  private readonly key = randomBytes(32);

  mint(sessionId: string, scope?: PreviewScope): PreviewTicket {
    const payload: TicketPayload = {
      v: 1,
      sid: sessionId,
      exp: Date.now() + TICKET_TTL_MS,
      scope,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = this.sign(body);
    return { ticket: `${TICKET_VERSION}.${body}.${signature}`, expiresAt: payload.exp };
  }

  verify(ticket: string, sessionId: string): boolean {
    return this.verifyAndRead(ticket, sessionId) !== null;
  }

  /** 校验成功才返回声明。无效票据不能当作没有 scope 的旧票据使用。 */
  verifyAndRead(ticket: string, sessionId: string): TicketPayload | null {
    if (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket)) return null;
    const [, body, signature] = ticket.split(".");
    const expected = this.sign(body);
    if (
      signature.length !== expected.length ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    ) {
      return null;
    }
    let payload: TicketPayload;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (payload?.v !== 1 || payload.sid !== sessionId ||
        !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
    const { scope } = payload;
    if (scope !== undefined && (
      (scope?.mode !== "web" && scope?.mode !== "desktop") ||
      typeof scope.root !== "string" || !scope.root ||
      typeof scope.workspaceId !== "string" || !scope.workspaceId
    )) return null;
    return payload;
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }
}
