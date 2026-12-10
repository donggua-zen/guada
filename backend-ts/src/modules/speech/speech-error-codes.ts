/**
 * 语音模块错误码（引擎与服务共用，避免 types ↔ engine-types 循环依赖）。
 */
export const SPEECH_ERROR_CODES = {
  asrDisabled: 'speech/asr-disabled',
  ttsDisabled: 'speech/tts-disabled',
  providerNotConfigured: 'speech/provider-not-configured',
  engineNotConfigured: 'speech/engine-not-configured',
  engineUnavailable: 'speech/engine-unavailable',
  unsupportedCapability: 'speech/unsupported-capability',
  invalidAudio: 'speech/invalid-audio',
  providerUnauthorized: 'speech/provider-unauthorized',
  rateLimited: 'speech/rate-limited',
  quotaExceeded: 'speech/quota-exceeded',
  serviceUnavailable: 'speech/service-unavailable',
  transcriptionFailed: 'speech/transcription-failed',
  synthesisFailed: 'speech/synthesis-failed',
  textRejected: 'speech/text-rejected',
} as const;

export type SpeechErrorCode =
  (typeof SPEECH_ERROR_CODES)[keyof typeof SPEECH_ERROR_CODES];
