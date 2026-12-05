import { PreviewTicketService } from "../../src/modules/chat/preview-ticket.service";

/**
 * HTML 预览票据
 *
 * 预览 iframe 的内容不可信，不能拿会话 Cookie；用一张绑定会话、短时效的 HMAC 票据
 * 放在路径里。测试锁住：正确签名才通过、会话绑定、过期、篡改、跨会话重放。
 */
describe("PreviewTicketService", () => {
  const service = new PreviewTicketService();

  it("mint → verify 往返（同一会话）", () => {
    const { ticket, expiresAt } = service.mint("session-1");

    expect(ticket).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(service.verify(ticket, "session-1")).toBe(true);
  });

  it("票据不能跨会话复用", () => {
    const { ticket } = service.mint("session-1");

    expect(service.verify(ticket, "session-2")).toBe(false);
  });

  it("格式不合法 → false（不抛错）", () => {
    expect(service.verify("", "s")).toBe(false);
    expect(service.verify("v1.abc", "s")).toBe(false);
    expect(service.verify("v2.abc.def", "s")).toBe(false);
    expect(service.verify("v1.abc.def.ghi", "s")).toBe(false);
    expect(service.verify("v1.not base64!.sig", "s")).toBe(false);
  });

  it("篡改 payload → false", () => {
    const { ticket } = service.mint("session-1");
    const [version, body, signature] = ticket.split(".");
    // 换一个 payload 但保留签名
    const forged = Buffer.from(JSON.stringify({ v: 1, sid: "session-2", exp: Date.now() + 1e9 }))
      .toString("base64url");

    expect(service.verify(`${version}.${forged}.${signature}`, "session-2")).toBe(false);
  });

  it("篡改签名 → false", () => {
    const { ticket } = service.mint("session-1");
    const [version, body, signature] = ticket.split(".");
    const flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);

    expect(service.verify(`${version}.${body}.${flipped}`, "session-1")).toBe(false);
  });

  it("过期票据 → false", () => {
    const { ticket } = service.mint("session-1");
    const [version, body] = ticket.split(".");
    // 用同一个服务（同一密钥）签一个已过期的 payload
    const expiredBody = Buffer.from(
      JSON.stringify({ v: 1, sid: "session-1", exp: Date.now() - 1 }),
    ).toString("base64url");
    const sign = (value: string) =>
      (service as unknown as { sign(body: string): string }).sign(value);

    expect(service.verify(`${version}.${expiredBody}.${sign(expiredBody)}`, "session-1")).toBe(false);
    // 原票据仍然有效（过期只影响伪造的那张）
    expect(service.verify(ticket, "session-1")).toBe(true);
  });

  it("可重复签发：每张票据都独立有效（过期时间随签发时刻）", () => {
    const a = service.mint("s");
    const b = service.mint("s");

    expect(service.verify(a.ticket, "s")).toBe(true);
    expect(service.verify(b.ticket, "s")).toBe(true);
    expect(Math.abs(a.expiresAt - b.expiresAt)).toBeLessThan(60_000);
  });
});
