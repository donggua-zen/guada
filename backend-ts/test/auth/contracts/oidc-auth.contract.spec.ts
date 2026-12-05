/**
 * 契约测试的实际 provider 装配：内置 OIDC（跳转登录）
 *
 * 协议细节由 test/auth/oidc/ 覆盖，这里用替身客户端把「发起 → 回调」接起来，
 * 证明 OIDC provider 与本地账户满足同一份端口契约。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { OidcAccountStore } from "../../../src/modules/auth/oidc-account.store";
import type {
  AuthPrincipal,
  AuthProviderPort,
} from "../../../src/modules/auth/providers/auth-provider.port";
import { OidcAuthProvider } from "../../../src/modules/auth/providers/oidc-auth.provider";
import { runAuthProviderContract } from "./auth-provider.contract";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

runAuthProviderContract(
  "oidc",
  {
    anonymous: false,
    async make(): Promise<AuthProviderPort> {
      const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "oidc-auth-contract-"));
      tempDirs.push(settingsDir);
      return new OidcAuthProvider(
        {
          issuer: "https://idp.example.com",
          clientId: "guada-web",
          redirectUri: "https://chat.example.com/auth/callback",
          allowedUsers: ["alice@example.com"],
          displayName: "SSO",
        },
        {
          startLogin: async (_config: unknown, state: string) => ({
            authorizeUrl: `https://idp.example.com/authorize?state=${state}`,
            state,
            codeVerifier: "verifier",
            nonce: "nonce",
          }),
          finishLogin: async () => ({
            issuer: "https://idp.example.com",
            subject: "user-1",
            email: "alice@example.com",
            username: "alice",
            nickname: "Alice",
            avatarUrl: null,
          }),
        } as any,
        new OidcAccountStore(settingsDir),
      );
    },

    async login(provider): Promise<AuthPrincipal> {
      const begin = await provider.beginRedirect!("oidc");
      return provider.completeRedirect!("oidc", { code: "auth-code", state: begin.state });
    },
  },
);
