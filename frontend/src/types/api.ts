/**
 * API 相关类型定义
 */

import type { PaginatedResponse } from './common'
import type { Agent, AgentListResponse } from './agent'
import type { Session, SessionListResponse } from './session'
import type { Message } from './message'

/**
 * wire 兼容开关（compat 块；与后端 ThinkingCompatConfig 同构）
 */
export interface ThinkingCompatConfig {
    /** 开关字段的 wire 拼法；缺省 = openai */
    thinkingFormat?: string
    /** 强度值是否上 wire；缺省 = 该 format 的默认 */
    supportsReasoningEffort?: boolean
    /** 助手消息必须携带 reasoning_content（DeepSeek 系跨轮回传） */
    requiresReasoningContentOnAssistantMessages?: boolean
    chatTemplateArgs?: Record<string, unknown>
    chatTemplateKwargs?: Record<string, unknown>
    /** Responses 协议是否请求加密推理内容回传 */
    includeEncryptedReasoning?: boolean
    /** Anthropic 思考字段形态；缺省 adaptive */
    anthropicThinkingMode?: 'adaptive' | 'enabled-effort' | 'enabled-budget' | 'effort-only'
    /** Anthropic：无签名时是否保留空 signature thinking（缺省省略） */
    allowEmptySignature?: boolean
    /** false = 任何情况都不发送 temperature */
    supportsTemperature?: boolean
    /** Gemini thinking 参数形态；缺省按模型名判定 */
    geminiThinkingParam?: 'level' | 'budget'
}

/** 协议能力标记（与后端 ProtocolCapabilities 同构） */
export interface ProviderProtocolCapabilities {
    streaming?: boolean
    tools?: boolean
    vision?: boolean
    reasoning?: boolean
    embeddings?: boolean
    promptCaching?: boolean
    modelDiscovery?: boolean
    /** 协议原生 tool result 支持的媒体类型 */
    nativeToolResultMedia?: string[]
}

/** 可用 wire 协议（GET /providers/protocols） */
export interface ProviderProtocol {
    protocol: string
    displayName: string
    capabilities: ProviderProtocolCapabilities
    /** 协议允许的输入能力；null/缺省 = 未知插件协议不限制 */
    inputCapabilities?: string[] | null
    source: 'builtin' | 'plugin'
    pluginId?: string
}

/**
 * 模型对象
 */
export interface Model {
    id: string
    modelName: string
    modelType: string
    providerId: string
    providerName?: string
    isActive: boolean
    contextWindow?: number
    maxOutputTokens?: number
    description?: string
    isFavorite?: boolean
    createdAt?: string
    updatedAt?: string
    /** 思考档位菜单（能力与档位是同一份数据；空数组 = 不能思考） */
    thinkingEfforts?: string[]
    /** 档位 → wire 值映射（仅在有映射时返回） */
    thinkingEffortsMap?: Record<string, string>
    /** 生效的思考请求拼法（模型条目 > 实例级 > 类型卡；必有值，缺省 openai） */
    thinkingFormat?: string
    /** 生效的"强度值是否上 wire"（必有值） */
    supportsReasoningEffort?: boolean
    /** 生效的思考能力（supportsThinking 解析值；菜单空 = 不能思考） */
    supportsThinking?: boolean
    /** 条目级档位覆盖（false = 显式无档位；缺省 = 档位来自继承链） */
    thinkingEffortsOverride?: false | string[]
    /** 条目级档位→wire 映射覆盖（缺省 = 映射来自继承链或无映射；切回继承时发 null 清除） */
    thinkingEffortsMapOverride?: Record<string, string | null>
    /** 条目级档位→JSON merge patch 覆盖（缺省 = 来自继承链或无声明；切回继承时发 null 清除） */
    thinkingEffortsPatchOverride?: Record<string, Record<string, unknown>>
    /** 生效的拼法表达式（CEL：档位 → JSON 对象，存在时接管思考字段写入） */
    thinkingPatchExpr?: string
    /** 条目级拼法表达式覆盖（缺省 = 来自继承链；切回继承时发 null 清除） */
    thinkingPatchExprOverride?: string
    /** 条目级思考能力覆盖（缺省 = 来自继承链；切回继承时发 null 清除） */
    supportsThinkingOverride?: boolean
    /** 条目级 compat 覆盖（缺省 = 来自继承链；切回继承时发 null 清除） */
    compatOverride?: ThinkingCompatConfig
    config?: {
        inputCapabilities?: string[]
        outputCapabilities?: string[]
        features?: string[]
        contextWindow?: number | null
        maxOutputTokens?: number | null
        /** 模型默认参数（不建议设置；管理面可编辑） */
        temperature?: number | null
        topP?: number | null
        frequencyPenalty?: number | null
        vectorDimensions?: number | null
        customParameters?: Record<string, unknown>
    }
}

/**
 * 模型提供商
 */
export interface ModelProvider {
    id: string
    name: string
    provider?: string  // 供应商标识符 (siliconflow, openai, custom 等)
    protocol?: string  // 协议类型 (openai, openai-response, gemini, anthropic)
    apiBase?: string
    apiUrl?: string
    apiKey?: string
    /** 该供应商类型不依赖 API Key（插件自持登录态/账户池），表单允许留空 */
    apiKeyOptional?: boolean
    apiKeySet: boolean
    isActive: boolean
    avatarUrl?: string
    /** 实例级附加属性（当前仅 headers 参与请求） */
    attributes?: { headers?: Record<string, string> }
    /** 实例级 wire 兼容开关覆盖（缺省 = 继承类型卡） */
    compat?: ThinkingCompatConfig
    /** 请求体压缩协议生效值（实例 > 类型卡 > 关闭） */
    requestCompression?: RequestCompressionSetting
    /** 实例级 requestCompression 原始声明（null/undefined = 继承类型卡） */
    requestCompressionOverride?: RequestCompressionSetting
    /** 类型来源是否仍可用（插件包禁用/卸载后为 false；custom 恒为 true） */
    typeAvailable?: boolean
    typeSource?: 'builtin' | 'plugin'
    /** 贡献该类型的插件 id（typeSource=plugin 时存在） */
    typePluginId?: string
    /** 协议适配器是否可用（插件协议被禁用/卸载后为 false） */
    protocolAvailable?: boolean
    createdAt?: string
    updatedAt?: string
    models?: Model[]
}

