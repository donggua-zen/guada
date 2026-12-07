<template>
  <div class="rounded-lg bg-gray-50 dark:bg-[#1b1c1f] px-3 py-2.5 flex flex-col gap-2">
    <template v-if="channel.owner">
      <div class="flex items-center justify-between gap-3">
        <div class="flex flex-col gap-0.5">
          <span class="text-xs text-gray-500">{{ t('assistant.channel.owner') }}</span>
          <span class="text-sm font-medium">
            {{ channel.owner.name || channel.owner.id }}
          </span>
        </div>
        <GdButton size="small" @click="emit('clear-owner')">
          {{ t('assistant.channel.unbindOwner') }}
        </GdButton>
      </div>
    </template>

    <template v-else>
      <div class="flex items-center justify-between gap-3">
        <div class="flex flex-col gap-0.5">
          <span class="text-xs text-gray-500">{{ t('assistant.channel.bindCodeTitle') }}</span>
          <span class="text-[11px] text-gray-400">
            {{ t('assistant.channel.bindCodeDesc', { code: channel.bindCode || '------' }) }}
          </span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <span class="rounded-md bg-white dark:bg-[#232428] px-2 py-1 font-mono text-sm tracking-widest">
            {{ channel.bindCode || '------' }}
          </span>
          <GdButton size="small" :disabled="!channel.bindCode" @click="copy">
            {{ t('assistant.channel.copy') }}
          </GdButton>
          <GdButton size="small" @click="emit('regenerate')">
            {{ t('assistant.channel.regenerate') }}
          </GdButton>
        </div>
      </div>
      <span v-if="expiresInMinutes !== null" class="text-[11px] text-gray-400">
        {{ t('assistant.channel.bindCodeExpires', { minutes: expiresInMinutes }) }}
      </span>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import GdButton from '@/components/ui/GdButton.vue'
import type { AssistantChannelView } from '@/types/assistant'

const props = defineProps<{ channel: AssistantChannelView }>()
const emit = defineEmits<{
  copy: [text: string]
  regenerate: []
  'clear-owner': []
}>()
const { t } = useI18n()

const expiresInMinutes = computed(() => {
  const expiresAt = props.channel.bindCodeExpiresAt
  if (!expiresAt) return null
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 60000))
})

function copy() {
  if (props.channel.bindCode) emit('copy', `绑定 ${props.channel.bindCode}`)
}
</script>
