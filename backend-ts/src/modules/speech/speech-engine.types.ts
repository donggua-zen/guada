/**
 * 语音引擎契约（TTS / ASR）。
 *
 * 设计目标与搜索 Provider 保持一致：
 * - 引擎只负责「把归一化请求发给上游，把响应归一化回来」；
 * - API Key / 供应商实例由宿主解析后通过 runtime 传入，引擎不读设置；
 * - 引擎由内置注册表统一管理，插件通过 `api.registerSpeechEngine()` 注册。
 */

export type SpeechEngineSource = 'builtin' | 'plugin';

export interface SpeechVoiceOption {
  id: string;
  name?: string;
  language?: string;
  gender?: 'female' | 'male' | 'neutral';
}

export interface SpeechAsrCapability {
  /** 支持的语言提示；空数组 = 只支持自动检测（不接受 language 参数） */
  languages: string[];
  /** 是否允许把 language 提示传给上游 */
  supportsLanguageHint: boolean;
  /** 引擎自身的音频时长上限（秒）；服务端会与全局设置取 min */
  maxAudioSeconds?: number;
  /** 该能力要求的配置字段 key（对应 SpeechEngineConfigField.key） */
  requiredConfig?: string[];
}

export interface SpeechTtsCapability {
  /** 引擎内置音色；空数组表示音色依赖供应商/前端（如 OpenAI 兼容引擎） */
  voices: SpeechVoiceOption[];
  supportsSpeed: boolean;
  /** 单次请求字符上限；服务端会与全局限制取 min */
  maxCharacters?: number;
  requiredConfig?: string[];
}

export interface SpeechEngineCapabilities {
  asr?: SpeechAsrCapability;
  tts?: SpeechTtsCapability;
}

export type SpeechConfigFieldType =
  | 'text'
  | 'password'
  | 'number'
  | 'boolean'
  | 'select'
  /** 胶囊分段控件；必须提供 options（适合 2-3 个短选项） */
  | 'segmented'
  | 'provider';

/** 条件显示/条件必填：依赖同一引擎 configFields 中的另一个字段 */
export interface SpeechFieldCondition {
  key: string;
  /** 命中任一值即成立（按 String 比较）；缺省 = 条件字段非空 */
  equals?: Array<string | number | boolean>;
}

export interface SpeechEngineConfigField {
  key: string;
  /** 默认文案（中文）；前端有 i18n key 时优先用翻译 */
  label?: string;
  type: SpeechConfigFieldType;
  /** 字段属于哪类能力；缺省 = asr 与 tts 都显示 */
  appliesTo?: Array<'asr' | 'tts'>;
  /**
   * 必填。仅在 appliesTo 匹配且 showWhen 成立时生效；
   * 与 capability.requiredConfig 取并集。
   */
  required?: boolean;
  /** 条件必填：条件成立时才要求该字段有值（与 required 并存，命中任一即必填） */
  requiredWhen?: SpeechFieldCondition;
  default?: string | number | boolean | null;
  placeholder?: string;
  description?: string;
  /** select 字段的选项 */
  options?: Array<{ label: string; value: string }>;
  /** provider 字段：只允许这些供应商 type（空 = 不按 type 限制） */
  providerTypes?: string[];
  /** provider 字段：只允许这些 wire 协议（如 openai / openai-response；空 = 不按协议限制） */
  providerProtocols?: string[];
  /** provider 字段：排除这些供应商 type（例如专用引擎已覆盖的类型） */
  excludeProviderTypes?: string[];
  /** 文本字段：模型/音色建议来源（从所选供应商的 speechPresets 取） */
  suggestionsFrom?: 'asrModels' | 'ttsModels' | 'ttsVoices';
  /**
   * 文本字段占位提示来源：
   * - providerBaseUrl：按当前选中供应商推导的 OpenAI 兼容基地址
   *   （openai / openai-response 用 apiUrl，其它协议只取 origin）。
   */
  placeholderFrom?: 'providerBaseUrl';
  /** 文本字段是否允许手填（缺省 true） */
  allowCustom?: boolean;
  /** 条件显示/条件必填：不成立时前端不渲染、后端不校验、不解析 provider */
  showWhen?: SpeechFieldCondition;
}

export interface SpeechEngineManifest {
  /** 全局唯一；内置 id 为保留位，插件不得覆盖 */
  id: string;
  name: string;
  description?: string;
  version?: string;
  capabilities: SpeechEngineCapabilities;
  configFields: SpeechEngineConfigField[];
}

/** 宿主解析后的供应商凭据（绝不下发给前端） */
export interface ResolvedSpeechProvider {
  id: string;
  name: string;
  type: string;
  /** wire 协议；插件可据此区分地址复用策略（如 anthropic 只取 origin） */
  protocol: string;
  apiUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
}

export interface SpeechEngineRuntime {
  /** 默认值 + 已保存配置（密码字段为真实值，仅存在于宿主内存） */
  config: Record<string, unknown>;
  /** configFields 中 type=provider 的字段解析结果 */
  providers: Record<string, ResolvedSpeechProvider>;
}

export interface SpeechTranscribeRequest {
  audio: Buffer;
  mimeType: string;
  language?: string;
  runtime: SpeechEngineRuntime;
  signal?: AbortSignal;
}

export interface SpeechSynthesisRequest {
  text: string;
  voice?: string;
  speed?: number;
  runtime: SpeechEngineRuntime;
  signal?: AbortSignal;
}

