/**
 * 个人助理模块常量。
 *
 * 助理是「固定会话 + 固定智能体」的常驻形态：
 * - 会话 id 固定，前端侧边栏入口直接路由，不需要先建会话；
 * - 智能体 id 固定且 hidden，不出现在 Agents / 新建会话 / 子代理列表；
 * - 新对话通过 `assistant/segment` 事件切分模型上下文，历史仍留在同一条 JSONL。
 */
export const ASSISTANT_SESSION_ID = 'assistant';
/**
 * 固定智能体 id。使用 guada- 前缀作为系统保留命名空间，
 * 避免与用户自建智能体（如恰好叫 personal-assistant）冲突。
 */
export const ASSISTANT_AGENT_ID = 'guada-personal-assistant';
export const ASSISTANT_SESSION_TYPE = 'assistant';
export const ASSISTANT_TITLE = '个人助理';
export const ASSISTANT_SETTINGS_GROUP = 'personal-assistant';

/** 固定工作区目录名：<USERDATA_DIR>/workspaces/assistant */
export const ASSISTANT_WORKSPACE_DIRNAME = 'assistant';

/** 绑定码有效期（30 分钟） */
export const ASSISTANT_BIND_CODE_TTL_MS = 30 * 60 * 1000;

/** IM 入站消息防抖合并窗口 */
export const ASSISTANT_CHANNEL_MERGE_WINDOW_MS = 2500;

/** 单条 IM 消息切分上限（微信个人号对长文本更敏感） */
export const ASSISTANT_CHANNEL_TEXT_CHUNK = 1800;
