/**
 * 插件 ZIP 安装兜底（不依赖本机 git）。
 *
 * 安装源 github: / gitee: 时，除了 git clone 还可以直接下载仓库归档 zip：
 *   GitHub  https://github.com/{owner}/{repo}/archive/{ref}.zip   （302 → codeload）
 *           ref 缺省用 HEAD（仓库默认分支）
 *   Gitee   https://gitee.com/{owner}/{repo}/repository/archive/{ref}.zip
 *
 * 走镜像时把整个 GitHub 地址拼在镜像前缀后面（与 git 克隆同一套镜像），
 * 实测 ghfast.top / gh-proxy.com 对 archive/*.zip 也可用。
 *
 * 归档里所有文件都在一个顶层目录 `{repo}-{ref}/` 下，解压后剥掉这一层。
 * 解压前做与技能包安装同口径的两道防护：路径穿越（zip slip）+ 解压体积/条目数上限。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import AdmZip from "adm-zip";
import { githubMirrorPrefixes, type ParsedPluginSource } from "./plugin-source";

export interface ZipCandidate {
  url: string;
  label: string;
  viaMirror: boolean;
}

export interface ZipAttemptEvent {
  index: number;
  total: number;
  label: string;
  viaMirror: boolean;
  timeoutMs: number;
}

export type ZipLogLevel = "info" | "warn" | "error" | "success";

/** 压缩包体积上限（下载前按 Content-Length 与实收字节双重校验） */
const MAX_ZIP_BYTES = 200 * 1024 * 1024;
/** 解压后总大小上限（防 zip bomb） */
const MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024;
/** 条目数上限 */
const MAX_ENTRIES = 5000;
/** 单次下载硬超时 */
const ZIP_ATTEMPT_TIMEOUT_MS = 120_000;

