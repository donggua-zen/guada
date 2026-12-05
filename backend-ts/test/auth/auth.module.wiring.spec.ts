import "reflect-metadata";
import { Global, Module } from "@nestjs/common";
import { GLOBAL_MODULE_METADATA, MODULE_METADATA } from "@nestjs/common/constants";
import { ConfigModule } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UrlService } from "../../src/common/services/url.service";
import { AuthModule } from "../../src/modules/auth/auth.module";
import { AuthService } from "../../src/modules/auth/auth.service";
import { AuthGuard } from "../../src/modules/auth/auth.guard";
import { AuthenticatorService } from "../../src/modules/auth/authenticator.service";
import { SESSION_COOKIE_NAME } from "../../src/modules/auth/session-cookie.service";
import { __resetCredentialVerifiersForTest } from "../../src/modules/auth/credentials/credential-verifier.registry";
import {
  AUTH_PROVIDER_PORT,
  type AuthPrincipal,
  type AuthProviderPort,
} from "../../src/modules/auth/providers/auth-provider.port";
import {
  __resetAuthProvidersForTest,
  registerAuthProvider,
} from "../../src/modules/auth/providers/auth-provider-registry";
import {
  OIDC_AUTH_PROVIDER_ID,
  createOidcAuthProviderFromEnv,
} from "../../src/modules/auth/providers/oidc-auth.provider";

/**
 * AuthModule 的 Nest DI 装配回归测试
 *
 * 背景：其余鉴权测试都手工 `new AuthService(...)`，**绕过 Nest DI**，
 * 对「端口和注册表都写好了、模块里却漏接一处」这类缺陷完全不可见
 * （存储驱动出过一次同样形状的事故，见 test/store/driver-selection.spec.ts）。
 * 本文件专门走容器编译，把「注册 → 选择 → 装配 → 使用」整条链路钉死。
 */

/** UrlService 在真实应用里由全局 SharedModule 提供；这里只需要它的直通行为 */
@Global()
@Module({
  providers: [
    { provide: UrlService, useValue: { toResourceAbsoluteUrl: (u: string) => u } },
  ],
  exports: [UrlService],
})
class UrlServiceStubModule {}

const EXTERNAL: AuthPrincipal = {
  id: "https://idp.example.com|u1",
  provider: "external",
  username: "alice",
  nickname: "Alice",
  avatarUrl: null,
  wallpaperUrl: null,
};

function makeExternalProvider() {
  const provider: AuthProviderPort = {
    descriptor: {
      id: "external",
      displayName: "外部账户体系",
      methods: [{ id: "external", kind: "redirect", label: "使用外部账户登录" }],
      managesPassword: false,
      editableProfile: false,
    },
    isAuthRequired: jest.fn(async () => true),
    resolveAnonymous: jest.fn(async () => null),
    resolvePrincipal: jest.fn(async (session) =>
      session.provider === "external" ? EXTERNAL : null,
    ),
  };
  return provider;
}

