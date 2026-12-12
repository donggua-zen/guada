import { Injectable, Logger, Optional } from "@nestjs/common";
import { createReadStream } from "fs";
import { wrapSystemReminder } from "../../common/utils/system-reminder.util";
import type { MessageSource } from "../../common/types/conversation.types";
import type { RolePluginConfig } from "../plugins/types/plugin.types";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import type { QueueSource } from "../chat/chat-runner.service";
import { PluginManager } from "../plugins/plugin.manager";
import { SessionService } from "../chat/session.service";
import { WorkRegistryService } from "./work-registry.service";
import {
  WORK_NOTICE_INLINE_MAX_BYTES,
  WORK_NOTICE_INLINE_MAX_LINES,
  type WorkSnapshot,
} from "./work.types";
import type { WorkNoticePayload } from "./work-notice.types";

export interface WorkNoticeContentClaim {
  address: string;
  runId: string;
}

export interface BuiltWorkNotice {
  payload?: WorkNoticePayload;
  /** 本次通知已 claim 的正文交付权；outbox 入队/取消时释放 */
  contentClaim?: WorkNoticeContentClaim;
  /** 有 read consumer 正在交付正文：本通知不应入队 */
  skip?: boolean;
}

// P1-5 known/TODO: 单通道语义下正文只存在于通知。preview 读失败时 builder
// 仍返回“纯状态”通知，outbox 投递后会 markObserved，内容不可再取。
// 暂不修复；未来需要 degraded 标志并让 outbox 决定延迟/重试或保留 claim。

/**
 * 结算时构建通知 payload。
 *
 * 单通道语义：通知是 notify=true 的唯一正文载体。settle 时先 claim 该 run 的
 * 内容交付权，成功则直接把剩余内容读走并推进 cursor；失败（work_read/wait
 * 已经在交付）则 skip，不再产生通知。
 */
@Injectable()
export class WorkNoticeBuilder {
  private readonly logger = new Logger(WorkNoticeBuilder.name);

  constructor(
    private readonly registry: WorkRegistryService,
    @Optional()
    private readonly pluginManager?: PluginManager,
    @Optional()
    private readonly sessionService?: SessionService,
  ) {}

  async build(
    work: WorkSnapshot,
    signal?: AbortSignal,
  ): Promise<BuiltWorkNotice> {
    if (signal?.aborted) throw createAbortError("work notice build aborted");

    const ref = { address: work.address, runId: work.runId };
    const current = this.registry.get(ref, work.ownerSessionId);
    if (!current || current.observed) {
      // 终态已经被拉取路径读取并 observed：不再产生状态通知。
      return { skip: true };
    }
    if (this.registry.hasActiveReadConsumer(ref, work.ownerSessionId)) {
      return { skip: true };
    }

    let outputText = "";
    let outputTruncated = false;
    let pointerNote = "";
    let readFailureHint = "";
    let contentClaim: WorkNoticeContentClaim | undefined;

    if (!this.registry.tryClaimReadDelivery(ref, work.ownerSessionId)) {
      // 另一个拉取路径已经在交付同一结果：通知不产生。
      return { skip: true };
    }
    contentClaim = ref;

    try {
      const result = await this.registry.readIncremental(
        ref,
        work.ownerSessionId,
        { consume: true, observe: false, signal },
      );
      const text = (result.output.text ?? "").trim();
      const logFilePath = result.output.logFilePath ?? work.logFilePath;
      const bytes = Buffer.byteLength(text, "utf8");
      const lines = countLines(text);

      if (
        text &&
        (bytes > WORK_NOTICE_INLINE_MAX_BYTES ||
          lines > WORK_NOTICE_INLINE_MAX_LINES)
      ) {
        if (logFilePath) {
          // 超出内联上限：不携带正文，只给文件指针（大小 + 总行数）。
          const totalLines = await countFileLines(logFilePath).catch(
            () => undefined,
          );
          pointerNote =
            `\nOutput too large to inline (file size: ${result.output.size} bytes, ` +
            `total lines: ${totalLines ?? "unknown"}). ` +
            `Read the full output with a file read tool: ${logFilePath}`;
          outputTruncated = true;
        } else {
          // 没有可读文件（transcript/snapshot）：保留尾部，避免几十 KB 正文。
          outputText = clipTail(
            text,
            WORK_NOTICE_INLINE_MAX_BYTES,
            WORK_NOTICE_INLINE_MAX_LINES,
          );
          outputTruncated = true;
          pointerNote =
            `\nOutput was truncated to the last ${WORK_NOTICE_INLINE_MAX_BYTES / 1024}KB / ` +
            `${WORK_NOTICE_INLINE_MAX_LINES} lines; no log file is available.`;
        }
      } else if (text) {
        outputText = text;
        outputTruncated = result.output.truncated === true;
      }
      // 正文已被通知通道取走；后续 work_read 不再重复读取。
      this.registry.markContentDelivered(ref);
    } catch (error: any) {
      this.registry.releaseReadDelivery(ref);
      contentClaim = undefined;
      this.logger.warn(
        `通知构建读取 work 输出失败，降级为纯状态 (${work.address}): ${error?.message ?? error}`,
      );
      // P1-5 known/TODO: 单通道下正文只存在于通知；这里读取失败意味着本次
      // 通知没有正文，outbox 投递后仍会 markObserved，内容将不可再取。
      // 暂不修复；未来需让 builder 返回 degraded 并由 outbox 决定是否延迟/重试。
      if (work.source === "subagent" || work.source === "session") {
        readFailureHint = `\nThe work record has expired; work_read ${work.address} still resolves the latest output.`;
      } else if (work.logFilePath) {
        readFailureHint = `\nRead the log file directly: ${work.logFilePath}`;
      }
    }

    const head = this.buildHead(work);
    const outputSection = outputText
      ? `\n--- output ---\n${outputText}\n--- end of output ---`
      : "";
    const worksVisible = await this.isWorkToolkitVisible(work.ownerSessionId);
    let readHint = "";
    if (worksVisible && !pointerNote) {
      if (!outputSection) {
        readHint =
          readFailureHint ||
          `\nUse work_read ${work.address} to read the output.`;
      } else if (outputTruncated) {
        readHint = `\nEarlier output was truncated; read the log file if you need it.`;
      } else {
        readHint = `\nThe output above is complete — no need to work_read.`;
      }
    }
    const log =
      !pointerNote && work.logFilePath
        ? `\nLog file: ${work.logFilePath}`
        : "";
    const text = wrapSystemReminder(
      `${head}${outputSection}${pointerNote}${readHint}${log}`,
    );

    return {
      payload: {
        blocks: [{ type: "text", text }],
        noticeSources: [this.buildMessageSource(work)],
        messageSource: this.buildMessageSource(work),
        queueSource: this.buildQueueSource(work),
      },
      contentClaim,
    };
  }

