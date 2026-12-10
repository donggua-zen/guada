<template>
  <button
    v-if="visible"
    type="button"
    class="tool-btn voice-input-btn"
    :class="{ 'is-recording': isRecording }"
    :disabled="isTranscribing"
    v-tooltip="tooltip"
    @click.stop="handleClick"
  >
    <SpinnerIcon v-if="isTranscribing" class="w-4 h-4 animate-spin" />
    <template v-else-if="isRecording">
      <span class="voice-input-dot" />
      <span class="voice-input-time">{{ elapsedLabel }}</span>
    </template>
    <Mic24Regular v-else class="w-4 h-4" />
  </button>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { Mic24Regular } from "@vicons/fluent";
import SpinnerIcon from "@/assets/icons/ui/spinner.svg?component";
import { toast } from "@/components/ui/toastService";
import { useSpeechCatalog } from "@/composables/useSpeechCatalog";
import { useVoiceInput } from "@/composables/useVoiceInput";

const emit = defineEmits<{ (e: "text", text: string): void }>();

const { t } = useI18n();
const { asrReady, ensureLoaded } = useSpeechCatalog();
const {
  isRecording,
  isTranscribing,
  elapsedSeconds,
  error,
  start,
  stop,
  cancel,
} = useVoiceInput();

/** 默认关闭 / 未配置供应商时组件整体不渲染 */
const visible = computed(() => asrReady.value);

const tooltip = computed(() => {
  if (isTranscribing.value) return t("chat.voiceInput.transcribing");
  if (isRecording.value) return t("chat.voiceInput.stop");
  return t("chat.voiceInput.start");
});

const elapsedLabel = computed(() => {
  const seconds = elapsedSeconds.value;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
});

function showError(): void {
  const current = error.value;
  if (!current) return;
  const key = `chat.voiceInput.errors.${current.code}`;
  const translated = t(key);
  toast.error(translated === key ? current.message : translated);
  error.value = null;
}

async function finish(): Promise<void> {
  const text = await stop();
  if (error.value) {
    showError();
    return;
  }
  if (text) emit("text", text);
}

async function handleClick(): Promise<void> {
  if (isTranscribing.value) return;
  if (isRecording.value) {
    await finish();
    return;
  }
  const started = await start();
  if (!started) showError();
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !isRecording.value) return;
  event.preventDefault();
  cancel();
}

onMounted(() => {
  void ensureLoaded();
  window.addEventListener("keydown", handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleKeydown);
});
</script>

<style scoped>
.voice-input-btn.is-recording {
  color: #ef4444;
}

.voice-input-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: 9999px;
  background: #ef4444;
  animation: voice-input-pulse 1s ease-in-out infinite;
}

.voice-input-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

@keyframes voice-input-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.75);
  }
}
</style>
