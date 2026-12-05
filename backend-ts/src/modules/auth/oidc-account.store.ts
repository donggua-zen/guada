import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Logger } from "@nestjs/common";
import { atomicWriteFile } from "../../common/persistence/file-store-kit";

/**
 * 外部登录（OIDC）资料镜像
 *
 * 单用户模型下只有一条记录：最近一次登录成功的那个账号。会话令牌只带主体 id，
 * 每次请求靠这份镜像把 id 解析回用户名 / 昵称 / 头像，所以后端重启后旧令牌仍可用。
 *
 * 文件缺失或损坏 → 读到 null → 令牌解析不出主体 → 401 重新登录（fail closed，
 * 与 account.json 损坏时「按未设置处理」相反：那边是回到免登录，这边必须回到登录）。
 */

export const OIDC_ACCOUNT_FILE = "auth/oidc-account.json";

export interface OidcAccountRecord {
  /** 主体 id：<issuer>|<sub>，与本地账户的固定 id 不会撞 */
  id: string;
  issuer: string;
  subject: string;
  username: string;
  nickname: string | null;
  avatarUrl: string | null;
  updatedAt: string;
}

export class OidcAccountStore {
  private readonly logger = new Logger(OidcAccountStore.name);
  private readonly filePath: string;
  private cache: OidcAccountRecord | null = null;
  private loaded = false;

  constructor(settingsDir: string) {
    this.filePath = path.join(settingsDir, OIDC_ACCOUNT_FILE);
  }

  getFilePath(): string {
    return this.filePath;
  }

  async read(): Promise<OidcAccountRecord | null> {
    if (!this.loaded) {
      this.cache = await this.readFromDisk();
      this.loaded = true;
    }
    return this.cache;
  }

  async write(record: OidcAccountRecord): Promise<void> {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    await atomicWriteFile(this.filePath, JSON.stringify(record, null, 2));
    this.cache = record;
    this.loaded = true;
  }

  private async readFromDisk(): Promise<OidcAccountRecord | null> {
    try {
      const raw = await fsp.readFile(this.filePath, "utf8");
      const doc = JSON.parse(raw);
      if (!doc || typeof doc !== "object" || typeof doc.id !== "string" || !doc.id) {
        return null;
      }
      return {
        id: doc.id,
        issuer: typeof doc.issuer === "string" ? doc.issuer : "",
        subject: typeof doc.subject === "string" ? doc.subject : "",
        username:
          typeof doc.username === "string" && doc.username ? doc.username : doc.id,
        nickname: typeof doc.nickname === "string" ? doc.nickname : null,
        avatarUrl: typeof doc.avatarUrl === "string" ? doc.avatarUrl : null,
        updatedAt:
          typeof doc.updatedAt === "string"
            ? doc.updatedAt
            : new Date().toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "ENOENT") return null;
      this.logger.warn(
        `外部登录资料文件无法解析，按未登录处理: ${this.filePath} — ${err?.message || err}`,
      );
      return null;
    }
  }
}
