import type { WorkSnapshot } from "./work.types";

/** 启动回执和运行中提示共用。只有确认会通知的任务才承诺自动回报。 */
const COMPLETION_NOTICE = "Completion will be reported automatically.";
export const MONITORING_HINT = "Check progress for user updates or when intervention may help. Avoid rapid polling.";
export const WORK_COMPLETION_HINT = `${COMPLETION_NOTICE} ${MONITORING_HINT}`;
export const WORK_REPLY_HINT = `The reply will arrive in the completion notice. ${MONITORING_HINT}`;
export const TRANSFER_HINT = `${COMPLETION_NOTICE} Use work_read for bytes transferred, speed and ETA when needed. Space out checks and do not re-issue an active transfer.`;

export function runningWorkHint(work: WorkSnapshot): string {
  // 恢复读取不经过 registry.wait，插件也可以关闭完成通知。
  if (work.recovered) {
    return "Recovered session. wait_ms may return immediately. Space out any necessary checks. Automatic notification is not guaranteed.";
  }
  if (work.source.startsWith("plugin:")) {
    return `Automatic notification is not guaranteed. Use bounded waits if you need the result. ${MONITORING_HINT}`;
  }
  return WORK_COMPLETION_HINT;
}

export function backgroundWorkPrompt(isSubAgent: boolean): string {
  // ShellPlugin.handleStreamFinished 会在子代理结束时清理其本地进程。
  const pending = isSubAgent
    ? "Ending your turn stops your local background processes. Prefer foreground execution. For required local jobs, stay in this turn and use bounded work_read waits until they finish or need intervention."
    : "When only a promised completion notice is pending and no monitoring is needed, briefly state what remains and end this turn. The notice will resume the session.";

  return `# Background Work Usage

- Continue independent work. Prefer completion notices for final results. ${pending}
- Use work_read with the returned job or session id for progress updates, readiness checks, pending input or suspected stalls. Even with notifications, monitor proactively when requested or when early intervention matters.
- Choose intervals based on expected duration, progress and risk. When blocked, use wait_ms between checks. Lengthen intervals as progress stabilizes and check sooner if it slows unexpectedly. Avoid rapid polling, repeated short waits and shell sleep loops.
- For long transfers, check early and compare bytes transferred over time. Check speed and ETA when available, but prioritize a "no progress" warning over an earlier rate.
- A timeout or quiet log alone does not prove a stall. If progress stays flat longer than expected, investigate errors, connectivity or pending input before retrying or stopping.
- Use the result or log in a completion notice directly. Recover missing output as directed and verify the result before claiming success.
- Use work_list for an overview or a missing address. work_send confirms acceptance only. Include "\\n" for keyboard-style input. Use work_stop to cancel work that is no longer needed.`;
}
