/**
 * 个人助理「新对话」斜杠命令（前端本地消费）。
 *
 * 与 `/compact`、`/goal` 这类后端本地命令不同：`/new` 不进入 `/chat/stream`，
 * 而是先调用 `POST /assistant/segments` 写入 assistant/segment 边界；
 * 命令后的文字随后作为新对话的第一条用户消息发送。
 *
 * 只有“整段输入就是一条命令”才命中：`/newer`、正文里的 `/new` 都不算。
 */

export interface NewAssistantConversationCommand {
  /** 命令后的自由文本；缺省 = 只开启新对话 */
  text?: string;
}

const NEW_ASSISTANT_CONVERSATION_RE = /^\s*\/new(?:\s+([\s\S]*))?$/i;

/** 解析 `/new` 命令；非该命令返回 null。 */
export function parseNewAssistantConversationCommand(
  input: string | undefined | null,
): NewAssistantConversationCommand | null {
  if (typeof input !== 'string') return null;
  const match = NEW_ASSISTANT_CONVERSATION_RE.exec(input);
  if (!match) return null;
  const text = match[1]?.trim();
  return text ? { text } : {};
}
