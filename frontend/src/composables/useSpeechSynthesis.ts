import { computed, ref, watch } from "vue";
import { apiService } from "@/services/ApiService";
import { toast } from "@/components/ui/toastService";
import { getErrorMessage } from "@/utils/errorMessage";
import { getLocale, t } from "@/locales";
import { buildSpeechPlan, newlinesToPause } from "@/utils/speechText";
import type { SpeechGroupSettings } from "@/types/service";
import { useSpeechCatalog } from "./useSpeechCatalog";

export type SpeechPlaybackStatus = "idle" | "loading" | "playing";

type SpeechSettings = Required<SpeechGroupSettings>;

/**
 * 朗读单例。
 *
 * - 全局同时只读一条消息，切换消息自动停上一条；
 * - 按段合成/播放，提前预取下一段；
 * - 只读已完成的 assistant 消息（按钮在流式期间本就不渲染）。
 *
 * 状态放模块级：ChatInput/TurnItem/设置页试听共用同一份播放状态。
 */
const speakingTurnId = ref<string | null>(null);
const status = ref<SpeechPlaybackStatus>("idle");
const { catalog, ensureLoaded } = useSpeechCatalog();

let generation = 0;
let audioEl: HTMLAudioElement | null = null;
let currentObjectUrl: string | null = null;
let cancelPlayback: (() => void) | null = null;
let activeFetchController: AbortController | null = null;

/** 合成结果缓存：重播同一条消息不重复计费（LRU 简化实现） */
const blobCache = new Map<string, Blob>();
const BLOB_CACHE_LIMIT = 20;

function revokeObjectUrl(): void {
  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }
}

function resetAudio(): void {
  if (audioEl) {
    try {
      audioEl.pause();
    } catch {
      // ignore
    }
    try {
      audioEl.removeAttribute("src");
      audioEl.load();
    } catch {
      // ignore
    }
  }
  revokeObjectUrl();
}

function getAudioElement(): HTMLAudioElement | null {
  if (typeof Audio === "undefined") return null;
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.preload = "auto";
  }
  return audioEl;
}

function cacheKey(turnId: string, settings: SpeechSettings, segment: string): string {
  return [
    turnId,
    settings.ttsEngineId ?? "browser",
    settings.ttsVoice,
    segment,
  ].join("\u0000");
}

function cacheBlob(key: string, blob: Blob): void {
  if (blobCache.size >= BLOB_CACHE_LIMIT) {
    const oldest = blobCache.keys().next().value;
    if (oldest !== undefined) blobCache.delete(oldest);
  }
  blobCache.set(key, blob);
}

/** 停止当前朗读（切换消息/关闭开关/离开会话时调用） */
function stop(): void {
  generation += 1;
  cancelPlayback?.();
  cancelPlayback = null;
  activeFetchController?.abort();
  activeFetchController = null;
  resetAudio();
  if (
    typeof window !== "undefined" &&
    typeof window.speechSynthesis !== "undefined"
  ) {
    window.speechSynthesis.cancel();
  }
  speakingTurnId.value = null;
  status.value = "idle";
}

function pickBrowserVoice(
  voices: SpeechSynthesisVoice[],
  desiredName: string,
  locale: string,
): SpeechSynthesisVoice | null {
  if (desiredName) {
    const exact = voices.find((voice) => voice.name === desiredName);
    if (exact) return exact;
  }
  const normalized = locale.toLowerCase();
  const language = normalized.split("-")[0];
  return (
    voices.find((voice) => voice.lang.toLowerCase() === normalized) ??
    voices.find((voice) => voice.lang.toLowerCase().startsWith(language)) ??
    voices.find((voice) => voice.default) ??
    voices[0] ??
    null
  );
}

/** 浏览器首次 getVoices() 可能为空，等 voiceschanged 或超时 */
function loadBrowserVoices(
  synth: SpeechSynthesis,
): Promise<SpeechSynthesisVoice[]> {
  const voices = synth.getVoices();
  if (voices.length > 0) return Promise.resolve(voices);

  return new Promise((resolve) => {
    const finish = () => {
      synth.removeEventListener("voiceschanged", finish);
      resolve(synth.getVoices());
    };
    synth.addEventListener("voiceschanged", finish);
    setTimeout(finish, 1200);
  });
}

async function speakBrowser(
  segments: string[],
  settings: SpeechSettings,
  run: number,
): Promise<void> {
  if (
    typeof window === "undefined" ||
    typeof window.speechSynthesis === "undefined"
  ) {
    throw new Error(t("chat.readAloud.unsupported"));
  }
  const synth = window.speechSynthesis;
  const voices = await loadBrowserVoices(synth);
  if (run !== generation) return;

  const voice = pickBrowserVoice(
    voices,
    settings.ttsBrowserVoice,
    getLocale(),
  );
  const rate = Math.min(2, Math.max(0.5, settings.ttsSpeed || 1));

  // Chrome 在 cancel() 后立刻 speak() 偶发吞掉第一句，留一个极短间隔
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (run !== generation) return;

  status.value = "playing";
  for (const segment of segments) {
    if (run !== generation) return;
    await new Promise<void>((resolve, reject) => {
      // 浏览器 TTS 通常忽略 \n；转成停顿标点，保证换行/列表项处有停顿
      const utterance = new SpeechSynthesisUtterance(
        newlinesToPause(segment),
      );
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = getLocale();
      }
      utterance.rate = rate;
      utterance.onend = () => resolve();
      utterance.onerror = (event) => {
        const reason = (event as SpeechSynthesisErrorEvent).error;
        if (reason === "canceled" || reason === "interrupted") {
          resolve();
        } else {
          reject(new Error(reason || "speechSynthesis error"));
        }
      };
      synth.speak(utterance);
    });
  }
}

