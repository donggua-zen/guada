<template>
  <div
    v-if="show"
    class="mx-4 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200 flex items-center justify-between gap-3"
  >
    <div class="flex flex-col gap-0.5">
      <span class="font-medium">{{ t('assistant.modelRequiredTitle') }}</span>
      <span>{{ t('assistant.modelRequiredDesc') }}</span>
    </div>
    <button type="button" class="shrink-0 underline" @click="emit('settings')">
      {{ t('assistant.goSettings') }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

defineProps<{ show?: boolean }>()
const emit = defineEmits<{ settings: [] }>()
const { t } = useI18n()
</script>