function hostLabel(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** 由 github:/gitee: 安装源生成归档 zip 直链；其他协议（git:/local:）返回 null */
export function archiveZipUrl(parsed: ParsedPluginSource): string | null {
  if (!parsed.cloneUrl) return null;
  let repoUrl: string;
  try {
    const u = new URL(parsed.cloneUrl);
    repoUrl = `${u.protocol}//${u.host}${u.pathname.replace(/\.git$/i, "")}`;
  } catch {
    return null;
  }
  const ref = parsed.ref || "";
  if (parsed.protocol === "github") {
    // ref 缺省用 HEAD：GitHub 的 archive/HEAD.zip 指向默认分支
    return `${repoUrl}/archive/${ref || "HEAD"}.zip`;
  }
  if (parsed.protocol === "gitee") {
    return `${repoUrl}/repository/archive/${ref || "master"}.zip`;
  }
  return null;
}

/**
 * 按优先级生成 ZIP 下载候选：镜像（仅 GitHub，且 useMirror 开启）→ 直连兜底。
 * 与 buildCloneCandidates 同一套镜像前缀与顺序。
 */
export function buildZipCandidates(
  parsed: ParsedPluginSource,
  useMirror: boolean,
  mirrors: string[] = githubMirrorPrefixes(),
): ZipCandidate[] {
  const directUrl = archiveZipUrl(parsed);
  if (!directUrl) return [];
  const direct: ZipCandidate = {
    url: directUrl,
    label: hostLabel(directUrl),
    viaMirror: false,
  };
  if (!useMirror || parsed.protocol !== "github" || mirrors.length === 0) {
    return [direct];
  }
  const proxied: ZipCandidate[] = mirrors.map((prefix) => ({
    url: `${prefix}${directUrl}`,
    label: hostLabel(prefix),
    viaMirror: true,
  }));
  return [...proxied, direct];
}

/**
 * 下载一个 ZIP 到内存。
 * 超时与取消都会中止请求（与 git 克隆的 signal 语义一致）。
 */
async function fetchZip(
  url: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? ZIP_ATTEMPT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(new Error("aborted"));
  if (opts.signal) {
    if (opts.signal.aborted) throw new Error("aborted");
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new Error("download timeout")), timeoutMs);
  try {
    const res = await fetch(url, { redirect: "follow", signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > MAX_ZIP_BYTES) throw new Error(`ZIP 过大（${declared} 字节）`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error("响应为空");
    if (buf.length > MAX_ZIP_BYTES) throw new Error(`ZIP 过大（${buf.length} 字节）`);
    return buf;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 安全解压 ZIP 到目标目录，并剥掉归档的顶层目录。
 *
 * 校验：条目路径不得是绝对路径/盘符/含 `..`；条目数与解压后总大小有上限。
 * 归档是 `{repo}-{ref}/...` 单根结构——只有一个顶层目录时把它的内容提到 destDir 根。
 */
export async function extractZipToDir(buf: Buffer, destDir: string): Promise<void> {
  const zip = new AdmZip(buf);
  const entries = zip.getEntries();
  if (entries.length === 0) throw new Error("ZIP 为空");
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`ZIP 条目过多（${entries.length} > ${MAX_ENTRIES}）`);
  }

  let total = 0;
  for (const entry of entries) {
    const name = String(entry.entryName ?? "").replace(/\\/g, "/");
    if (!name) continue;
    if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) {
      throw new Error(`ZIP 包含非法路径: ${entry.entryName}`);
    }
    if (name.split("/").some((seg) => seg === "..")) {
      throw new Error(`ZIP 包含非法路径: ${entry.entryName}`);
    }
    total += Number(entry.header?.size) || 0;
    if (total > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("ZIP 解压后过大");
    }
  }

  const tmp = `${destDir}.unzip-${Date.now()}`;
  await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  await fs.promises.mkdir(tmp, { recursive: true });
  try {
    zip.extractAllTo(tmp, true);
    const top = await fs.promises.readdir(tmp, { withFileTypes: true });
    const root = top.length === 1 && top[0].isDirectory()
      ? path.join(tmp, top[0].name)
      : tmp;
    await fs.promises.mkdir(destDir, { recursive: true });
    for (const name of await fs.promises.readdir(root)) {
      await fs.promises.rename(path.join(root, name), path.join(destDir, name));
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 依次尝试 ZIP 候选下载并解压到 destDir。
 * 每档失败会清空 destDir 再换下一档（半成品不能留给后面的解压）。
 */
export async function downloadZipCandidates(
  candidates: ZipCandidate[],
  destDir: string,
  opts: {
    onLog?: (line: string, level?: ZipLogLevel, detail?: string) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** 每次尝试前回调（当前源序号/总数/名称），供任务进度展示 */
    onAttempt?: (attempt: ZipAttemptEvent) => void;
  } = {},
): Promise<void> {
  const failures: string[] = [];
  const total = candidates.length;
  const timeoutMs = opts.timeoutMs ?? ZIP_ATTEMPT_TIMEOUT_MS;
  for (let i = 0; i < total; i += 1) {
    const cand = candidates[i];
    if (opts.signal?.aborted) throw new Error("aborted");
    if (i > 0) {
      // 失败尝试可能留下半成品，换源前清空
      await fs.promises.rm(destDir, { recursive: true, force: true }).catch(() => undefined);
    }
    opts.onAttempt?.({
      index: i + 1,
      total,
      label: cand.label,
      viaMirror: cand.viaMirror,
      timeoutMs,
    });
    try {
      const buf = await fetchZip(cand.url, {
        timeoutMs,
        signal: opts.signal,
      });
      await extractZipToDir(buf, destDir);
      if (cand.viaMirror) {
        opts.onLog?.(`[zip] 经镜像下载成功: ${cand.label}`, "success");
      }
      return;
    } catch (err: any) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const rawMsg = err?.message || String(err);
      const msg = rawMsg === "download timeout" ? "下载超时" : rawMsg;
      const next = candidates[i + 1];
      opts.onLog?.(
        next
          ? `[warn] 下载源 ${cand.label} 失败（${msg}），切换下载源: ${next.label}（${i + 2}/${total}）`
          : `[warn] 下载源 ${cand.label} 失败（${msg}）`,
        "warn",
        rawMsg !== msg ? rawMsg : undefined,
      );
      failures.push(`${cand.label}（${msg}）`);
    }
  }
  throw new Error(`ZIP 下载均失败：${failures.join("；")}`);
}
