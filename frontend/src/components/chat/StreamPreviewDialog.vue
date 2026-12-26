<template>
  <GdDialog v-model="open" :title="t('chat.streamPreview.title')" size="full" class="stream-preview-dialog"
    :close-on-click-modal="false" @close="pause" @closed="emit('close')">
    <div class="preview-options">
      <span class="preview-note">{{ t('chat.streamPreview.hint') }}</span>
      <div class="preview-choice">
        <span>{{ t('chat.streamPreview.history') }}</span>
        <GdViewSwitch :model-value="historySize" :items="sizes" size="small"
          :aria-label="t('chat.streamPreview.history')" @update:model-value="changeSize" />
      </div>
      <GdViewSwitch v-model="mode" :items="modes" size="small" :aria-label="t('chat.streamPreview.mode')" />
    </div>
    <div class="preview-chat">
      <ChatPanel :key="run.id" ref="panel" :session="null" readonly :stream-preview="preview">
        <template #preview-controls>
          <div class="preview-controls">
            <GdProgress :percentage="progress" :show-text="false" :stroke-width="3" />
            <div class="preview-actions">
              <span class="preview-status" role="status">
                {{ t(`chat.streamPreview.${!playing && phase !== 'done' ? 'paused' : phase}`) }}
                <span aria-hidden="true"> · {{ progress }}%</span>
              </span>
              <GdViewSwitch v-model="speed" :items="speeds" size="small" :aria-label="t('chat.streamPreview.speed')" />
              <div class="flex items-center gap-2">
                <GdButton size="small" :type="phase === 'done' ? 'primary' : 'secondary'" @click="restart()">
                  {{ t('chat.streamPreview.restart') }}
                </GdButton>
                <GdButton v-if="phase !== 'done'" size="small" type="primary" @click="playing ? pause() : play()">
                  {{ t(playing ? 'chat.streamPreview.pause' : 'chat.streamPreview.resume') }}
                </GdButton>
              </div>
            </div>
          </div>
        </template>
      </ChatPanel>
      <ChatOutline v-if="panel" :key="run.id" :turns="run.turns" :chat-panel-ref="panel"
        @scroll-to-message="panel?.scrollToMessage($event)" />
    </div>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed, provide, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdProgress from '@/components/ui/GdProgress.vue'
import GdViewSwitch from '@/components/ui/GdViewSwitch.vue'
import ChatPanel from './ChatPanel.vue'
import ChatOutline from './ChatOutline.vue'
import { useStreamPreview } from './streamPreview'

const { t } = useI18n()
const emit = defineEmits<{ close: [] }>()
const open = ref(true)
const panel = ref<InstanceType<typeof ChatPanel> | null>(null)
const mode = ref('virtual')
const modes = computed(() => ['legacy', 'virtual'].map(value => ({ value, label: t(`chat.streamPreview.${value}`) })))
const sizes = ['15', '150', '600'].map(value => ({ value, label: value }))
const speeds = ['0.5', '1', '2', '4'].map(value => ({ value, label: `${value}×` }))
const { run, historySize, speed, phase, progress, playing, play, pause, restart } = useStreamPreview()
const preview = computed(() => ({ turns: run.value.turns, virtual: mode.value === 'virtual' }))
function changeSize(size: string) {
  if (size !== historySize.value) restart(size)
}
// 弹窗由 ChatPage 挂载，不能让模拟工具行继承真实工作区的打开入口。
provide('workspace:openFile', null)
provide('workspace:openSubAgentSession', null)
</script>

<style scoped>
:global(.gd-dialog.stream-preview-dialog) {
  height: min(85vh, 960px);
}
:global(.gd-dialog.stream-preview-dialog .l-dialog__body) {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.preview-chat {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  container: conversation / inline-size;
}
.preview-options, .preview-actions, .preview-choice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  font-size: 12px;
  color: var(--gd-color-text-gray);
}
.preview-options {
  padding: 4px 16px 12px;
  border-bottom: 1px solid var(--gd-color-border);
}
.preview-choice { gap: 6px; }
.preview-note, .preview-status { margin-right: auto; }
.preview-controls {
  width: 100%;
  border-radius: 12px;
  border: 1px solid var(--gd-color-border);
  background: var(--gd-color-surface);
  padding: 10px 12px;
}
.preview-actions { margin-top: 8px; justify-content: space-between; }
.preview-status { color: var(--gd-color-text); font-variant-numeric: tabular-nums; }
@container conversation (max-width: 540px) {
  .preview-status { flex-basis: 100%; }
  .preview-actions { gap: 6px; }
  .preview-controls { padding: 8px; }
}
@media (max-width: 640px) {
  :global(.gd-dialog__overlay:has(> .stream-preview-dialog)) {
    padding: 0;
    overflow: hidden;
  }
  :global(.gd-dialog.stream-preview-dialog) {
    width: 100vw !important;
    max-width: 100vw !important;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
  }
  .preview-options { justify-content: space-between; gap: 6px; padding: 4px 12px 8px; }
  .preview-note { flex-basis: 100%; }
}
</style>
