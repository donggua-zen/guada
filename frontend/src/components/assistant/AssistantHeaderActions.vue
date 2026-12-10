<template>
  <div class="flex items-center gap-1">
    <button
      type="button"
      class="header-icon-btn"
      :aria-label="t('assistant.channels')"
      v-tooltip:bottom="t('assistant.channels')"
      @click="emit('channels')"
    >
      <Link16Regular class="w-5 h-5" />
    </button>
    <button
      type="button"
      class="header-icon-btn"
      :aria-label="t('assistant.settings')"
      v-tooltip:bottom="t('assistant.settings')"
      @click="emit('settings')"
    >
      <Settings16Regular class="w-5 h-5" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Link16Regular, Settings16Regular } from '@vicons/fluent'

const emit = defineEmits<{
  channels: []
  settings: []
}>()
const { t } = useI18n()
</script>
