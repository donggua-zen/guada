import * as fs from "node:fs";
import * as path from "node:path";
import {
  deserializeSession,
  isCookieExpired,
  parseSetCookie,
  serializeSession,
  type CookieRecord,
} from "./desktop-session-store";

/**
 * 主进程会话 Cookie 罐（加密持久化）
 *
 * 背景：桌面生产形态的页面是 `guada-app://app`，Chromium 无法把后端下发的
 * Cookie 当作页面同源凭据保存；凭据由主进程代理层持有。若只放内存，用户每次
 * 重启应用都要重新登录——桌面是主要使用形态，这不可接受。
 *
 * 规则（与浏览器语义对齐）：
 * - 只持久化**带 Max-Age/Expires 的持久 Cookie**；会话 Cookie 只留内存；
 * - 「记住我」登录 → 后端下发 Max-Age（30 天）→ 加密落盘 → 下次启动恢复；
 * - 每次已认证请求后端的滑动续期会刷新 Max-Age 并下发新令牌 → 捕获后覆盖内存与落盘；
 * - 登出（后端返回清空 Cookie）→ 删除内存项并删除文件；
 * - 文件用 Electron safeStorage 加密（Windows DPAPI / macOS Keychain /
 *   Linux libsecret），只存在用户目录，不落密码、不进渲染进程；
 * - safeStorage 不可用（或 Linux 只有 basic_text 后端）→ 不落盘，退化为
 *   仅本次进程有效，并在日志里说明。
 */

/** 只依赖 safeStorage 的这个子集，便于将来替换/测试 */
export interface SessionCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux 专有；其它平台可能不存在 */
  getSelectedStorageBackend?(): string;
}

export interface DesktopSessionJarOptions {
  filePath: string;
  cipher: SessionCipher;
  log?: (message: string) => void;
  now?: () => number;
}

interface Entry {
  value: string;
  /** true = 带 Max-Age/Expires，可落盘 */
  persistent: boolean;
  expiresAt?: number;
}

/** 文件写入防抖：滑动续期每次认证请求都会带 Set-Cookie，200ms 内合并落盘 */
const PERSIST_DEBOUNCE_MS = 200;

export class DesktopSessionJar {
  private readonly entries = new Map<string, Entry>();
  private readonly filePath: string;
  private readonly cipher: SessionCipher;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private persistedAvailabilityWarned = false;
  private restored = false;

  constructor(options: DesktopSessionJarOptions) {
    this.filePath = options.filePath;
    this.cipher = options.cipher;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  /** 启动时恢复加密会话；文件缺失/损坏/过期都静默回到未登录 */
  async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    if (!this.canPersist()) return;

    let encrypted: Buffer;
    try {
      encrypted = await fs.promises.readFile(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log(`读取会话文件失败，按未登录处理: ${String(error)}`);
      }
      return;
    }

    let cookies: CookieRecord[] | null = null;
    try {
      cookies = deserializeSession(this.cipher.decryptString(encrypted), this.now());
    } catch (error) {
      this.log(`会话文件无法解密，已丢弃: ${String(error)}`);
    }
    if (!cookies) {
      await this.removeFile();
      return;
    }

    for (const cookie of cookies) {
      this.entries.set(cookie.name, {
        value: cookie.value,
        persistent: true,
        expiresAt: cookie.expiresAt,
      });
    }
    if (cookies.length > 0) {
      this.log(`已恢复 ${cookies.length} 条持久会话 Cookie`);
    }
  }

  /** 捕获后端 Set-Cookie：更新内存，持久 Cookie 触发加密落盘 */
  capture(setCookieHeaders: string[]): void {
    const now = this.now();
    for (const line of setCookieHeaders) {
      const parsed = parseSetCookie(line, now);
      if (!parsed) continue;

      if (
        !parsed.value ||
        (parsed.expiresAt !== undefined && parsed.expiresAt <= now)
      ) {
        this.entries.delete(parsed.name);
        continue;
      }
      this.entries.set(parsed.name, {
        value: parsed.value,
        persistent: parsed.persistent,
        expiresAt: parsed.expiresAt,
      });
    }

    // 顺手清掉已过期的其它 Cookie
    for (const [name, entry] of this.entries) {
      if (isCookieExpired({ name, value: entry.value, expiresAt: entry.expiresAt }, now)) {
        this.entries.delete(name);
      }
    }

    this.schedulePersist();
  }

  /** 注入代理请求头的 Cookie 串（过期的即时过滤并顺手清盘，不发送死凭据） */
  header(): string {
    const now = this.now();
    const parts: string[] = [];
    let pruned = false;
    for (const [name, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.entries.delete(name);
        pruned = true;
        continue;
      }
      parts.push(`${name}=${entry.value}`);
    }
    if (pruned) this.schedulePersist();
    return parts.join("; ");
  }

  /** 清空并删除落盘文件（用户主动登出 / 重置数据时） */
  clear(): void {
    this.entries.clear();
    void this.enqueueWrite();
  }

  /** 退出前调用：把防抖窗口里的变更落盘 */
  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.enqueueWrite();
  }

  private canPersist(): boolean {
    if (!this.cipher.isEncryptionAvailable()) {
      this.warnOnce("系统加密不可用，登录状态只保留到本次退出");
      return false;
    }
    // Linux 没有 keyring 时 safeStorage 会退化为 basic_text（仅混淆，不是加密）
    try {
      const backend = this.cipher.getSelectedStorageBackend?.();
      if (backend === "basic_text") {
        this.warnOnce("系统密钥环不可用（basic_text），登录状态只保留到本次退出");
        return false;
      }
    } catch {
      /* 非 Linux / 旧版本没有该方法：忽略 */
    }
    return true;
  }

  private warnOnce(message: string): void {
    if (this.persistedAvailabilityWarned) return;
    this.persistedAvailabilityWarned = true;
    this.log(message);
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.enqueueWrite();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private enqueueWrite(): Promise<void> {
    this.writeChain = this.writeChain
      .then(() => this.writeFile())
      .catch((error) => {
        this.log(`会话文件写入失败: ${String(error)}`);
      });
    return this.writeChain;
  }

  private async writeFile(): Promise<void> {
    if (!this.canPersist()) return;

    const now = this.now();
    const cookies: CookieRecord[] = [...this.entries.entries()]
      .filter(([, entry]) => entry.persistent)
      .map(([name, entry]) => ({
        name,
        value: entry.value,
        expiresAt: entry.expiresAt,
      }));

    // 没有可持久化的 Cookie（登出 / 只勾了会话 Cookie）→ 删除文件
    const persistable = cookies.filter(
      (cookie) => cookie.expiresAt !== undefined && cookie.expiresAt > now,
    );
    if (persistable.length === 0) {
      await this.removeFile();
      return;
    }

    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const encrypted = this.cipher.encryptString(serializeSession(persistable, now));
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tempPath, encrypted, { mode: 0o600 });
    await fs.promises.rename(tempPath, this.filePath);
  }

  private async removeFile(): Promise<void> {
    try {
      await fs.promises.rm(this.filePath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log(`删除会话文件失败: ${String(error)}`);
      }
    }
  }
}
