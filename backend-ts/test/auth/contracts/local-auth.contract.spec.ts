/**
 * 契约测试的实际 provider 装配：内置本地账户
 *
 * 这一层把「端口契约」与「具体实现」接起来：契约文件只写行为断言，
 * 实现差异（账户文件、临时目录）全部收在这里。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigService } from "@nestjs/config";
import { AccountFileStore } from "../../../src/modules/auth/account-file.store";
import { LocalAuthProvider } from "../../../src/modules/auth/providers/local-auth.provider";
import type { AuthProviderPort } from "../../../src/modules/auth/providers/auth-provider.port";
import { runAuthProviderContract } from "./auth-provider.contract";

/** 每个用例独立的设置目录（account.json 落在这里） */
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

runAuthProviderContract("local", {
  async make(options): Promise<AuthProviderPort> {
    const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-auth-contract-"));
    tempDirs.push(settingsDir);
    const store = new AccountFileStore(
      new ConfigService({ SETTINGS_DIR: settingsDir }) as ConfigService,
    );
    // 全新目录 → 默认账户 guada、未设密码；需要登录时就设一个
    await store.ensureReady();
    if (options.authRequired) await store.setPassword("Contract-Pass-123");
    return new LocalAuthProvider(store);
  },

  async login(provider) {
    const principal = await provider.verifyPassword!({
      username: "guada",
      password: "Contract-Pass-123",
    });
    if (!principal) throw new Error("契约装配：登录失败");
    return principal;
  },
});
