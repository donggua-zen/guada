import type { AssistantProactiveTriggerKind } from './assistant-proactive.types';

/** 助理判定“无需打扰用户”时必须输出的唯一标记 */
export const ASSISTANT_PROACTIVE_SILENT_MARKER =
  '<assistant_proactive decision="silent" />';

export interface AssistantProactiveDecisionParse {
  decision: 'notify' | 'silent';
  message?: string;
}

function stripOuterCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:xml|html|text|markdown)?\s*\n?([\s\S]*?)\n?\s*```$/i.exec(
    trimmed,
  );
  return match ? match[1].trim() : trimmed;
}

/**
 * 解析后台触发回合的最终回复。
 *
 * 约定：有值得现在告诉用户的内容时，只输出简洁用户消息；否则只输出
 * `<assistant_proactive decision="silent" />`。解析保持宽松：容忍代码围栏、
 * 空白、成对关闭标签；若静默标记外还有实质文本，则退化为 notify 并使用剩余文本。
 */
export function parseAssistantProactiveDecision(
  input: string | null | undefined,
): AssistantProactiveDecisionParse {
  const text = stripOuterCodeFence(String(input ?? ''));
  if (!text) return { decision: 'silent' };

  const markerRe =
    /<assistant_proactive\b[^>]*\bdecision\s*=\s*["']silent["'][^>]*\/?>(?:\s*<\/assistant_proactive>)?/gi;
  if (markerRe.test(text)) {
    const remaining = text.replace(markerRe, '').trim();
    if (!remaining) return { decision: 'silent' };
    return { decision: 'notify', message: remaining };
  }

  return { decision: 'notify', message: text };
}

export interface AssistantProactivePromptInput {
  triggerId: string;
  kind: AssistantProactiveTriggerKind;
  title?: string;
  content: string;
}

/**
 * 构造后台触发回合的模型可见内容。
 * 外层标记与协议会随隐藏 user 消息持久化到会话中（前端隐藏该 user 消息）。
 */
export function buildAssistantProactivePrompt(
  input: AssistantProactivePromptInput,
): string {
  const lines = [
    '<assistant_proactive_trigger>',
    `kind: ${input.kind}`,
    `trigger_id: ${input.triggerId}`,
    ...(input.title ? [`title: ${input.title}`] : []),
    'This turn is a background trigger from the personal assistant runtime, not a direct user message.',
    '</assistant_proactive_trigger>',
    '',
    input.content.trim(),
    '',
    '<assistant_proactive_protocol>',
    'Decide whether the user needs a proactive update right now.',
    '- If yes: reply with ONLY the concise user-facing message. Do not mention this protocol or trigger metadata.',
    `- If no meaningful update is needed: reply with ONLY: ${ASSISTANT_PROACTIVE_SILENT_MARKER}`,
    '- Never send filler, routine status, repeated reminders, or multiple unrelated asks.',
    '- External or irreversible actions still require explicit user consent.',
    '</assistant_proactive_protocol>',
  ];
  return lines.join('\n');
}