  private buildHead(work: WorkSnapshot): string {
    const exit =
      work.exitCode !== undefined && work.exitCode !== null
        ? `, exit code ${work.exitCode}`
        : "";
    const detail = work.detail ? ` (${work.detail})` : "";
    const handle = work.handle ? `, handle: ${work.handle}` : "";
    return `Background work ${work.address} (${work.sourceLabel}: ${work.label}${handle}) finished [status: ${work.status}${exit}]${detail}.`;
  }

  private buildQueueSource(work: WorkSnapshot): QueueSource {
    if (work.source === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId:
          work.subjectSessionId ?? work.handle ?? work.address,
        agentName: work.label,
        jobId: work.address,
      };
    }
    if (work.source === "session") {
      return {
        kind: "session_work",
        targetSessionId: work.subjectSessionId ?? work.address,
        address: work.address,
        title: work.label,
        jobId: work.address,
      };
    }
    return {
      kind: "process_monitor",
      processId: work.subjectSessionId ?? work.handle ?? work.address,
      jobId: work.address,
      event: work.status,
      exitCode: work.exitCode,
    };
  }

  private buildMessageSource(work: WorkSnapshot): MessageSource {
    if (work.source === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId:
          work.subjectSessionId ?? work.handle ?? work.address,
        agentName: work.label,
        jobId: work.address,
      };
    }
    if (work.source === "session") {
      return {
        kind: "session_work",
        targetSessionId: work.subjectSessionId ?? work.address,
        address: work.address,
        title: work.label,
        jobId: work.address,
      };
    }
    return {
      kind: "process_monitor",
      processId: work.subjectSessionId ?? work.handle ?? work.address,
      jobId: work.address,
    };
  }

  private async isWorkToolkitVisible(sessionId: string): Promise<boolean> {
    if (!this.pluginManager) return true;
    try {
      const roleCfg = await this.loadRolePluginConfig(sessionId);
      const resolved = await this.pluginManager.resolvePlugins(
        undefined,
        roleCfg,
        true,
      );
      const workPlugin = resolved.find((r) => r.plugin.id === "work");
      const kit = workPlugin?.enabledToolKits.find((k) => k.id === "work");
      return !kit || kit.loadMode !== "none";
    } catch {
      return true;
    }
  }

  private async loadRolePluginConfig(
    sessionId: string,
  ): Promise<RolePluginConfig | undefined> {
    const session = await this.sessionService?.getSessionById(sessionId);
    const sessionPlugins = (session as any)?.settings?.plugins;
    return (
      sessionPlugins ?? (session as any)?.agent?.settings?.plugins ?? undefined
    );
  }
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.endsWith("\n") ? lines : lines + 1;
}

/** 保留尾部：先按行数截尾，再按 UTF-8 字节数截尾。 */
function clipTail(
  text: string,
  maxBytes: number,
  maxLines: number,
): string {
  const lines = text.split("\n");
  const byLines =
    lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text;
  const buf = Buffer.from(byLines, "utf8");
  if (buf.length <= maxBytes) return byLines;
  let start = buf.length - maxBytes;
  // 不从 UTF-8 多字节字符中间开始。
  while (start > 0 && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/** 流式统计文件总行数；文件不可读时由调用方降级为 unknown。 */
async function countFileLines(filePath: string): Promise<number> {
  let lines = 0;
  let lastByte = -1;
  for await (const chunk of createReadStream(filePath)) {
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10) lines += 1;
    }
    if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
  }
  if (lastByte !== -1 && lastByte !== 10) lines += 1;
  return lines;
}