describe("AuthModule 的 Nest DI 装配", () => {
  const OIDC_ENV_KEYS = [
    "GUADA_AUTH_OIDC_ISSUER_URL",
    "GUADA_AUTH_OIDC_CLIENT_ID",
    "GUADA_AUTH_OIDC_CLIENT_SECRET",
    "GUADA_AUTH_OIDC_REDIRECT_URI",
    "GUADA_AUTH_OIDC_ALLOWED_USERS",
  ];
  let saved: Record<string, string | undefined> = {};
  let tmpSettingsDir: string;
  const managedEnvKeys = ["GUADA_AUTH_PROVIDER", "SETTINGS_DIR", ...OIDC_ENV_KEYS];

  async function compile(): Promise<TestingModule> {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        UrlServiceStubModule,
        AuthModule,
      ],
    }).compile();
    // onModuleInit 里注册会话 Cookie 验证器；真实启动时由 Nest 触发，测试要显式 init
    await moduleRef.init();
    return moduleRef;
  }

  beforeEach(() => {
    saved = {};
    for (const key of managedEnvKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    // 全新的设置目录：account.json 不存在 → 默认账户、未设密码
    tmpSettingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-module-"));
    process.env.SETTINGS_DIR = tmpSettingsDir;
    __resetAuthProvidersForTest();
    __resetCredentialVerifiersForTest();
  });

  afterEach(() => {
    for (const key of managedEnvKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    __resetAuthProvidersForTest();
    fs.rmSync(tmpSettingsDir, { recursive: true, force: true });
  });

  it("模块是全局的，AuthGuard 以 APP_GUARD 注册", () => {
    // 键名取自 @nestjs/common 的 Module / Global 装饰器
    expect(Reflect.getMetadata(GLOBAL_MODULE_METADATA, AuthModule)).toBe(true);
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AuthModule);
    expect(providers).toContainEqual({ provide: APP_GUARD, useClass: AuthGuard });
    const exports: unknown[] = Reflect.getMetadata(MODULE_METADATA.EXPORTS, AuthModule);
    expect(exports).toContain(AUTH_PROVIDER_PORT);
  });

  it("缺省装配到内置本地账户，鉴权相关服务都能被容器解析", async () => {
    const moduleRef = await compile();

    const provider = moduleRef.get<AuthProviderPort>(AUTH_PROVIDER_PORT);
    expect(provider.descriptor.id).toBe("local");
    expect(moduleRef.get(AuthenticatorService)).toBeInstanceOf(AuthenticatorService);
    expect(moduleRef.get(AuthService)).toBeInstanceOf(AuthService);
  });

  it("内置链路走通：免密自动进入 → 会话 Cookie → 裁决出主体", async () => {
    const moduleRef = await compile();
    const auth = moduleRef.get(AuthService);
    const authenticator = moduleRef.get(AuthenticatorService);

    const credentials = await auth.autoLogin();

    expect(credentials?.accessToken).toEqual(expect.any(String));
    expect(credentials?.user).toMatchObject({
      username: "guada",
      passwordSet: false,
      provider: "local",
    });
    await expect(
      authenticator.authenticate({
        cookie: `${SESSION_COOKIE_NAME}=${credentials!.accessToken}`,
      }),
    ).resolves.toMatchObject({
      status: "authenticated",
      principal: { id: "local", username: "guada" },
    });
    await expect(auth.getStatus()).resolves.toMatchObject({ authRequired: false, passwordSet: false });
  });

  it("外部注册的 provider 会被装配路径解析到，并真的被裁决点使用", async () => {
    const external = makeExternalProvider();
    registerAuthProvider("external", () => external);
    process.env.GUADA_AUTH_PROVIDER = "external";

    const moduleRef = await compile();

    expect(moduleRef.get<AuthProviderPort>(AUTH_PROVIDER_PORT)).toBe(external);
    // 行为级：需要登录时无凭据进不来；状态接口报出的是外部 provider 的描述
    const authenticator = moduleRef.get(AuthenticatorService);
    await expect(authenticator.authenticate({})).resolves.toEqual({ status: "missing" });
    await expect(moduleRef.get(AuthService).getStatus()).resolves.toMatchObject({
      authRequired: true,
      passwordSet: false,
      provider: { id: "external", managesPassword: false },
    });
  });

  it("GUADA_AUTH_PROVIDER 指向未注册的名字 → 容器编译失败（启动即失败，不静默退化）", async () => {
    process.env.GUADA_AUTH_PROVIDER = "nope";

    await expect(compile()).rejects.toThrow(/认证 provider 未注册：nope/);
  });

  it("GUADA_AUTH_PROVIDER=oidc：装配到内置 OIDC provider；配置缺失则启动失败", async () => {
    // 模块加载期的注册被 beforeEach 清掉了，这里照 auth.module.ts 的做法重新注册
    registerAuthProvider(OIDC_AUTH_PROVIDER_ID, () => createOidcAuthProviderFromEnv());
    process.env.GUADA_AUTH_PROVIDER = "oidc";

    await expect(compile()).rejects.toThrow(/OIDC 登录缺少环境变量/);

    Object.assign(process.env, {
      GUADA_AUTH_OIDC_ISSUER_URL: "https://idp.example.com",
      GUADA_AUTH_OIDC_CLIENT_ID: "guada-web",
      GUADA_AUTH_OIDC_REDIRECT_URI: "https://chat.example.com/auth/callback",
      GUADA_AUTH_OIDC_ALLOWED_USERS: "alice@example.com",
    });
    const moduleRef = await compile();

    expect(moduleRef.get<AuthProviderPort>(AUTH_PROVIDER_PORT).descriptor.id).toBe("oidc");
    await expect(moduleRef.get(AuthService).getStatus()).resolves.toMatchObject({
      authRequired: true,
      passwordSet: false,
      provider: { id: "oidc", managesPassword: false },
    });
  });
});
