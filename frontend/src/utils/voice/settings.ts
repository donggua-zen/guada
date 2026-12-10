import type { SpeechGroupSettings } from "@/types/service";
import type { SpeechEngineConfigField } from "@/services/modules/speech.api";

/**
 * 语音设置的默认值与归一化。
 *
 * 与后端 DEFAULT_SPEECH_SETTINGS / normalizeSpeechSettings 保持同构：
 * 两端都做归一化，避免旧配置 / 手工改文件把非法值带进 UI 或请求。
 *
 * openai-compatible 内置引擎已删除：
 * - 旧 asrProviderId/asrModel 与 ttsEngine='provider' 不再映射到该引擎；
 * - ASR 回落为未选择，TTS 回落为浏览器；
 * - 清理历史遗留的 openai-compatible 选择与配置。
 */
export const DEFAULT_SPEECH_SETTINGS: Required<SpeechGroupSettings> = {
  asrEnabled: false,
  asrEngineId: null,
  asrLanguage: "auto",
  asrMaxDurationSeconds: 120,
  ttsEnabled: false,
  ttsEngineId: "browser",
  ttsVoice: "",
  ttsBrowserVoice: "",
  ttsSpeed: 1,
  ttsAutoRead: false,
  engineConfigs: {},
};

const LANGUAGES = [
  "auto",
  "zh",
  "yue",
  "en",
  "ja",
  "ko",
  "de",
  "fr",
  "es",
  "pt",
  "it",
  "ru",
  "ar",
  "hi",
  "id",
  "vi",
  "th",
  "tr",
  "ms",
] as const;

type SpeechLanguage = (typeof LANGUAGES)[number];

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function sanitizeEngineConfigs(
  raw: unknown,
): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [engineId, values] of Object.entries(raw as Record<string, unknown>)) {
    if (!engineId || !values || typeof values !== "object" || Array.isArray(values)) {
      continue;
    }
    result[engineId] = { ...(values as Record<string, unknown>) };
  }
  return result;
}

export function normalizeVoiceSettings(
  raw: SpeechGroupSettings | null | undefined,
): Required<SpeechGroupSettings> {
  const source = raw ?? {};
  const language = asString(source.asrLanguage);
  const engineConfigs = sanitizeEngineConfigs(source.engineConfigs);

  delete engineConfigs["openai-compatible"];

  let asrEngineId = asString(source.asrEngineId) || null;
  if (asrEngineId === "openai-compatible") asrEngineId = null;

  let ttsEngineId = asString(source.ttsEngineId) || "browser";
  if (ttsEngineId === "openai-compatible" || ttsEngineId === "provider") {
    ttsEngineId = "browser";
  }

  return {
    asrEnabled:
      typeof source.asrEnabled === "boolean"
        ? source.asrEnabled
        : DEFAULT_SPEECH_SETTINGS.asrEnabled,
    asrEngineId,
    asrLanguage: (LANGUAGES as readonly string[]).includes(language)
      ? (language as SpeechLanguage)
      : DEFAULT_SPEECH_SETTINGS.asrLanguage,
    asrMaxDurationSeconds: Math.round(
      clamp(
        source.asrMaxDurationSeconds,
        10,
        120,
        DEFAULT_SPEECH_SETTINGS.asrMaxDurationSeconds,
      ),
    ),
    ttsEnabled:
      typeof source.ttsEnabled === "boolean"
        ? source.ttsEnabled
        : DEFAULT_SPEECH_SETTINGS.ttsEnabled,
    ttsEngineId,
    ttsVoice: asString(source.ttsVoice),
    ttsBrowserVoice: asString(source.ttsBrowserVoice),
    ttsSpeed: Math.round(clamp(source.ttsSpeed, 0.5, 2, 1) * 100) / 100,
    ttsAutoRead:
      typeof source.ttsAutoRead === "boolean"
        ? source.ttsAutoRead
        : DEFAULT_SPEECH_SETTINGS.ttsAutoRead,
    engineConfigs,
  };
}

/**
 * 字段在当前能力下是否可见（appliesTo + showWhen），与后端 SpeechService 同构。
 * 子组件与设置页的默认值补全共用，避免两处判断漂移。
 */
export function isSpeechFieldVisible(
  field: SpeechEngineConfigField,
  kind: "asr" | "tts",
  config: Record<string, unknown>,
): boolean {
  if (field.appliesTo && !field.appliesTo.includes(kind)) return false;
  const condition = field.showWhen;
  if (!condition) return true;
  const value = config[condition.key];
  if (condition.equals === undefined) {
    return (
      value !== undefined &&
      value !== null &&
      String(value).trim() !== ""
    );
  }
  return condition.equals.some(
    (expected) => String(expected) === String(value),
  );
}
