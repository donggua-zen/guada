import { JwtService } from "@nestjs/jwt";
import type { AuthPrincipal, AuthProviderPort } from "../../../src/modules/auth/providers/auth-provider.port";
import { SessionTokenService } from "../../../src/modules/auth/session-token.service";

/**
 * AuthProvider 端口的行为契约
 *
 * 只写对所有 provider 都成立的行为断言，不涉及任何一种登录方式的细节。
 * 新增一个 provider（内置或外部包）时，照 local-auth.contract.spec.ts 的样子
 * 写一份装配 + 调用这里，即可证明它满足核心的契约。
 */

export interface ProviderFixture {
  /**
   * 是否支持「不需要登录」（本地账户未设密码时）。
   * 缺省 true；false 时 make 收到的 authRequired 会被忽略——这种 provider 永远要求登录。
   */
  anonymous?: boolean;
  /** 造一个 provider 实例：authRequired=true 时它必须要求登录，false 时必须允许匿名进入 */
  make(options: { authRequired: boolean }): AuthProviderPort | Promise<AuthProviderPort>;
  /** 用该 provider 支持的任意方式完成一次登录，返回主体 */
  login(provider: AuthProviderPort): Promise<AuthPrincipal>;
}

export function runAuthProviderContract(name: string, fixture: ProviderFixture): void {
  describe(`${name}：AuthProvider 端口契约`, () => {
    const sessionToken = new SessionTokenService(new JwtService({ secret: `${name}-contract-secret` }));

    it("描述信息完整：id 非空、至少一种登录方式、方式 id 不重复", async () => {
      const provider = await fixture.make({ authRequired: true });
      const { descriptor } = provider;

      expect(descriptor.id.length).toBeGreaterThan(0);
      expect(descriptor.methods.length).toBeGreaterThan(0);
      expect(new Set(descriptor.methods.map((m) => m.id)).size).toBe(descriptor.methods.length);
      for (const method of descriptor.methods) {
        expect(["password", "redirect"]).toContain(method.kind);
      }
    });

    it("声明了哪种登录方式，就实现了对应的入口", async () => {
      const provider = await fixture.make({ authRequired: true });
      const kinds = provider.descriptor.methods.map((m) => m.kind);

      if (kinds.includes("password")) expect(provider.verifyPassword).toBeInstanceOf(Function);
      if (kinds.includes("redirect")) {
        expect(provider.beginRedirect).toBeInstanceOf(Function);
        expect(provider.completeRedirect).toBeInstanceOf(Function);
      }
    });

    if (fixture.anonymous === false) {
      it("不支持匿名进入：永远要求登录，匿名拿不到主体", async () => {
        for (const authRequired of [true, false]) {
          const provider = await fixture.make({ authRequired });

          await expect(provider.isAuthRequired()).resolves.toBe(true);
          await expect(provider.resolveAnonymous()).resolves.toBeNull();
        }
      });
    } else {
      it("不需要登录：isAuthRequired=false，匿名能拿到属于本 provider 的主体", async () => {
        const provider = await fixture.make({ authRequired: false });

        await expect(provider.isAuthRequired()).resolves.toBe(false);
        const principal = await provider.resolveAnonymous();
        expect(principal?.provider).toBe(provider.descriptor.id);
      });

      it("需要登录：isAuthRequired=true，匿名拿不到主体", async () => {
        const provider = await fixture.make({ authRequired: true });

        await expect(provider.isAuthRequired()).resolves.toBe(true);
        await expect(provider.resolveAnonymous()).resolves.toBeNull();
      });
    }

    it("登录得到的主体属于本 provider，且带稳定 id", async () => {
      const provider = await fixture.make({ authRequired: true });
      const principal = await fixture.login(provider);

      expect(principal.provider).toBe(provider.descriptor.id);
      expect(principal.id.length).toBeGreaterThan(0);
      expect(typeof principal.username).toBe("string");
    });

    it("主体签成会话令牌后，能被同一个 provider 解析回同一个主体（请求鉴权的往返）", async () => {
      const provider = await fixture.make({ authRequired: true });
      const principal = await fixture.login(provider);

      const token = sessionToken.sign({ sub: principal.id, provider: principal.provider });
      const session = await sessionToken.verify(token);

      expect(session).toEqual({ sub: principal.id, provider: principal.provider });
      await expect(provider.resolvePrincipal(session!)).resolves.toEqual(principal);
    });

    it("别的 provider 签发的会话 → null（不能串用主体）", async () => {
      const provider = await fixture.make({ authRequired: true });

      await expect(
        provider.resolvePrincipal({ sub: "somebody", provider: `${provider.descriptor.id}-other` }),
      ).resolves.toBeNull();
    });

    it("不认识的主体 → null", async () => {
      const provider = await fixture.make({ authRequired: true });

      await expect(
        provider.resolvePrincipal({
          sub: "nobody-knows-this-subject",
          provider: provider.descriptor.id,
        }),
      ).resolves.toBeNull();
    });
  });
}
