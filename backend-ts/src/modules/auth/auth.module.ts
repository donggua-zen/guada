import { Global, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { JwtModule, JwtModuleOptions } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import type { StringValue } from "ms";
import { AuthService } from "./auth.service";
import { AuthController } from "./auth.controller";
import { AuthGuard } from "./auth.guard";
import { AuthenticatorService } from "./authenticator.service";
import { SessionTokenService } from "./session-token.service";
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

// 内置的外部登录实现：在模块加载期注册，先于 Nest 容器创建。
// 配置在工厂被调用时才读取，缺项即启动失败。
registerAuthProvider(OIDC_AUTH_PROVIDER_ID, () => createOidcAuthProviderFromEnv());

/**
 * 认证模块（全局）
 *
 * - AUTH_PROVIDER_PORT 按 GUADA_AUTH_PROVIDER 装配，缺省是内置本地账户；
 *   外部包在容器创建前 registerAuthProvider(...) 即可替换，见 providers/auth-provider-registry.ts。
 * - AuthGuard 以 APP_GUARD 全局注册：控制器默认受保护，@Public() 是唯一的公开白名单，
 *   业务模块不需要再 import 本模块来做守卫 DI。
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
            (configService.get<string>("JWT_EXPIRES_IN") as StringValue) || "7d",
        },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [
    SessionTokenService,
    AccountFileStore,
    LocalAuthProvider,
    {
      provide: AUTH_PROVIDER_PORT,
      inject: [LocalAuthProvider],
      useFactory: (local: LocalAuthProvider): AuthProviderPort =>
        createAuthProvider<AuthProviderPort>(() => local),
    },
    AuthenticatorService,
    AuthService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  controllers: [AuthController],
  exports: [
    AuthService,
    AuthenticatorService,
    SessionTokenService,
    AccountFileStore,
    AUTH_PROVIDER_PORT,
  ],
})
export class AuthModule {}
