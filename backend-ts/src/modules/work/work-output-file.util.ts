import { randomBytes, createHash } from "crypto";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import {
  WORK_NOTICE_INLINE_MAX_BYTES,
  WORK_NOTICE_INLINE_MAX_LINES,
} from "./work.types";

/**
 * Work 输出临时落盘工具。
 *
 * 目录与 shell 日志共用 `%TEMP%/guada-logs/`，后缀 `.log`；
 * ProcessManagerService 的既有日志 GC（启动 + 每 2 小时，删除 >10 天的 .log）
 * 会顺带清理这些文件，不引入额外清理机制。
 */
const WORK_LOG_DIR_NAME = "guada-logs";

/** 地址可能是插件提供的任意字符串，落盘文件名只保留安全字符。 */
function safeLogSegment(value: string): string {
  const raw = String(value ?? "");
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned === raw && cleaned.length > 0 && cleaned.length <= 120) {
    return cleaned;
  }
  const hash = createHash("sha1").update(raw).digest("hex").slice(0, 12);
  if (cleaned.length > 0) return `${cleaned.slice(0, 100)}-${hash}`;
  return hash;
}

export function buildWorkOutputLogPath(
  source: string,
  address: string,
): string {
  const prefix =
    source === "subagent"
      ? "guada-subagent"
      : source === "session"
        ? "guada-session"
        : "guada-work";
  return path.join(
    os.tmpdir(),
    WORK_LOG_DIR_NAME,
    `${prefix}-${safeLogSegment(address)}.log`,
  );
}

/** 按现有通知内联阈值和单次读取上限，判断完整文本是否需要落盘兜底。 */
export function shouldSpillWorkOutput(
  text: string,
  readMaxBytes: number,
  truncated = false,
): boolean {
  if (!text) return false;
  if (truncated) return true;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > WORK_NOTICE_INLINE_MAX_BYTES) return true;
  if (bytes > readMaxBytes) return true;
  return countWorkOutputLines(text) > WORK_NOTICE_INLINE_MAX_LINES;
}

export function countWorkOutputLines(text: string): number {
  if (!text) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.endsWith("\n") ? lines : lines + 1;
}

/**
 * 把完整文本写入临时日志文件并返回绝对路径。
 * 临时文件同样以 `.log` 结尾，崩溃残留也能被现有 GC 清理。
 */
export async function writeWorkOutputLogFile(
  source: string,
  address: string,
  text: string,
): Promise<string> {
  const filePath = buildWorkOutputLogPath(source, address);
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath, ".log")}.${process.pid}.${randomBytes(6).toString("hex")}.tmp.log`,
  );
  try {
    await fs.writeFile(tmpPath, text, "utf8");
    try {
      await fs.rename(tmpPath, filePath);
    } catch {
      // Windows 下目标存在时少数环境拒绝覆盖：删掉旧文件再重命名。
      await fs.rm(filePath, { force: true });
      await fs.rename(tmpPath, filePath);
    }
    return filePath;
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}
