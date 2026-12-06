/**
 * 辅助对话斜杠命令（App 层，仅前端消费）。
 *
 * 与 `/compact`、`/goal` 这类后端本地命令不同：`/side`、`/btw` 不进入
 * `/chat/stream`、不写主会话消息，而是走 `POST /sessions/:id/side-chat`
 * 新建一个子会话。因此不加入 LOCAL_SLASH_COMMAND_NAMES，只在
 * ChatPanel 发送路径最前面拦截。
 *
 * 只有"整段输入就是一条命令"才命中：`/sidecar`、正文里的 `/side` 都不算。
 */

export interface SideChatCommand {
  /** 命令后的自由文本；缺省 = 只新建空白辅助对话 */
  text?: string
}

const SIDE_CHAT_COMMAND_RE = /^\s*\/(side|btw)(?:\s+([\s\S]*))?$/i

/** 解析辅助对话命令；非该命令返回 null。 */
export function parseSideChatCommand(
  input: string | undefined | null,
): SideChatCommand | null {
  if (typeof input !== 'string') return null
  const match = SIDE_CHAT_COMMAND_RE.exec(input)
  if (!match) return null
  const text = match[2]?.trim()
  return text ? { text } : {}
}