/** 请求体压缩协议（'gzip' | 'zstd'）；false = 关闭 */
export type RequestCompressionEncoding = 'gzip' | 'zstd'
export type RequestCompressionSetting = RequestCompressionEncoding | false

/**
 * 供应商模板
 */
export interface ProviderTemplate {
    id: string
    name: string
    protocol?: string  // 协议类型
    avatarUrl?: string
    defaultApiUrl?: string
    description?: string
    /** 类型卡附加属性（当前仅 headers） */
    attributes?: { headers?: Record<string, string> }
    /** 类型卡默认的请求体压缩协议（创建实例时预选下拉） */
    requestCompression?: RequestCompressionSetting
    /** 是否允许同类型建多个实例（缺省 true；false = 添加后模板卡标记「已添加」） */
    multiInstance?: boolean
    /** 该类型不依赖 API Key，创建/编辑时允许留空 */
    apiKeyOptional?: boolean
    /** 类型卡来源：builtin=随应用分发；plugin=供应商包贡献 */
    source?: 'builtin' | 'plugin'
    /** 贡献该模板的插件 id */
    pluginId?: string
    /** 协议展示名（缺省用 protocol） */
    protocolDisplayName?: string
    /** 协议能力标记 */
    capabilities?: ProviderProtocolCapabilities
    /** 类型卡引用的协议当前是否可用 */
    protocolAvailable?: boolean
}

/**
 * 模型预设条目（与后端 llm-core/model-preset-library 的 ModelPreset 同构；
 * patterns 为后端内部匹配用字段，语义不下发，前端不消费）
 */
export interface ModelPreset {
    id: string
    label: string
    modeType: 'text' | 'embedding'
    config: {
        inputCapabilities?: string[]
        outputCapabilities?: string[]
        features?: string[]
        contextWindow?: number | null
        maxOutputTokens?: number | null
        vectorDimensions?: number | null
    }
    /** 匹配用模式（后端为 RegExp 源串，前端按 new RegExp(src) 使用） */
    patterns?: string[]
    /** 能力声明：能不能思考（缺省 = 未声明，fail-safe 不能思考） */
    supportsThinking?: boolean
    /** 强度档位菜单（仅 supportsThinking: true 时有意义） */
    thinkingEfforts?: string[]
}

/**
 * MCP 服务器工具
 */
export interface McpTool {
    name: string
    description?: string
    /** MCP 工具 JSON Schema（前端消费的子集 + 开放索引签名） */
    inputSchema?: {
        properties?: Record<string, { description?: string; type?: string; default?: unknown }>
        required?: string[]
        [key: string]: unknown
    }
    enabled: boolean
}

/**
 * MCP 服务器配置的市场来源（仅「从市场导入」的才有）
 *
 * 判断「这条市场条目是否已安装」只能靠 itemId —— 用户随时能改服务器名，
 * 名字一改就永久失准。
 */
export interface McpServerOrigin {
    market: string
    itemId: string
    version: number
    importedAt: string
    needsConfiguration?: boolean
    configurationFields?: string[]
}

/**
 * MCP 服务器
 */
export interface McpServer {
    id: string
    name: string
    url?: string | null
    type?: string | null
    description?: string | null
    headers?: Record<string, string> | null
    command?: string | null
    args?: string[] | null
    env?: Record<string, string> | null
    cwd?: string | null
    /** 单次工具调用超时（毫秒）；未设置 = 后端用 SDK 默认（60s） */
    timeoutMs?: number | null
    tools: McpTool[]
    isActive: boolean
    enabled?: boolean
    /** 市场来源追踪；手工创建的服务器为 null/undefined */
    origin?: McpServerOrigin | null
    createdAt?: string
    updatedAt?: string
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

/**
 * 认证令牌（已废弃：凭据只走 HttpOnly 会话 Cookie，响应体不含令牌）
 * @deprecated
 */
export interface AuthToken {
    accessToken: string
    tokenType?: string
    expiresIn?: number
}

/**
 * 登录请求
 */
export interface LoginRequest {
    username: string
    password: string
}

/**
 * API 响应类型集合
 */
export interface ApiResponses {
    // 模型相关
    fetchModels: PaginatedResponse<Model>
    fetchRemoteModels: Model[]

    // 智能体相关
    fetchAgents: AgentListResponse
    fetchAgent: Agent
    createAgent: Agent
    updateAgent: Agent
    deleteAgent: { success: boolean }

    // 会话相关
    fetchSessions: SessionListResponse
    fetchSession: Session
    createSession: Session
    updateSession: Session
    deleteSession: { success: boolean }

    // 消息相关
    createMessage: Message
    deleteTurn: { success: boolean }

    // 认证相关
    login: { user: User }
    getProfile: User
    updateProfile: User

    // MCP 服务器相关
    fetchMcpServers: PaginatedResponse<McpServer>
    fetchMcpServer: McpServer
    createMcpServer: McpServer
    updateMcpServer: McpServer
    deleteMcpServer: { success: boolean }
}
