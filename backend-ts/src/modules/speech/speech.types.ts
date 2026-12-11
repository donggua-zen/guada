import { SG_SPEECH } from '../../constants/settings.constants';
import type {
  SpeechEngineCapabilities,
  SpeechEngineConfigField,
  SpeechEngineSource,
} from './speech-engine.types';

/** 设置分组名（SettingsStorage → .config/speech.json） */
export { SG_SPEECH };

/**
 * 密钥字段的「保持原值」哨兵：
 * catalog 下发密码字段时用该值代替真实密钥；前端原样回传表示不修改，
 * SpeechService.updateSettings 在落库前用它替换回旧值。
 */
export const SPEECH_SECRET_KEEP = '__SPEECH_SECRET_KEEP__';

/** TTS 引擎 id：'browser' 为前端内置，其余为注册表中的引擎 id */
export type SpeechTtsEngineId = string;

/** 语音识别语言（auto = 由供应商自行检测） */
export const SPEECH_TRANSCRIPTION_LANGUAGES = [
  'auto',
  'zh',
  'yue',
  'en',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
  'pt',
  'it',
  'ru',
  'ar',
  'hi',
  'id',
  'vi',
  'th',
  'tr',
  'ms',
] as const;

export type SpeechTranscriptionLanguage =
  (typeof SPEECH_TRANSCRIPTION_LANGUAGES)[number];

export interface SpeechSettings {
  /** 语音输入总开关（默认关） */
  asrEnabled: boolean;
  /** ASR 引擎 id；null = 未选择 */
  asrEngineId: string | null;
  /** 识别语言提示（引擎不支持时忽略） */
  asrLanguage: SpeechTranscriptionLanguage;
  /** 单次录音时长上限（秒） */
  asrMaxDurationSeconds: number;

  /** 朗读总开关（默认关） */
  ttsEnabled: boolean;
  /** TTS 引擎 id：'browser' 或注册引擎 id */
  ttsEngineId: SpeechTtsEngineId | null;
  /** 引擎音色 id（浏览器引擎下不使用） */
  ttsVoice: string;
  /** 浏览器引擎使用的系统语音名 */
  ttsBrowserVoice: string;
  /** 语速（0.5–2.0；引擎不支持时忽略） */
  ttsSpeed: number;
  /** 新回复完成后自动朗读 */
  ttsAutoRead: boolean;

  /** 引擎私有配置：engineId → { fieldKey: value } */
  engineConfigs: Record<string, Record<string, unknown>>;
}

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  asrEnabled: false,
  asrEngineId: null,
  asrLanguage: 'auto',
  asrMaxDurationSeconds: 120,
  ttsEnabled: false,
  ttsEngineId: 'browser',
  ttsVoice: '',
  ttsBrowserVoice: '',
  ttsSpeed: 1,
  ttsAutoRead: false,
  engineConfigs: {},
};

/** 按供应商类型给出的模型/音色建议（不强制，允许用户手填） */
export interface SpeechProviderPreset {
  asrModels: string[];
  ttsModels: string[];
  ttsVoices: string[];
}

/** catalog 中的供应商选项（绝不含 apiKey） */
export interface SpeechProviderOption extends SpeechProviderPreset {
  id: string;
  name: string;
  type: string;
  protocol: string;
  hasKey: boolean;
  /** 语音接口基地址提示（openai 协议用 apiUrl，其它协议取 origin） */
  baseUrl: string;
}

/** catalog 中的引擎选项（配置已脱敏） */
export interface SpeechEngineOption {
  id: string;
  name: string;
  description?: string;
  source: SpeechEngineSource;
  pluginId?: string;
  capabilities: SpeechEngineCapabilities;
  configFields: SpeechEngineConfigField[];
  /** 默认值 + 已保存配置；password 字段为 SPEECH_SECRET_KEEP 或空串 */
  config: Record<string, unknown>;
  /** 当前能力是否配置完整（catalog 的 ready 依据） */
  available: boolean;
  /** 缺失的必填字段 key（前端据此提示） */
  missingFields: string[];
  /** 默认音色（capability.voices[0] 或供应商预设首个） */
  defaultVoice?: string;
}

export interface SpeechCatalog {
  settings: SpeechSettings;
  /** OpenAI 兼容供应商列表（provider 类型配置字段使用） */
  providers: SpeechProviderOption[];
  asr: {
    ready: boolean;
    engines: SpeechEngineOption[];
  };
  tts: {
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

export interface SynthesisResult {
  audio: Buffer;
  contentType: string;
  engineId: string;
  model?: string;
}

/** 上传/合成限制（与前端 catalog 同步展示） */
export const SPEECH_LIMITS = {
  maxUploadBytes: 8 * 1024 * 1024,
  maxDurationSeconds: 120,
  /** 单次合成字符上限（前端按段切分，保证每段都在此范围内） */
  maxSynthesisChars: 2000,
} as const;
