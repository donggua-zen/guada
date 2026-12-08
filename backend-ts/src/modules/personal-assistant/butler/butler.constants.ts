/**
 * 会话管家（butler）能力包的调用上限。
 *
 * 这些数字是模型可见契约的一部分，skill 文档必须与实现保持一致：
 * 超出上限时工具会截断并返回游标，而不是静默丢数据或写溢出文件。
 */

/** 列表单页最大条数 */
export const BUTLER_LIST_MAX = 50;
/** 列表默认条数 */
export const BUTLER_LIST_DEFAULT = 20;

/** 搜索结果默认条数 */
export const BUTLER_SEARCH_LIMIT_DEFAULT = 10;
/** 搜索结果最大条数 */
export const BUTLER_SEARCH_LIMIT_MAX = 20;
/** 正文搜索默认扫描候选会话数（按最近活跃倒序） */
export const BUTLER_SEARCH_CANDIDATES_DEFAULT = 25;
/** 正文搜索最大扫描候选会话数 */
export const BUTLER_SEARCH_CANDIDATES_MAX = 50;
/** 标题搜索单次最多取多少条 */
export const BUTLER_TITLE_MATCH_LIMIT = 50;

/** 转写默认回合数 */
export const BUTLER_TRANSCRIPT_TURNS_DEFAULT = 5;
/** 转写最大回合数（与 SessionReplayService 的上限对齐） */
export const BUTLER_TRANSCRIPT_TURNS_MAX = 20;
/** 转写默认 token 预算 */
export const BUTLER_TRANSCRIPT_TOKENS_DEFAULT = 8000;
/** 转写最大 token 预算 */
export const BUTLER_TRANSCRIPT_TOKENS_MAX = 12000;

/** 单个文本字段的默认截断长度 */
export const BUTLER_FIELD_MAX_CHARS = 2000;
/** 审阅结果里子代理/计划/待办的最大条数 */
export const BUTLER_LIST_ITEMS_MAX = 20;

// ─── 任务委派 / 会话接管 ───

/** 单次委派任务的最大字符数 */
export const BUTLER_DELEGATE_TASK_MAX_CHARS = 20000;
/** 委派会话标题最大字符数 */
export const BUTLER_DELEGATE_TITLE_MAX_CHARS = 80;
/** 接管消息最大字符数 */
export const BUTLER_TAKEOVER_MESSAGE_MAX_CHARS = 8000;
/** 接管 waitMs 上限（毫秒） */
export const BUTLER_TAKEOVER_WAIT_MAX_MS = 120000;

// ─── 转写里的工具调用 ───

/** 单个工具调用参数字符上限（未知工具/解析失败时的原始截断） */
export const BUTLER_TOOL_ARGS_MAX_CHARS = 500;
/** 已知工具的主参数值上限（file_path/command/pattern 等） */
export const BUTLER_TOOL_ARG_VALUE_MAX_CHARS = 300;
/** 已知工具的其他小参数上限（超过则丢弃并标注长度） */
export const BUTLER_TOOL_ARG_SMALL_MAX_CHARS = 100;
/** 含工具块的单条消息字符上限（无工具消息仍用 2000） */
export const BUTLER_TOOL_MESSAGE_MAX_CHARS = 6000;
/** 单条 assistant 消息里并行工具调用超过此数时折叠中间部分 */
export const BUTLER_TOOL_CALLS_PER_MESSAGE_MAX = 6;
/** 并行调用折叠时保留头尾各多少条 */
export const BUTLER_TOOL_CALLS_KEEP = 3;
/** 连续工具步骤（纯工具调用/工具结果消息）超过此数时折叠 */
export const BUTLER_TOOL_RUN_MAX_MESSAGES = 10;
/** 连续工具步骤折叠时保留头尾各多少条消息 */
export const BUTLER_TOOL_RUN_KEEP = 3;
