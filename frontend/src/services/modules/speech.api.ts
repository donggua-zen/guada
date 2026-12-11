import type { ApiContext } from "./api-context";
import type { SpeechGroupSettings } from "@/types/service";

/** 密钥字段「保持原值」哨兵（与后端 SPEECH_SECRET_KEEP 一致） */
export const SPEECH_SECRET_KEEP = "__SPEECH_SECRET_KEEP__";

export interface SpeechVoiceOption {
  id: string;
  name?: string;
  language?: string;
  gender?: "female" | "male" | "neutral";
}

export interface SpeechAsrCapability {
  languages: string[];
  supportsLanguageHint: boolean;
  maxAudioSeconds?: number;
  requiredConfig?: string[];
}

export interface SpeechTtsCapability {
  voices: SpeechVoiceOption[];
  supportsSpeed: boolean;
  maxCharacters?: number;
  requiredConfig?: string[];
}

export interface SpeechEngineCapabilities {
  asr?: SpeechAsrCapability;
  tts?: SpeechTtsCapability;
}

export type SpeechConfigFieldType =
  | "text"
  | "password"
  | "number"
  | "boolean"
  | "select"
  | "segmented"
  | "provider";

export interface SpeechFieldCondition {
  key: string;
  /** 命中任一值即成立（按 String 比较）；缺省 = 条件字段非空 */
  equals?: Array<string | number | boolean>;
}

export interface SpeechEngineConfigField {
  key: string;
  label?: string;
  type: SpeechConfigFieldType;
  appliesTo?: Array<"asr" | "tts">;
  required?: boolean;
  /** 条件必填：条件成立时才要求该字段有值 */
  requiredWhen?: SpeechFieldCondition;
  default?: string | number | boolean | null;
  placeholder?: string;
  description?: string;
  options?: Array<{ label: string; value: string }>;
  providerTypes?: string[];
  providerProtocols?: string[];
  excludeProviderTypes?: string[];
  suggestionsFrom?: "asrModels" | "ttsModels" | "ttsVoices";
  /** 文本字段占位提示来源：providerBaseUrl = 按所选供应商推导的基地址 */
  placeholderFrom?: "providerBaseUrl";
  allowCustom?: boolean;
  showWhen?: SpeechFieldCondition;
}

/** catalog 中的引擎选项（password 字段已脱敏为哨兵/空串） */
export interface SpeechEngineOption {
  id: string;
  name: string;
  description?: string;
  source: "builtin" | "plugin";
  pluginId?: string;
  capabilities: SpeechEngineCapabilities;
  configFields: SpeechEngineConfigField[];
  config: Record<string, unknown>;
  available: boolean;
  missingFields: string[];
  defaultVoice?: string;
}

export interface SpeechProviderOption {
  id: string;
  name: string;
  type: string;
  protocol: string;
  hasKey: boolean;
  /** 语音接口基地址提示（openai 协议为 apiUrl，其它协议为 origin） */
  baseUrl: string;
  asrModels: string[];
  ttsModels: string[];
  ttsVoices: string[];
}

export interface SpeechCatalog {
  settings: Required<SpeechGroupSettings>;
  providers: SpeechProviderOption[];
  asr: {
    /** 只有启用且所选引擎配置完整时才为 true；false 时前端不渲染麦克风 */
    ready: boolean;
    engines: SpeechEngineOption[];
  };
  tts: {
    /** 只有启用且（浏览器引擎或所选引擎配置完整）时才为 true */
    ready: boolean;
    engines: SpeechEngineOption[];
  };
  limits: {
    maxUploadBytes: number;
    maxDurationSeconds: number;
    maxSynthesisChars: number;
  };
}

export interface TranscriptionResult {
  text: string;
  engineId: string;
  model?: string;
  durationMs?: number;
  elapsedMs: number;
}

export interface TranscribeOptions {
  language?: string;
  /** 临时覆盖设置中的 ASR 引擎（测试用） */
  engineId?: string;
}

export interface SynthesizeOptions {
  text: string;
  /** 临时覆盖设置中的 TTS 引擎 */
  engineId?: string;
  voice?: string;
  speed?: number;
  /** 取消在途合成（切换/停止朗读时） */
  signal?: AbortSignal;
}

export interface SpeechApi {
  /** 语音能力目录：按钮显隐的唯一依据 */
  fetchSpeechCatalog(): Promise<SpeechCatalog>;
  /** 更新语音设置；返回最新 catalog，避免前端二次请求 */
  updateSpeechSettings(patch: Partial<SpeechGroupSettings>): Promise<SpeechCatalog>;
  /** 上传 16k/mono/16bit WAV，返回识别文本 */
  transcribeSpeech(audio: Blob, options?: TranscribeOptions): Promise<TranscriptionResult>;
  /** 合成一段文本，返回音频 Blob（OpenAI 兼容通常 audio/mpeg，DeepSeek audio/wav） */
  synthesizeSpeech(options: SynthesizeOptions): Promise<Blob>;
}

export const speechApi: SpeechApi = {
  async fetchSpeechCatalog(this: ApiContext) {
    return await this._request<SpeechCatalog>("/speech/catalog");
  },

  async updateSpeechSettings(
    this: ApiContext,
    patch: Partial<SpeechGroupSettings>,
  ) {
    return await this._request<SpeechCatalog>("/speech/settings", {
      method: "PUT",
      data: patch,
    });
  },

  async transcribeSpeech(
    this: ApiContext,
    audio: Blob,
    options: TranscribeOptions = {},
  ) {
    const formData = new FormData();
    formData.append("file", audio, "recording.wav");
    if (options.language) formData.append("language", options.language);
    if (options.engineId) formData.append("engineId", options.engineId);

    return await this._request<TranscriptionResult>("/speech/transcribe", {
      method: "POST",
      data: formData,
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 90_000,
    });
  },

  async synthesizeSpeech(this: ApiContext, options: SynthesizeOptions) {
    try {
      // 音频是二进制：显式跳过 JSON transform。错误体由下方 Blob 解析兜底。
      return await this._request<Blob>("/speech/synthesize", {
        method: "POST",
        data: {
          text: options.text,
          ...(options.engineId ? { engineId: options.engineId } : {}),
          ...(options.voice ? { voice: options.voice } : {}),
          ...(typeof options.speed === "number" ? { speed: options.speed } : {}),
        },
        responseType: "blob",
        transformResponse: [(data: unknown) => data],
        timeout: 90_000,
        signal: options.signal,
      });
    } catch (error) {
      // responseType=blob 时错误体也是 Blob，axios 拦截器读不到 message。
      const body = (error as { response?: { data?: unknown } })?.response?.data;
      let message: string | null = null;
      if (body instanceof Blob) {
        try {
          const payload = JSON.parse(await body.text());
          const raw =
            payload?.message?.error ??
            payload?.error?.message ??
            payload?.error ??
            payload?.message;
          if (typeof raw === "string" && raw.trim()) message = raw.trim();
        } catch {
          // 非 JSON 错误体：保留原始错误
        }
      }
      if (message) throw new Error(message);
      throw error;
    }
  },
};
