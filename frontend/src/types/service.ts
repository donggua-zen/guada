/**
 * API 服务层类型定义
 * 用于 ApiService 的完整类型支持
 */

import type { FileRef, FileRefType } from './stream/content-block.types'
import type { SidebarNavPreference } from '../utils/sidebarNav'

// ========== 流式响应类型 ==========

/**
 * 子 Agent 开始事件
 */
export interface StreamSubAgentStartEvent {
    type: 'sub_agent_start'
    subSessionId: string
    name: string
}

/**
 * 子 Agent 完成事件
 */
export interface StreamSubAgentFinishEvent {
    type: 'sub_agent_finish'
    subSessionId: string
    status: 'completed' | 'error'
    result?: string
    error?: string
}

/**
 * 流式事件类型联合
 */
export type StreamEvent =
    | StreamTurnStartEvent
    | StreamThinkEvent
    | StreamToolCallEvent
    | StreamToolCallsResponseEvent
    | StreamTextEvent
    | StreamFinishEvent
    | StreamTurnEndEvent
    | StreamCompressionStartEvent
    | StreamCompressionErrorEvent
    | StreamSubAgentStartEvent       // 新增
    | StreamSubAgentFinishEvent      // 新增

/**
 * 回合开始事件(规范化后替代原 create)
 */
export interface StreamTurnStartEvent {
    type: 'turn_start'
    messageId: string
    turnsId: string
    modelName: string
}

/**
 * 思考事件
 */
export interface StreamThinkEvent {
    type: 'think'
    reasoningContent: string
}

/**
 * 工具调用事件
 */
export interface StreamToolCallEvent {
    type: 'tool_call'
    toolCalls: ToolCall[]  // 驼峰式
}

/**
 * 工具调用结果事件（一次性返回）
 */
export interface StreamToolCallsResponseEvent {
    type: 'tool_calls_response'
    /** 工具结果条目（与 event-chunk.types 的 ToolCallsResponseEvent 条目同构；
     *  附加 role（后端消息角色，mock/后端均为 'tool'）；legacy 事件 toolCallId 可缺失） */
    toolCallsResponse: Array<{
        role?: string
        /** 独立 tool 结果消息 id（与持久化 tool/result.messageId 一致） */
        messageId?: string
        name: string
        content: string
        toolCallId?: string
        outcome?: 'success' | 'error' | 'rejected' | 'aborted' | 'skipped'
        /** 工具产出的图片引用（物化后的 FileRef；工具结果区渲染缩略图/大图） */
        images?: FileRef[]
        /** UI 渲染元数据（仅前端消费，不进 LLM 上下文） */
        meta?: Record<string, unknown>
    }>  // 驼峰式
    usage?: TokenUsage
}

/**
 * 工具调用对象
 */
export interface ToolCall {
    id?: string
    index: number
    type: 'function'
    name: string
    arguments?: string
}

/**
 * 文本内容事件
 */
export interface StreamTextEvent {
    type: 'text'
    content: string
}

/**
 * 完成事件（每轮 LLM 调用结束）
 */
export interface StreamFinishEvent {
    type: 'finish'
    usage?: TokenUsage
    finishReason: string
    error?: string
}

/**
 * 轮次结束事件（整个 ReAct 循环结束）
 * 携带归一化结束原因 + 最终 content
 */
export interface StreamTurnEndEvent {
    type: 'turn_end'
    content?: string
    reasoningContent?: string
    usage?: TokenUsage
    finishReason: string
    error?: string
    messageId?: string
    contextStats?: {
        usedTokens: number
        effectiveContextWindow: number
    }
}

/**
 * 压缩开始事件
 */
export interface StreamCompressionStartEvent {
    type: 'compression_start'
    content: string
}

/**
 * 压缩错误事件
 */
export interface StreamCompressionErrorEvent {
    type: 'compression_error'
    content: string
}

/**
 * Token 使用统计
 */
