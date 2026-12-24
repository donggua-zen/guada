import { Injectable, Logger, Optional } from "@nestjs/common";
import { z } from "zod";
import { PluginBase } from "../plugins/base-plugin";
import { PluginApi } from "../plugins/api/plugin-api";
import { RolePluginConfig } from "../plugins/types/plugin.types";
import { isToolkitAllowedByRoleConfig } from "../plugins/utils/role-toolkit-filter";
import { WorkRegistryService } from "./work-registry.service";
import { WorkRecoveryService } from "./work-recovery.service";
import type { WorkSnapshot } from "./work.types";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import langZh from "./work.lang.zh.json";
import langEn from "./work.lang.en.json";

/** work_read 的 wait_ms 上限（缺省/0 = 不阻塞） */
const WAIT_MAX_MS = 10 * 60_000;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * 后台 Work 的唯一模型工具集：work_read / work_list / work_stop / work_send。
 *
 * 地址统一：执行类 job-<uuid>，会话类直接是 sessionId（子代理子会话 / 助手委派 web 会话）。
 * 一切后台工作结算后都持有地址；生产工具前台返回结果、后台返回地址。
 */
@Injectable()
export class WorkPlugin extends PluginBase {
  private readonly logger = new Logger(WorkPlugin.name);

  manifest = {
    id: "work",
    name: "%work.name%",
    description: "%work.description%",
    version: "1.0.0",
    category: "core" as const,
    icon: "images/plugins/work.svg",
  };

  constructor(
    private readonly registry: WorkRegistryService,
    @Optional() private readonly recovery?: WorkRecoveryService,
  ) {
    super();
  }

  private isUnknownWorkError(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith("unknown job ");
  }

  private normalizeTarget(raw: string): string {
    const target = raw.trim();
    if (!target) throw new Error("target is required");
    return target;
  }

  /** 用户已停止回合：不再开始新的阻塞动作（等待/读取/投递/取消）。 */
  private assertNotAborted(
    signal: AbortSignal | undefined,
    action: string,
  ): void {
    if (signal?.aborted) {
      throw createAbortError(`work ${action} aborted by user`);
    }
  }