async function playBlob(
  blob: Blob,
  run: number,
  controller: AbortController,
): Promise<void> {
  if (run !== generation) return;
  const el = getAudioElement();
  if (!el) throw new Error(t("chat.readAloud.unsupported"));

  revokeObjectUrl();
  currentObjectUrl = URL.createObjectURL(blob);
  el.src = currentObjectUrl;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
      cancelPlayback = null;
    };
    const done = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onEnded = () => done(resolve);
    const onError = () =>
      done(() => reject(new Error(t("chat.readAloud.playbackFailed"))));

    cancelPlayback = () => {
      controller.abort();
      done(resolve);
    };
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    el.play().catch((error) => done(() => reject(error)));
  });
  revokeObjectUrl();
}

async function speakEngine(
  segments: string[],
  settings: SpeechSettings,
  run: number,
): Promise<void> {
  const controller = new AbortController();
  activeFetchController = controller;
  const pending = new Map<number, Promise<Blob>>();

  const fetchSegment = (index: number): Promise<Blob> => {
    const existing = pending.get(index);
    if (existing) return existing;

    const segment = segments[index];
    const key = cacheKey(speakingTurnId.value ?? "", settings, segment);
    const cached = blobCache.get(key);
    if (cached) {
      const resolved = Promise.resolve(cached);
      pending.set(index, resolved);
      return resolved;
    }

    const promise = apiService
      .synthesizeSpeech({
        text: segment,
        engineId:
          settings.ttsEngineId && settings.ttsEngineId !== "browser"
            ? settings.ttsEngineId
            : undefined,
        voice: settings.ttsVoice || undefined,
        speed: settings.ttsSpeed,
        signal: controller.signal,
      })
      .then((blob) => {
        cacheBlob(key, blob);
        return blob;
      });
    pending.set(index, promise);
    return promise;
  };

  // 首段 + 下一段并行预取：首段播放时第二段已在路上
  void fetchSegment(0).catch(() => undefined);
  if (segments.length > 1) void fetchSegment(1).catch(() => undefined);

  for (let index = 0; index < segments.length; index += 1) {
    if (run !== generation) {
      controller.abort();
      return;
    }
    if (index === 0) status.value = "loading";
    const blob = await fetchSegment(index);
    if (run !== generation) {
      controller.abort();
      return;
    }
    if (index + 2 < segments.length) {
      void fetchSegment(index + 2).catch(() => undefined);
    }
    status.value = "playing";
    await playBlob(blob, run, controller);
  }

  if (activeFetchController === controller) activeFetchController = null;
}

/**
 * 开始朗读一条消息的文本（Markdown 原文，内部负责清洗/切段）。
 * 同一时刻只读一条：调用即停止上一条。
 */
async function speak(turnId: string, markdown: string): Promise<void> {
  stop();
  const currentCatalog = await ensureLoaded();
  const settings = currentCatalog?.settings as SpeechSettings | undefined;
  if (!currentCatalog?.tts.ready || !settings) {
    toast.error(t("chat.readAloud.notReady"));
    return;
  }

  const plan = buildSpeechPlan(markdown);
  if (plan.segments.length === 0) return;
  if (plan.truncated) toast.warning(t("chat.readAloud.truncated"));

  generation += 1;
  const run = generation;
  speakingTurnId.value = turnId;
  status.value = "loading";

  try {
    if (
      settings.ttsEngineId &&
      settings.ttsEngineId !== "browser"
    ) {
      await speakEngine(plan.segments, settings, run);
    } else {
      await speakBrowser(plan.segments, settings, run);
    }
  } catch (error) {
    if (run !== generation) return;
    const name = (error as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "AbortError") {
      toast.warning(t("chat.readAloud.autoplayBlocked"));
    } else {
      toast.error(getErrorMessage(error) || t("chat.readAloud.failed"));
    }
  } finally {
    if (run === generation) {
      activeFetchController = null;
      speakingTurnId.value = null;
      status.value = "idle";
      resetAudio();
    }
  }
}

/** 点击同一消息 = 停止；点击其他消息 = 切换朗读 */
function toggle(turnId: string, markdown: string): void {
  if (speakingTurnId.value === turnId) {
    stop();
    return;
  }
  void speak(turnId, markdown);
}

/** 关闭朗读开关时立即停止（设置页保存后 catalog 刷新会触发） */
watch(
  () => catalog.value?.settings.ttsEnabled,
  (enabled) => {
    if (enabled === false) stop();
  },
);

export function useSpeechSynthesis() {
  return {
    speakingTurnId,
    status,
    speak,
    toggle,
    stop,
    isSpeaking: (turnId: string) => speakingTurnId.value === turnId,
    isLoading: computed(() => status.value === "loading"),
  };
}
