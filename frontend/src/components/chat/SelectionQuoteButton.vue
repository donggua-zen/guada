<template>
  <Teleport to="body">
    <Transition name="quote-selection-fade">
      <button v-if="visible && position" type="button" data-quote-selection-toolbar class="quote-selection-action"
        :style="{ left: `${position.left}px`, top: `${position.top}px` }"
        :aria-label="t('chat.input.quoteAdd')" @pointerdown.prevent @click="emit('quote')">
        <TextQuote16Regular class="quote-selection-icon w-3.5 h-3.5" />
        <span>{{ t('chat.input.quoteAdd') }}</span>
      </button>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { TextQuote16Regular } from '@vicons/fluent';
import type { QuoteButtonPosition } from '@/utils/selectionQuote';

defineProps<{
  visible: boolean;
  position: QuoteButtonPosition | null;
}>();

const emit = defineEmits<{
  quote: [];
}>();

const { t } = useI18n();
</script>

<style scoped>
.quote-selection-action {
  position: fixed;
  z-index: var(--gd-z-popover);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-sizing: border-box;
  width: 84px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--gd-color-border);
  border-radius: 999px;
  background: var(--gd-color-surface);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  color: var(--gd-color-text);
  font-size: 13px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
}

.quote-selection-icon {
  flex: none;
}

.quote-selection-action:hover {
  border-color: var(--gd-color-primary);
  color: var(--gd-color-primary);
}

.quote-selection-action:focus-visible {
  outline: 2px solid var(--gd-color-primary);
  outline-offset: 2px;
}

.quote-selection-fade-enter-active,
.quote-selection-fade-leave-active {
  transition: opacity 120ms var(--gd-motion-ease-out, ease),
    transform 120ms var(--gd-motion-ease-out, ease);
}

.quote-selection-fade-enter-from,
.quote-selection-fade-leave-to {
  opacity: 0;
  transform: translateY(2px);
}
</style>
