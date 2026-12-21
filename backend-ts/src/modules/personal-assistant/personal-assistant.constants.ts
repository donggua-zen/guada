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
export const ASSISTANT_TITLE = '豆豆';
export const ASSISTANT_NAME_EN = 'bean';
export const ASSISTANT_DESCRIPTION = '豆豆（bean）：常驻的个人助理，支持桌面、微信与飞书对话。';
export const ASSISTANT_SETTINGS_GROUP = 'personal-assistant';
/** 豆豆机头像源文件（backend-ts/static 下）与写入智能体目录后的存储路径 */
export const ASSISTANT_AVATAR_SOURCE = 'images/avatars/assistant-bean.png';
export const ASSISTANT_AVATAR_STORAGE_PATH = `agents/${ASSISTANT_AGENT_ID}/avatar.png`;

/** 固定工作区目录名：<USERDATA_DIR>/workspaces/assistant */
export const ASSISTANT_WORKSPACE_DIRNAME = 'assistant';

/** 绑定码有效期（30 分钟） */
export const ASSISTANT_BIND_CODE_TTL_MS = 30 * 60 * 1000;

/** IM 入站消息防抖合并窗口 */
export const ASSISTANT_CHANNEL_MERGE_WINDOW_MS = 2500;

/** 单条 IM 消息切分上限（微信个人号对长文本更敏感） */
export const ASSISTANT_CHANNEL_TEXT_CHUNK = 1800;

// ─── 专属能力包（会话管家 / MCP 管理）───

/** 内置插件 id（仅由个人助理模块注册） */
export const ASSISTANT_CAPABILITY_PLUGIN_ID = 'assistant_capabilities';
/** 会话管家能力包（toolkit）id */
export const ASSISTANT_CAPABILITY_KIT_ID = 'assistant_sessions';
/** 会话管家通用工具名 */
export const ASSISTANT_CAPABILITY_TOOL_NAME = 'assistant_session';
/** 会话管家写操作工具名（委派/接管） */
export const ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME = 'assistant_dispatch';
/** 会话管家技能 id */
export const ASSISTANT_CAPABILITY_SKILL_ID = 'assistant-butler';
/** MCP 管理能力包（toolkit）id */
export const ASSISTANT_MCP_KIT_ID = 'assistant_mcp';
/** MCP 管理辅助工具名 */
export const ASSISTANT_MCP_TOOL_NAME = 'mcp_manage';
/** MCP 管理技能 id */
export const ASSISTANT_MCP_SKILL_ID = 'assistant-mcp';
/** 智能体管理能力包（toolkit）id */
export const ASSISTANT_AGENT_KIT_ID = 'assistant_agents';
/** 智能体管理辅助工具名 */
export const ASSISTANT_AGENT_TOOL_NAME = 'agent_manage';
/** 智能体管理技能 id */
export const ASSISTANT_AGENT_SKILL_ID = 'assistant-agents';
/** 长期记忆能力包（toolkit）id */
export const ASSISTANT_MEMORY_KIT_ID = 'assistant_memory';
/** 长期记忆工具名 */
export const ASSISTANT_MEMORY_TOOL_NAME = 'memory_manage';
/** 长期记忆技能 id */
export const ASSISTANT_MEMORY_SKILL_ID = 'assistant-memory';
/**
 * 助理能力默认值版本：用于一次性补齐 settings.plugins / settings.skills。
 * 升级新增能力时递增；旧版本用户只在版本变化时补一次，用户显式关闭不会被恢复。
 */
export const ASSISTANT_CAPABILITY_VERSION = 2;
