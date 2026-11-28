/**
 * 远程 sudo 密码的「本轮内记住」内存表。
 *
 * 语义（用户选定的授权模型）：
 * - 默认每次 sudo 询问；用户在密码卡上勾选「本轮内后续 sudo 不再询问」后，
 *   本回合内同一会话 + 同一连接的后续 sudo 直接复用该密码；
 * - **只在内存**：进程重启即失效、不落盘、不进日志/审计（审计只写 ********）；
 * - 下一回合开始（`beginTurn`）清空，恢复逐次询问；
 * - TTL 30 分钟兜底，避免超长回合无限期保留；
 * - 同一连接 10 秒内再次请求视为上一次密码错误（sudo 会立刻重试 askpass），
 *   清掉缓存并重新弹卡，避免错误密码被反复复用。
 *
 * key 用 `sessionId::connectionName`：同一会话可能绑定多台主机/不同账号，
 * 密码不能串用。
 */

/** 缓存 TTL：30 分钟 */
const PASSWORD_TTL_MS = 30 * 60 * 1000;

/** 错误密码判定窗口：sudo 认证失败后会立即再次调用 askpass */
const RETRY_WINDOW_MS = 10 * 1000;

interface CachedPassword {
  password: string;
  expiresAt: number;
  /** 最近一次被自动复用命中的时间；0 = 尚未命中过 */
  lastAutoAnswerAt: number;
}

export class SudoPasswordMemory {
  private readonly cache = new Map<string, CachedPassword>();

  /** 用户勾选「本轮内不再询问」：记住本次输入的密码 */
  remember(sessionId: string, connectionName: string, password: string): void {
    if (!sessionId || !password) return;
    this.cache.set(this.key(sessionId, connectionName), {
      password,
      expiresAt: Date.now() + PASSWORD_TTL_MS,
      lastAutoAnswerAt: 0,
    });
  }

  /**
   * 取缓存密码（自动复用）。
   *
   * @returns 密码；无缓存/已过期/判定为错误密码重试时返回 null（并清除缓存）
   */
  take(sessionId: string, connectionName: string): string | null {
    const key = this.key(sessionId, connectionName);
    const entry = this.cache.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (now >= entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    // 上次自动复用后极短时间内又来要密码：sudo 刚拒绝过它，按错误密码处理
    if (entry.lastAutoAnswerAt > 0 && now - entry.lastAutoAnswerAt < RETRY_WINDOW_MS) {
      this.cache.delete(key);
      return null;
    }
    entry.lastAutoAnswerAt = now;
    return entry.password;
  }

  /** 新回合开始：清空该会话的全部连接密码（下一条用户消息恢复逐次询问） */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  /** 会话结束时清理 */
  forgetSession(sessionId: string): void {
    this.clearSession(sessionId);
  }

  /** 测试/诊断用 */
  clear(): void {
    this.cache.clear();
  }

  /** 测试/诊断用 */
  size(): number {
    return this.cache.size;
  }

  private key(sessionId: string, connectionName: string): string {
    return `${sessionId}::${connectionName}`;
  }
}

/** 进程内单例（与"本轮内存态"语义一致） */
export const sudoPasswordMemory = new SudoPasswordMemory();