  async onLoad(api: PluginApi): Promise<void> {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const kit = api.registerToolKit({
      id: "work",
      name: "%work.name%",
      description: "%work.toolkitDescription%",
      // 自治理：后台工作是 shell / sub_agent / assistant / 插件等生产者的基础设施。
      // 不设 requiresAnyKits——插件 source 也可能产生 work，静态依赖无法枚举。
      governance: "self",
      handler: (ctx) => {
        const entry = (ctx.pluginsConfig as RolePluginConfig | undefined)?.work;
        return {
          loadMode: isToolkitAllowedByRoleConfig(entry, "work")
            ? ("eager" as const)
            : ("none" as const),
        };
      },
    });

    kit.registerTool({
      name: "work_read",
      description: `Read a background work item's output.

- \`target\` is the address returned by the tool that started the work: \`job-<uuid>\` for shell/remote/transfer, or a session id for subagents and delegated sessions.
- Each call returns the output that arrived since your last read (the first call returns the tail/last turn). No cursor parameter is needed.
- The single-read limit depends on the work type (e.g. shell/remote 64 KB, transcript sources like subagents have a larger limit). For byte-log work, if more than one read's worth is waiting, the earliest part is skipped and only the newest part is returned; the note tells you how much was skipped. When output is truncated or too large to inline, the response includes a complete log file path when available — read that file with the read tool (offset/limit) to get the omitted content.
- If nothing new arrived since your last read, the body is "(no new output since last read)" — that is not an error.
- wait_ms blocks up to that many milliseconds for a terminal status (omit or 0 = return immediately; max 10min). A timed-out wait returns [status: running] and leaves the work alive.
- Reading a terminal work item marks it observed and suppresses the completion notice; reading a running item is only a snapshot.
- For transcript work (subagent / delegated session), reads are per completed turn; a partial turn is returned after it completes.
- Every response ends with [status: ...].`,
      inputSchema: z.object({
        target: z
          .string()
          .describe(
            "Work address: job-<uuid> for shell/remote/transfer, or the session id for subagents/delegated sessions.",
          ),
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
        const ownerSessionId = ctx?.session.sessionId || "";
        if (!ownerSessionId) throw new Error("No active session for work_read");
        if (!args.target) throw new Error("target is required");
        const target = this.normalizeTarget(args.target);
        this.assertNotAborted(signal, "read");

        const waitMs = Math.min(args.wait_ms ?? 0, WAIT_MAX_MS);
        // 覆盖 wait 到 readIncremental 之间的窗口：settle 通知看到 intent 就不再入队。
        this.registry.beginReadIntent(target, ownerSessionId);
        try {
          try {
            if (waitMs > 0) {
              await this.registry.wait(target, ownerSessionId, waitMs, signal);
              // 等待期间用户可能已停止：不要在 abort 后继续读盘。
              this.assertNotAborted(signal, "read");
            }
            const result = await this.registry.readIncremental(
              target,
              ownerSessionId,
              { signal },
            );
            return this.renderOutput(result.output, result.work, result.incremental);
          } catch (error) {
            if ((error as any)?.name === "AbortError") throw error;
            // 记录已被 TTL/重启清掉：会话类地址仍可经无状态恢复读回。
            if (!this.isUnknownWorkError(error)) throw error;
            const handler = this.recovery?.resolve(target);
            if (!handler) throw error;
            const recovered = await handler.read(target, ownerSessionId, {
              signal,
            });
            this.assertNotAborted(signal, "read");
            return this.renderOutput(recovered.output, recovered.work, false);
          }
        } finally {
          this.registry.endReadIntent(target);
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%work_read.executing%", completed: "%work_read.completed%" },
        argsKey: "target",
        icon: "terminal",
      },
      readOnly: true,
      exemptFromLargeResult: true,
    });

    kit.registerTool({
      name: "work_list",
      description:
        "List this session's background work (running and recently finished) with addresses, sources, statuses, and log paths.",
      inputSchema: z.object({}),
      execute: async (_args, ctx, signal) => {
        const ownerSessionId = ctx?.session.sessionId || "";
        if (!ownerSessionId) throw new Error("No active session for work_list");
        this.assertNotAborted(signal, "list");
        const live = this.registry.list(ownerSessionId);
        const recovered = this.recovery
          ? await this.recovery.list(ownerSessionId, signal)
          : [];
        this.assertNotAborted(signal, "list");
        const byAddress = new Map<string, WorkSnapshot>();
        for (const work of recovered) byAddress.set(work.address, work);
        for (const work of live) byAddress.set(work.address, work);
        const works = [...byAddress.values()].sort(
          (a, b) => a.startedAt - b.startedAt,
        );
        if (works.length === 0) return "(no background work)";
        return works.map((work) => this.renderListLine(work)).join("\n");
      },
      display: {
        actionType: "process",
        text: { executing: "%work_list.executing%", completed: "%work_list.completed%" },
        icon: "terminal",
      },
      readOnly: true,
    });

    kit.registerTool({
      name: "work_stop",
      description:
        "Request cancellation of a running background work item by address. Returns immediately; the work settles as killed once its work actually stops. Session links remain continuable with work_send.",
      inputSchema: z.object({
        target: z.string().describe("Work address returned by the tool that started it."),
        reason: z.string().optional().describe("Optional short reason forwarded to the work."),
      }),
      execute: async (args, ctx, signal) => {
        const ownerSessionId = ctx?.session.sessionId || "";
        if (!ownerSessionId) throw new Error("No active session for work_stop");
        if (!args.target) throw new Error("target is required");
        const target = this.normalizeTarget(args.target);
        this.assertNotAborted(signal, "stop");
        try {
          const outcome = this.registry.kill(target, ownerSessionId, args.reason);
          const work = this.registry.get(target, ownerSessionId);
          if (!work) return `work ${target} is no longer available`;
          return outcome === "already-finished"
            ? `work ${work.address} had already finished [status: ${this.statusText(work)}]`
            : `requested cancellation of work ${work.address}; status will settle as the work stops`;
        } catch (error) {
          if ((error as any)?.name === "AbortError") throw error;
          if (!this.isUnknownWorkError(error)) throw error;
          const handler = this.recovery?.resolve(target);
          if (!handler) throw error;
          const outcome = await handler.kill(
            target,
            ownerSessionId,
            args.reason,
            signal,
          );
          const recovered = await handler.read(target, ownerSessionId, {
            signal,
          });
          return outcome === "already-finished"
            ? `work ${target} had already finished [status: ${this.statusText(recovered.work)}]`
            : `requested cancellation of work ${target}; status will settle as the work stops`;
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%work_stop.executing%", completed: "%work_stop.completed%" },
        argsKey: "target",
        icon: "terminal",
      },
      dangerLevel: "high",
      // 计划模式逃生舱：计划阶段允许 subagent_spawn（见 sub-agent.plugin.ts），就必须允许收尾，
      // 否则派出去的子代理在计划态里无法终止（用户放弃调研方向时只能干等）。
      // 安全边界：kill 只作用于本会话自己登记的工作（WorkRegistry.kill 校验 ownerSessionId），
      // 而计划态能产生的工作只有 subagent_spawn 与只读沙箱命令——停它不构成对工作区的新写权限。
      // 只放行"停止"，不放行 work_send：续聊会给子代理派新活，那才是写类能力。
      allowedInPlanMode: true,
    });

    kit.registerTool({
      name: "work_send",
      description: `Send input to a background work item. Returns as soon as the input is accepted; it never waits for the target turn to finish and never returns the reply inline.

- Shell / remote-shell jobs: \`input\` is written to the process's stdin **verbatim** — include a trailing "\\n" yourself when the program expects a line.
- stdin here is a pipe, not a terminal: "\\x04" does not produce EOF and "\\x03" does not raise SIGINT — use work_stop to end an interactive program.
- Sub-agent links: a running sub-agent queues the message into its session queue and starts a new turn at the next tool-batch boundary; an idle/finished sub-agent starts a new turn immediately. The receipt only says the turn was accepted — read the reply from the completion notice, or call work_read(wait_ms) to wait for it.
- Delegated session links: if the target turn is running, the message is queued; if idle, a new turn starts immediately. The receipt is an acceptance, not a reply.
- Other work sources do not accept input and fail with a clear error.`,
      inputSchema: z.object({
        target: z.string().describe("Work address returned by the tool that started it."),
        input: z
          .string()
          .describe('Exact text to deliver (add "\\n" yourself for keyboard-style input).'),
      }),
      execute: async (args, ctx, signal) => {
        const ownerSessionId = ctx?.session.sessionId || "";
        if (!ownerSessionId) throw new Error("No active session for work_send");
        if (!args.target) throw new Error("target is required");
        if (args.input === undefined || args.input === null) {
          throw new Error("input is required");
        }
        const target = this.normalizeTarget(args.target);
        this.assertNotAborted(signal, "send");
        let work = this.registry.get(target, ownerSessionId);
        let recoveryHandler: ReturnType<WorkRecoveryService["resolve"]>;
        if (!work) {
          recoveryHandler = this.recovery?.resolve(target);
          if (!recoveryHandler) {
            return `work ${target} is no longer available`;
          }
          try {
            work = (
              await recoveryHandler.read(target, ownerSessionId, { signal })
            ).work;
          } catch (error) {
            if ((error as any)?.name === "AbortError") throw error;
            if (this.isUnknownWorkError(error)) {
              return `work ${target} is no longer available`;
            }
            throw error;
          }
        }

        this.assertNotAborted(signal, "send");
        const receipt = recoveryHandler
          ? await recoveryHandler.send(
              target,
              ownerSessionId,
              args.input,
              signal,
            )
          : await this.registry.send(
              target,
              ownerSessionId,
              args.input,
              signal,
            );
        const bytes = Buffer.byteLength(args.input, "utf8");
        const hint = this.needsNewlineHint(work, args.input)
          ? `\n[note: no trailing newline was sent — most interactive programs wait for Enter; include "\\n" in input if it should run]`
          : "";
        const detail = receipt.detail ? ` ${receipt.detail}` : "";
        switch (receipt.delivery) {
          case "queued":
            return `queued ${bytes} bytes for work ${work.address}; it will start a new turn when the current one ends (at the tool-batch boundary).${detail}${hint}`;
          case "started":
            // accept-only：本次调用只确认新回合已被接受，回复走通知 / work_read。
            // receipt.detail 与此处措辞重复，不再拼进正文。
            return `sent ${bytes} bytes to work ${work.address}; a new turn was accepted. The reply will arrive in the completion notice; use work_read ${work.address} to read it.${hint}`;
          default:
            return `sent ${bytes} bytes to work ${work.address}${detail}${hint}`;
        }
      },
      display: {
        actionType: "process",
        text: { executing: "%work_send.executing%", completed: "%work_send.completed%" },
        argsKey: "target",
        icon: "terminal",
      },
    });

    kit.registerPrompt({
      frequency: "STATIC",
      description: "Background work usage instructions",
      content: `# Background Work Usage

- Tools that start background work return a stable **address**: \`job-<uuid>\` for shell/remote/transfer, or a session id for subagents/delegated sessions.
- The system notifies you in-session when work finishes; do not busy-poll or sleep on it.
- work_list lists this session's work; work_read returns the output since your last read (pass wait_ms only when genuinely blocked); work_send feeds input verbatim — include "\\n" yourself for keyboard-style input — and only confirms acceptance, so read the reply from the completion notice or work_read; work_stop cancels work that no longer matters.
- Before giving a final answer, account for every still-relevant work item: use the output in its completion notice, and work_stop the ones that are no longer needed.`,
    });
  }

  private needsNewlineHint(work: WorkSnapshot, input: string): boolean {
    if (work.readModel !== "byte-log") return false;
    if (input.endsWith("\n")) return false;
    return !/[\x00-\x08\x0b-\x1f]/.test(input);
  }

  private renderOutput(
    output: {
      text: string;
      truncated: boolean;
      droppedBytes?: number;
      logFilePath?: string;
    },
    work: WorkSnapshot,
    incremental: boolean,
  ): { content: string; meta: Record<string, any> } {
    const dropped = output.droppedBytes ?? 0;
    const logFilePath = output.logFilePath ?? work.logFilePath;
    const body =
      output.text.length > 0
        ? output.text
        : incremental
          ? "(no new output since last read)"
          : "(no output)";
    const exit =
      work.exitCode !== undefined && work.exitCode !== null
        ? `, exit code: ${work.exitCode}`
        : "";
    const log = logFilePath ? `\nLog file: ${logFilePath}` : "";
    const truncatedNote =
      dropped > 0
        ? logFilePath
          ? `\n[Note: ${formatBytes(dropped)} of output was skipped (only the latest part is shown). The complete log is saved at: ${logFilePath}. Read it with the read tool for full content.]`
          : `\n[Note: ${formatBytes(dropped)} of output was skipped; only the latest part is shown.]`
        : output.truncated
          ? logFilePath
            ? `\n[Note: Output was truncated. The complete log is saved at: ${logFilePath}. Read it with the read tool for full content.]`
            : `\n[Note: Output was truncated; only part of it is shown.]`
          : "";
    const statusLine = `[status: ${work.status}${exit}]`;
    return {
      content: `${body}${truncatedNote}\n${statusLine}${log}`,
      meta: {
        card: "terminal",
        backgrounded: work.status === "running",
        address: work.address,
        workId: work.address,
        runId: work.runId,
        workStatus: work.status,
        handle: work.handle,
        source: work.source,
        truncated: output.truncated || dropped > 0,
        ...(dropped > 0 ? { droppedBytes: dropped } : {}),
        ...(logFilePath ? { logFilePath } : {}),
      },
    };
  }

  private renderListLine(work: WorkSnapshot): string {
    const exit =
      work.exitCode !== undefined && work.exitCode !== null
        ? `, exit code ${work.exitCode}`
        : "";
    const handle = work.handle ? `, handle ${work.handle}` : "";
    const log = work.logFilePath ? ` (log: ${work.logFilePath})` : "";
    const progress =
      work.progress && work.progress.total && work.progress.total > 0
        ? ` (progress ${Math.min(100, Math.round((work.progress.done / work.progress.total) * 100))}%)`
        : "";
    return `- ${work.address} [${work.sourceLabel}, ${work.status}${exit}${handle}]${progress} ${work.label}${log}`;
  }

  private statusText(work: WorkSnapshot): string {
    const exit =
      work.exitCode !== undefined && work.exitCode !== null
        ? `, exit code: ${work.exitCode}`
        : "";
    return `${work.status}${exit}`;
  }
}