export interface TokenUsage {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    promptCacheHitTokens?: number
    promptCacheMissTokens?: number
}

// ========== 认证相关类型 ==========

/**
 * 登录请求
 */
export interface LoginRequest {
    username: string
    password: string
    /** 记住我：服务端据此签发持久 Cookie（否则为会话 Cookie） */
    rememberMe?: boolean
}

/**
 * 登录响应
 *
 * 凭据只通过 HttpOnly 会话 Cookie 下发，响应体里没有任何令牌。
 */
export interface LoginResponse {
    user: User
}

/**
 * 用户信息
 */
export interface User {
    username: string
    nickname?: string | null
    avatarUrl?: string | null
    wallpaperUrl?: string | null
    /** 是否已设本地密码（只有托管密码的登录方式才可能为 true） */
    passwordSet?: boolean
    /** 登录方式（认证 provider）的 id，如 local / oidc */
    provider?: string
}

/** 登录方式：账号密码表单，或跳转到外部登录页 */
export type AuthMethodKind = 'password' | 'redirect'

export interface AuthMethod {
    id: string
    kind: AuthMethodKind
    /** 登录入口的文案 */
    label: string
}

/** 当前部署使用的登录方式描述，由后端决定；前端据此裁剪登录页与设置页 */
export interface AuthProviderInfo {
    id: string
    displayName: string
    methods: AuthMethod[]
    /** 密码是否由本应用管理（外部体系托管时为 false：安全页不显示密码开关） */
    managesPassword: boolean
    /** 用户名 / 昵称 / 头像是否可改 */
    editableProfile: boolean
}

/** GET /auth/status */
export interface AuthStatus {
    /** 是否设了本地密码 */
    passwordSet: boolean
    /** 无凭据访问是否必须先登录 */
    authRequired: boolean
    provider: AuthProviderInfo
}

// ========== 设置管理类型 ==========

/**
 * 全局设置
 */
export interface GlobalSettings {
    [key: string]: unknown
}

// ── 分组设置（GET/PUT /settings/:group 的已知键；写侧为局部 patch，键可选） ──

/** appearance 分组：外观/壁纸/主题预设 */
export interface AppearanceGroupSettings {
    wallpaperUrl?: string | null
    sidebarOpacity?: number
    contentOpacity?: number
    // 注：桌宠已独立到 `pet` 分组（enabled/opacity/avatarId）。
    // 历史版本存在本组的 floatWidgetEnabled/floatWidgetOpacity 只作为迁移来源，
    // 由 stores/layout.ts 的 applyPetGroup 读取，不再出现在类型里。
    lightThemePreset?: string
    darkThemePreset?: string
    /** 界面语言（前端写、后端只存；随本组一起下发，见 composables/useLanguage） */
    language?: string
    /** 主侧边栏入口的显隐与排序（前端写、后端只存；随本组一起下发） */
    sidebarNav?: SidebarNavPreference
}

/** lab 分组：实验室的实验功能开关（前端写、后端只存；随启动批一起下发） */
export interface LabGroupSettings {
    /** 是否显示个人助理入口，缺省 false */
    assistantEnabled?: boolean
}

/** 启动期一次取回的设置分组（GET /settings?groups=...），响应按分组名归档 */
export interface BootSettingsGroups {
    browser?: Record<string, unknown>
    /** 与 Record 取交集：pet 的旧键迁移要从本组读历史键（floatWidget*），类型里没有声明 */
    appearance?: AppearanceGroupSettings & Record<string, unknown>
    pet?: Record<string, unknown>
    lab?: LabGroupSettings
}

