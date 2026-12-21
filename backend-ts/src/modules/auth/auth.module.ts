import { Global, Module, OnModuleInit } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { JwtModule, JwtModuleOptions } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import type { StringValue } from "ms";
import { AuthService } from "./auth.service";
import { AuthController } from "./auth.controller";
import { AuthGuard } from "./auth.guard";
import { AuthenticatorService } from "./authenticator.service";
import { SessionTokenService } from "./session-token.service";
import { SessionCookieService } from "./session-cookie.service";
import { DEFAULT_JWT_EXPIRES_IN } from "./session.constants";
import { AccountFileStore } from "./account-file.store";
import { LocalAuthProvider } from "./providers/local-auth.provider";
import {
  AUTH_PROVIDER_PORT,
  type AuthProviderPort,
} from "./providers/auth-provider.port";
import { createAuthProvider, registerAuthProvider } from "./providers/auth-provider-registry";
import {
  OIDC_AUTH_PROVIDER_ID,
  createOidcAuthProviderFromEnv,
} from "./providers/oidc-auth.provider";
import { CredentialExtractor } from "./credentials/credential-extractor.service";
import { SessionCookieVerifier } from "./credentials/session-cookie.verifier";
import { registerCredentialVerifier } from "./credentials/credential-verifier.registry";

// 内置的外部登录实现：在模块加载期注册，先于 Nest 容器创建。
// 配置在工厂被调用时才读取，缺项即启动失败。
registerAuthProvider(OIDC_AUTH_PROVIDER_ID, () => createOidcAuthProviderFromEnv());

/**
 * 认证模块（全局）
 *
 * - AUTH_PROVIDER_PORT 按 GUADA_AUTH_PROVIDER 装配，缺省是内置本地账户；
 *   外部包在容器创建前 registerAuthProvider(...) 即可替换。
 * - 凭据验证走注册表：本次只注册「会话 Cookie」验证器；未来非浏览器客户端
 *   （API Token）只需注册一个 `kind: "api-token"` 的验证器，见
 *   credentials/credential-verifier.port.ts 的说明。
 * - AuthGuard 以 APP_GUARD 全局注册：控制器默认受保护，@Public() 是唯一公开白名单。
 */
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService): Promise<JwtModuleOptions> => ({
        secret:
          configService.get<string>("JWT_SECRET") ||
          "default-secret-change-in-production",
        signOptions: {
          expiresIn:
            (configService.get<string>("JWT_EXPIRES_IN") as StringValue) ||
            DEFAULT_JWT_EXPIRES_IN,
        },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [
    SessionTokenService,
    SessionCookieService,
    AccountFileStore,
    LocalAuthProvider,
    {
      provide: AUTH_PROVIDER_PORT,
      inject: [LocalAuthProvider],
      useFactory: (local: LocalAuthProvider): AuthProviderPort =>
        createAuthProvider<AuthProviderPort>(() => local),
    },
    CredentialExtractor,
    SessionCookieVerifier,
    AuthenticatorService,
    AuthService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  controllers: [AuthController],
  exports: [
    AuthService,
    AuthenticatorService,
    SessionTokenService,
    SessionCookieService,
    AccountFileStore,
    AUTH_PROVIDER_PORT,
  ],
})
export class AuthModule implements OnModuleInit {
  constructor(private readonly sessionCookieVerifier: SessionCookieVerifier) {}

  onModuleInit(): void {
    // 在容器初始化期注册（先于开始监听），重复注册会在注册表里抛错——早失败好过静默跳过
    registerCredentialVerifier(this.sessionCookieVerifier);
  }
}
