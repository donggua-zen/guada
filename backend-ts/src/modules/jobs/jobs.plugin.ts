import { Injectable, Logger, Optional } from "@nestjs/common";
import { z } from "zod";
import { PluginBase } from "../plugins/base-plugin";
import { PluginApi } from "../plugins/api/plugin-api";
import { RolePluginConfig } from "../plugins/types/plugin.types";
import { isToolkitAllowedByRoleConfig } from "../plugins/utils/role-toolkit-filter";
import { JobRegistryService } from "./job-registry.service";
import { JobRecoveryService } from "./job-recovery.service";
import { sliceJobText } from "./job-output.util";
import type { JobId, JobSnapshot } from "./job.types";
import {
  JOB_NOTICE_MAX_BYTES,
  JOB_READ_DEFAULT_MAX_BYTES,
  isByteLogJobKind,
} from "./job.types";
import langZh from "./jobs.lang.zh.json";
import langEn from "./jobs.lang.en.json";

/** job_read 的 wait_ms 上限（缺省/0 = 不阻塞，由调用方显式给出等待时长） */
const WAIT_MAX_MS = 10 * 60_000;

/** 字节数的人类可读形式，只用于给模型的提示文案 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * 后台作业的唯一模型工具集：job_read / job_list / job_stop / job_send。
 *
 * 一切后台工作（shell / remote / subagent / workflow / scheduler）结算后都持有
 * 稳定 jobId；发起工具（run_command / subagent_spawn）前台返回结果、后台返回 jobId。
 * 这四个动词覆盖后台交互的全部需求：读、列、停、发输入。
 */
@Injectable()
export class JobsPlugin extends PluginBase {
  private readonly logger = new Logger(JobsPlugin.name);

  manifest = {
    id: "jobs",
    name: "%jobs.name%",
    description: "%jobs.description%",
    version: "1.1.0",
    category: "core" as const,
    icon: "images/plugins/jobs.svg",
  };

  constructor(
    private readonly registry: JobRegistryService,
    /**
     * 无状态恢复：subagent 的确定性 id（job-<subSessionId>）在记录被 TTL/重启清掉后，
     * 仍能按 id 读回结果与续聊。未注入（测试）时保持旧的 unknown 行为。
     */
    @Optional() private readonly recovery?: JobRecoveryService,
  ) {
    super();
  }

  /** 模型偶尔会带空白/引号：先归一化，再按原样交给 registry/recovery。 */
  private normalizeJobId(raw: string): JobId {
    let id = raw.trim();
    if (
      (id.startsWith('"') && id.endsWith('"')) ||
      (id.startsWith("'") && id.endsWith("'"))
    ) {
      id = id.slice(1, -1).trim();
    }
    if (!id) throw new Error("job_id is required");
    return id as JobId;
  }

  private isUnknownJobError(error: unknown): boolean {
    return (
      error instanceof Error && error.message.startsWith("unknown job ")
    );
  }

