import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * relay 安装身份（用于派生稳定的 route key）。
 *
 * - installationId：首次使用随机 128bit 生成，持久化在数据目录 relay-identity.json；
 *   重连/升级保持不变；删除文件/重装/迁移数据目录后会变化。
 * - dataDirKey：规范化数据目录路径的 SHA-256；不同发行版（~/.guada、~/.guada-dev、
 *   企业版独立目录）天然得到不同 key，用于隔离 route。
 */

const IDENTITY_FILE = "relay-identity.json";
const ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export interface RelayInstallationIdentity {
  installationId: string;
  dataDirKey: string;
  dataHome: string;
}

function resolveDataHome(explicit?: string): string {
  return (
    explicit ||
    process.env.SETTINGS_DIR ||
    process.env.USERDATA_DIR ||
    path.join(os.homedir(), ".guada")
  );
}

function canonicalDataHome(dataHome: string): string {
  let resolved = path.resolve(dataHome);
  if (process.platform === "win32") resolved = resolved.toLowerCase();
  return resolved.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function readIdentity(filePath: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const id = typeof parsed?.installationId === "string" ? parsed.installationId.trim() : "";
    if (ID_PATTERN.test(id)) return id;
  } catch {
    /* 缺失/损坏则重新生成 */
  }
  return "";
}

function writeIdentity(filePath: string, installationId: string): void {
  const payload = JSON.stringify(
    {
      version: 1,
      installationId,
      createdAt: new Date().toISOString(),
    },
    null,
    2,
  );
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function resolveRelayIdentity(dataHome?: string): RelayInstallationIdentity {
  const home = resolveDataHome(dataHome);
  const canonical = canonicalDataHome(home);
  fs.mkdirSync(home, { recursive: true });
  const filePath = path.join(home, IDENTITY_FILE);
  let installationId = readIdentity(filePath);
  if (!installationId) {
    installationId = crypto.randomBytes(16).toString("base64url");
    writeIdentity(filePath, installationId);
  }
  const dataDirKey = crypto
    .createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex");
  return { installationId, dataDirKey, dataHome: home };
}