/** system 分组：工作目录/上传子目录/知识库存储/对话引擎参数 */
export interface SystemGroupSettings {
    workspaceBaseDir?: string
    chatUploadSubdir?: string
    kbStorageRoot?: string
    /** 后端以 ms 存储 */
    llmRequestTimeoutMs?: number
    /** 后端以 ms 存储 */
    llmIdleTimeoutMs?: number
    /** 不完整输出处理：retry 自动丢弃重试 / error 直接终止报错 */
    llmIncompleteOutputAction?: 'retry' | 'error'
    /** 防休眠模式：off 不干预 / busy 仅执行任务时 / always 始终（仅桌面端生效） */
    keepAwakeMode?: 'off' | 'busy' | 'always'
    /** Shell 后端：auto 自动检测 / 手动指定（shell 插件与交互终端共用，重启后生效） */
    shellBackend?: 'auto' | 'gitbash' | 'powershell' | 'cmd'
}

/** ocr 分组：OCR 提供方与密钥 */
export interface OcrGroupSettings {
    provider?: string
    umiHost?: string
    umiPort?: number
    baiduApiKey?: string
    baiduSecretKey?: string
    deepseek?: { apiKey?: string; useProviderKey?: boolean }
    ocrMode?: string
}

/** search 分组：联网搜索提供方与各 provider 的密钥 */
export interface SearchGroupSettings {    provider?: string
    bocha?: { apiKey?: string }
    tavily?: { apiKey?: string }
    metaso?: { apiKey?: string }
    deepseek?: { apiKey?: string; useProviderKey?: boolean }
    agenthome?: { apiKey?: string }
}

/** speech 分组：语音输入 / 朗读（两项默认关闭） */
export interface SpeechGroupSettings {
    /** 语音输入总开关 */
    asrEnabled?: boolean
    /** ASR 引擎 id（speech 引擎注册表；null = 未选择） */
    asrEngineId?: string | null
    /** 识别语言提示（引擎不支持时忽略） */
    asrLanguage?: 'auto' | 'zh' | 'yue' | 'en' | 'ja' | 'ko' | 'de' | 'fr' | 'es' | 'pt' | 'it' | 'ru' | 'ar' | 'hi' | 'id' | 'vi' | 'th' | 'tr' | 'ms'
    /** 单次录音时长上限（秒，10–120） */
    asrMaxDurationSeconds?: number

    /** 朗读总开关 */
    ttsEnabled?: boolean
    /** TTS 引擎 id：'browser' 或引擎注册表 id */
    ttsEngineId?: string | null
    /** 引擎音色 id（浏览器引擎下不使用） */
    ttsVoice?: string
    /** 浏览器引擎使用的系统语音名（与引擎音色分开保存） */
    ttsBrowserVoice?: string
    /** 语速（0.5–2.0；引擎不支持时忽略） */
    ttsSpeed?: number
    /** 新回复完成后自动朗读 */
    ttsAutoRead?: boolean
    /** 引擎私有配置：engineId → { fieldKey: value } */
    engineConfigs?: Record<string, Record<string, unknown>>
}

// ========== 文件上传类型 ==========

/**
 * 头像/壁纸上传响应（仅含展示用绝对 URL）
 */
export interface ResourceUploadResponse {
    /** 完整资源 URL（后端已绝对化） */
    url: string
}

/**
 * 会话文件上传响应（FileRef self-contained 契约）
 * 与后端 FileService.buildFileMeta / conversation.types.ts FileRef 同构，
 * 发消息时原样放入 userMessage.files，事件落盘时内嵌进块 attachment。
 */
export interface UploadResponse {
    /** MIME 类型（image/png、text/plain 等） */
    mediaType: string
    /** 字节数 */
    bytes: number
    /** 显示名（完整文件名，含扩展名） */
    name: string
    /** 引用锚点：按 refType 解释（store → 全局附件目录；workspace → 会话工作目录） */
    url: string
    /** 预览路径（图片缩略图），仅图片有值 */
    previewUrl?: string
    /** 扩展名（不带点） */
    fileExtension?: string
    /** 引用形态（见 content-block.types.ts FileRefType） */
    refType?: FileRefType
}

// ========== 重置密码类型 ==========