  async onLoad(api: PluginApi): Promise<void> {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const kit = api.registerToolKit({
      id: "jobs",
      name: "%jobs.name%",
      description: "%jobs.toolkitDescription%",
      // 自治理：后台作业是 shell / sub_agent / workflow 等生产者的基础设施。
      // 通用智能体层开关（全部禁用 / 新插件默认 / 逐包 deny）一律不作用于本包，
      // 是否可用只由两件事决定：生产者可用性（requiresAnyKits）与本包自己的 handler。
      // 通用「能力包」网格不展示本包（见前端 DEDICATED_PLUGIN_IDS）。
      governance: "self",
      // 消费方跟随生产者：模型可发起的后台作业生产者（shell / subagent / workflow）
      // 全部被关闭时，job 工具族成为空壳——依赖缺失整包隐藏（scheduler 无 AI 入口不计入）。
      requiresAnyKits: ["shell:shell", "sub_agent:subagent", "workflow:workflow"],
      // 保留显式条目通道（手改 AGENT.md 的 settings.plugins.jobs 仍可逐会话关闭）；
      // 忽略 __strategy/__default 是自治理包的既定语义。
      handler: (ctx) => {
        const entry = (ctx.pluginsConfig as RolePluginConfig | undefined)?.jobs;
        return {
          loadMode: isToolkitAllowedByRoleConfig(entry, "jobs")
            ? ("eager" as const)
            : ("none" as const),
        };
      },
    });

    kit.registerTool({
      name: "job_read",
      description: `Read a background job's output.

- Each call returns the output that arrived since your last read (the first call returns the tail). No parameters needed for paging.
- If more than one read's worth (64 KB) is waiting, the earliest part is skipped and only the newest 64 KB is returned; the note tells you how much was skipped. The complete log file is always available at the path in the response.
- If nothing new arrived since your last read, the body is "(no new output since last read)" — that is not an error.
- wait_ms blocks up to that many milliseconds for a terminal status (omit or 0 = return immediately; max 10min). A timed-out wait returns [status: running] and leaves the job alive.
- Reading a terminal job marks it observed and suppresses the completion notice; reading a running job is only a snapshot.
- For in-memory jobs (subagent / workflow / scheduler), the completion notice already includes the output (up to 64 KB). Do NOT call job_read just to confirm it — the same snapshot is returned again. Read only when the notice said the output was truncated or missing, or when the job produced newer output after that notice.
- Sub-agent job ids are stable addresses (job-<sub-session-id>): they stay readable after the job record expires or the backend restarts. Other kinds may report \`unknown job\` once their record is gone.
- Every response ends with [status: ...].`,
      inputSchema: z.object({
        job_id: z.string().describe("Job id returned by the tool that started the background work."),
        wait_ms: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Block up to this many milliseconds for a terminal status (omit or 0 = return immediately; max 10min).",
          ),
      }),
      execute: async (args, ctx, signal) => {
        const sessionId = ctx?.session.sessionId || "";
        if (!sessionId) throw new Error("No active session for job_read");
        if (!args.job_id) throw new Error("job_id is required");
        const jobId = this.normalizeJobId(args.job_id);

        const waitMs = Math.min(args.wait_ms ?? 0, WAIT_MAX_MS);
        try {
          if (waitMs > 0) {
            await this.registry.wait(jobId, sessionId, waitMs, signal);
          }
          const result = await this.registry.readIncremental(jobId, sessionId);
          return this.renderOutput(result.output, result.job, result.incremental);
        } catch (error) {
          // 记录已被 TTL/重启清掉：确定性 id 仍可解析回子会话（无状态恢复）。
          // 只对 unknown job 生效；跨会话错误必须原样抛出，不能借恢复绕过归属校验。
          if (!this.isUnknownJobError(error)) throw error;
          const handler = this.recovery?.resolve(jobId);
          if (!handler) throw error;
          if (waitMs > 0 && handler.wait) {
            await handler.wait(jobId, sessionId, waitMs, signal);
          }
          const recovered = await handler.read(jobId, sessionId, {});
          return this.renderOutput(recovered.output, recovered.job, false);
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%job_read.executing%", completed: "%job_read.completed%" },
        argsKey: "job_id",
        icon: "terminal",
      },
      readOnly: true,
      exemptFromLargeResult: true,
    });

    kit.registerTool({
      name: "job_list",
      description:
        "List this session's background jobs (running and recently finished) with their ids, kinds, statuses, and log paths.",
      inputSchema: z.object({}),
      execute: (_args, ctx) => {
        const sessionId = ctx?.session.sessionId || "";
        if (!sessionId) throw new Error("No active session for job_list");
        const jobs = this.registry.list(sessionId);
        if (jobs.length === 0) return "(no background jobs)";
        return jobs.map((job) => this.renderListLine(job)).join("\n");
      },
      display: {
        actionType: "process",
        text: { executing: "%job_list.executing%", completed: "%job_list.completed%" },
        icon: "terminal",
      },
      readOnly: true,
    });

    kit.registerTool({
      name: "job_stop",
      description:
        "Request cancellation of a running background job by job id. Returns immediately; the job settles as killed once its work actually stops.",
      inputSchema: z.object({
        job_id: z.string().describe("Job id returned by the tool that started the background work."),
        reason: z.string().optional().describe("Optional short reason forwarded to the job."),
      }),
      execute: async (args, ctx) => {
        const sessionId = ctx?.session.sessionId || "";
        if (!sessionId) throw new Error("No active session for job_stop");
        if (!args.job_id) throw new Error("job_id is required");
        const jobId = this.normalizeJobId(args.job_id);
        try {
          const outcome = this.registry.kill(jobId, sessionId, args.reason);
          const job = this.registry.get(jobId, sessionId);
          if (!job) {
            return `job ${jobId} is no longer available`;
          }
          return outcome === "already-finished"
            ? `job ${job.id} had already finished [status: ${this.statusText(job)}]`
            : `requested cancellation of job ${job.id}; status will settle as the work stops`;
        } catch (error) {
          if (!this.isUnknownJobError(error)) throw error;
          const handler = this.recovery?.resolve(jobId);
          if (!handler) throw error;
          const outcome = await handler.kill(jobId, sessionId);
          const recovered = await handler.read(jobId, sessionId, {});
          return outcome === "already-finished"
            ? `job ${jobId} had already finished [status: ${this.statusText(recovered.job)}]`
            : `requested cancellation of job ${jobId}; status will settle as the work stops`;
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%job_stop.executing%", completed: "%job_stop.completed%" },
        argsKey: "job_id",
        icon: "terminal",
      },
      dangerLevel: "high",
    });

    kit.registerTool({
      name: "job_send",
      description: `Send input to a running background job.

- Shell / remote-shell / pty jobs: \`input\` is written to the process's stdin **verbatim** — include a trailing "\\n" yourself when the program expects a line (most interactive prompts wait for Enter).
- stdin here is a pipe, not a terminal: "\\x04" (Ctrl-D) does not produce EOF and "\\x03" (Ctrl-C) does not raise SIGINT — use job_stop to end an interactive program.
- Sub-agent jobs: for a **running** sub-agent the message is queued into its session queue — when the current tool batch finishes (right before the next model request would start), the current turn ends and the message starts a **new visible turn** (receipt says "queued"). It does NOT interrupt the current tool. If the sub-agent is stuck inside one long tool call, the message waits until that call returns — use job_stop only if you want to end it. A finished sub-agent resumes automatically with a new turn (receipt says "started", blocks until the reply is ready) and the reply is returned directly in the receipt — no need to job_read it. The completion notification fires only after the sub-agent has processed all queued follow-ups.
- Other job kinds do not accept input and fail with a clear error.`,
      inputSchema: z.object({
        job_id: z.string().describe("Job id returned by the tool that started the background work."),
        input: z
          .string()
          .describe('Exact text to deliver (add "\\n" yourself for keyboard-style input).'),
      }),
      execute: async (args, ctx) => {
        const sessionId = ctx?.session.sessionId || "";
        if (!sessionId) throw new Error("No active session for job_send");
        if (!args.job_id) throw new Error("job_id is required");
        if (args.input === undefined || args.input === null) {
          throw new Error("input is required");
        }
        const jobId = this.normalizeJobId(args.job_id);
        let job = this.registry.get(jobId, sessionId);
        let recoveryHandler: ReturnType<JobRecoveryService["resolve"]>;
        if (!job) {
          // 记录过期后仍可用确定性 id 续聊：先做归属校验并取回快照，再交付输入。
          recoveryHandler = this.recovery?.resolve(jobId);
          if (!recoveryHandler) {
            return `job ${jobId} is no longer available`;
          }
          try {
            job = (await recoveryHandler.read(jobId, sessionId, {})).job;
          } catch (error) {
            // 旧随机 id / 非 subagent 的过期 id：保持原有“不可用”文案；
            // 跨会话错误必须原样抛出，不能借恢复绕过归属校验。
            if (this.isUnknownJobError(error)) {
              return `job ${jobId} is no longer available`;
            }
            throw error;
          }
        }
        const receipt = recoveryHandler
          ? await recoveryHandler.send(jobId, sessionId, args.input)
          : await this.registry.send(jobId, sessionId, args.input);
        // 回执按真实写入字节数（UTF-8）：中文/emoji 的字符数与字节数不等。
        const bytes = Buffer.byteLength(args.input, "utf8");
        const hint = this.needsNewlineHint(job, args.input)
          ? `\n[note: no trailing newline was sent — most interactive programs wait for Enter; include "\\n" in input if it should run]`
          : "";
        const detail = receipt.detail ? ` ${receipt.detail}` : "";
        switch (receipt.delivery) {
          case "queued":
            return `queued ${bytes} bytes for job ${job.id}; it will start a new turn when the current one ends (at the tool-batch boundary).${detail}${hint}`;
          case "started": {
            // 空闲路径的回复已在回执里：直接给模型，不再引导二次 job_read
            const reply = receipt.output?.trim();
            let replySection = "";
            if (reply) {
              // 回复已直接交付给模型 → 推进消息级游标，避免下一次 job_read 重复给同一段。
              // （只对支持游标的 kind 生效；shell 等字节日志类不认这个游标。）
              await this.registry.advanceReadCursorToLatest(job.id, job.sessionId);
              const slice = sliceJobText(reply, {
                maxBytes: JOB_NOTICE_MAX_BYTES,
              });
              replySection = `\n--- reply ---\n${slice.text}`;
              if (slice.truncated) {
                replySection += `\n[reply truncated; use job_read ${job.id} for the full output]`;
              }
            }
            return `sent ${bytes} bytes to job ${job.id}; a new turn completed.${replySection}${detail}${hint}`;
          }
          default:
            return `sent ${bytes} bytes to job ${job.id}${hint}`;
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%job_send.executing%", completed: "%job_send.completed%" },
        argsKey: "job_id",
        icon: "terminal",
      },
    });

    kit.registerPrompt({
      frequency: "STATIC",
      description: "Background job usage instructions",
      content: `# Background Job Usage

- Tools that start background work return a stable **job id**. Track it.
- The system notifies you in-session when a job finishes; do not busy-poll or sleep on it.
- job_list shows this session's jobs; job_read returns the output since your last read (pass wait_ms only when genuinely blocked); job_send feeds input verbatim — include "\n" yourself for keyboard-style input (shell stdin; a running sub-agent receives the message as a new turn once its current tool batch ends, and a finished one resumes with a new turn); job_stop cancels work that no longer matters. job_read keeps only the newest 64 KB when more is waiting — the note says how much was skipped, and the full log is at the given path.
- A completion notice that already includes a job's output (subagent / workflow / scheduler) counts as delivered: do NOT call job_read for that job. Only read when the notice says the output was truncated or missing, or when the job produced newer output after the notice.
- Before giving a final answer, account for every still-relevant job: use the output already included in its completion notice; call job_read only for jobs whose notice said the output was truncated/missing or that produced newer output, and job_stop the ones that are no longer needed.`,
    });
  }

  /**
   * 回执里的"没带换行"提醒。
   *
   * job_send 现在纯透传（不再替你补换行），最容易踩的坑是"输入进了管道、程序在等回车，
   * 工具却只回 sent N bytes"——静默失败。这里把该情形在回执里点出来，模型下一步能自纠。
   * 控制字符（ESC / Ctrl-D 等）本身就是"故意不带换行"的信号，不提醒。
   */
  private needsNewlineHint(job: JobSnapshot, input: string): boolean {
    if (!isByteLogJobKind(job.kind)) return false;
    if (input.endsWith("\n")) return false;
    return !/[\x00-\x08\x0b-\x1f]/.test(input);
  }

  private renderOutput(
    output: { text: string; truncated: boolean; droppedBytes?: number },
    job: JobSnapshot,
    incremental: boolean,
  ): { content: string; meta: Record<string, any> } {
    const dropped = output.droppedBytes ?? 0;
    // 续读没拿到新内容时，说清"上次之后没有新增"，不要含糊成 "(no output)"
    const body = output.text.length > 0
      ? output.text
      : incremental
        ? "(no new output since last read)"
        : "(no output)";
    const exit =
      job.exitCode !== undefined && job.exitCode !== null
        ? `, exit code: ${job.exitCode}`
        : "";
    const log = job.logFilePath ? `\nLog file: ${job.logFilePath}` : "";
    // 超过单次上限时丢的是最早的一段，只保留最新的；说清丢了多少、完整内容在哪
    const truncatedNote = dropped > 0
      ? job.logFilePath
        ? `\n[Note: ${formatBytes(dropped)} of output was skipped (only the latest ${formatBytes(JOB_READ_DEFAULT_MAX_BYTES)} is shown). The complete log is saved at: ${job.logFilePath}. Read it with the read tool for full content.]`
        : `\n[Note: ${formatBytes(dropped)} of output was skipped; only the latest part is shown.]`
      : output.truncated
        ? job.logFilePath
          ? `\n[Note: Output was truncated. The complete log is saved at: ${job.logFilePath}. Read it with the read tool for full content.]`
          : `\n[Note: Output was truncated; only part of it is shown.]`
        : "";
    const statusLine = `[status: ${job.status}${exit}]`;

    return {
      content: `${body}${truncatedNote}\n${statusLine}${log}`,
      meta: {
        card: "terminal",
        backgrounded: job.status === "running",
        jobId: job.id,
        jobStatus: job.status,
        handle: job.handle,
        truncated: output.truncated || dropped > 0,
        ...(dropped > 0 ? { droppedBytes: dropped } : {}),
        ...(job.logFilePath ? { logFilePath: job.logFilePath } : {}),
      },
    };
  }

  private renderListLine(job: JobSnapshot): string {
    const exit =
      job.exitCode !== undefined && job.exitCode !== null
        ? `, exit code ${job.exitCode}`
        : "";
    const handle = job.handle ? `, handle ${job.handle}` : "";
    const log = job.logFilePath ? ` (log: ${job.logFilePath})` : "";
    // 有进度的执行器（transfer）：给个百分比，模型一次 job_list 就能判断"该不该等"
    const progress =
      job.progress && job.progress.total && job.progress.total > 0
        ? ` (progress ${Math.min(100, Math.round((job.progress.done / job.progress.total) * 100))}%)`
        : "";
    return `- ${job.id} [${job.kind}, ${job.status}${exit}${handle}]${progress} ${job.label}${log}`;
  }

  private statusText(job: JobSnapshot): string {
    const exit =
      job.exitCode !== undefined && job.exitCode !== null
        ? `, exit code: ${job.exitCode}`
        : "";
    return `${job.status}${exit}`;
  }
}
