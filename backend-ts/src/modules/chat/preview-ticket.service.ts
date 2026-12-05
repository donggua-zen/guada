import { Injectable } from "@nestjs/common";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * HTML 预览票据
 *
 * 预览 iframe 不能带请求头，也不该拿到会话 Cookie（它的内容不可信）。这里签发一张
 * 绑定会话、有时效的票据，放在预览 URL 的路径里：
 * - 由受保护的 POST 端点签发（只有已登录的浏览器拿得到）；
 * - 每次预览重新签发，30 分钟过期；服务重启即失效（密钥为进程级随机值）；
 * - 与登录令牌无关：泄露一张票据只能读到该会话工作区里的预览文件，且很快过期。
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

interface TicketPayload {
  v: 1;
  /** 会话 id：票据只对该会话有效 */
  sid: string;
  /** 过期时间（epoch ms） */
  exp: number;
}

@Injectable()
export class PreviewTicketService {
  /** 进程级随机密钥：重启后旧票据全部失效（预览本身就是短生命周期资源） */
  private readonly key = randomBytes(32);

  mint(sessionId: string): PreviewTicket {
    const payload: TicketPayload = {
      v: 1,
      sid: sessionId,
      exp: Date.now() + TICKET_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = this.sign(body);
    return { ticket: `${TICKET_VERSION}.${body}.${signature}`, expiresAt: payload.exp };
  }

  /** 校验票据：签名、格式、会话绑定、有效期 */
  verify(ticket: string, sessionId: string): boolean {
    if (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket)) return false;
    const parts = ticket.split(".");
    if (parts.length !== 3) return false;
    const [, body, signature] = parts;
    const expected = this.sign(body);
    if (
      signature.length !== expected.length ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    ) {
      return false;
    }
    let payload: TicketPayload;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    return (
      payload?.v === 1 &&
      payload.sid === sessionId &&
      Number.isFinite(payload.exp) &&
      payload.exp > Date.now()
    );
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }
}