export interface SpeechTranscription {
  text: string;
  /** 引擎实际使用的模型（可选，用于响应头/审计） */
  model?: string;
  /** 上游声明的音频时长（毫秒） */
  durationMs?: number;
}

export interface SpeechSynthesisResult {
  audio: Buffer;
  contentType: string;
  /** 引擎实际使用的模型（可选） */
  model?: string;
}

export interface SpeechEngine extends SpeechEngineManifest {
  transcribe?(request: SpeechTranscribeRequest): Promise<SpeechTranscription>;
  synthesize?(request: SpeechSynthesisRequest): Promise<SpeechSynthesisResult>;
}

/** 引擎抛出的可映射错误；SpeechService 统一转成 HttpException */
export class SpeechEngineError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly httpStatus = 502,
  ) {
    super(message);
    this.name = 'SpeechEngineError';
  }
}

const ENGINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * 引擎定义校验（内置注册表与 PluginApi 共用）。
 *
 * 外部插件是纯 JS，无法复用类型系统，因此运行时校验必须集中在这里，
 * 避免 registry 与 PluginApi 两套规则漂移。
 */
export function validateSpeechEngineDefinition(
  engine: SpeechEngine,
  options: { owner?: string } = {},
): void {
  const owner = options.owner ? `[${options.owner}] ` : '';
  const id = typeof engine?.id === 'string' ? engine.id : '';
  if (!id || id !== id.trim() || !ENGINE_ID_RE.test(id)) {
    throw new Error(
      `${owner}speech engine requires a non-empty id matching [A-Za-z0-9._-]`,
    );
  }
  if (!engine.name?.trim()) {
    throw new Error(`${owner}speech engine "${id}" requires a name`);
  }

  const caps = engine.capabilities;
  if (!caps?.asr && !caps?.tts) {
    throw new Error(
      `${owner}speech engine "${id}" must declare at least one of asr/tts capabilities`,
    );
  }
  if (caps.asr && typeof engine.transcribe !== 'function') {
    throw new Error(
      `${owner}speech engine "${id}" declares asr but does not implement transcribe()`,
    );
  }
  if (caps.tts && typeof engine.synthesize !== 'function') {
    throw new Error(
      `${owner}speech engine "${id}" declares tts but does not implement synthesize()`,
    );
  }

  const fields = Array.isArray(engine.configFields) ? engine.configFields : [];
  const keys = new Set<string>();
  for (const field of fields) {
    const key = typeof field?.key === 'string' ? field.key.trim() : '';
    if (!key) {
      throw new Error(
        `${owner}speech engine "${id}" has a config field without key`,
      );
    }
    if (keys.has(key)) {
      throw new Error(
        `${owner}speech engine "${id}" has duplicate config field "${key}"`,
      );
    }
    keys.add(key);
    if (
      field.required !== undefined &&
      typeof field.required !== 'boolean'
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" has non-boolean required`,
      );
    }
    if (
      field.type === 'segmented' &&
      (!Array.isArray(field.options) || field.options.length === 0)
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" requires options for segmented type`,
      );
    }
    if (
      field.providerTypes !== undefined &&
      (!Array.isArray(field.providerTypes) ||
        field.providerTypes.some((type) => typeof type !== 'string'))
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" has invalid providerTypes`,
      );
    }
    if (
      field.providerProtocols !== undefined &&
      (!Array.isArray(field.providerProtocols) ||
        field.providerProtocols.some((protocol) => typeof protocol !== 'string'))
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" has invalid providerProtocols`,
      );
    }
    if (
      field.placeholderFrom !== undefined &&
      (field.placeholderFrom !== 'providerBaseUrl' || field.type !== 'text')
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" has invalid placeholderFrom`,
      );
    }
    if (
      field.excludeProviderTypes !== undefined &&
      (!Array.isArray(field.excludeProviderTypes) ||
        field.excludeProviderTypes.some((type) => typeof type !== 'string'))
    ) {
      throw new Error(
        `${owner}speech engine "${id}" field "${key}" has invalid excludeProviderTypes`,
      );
    }
    for (const [conditionName, condition] of [
      ['showWhen', field.showWhen],
      ['requiredWhen', field.requiredWhen],
    ] as const) {
      if (!condition) continue;
      if (typeof condition.key !== 'string' || !condition.key.trim()) {
        throw new Error(
          `${owner}speech engine "${id}" field "${key}" has invalid ${conditionName}.key`,
        );
      }
      if (
        condition.equals !== undefined &&
        !Array.isArray(condition.equals)
      ) {
        throw new Error(
          `${owner}speech engine "${id}" field "${key}" has invalid ${conditionName}.equals`,
        );
      }
    }
  }
  for (const field of fields) {
    for (const [conditionName, condition] of [
      ['showWhen', field.showWhen],
      ['requiredWhen', field.requiredWhen],
    ] as const) {
      if (condition?.key && !keys.has(condition.key)) {
        throw new Error(
          `${owner}speech engine "${id}" field "${field.key}" ${conditionName} references unknown field "${condition.key}"`,
        );
      }
    }
  }
  for (const capability of [caps.asr, caps.tts]) {
    for (const key of capability?.requiredConfig ?? []) {
      if (!keys.has(key)) {
        throw new Error(
          `${owner}speech engine "${id}" requiredConfig references unknown field "${key}"`,
        );
      }
    }
  }
}

/** 注册表中一条引擎记录（含来源与插件启停态） */
export interface RegisteredSpeechEngine {
  engine: SpeechEngine;
  source: SpeechEngineSource;
  pluginId?: string;
  active: boolean;
}
