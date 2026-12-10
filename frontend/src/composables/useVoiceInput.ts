import { computed, onScopeDispose, ref } from "vue";
import { apiService } from "@/services/ApiService";
import {
  MicrophoneRecorder,
  VoiceInputError,
  getPreferredMicrophoneId,
} from "@/utils/voice/audio";
import { useSpeechCatalog } from "./useSpeechCatalog";

export type VoiceInputStatus = "idle" | "recording" | "transcribing";

/**
 * 语音输入状态机（单次完整录音 → 转写）。
 *
 * - start() 不满足条件（未启用/未配置/无权限）时不抛异常，而是写入 error，
 *   由按钮组件统一 Toast，避免每个调用点多写 try/catch。
 * - stop() 返回识别文本，空文本/失败时返回 null 并写入 error。
 */
export function useVoiceInput() {
  const status = ref<VoiceInputStatus>("idle");
  const elapsedSeconds = ref(0);
  const error = ref<VoiceInputError | null>(null);
  const { ensureLoaded } = useSpeechCatalog();

  let recorder: MicrophoneRecorder | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let maxDurationSeconds = 120;
  let language = "auto";

  const isRecording = computed(() => status.value === "recording");
  const isTranscribing = computed(() => status.value === "transcribing");
  const isBusy = computed(() => status.value !== "idle");

  function clearTimer(): void {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function normalizeError(source: unknown): VoiceInputError {
    if (source instanceof VoiceInputError) return source;
    const message =
      source instanceof Error ? source.message : String(source ?? "");
    return new VoiceInputError("unavailable", message || "语音识别失败");
  }

  async function start(
    options: { maxDurationSeconds?: number; language?: string } = {},
  ): Promise<boolean> {
    if (status.value !== "idle") return false;
    error.value = null;

    const catalog = await ensureLoaded();
    if (!catalog?.asr.ready) {
      error.value = new VoiceInputError(
        "unavailable",
        "语音输入未启用或尚未配置供应商",
      );
      return false;
    }

    const hardLimit = catalog.limits?.maxDurationSeconds || 120;
    maxDurationSeconds = Math.max(
      10,
      Math.min(options.maxDurationSeconds ?? hardLimit, hardLimit),
    );
    language = options.language || catalog.settings.asrLanguage || "auto";

    const current = new MicrophoneRecorder();
    try {
      await current.start({ deviceId: getPreferredMicrophoneId() });
    } catch (source) {
      current.dispose();
      error.value = normalizeError(source);
      return false;
    }

    recorder = current;
    status.value = "recording";
    elapsedSeconds.value = 0;
    const startedAt = Date.now();
    tickTimer = setInterval(() => {
      elapsedSeconds.value = Math.floor((Date.now() - startedAt) / 1000);
      // 到时长上限自动停止并转写（与设置中的最长录音时长一致）
      if (elapsedSeconds.value >= maxDurationSeconds) void stop();
    }, 250);
    return true;
  }

  async function stop(): Promise<string | null> {
    if (status.value !== "recording" || !recorder) return null;
    clearTimer();
    status.value = "transcribing";

    const current = recorder;
    recorder = null;
    try {
      const wav = await current.stop();
      const result = await apiService.transcribeSpeech(wav, { language });
      status.value = "idle";
      if (!result.text) {
        error.value = new VoiceInputError("empty", "未识别到语音内容");
        return null;
      }
      return result.text;
    } catch (source) {
      status.value = "idle";
      error.value = normalizeError(source);
      return null;
    }
  }

  function cancel(): void {
    clearTimer();
    recorder?.dispose();
    recorder = null;
    status.value = "idle";
    elapsedSeconds.value = 0;
  }

  onScopeDispose(cancel);

  return {
    status,
    isRecording,
    isTranscribing,
    isBusy,
    elapsedSeconds,
    error,
    start,
    stop,
    cancel,
  };
}
