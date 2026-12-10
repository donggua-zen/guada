import type {
  SpeechProviderPreset,
  SpeechSettings,
  SpeechTranscriptionLanguage,
} from './speech.types';
import {
  DEFAULT_SPEECH_SETTINGS,
  SPEECH_TRANSCRIPTION_LANGUAGES,
} from './speech.types';

const EMPTY_PRESET: SpeechProviderPreset = {
  asrModels: [],
  ttsModels: [],
  ttsVoices: [],
};

/**
 * 常见供应商的音频模型建议。
 *
 * 这些只是设置页的下拉建议，不参与运行时校验：用户可以在任意
 * OpenAI 兼容供应商上填写其它模型名（例如自建网关 /v1/audio/*）。
 */
const PROVIDER_PRESETS: Record<string, SpeechProviderPreset> = {
  openai: {
    asrModels: ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'],
    ttsModels: ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts'],
    ttsVoices: [
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'fable',
      'nova',
      'onyx',
      'sage',
      'shimmer',
    ],
  },
  siliconflow: {
    asrModels: ['FunAudioLLM/SenseVoiceSmall'],
    ttsModels: ['FunAudioLLM/CosyVoice2-0.5B'],
    ttsVoices: [
      'FunAudioLLM/CosyVoice2-0.5B:alex',
      'FunAudioLLM/CosyVoice2-0.5B:anna',
      'FunAudioLLM/CosyVoice2-0.5B:bella',
      'FunAudioLLM/CosyVoice2-0.5B:benjamin',
      'FunAudioLLM/CosyVoice2-0.5B:claire',
      'FunAudioLLM/CosyVoice2-0.5B:david',
      'FunAudioLLM/CosyVoice2-0.5B:diana',
    ],
  },
  groq: {
    asrModels: [
      'whisper-large-v3-turbo',
      'whisper-large-v3',
      'distil-whisper-large-v3-en',
    ],
    ttsModels: ['playai-tts', 'playai-tts-arabic'],
    ttsVoices: [
      'Arista-PlayAI',
      'Atlas-PlayAI',
      'Basil-PlayAI',
      'Briggs-PlayAI',
      'Calum-PlayAI',
      'Celeste-PlayAI',
      'Cheyenne-PlayAI',
      'Chip-PlayAI',
      'Cillian-PlayAI',
      'Deedee-PlayAI',
    ],
  },
  /** 自定义 / 其它兼容供应商：给空建议，允许手填模型名 */
  custom: EMPTY_PRESET,
};

export function presetFor(providerType: string | null | undefined): SpeechProviderPreset {
  if (!providerType) return EMPTY_PRESET;
  return PROVIDER_PRESETS[providerType] ?? EMPTY_PRESET;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function sanitizeEngineConfigs(
  raw: unknown,
): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [engineId, values] of Object.entries(raw as Record<string, unknown>)) {
    if (!engineId || !values || typeof values !== 'object' || Array.isArray(values)) {
      continue;
    }
    result[engineId] = { ...(values as Record<string, unknown>) };
  }
  return result;
}

/**
 * 把持久化/请求里的松散配置收敛为合法设置。
 *
 * openai-compatible 内置引擎已删除：
 * - 旧 asrProviderId/asrModel 与 ttsEngine='provider' 不再映射到该引擎；
 * - ASR 回落为未选择（null），TTS 回落为浏览器；
 * - 清理历史遗留的 openai-compatible 选择与配置，其他引擎配置原样保留。
 */
export function normalizeSpeechSettings(
  raw: Record<string, unknown> | null | undefined,
): SpeechSettings {
  const source = raw ?? {};
  const language = asString(source.asrLanguage);
  const engineConfigs = sanitizeEngineConfigs(source.engineConfigs);

  delete engineConfigs['openai-compatible'];

  let asrEngineId = asString(source.asrEngineId) || null;
  if (asrEngineId === 'openai-compatible') asrEngineId = null;

  let ttsEngineId = asString(source.ttsEngineId) || 'browser';
  if (
    ttsEngineId === 'openai-compatible' ||
    ttsEngineId === 'provider'
  ) {
    ttsEngineId = 'browser';
  }

  return {
    asrEnabled: asBoolean(source.asrEnabled, DEFAULT_SPEECH_SETTINGS.asrEnabled),
    asrEngineId,
    asrLanguage: (SPEECH_TRANSCRIPTION_LANGUAGES as readonly string[]).includes(language)
      ? (language as SpeechTranscriptionLanguage)
      : DEFAULT_SPEECH_SETTINGS.asrLanguage,
    asrMaxDurationSeconds: Math.round(
      clampNumber(
        source.asrMaxDurationSeconds,
        10,
        120,
        DEFAULT_SPEECH_SETTINGS.asrMaxDurationSeconds,
      ),
    ),
    ttsEnabled: asBoolean(source.ttsEnabled, DEFAULT_SPEECH_SETTINGS.ttsEnabled),
    ttsEngineId,
    ttsVoice: asString(source.ttsVoice),
    ttsBrowserVoice: asString(source.ttsBrowserVoice),
    ttsSpeed: Math.round(
      clampNumber(source.ttsSpeed, 0.5, 2, DEFAULT_SPEECH_SETTINGS.ttsSpeed) * 100,
    ) / 100,
    ttsAutoRead: asBoolean(source.ttsAutoRead, DEFAULT_SPEECH_SETTINGS.ttsAutoRead),
    engineConfigs,
  };
}
