<template>
  <div class="flex items-center gap-1">
    <button
      type="button"
      class="header-icon-btn"
      :aria-label="t('assistant.newConversation')"
      v-tooltip:bottom="t('assistant.newConversation')"
      :disabled="busy"
      @click="emit('new-conversation')"
    >
      <Add16Regular class="w-5 h-5" :class="{ 'animate-pulse': busy }" />
    </button>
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
import { Add16Regular, Link16Regular, Settings16Regular } from '@vicons/fluent'

defineProps<{ busy?: boolean }>()
const emit = defineEmits<{
  'new-conversation': []
  channels: []
  settings: []
}>()
const { t } = useI18n()
</script>
