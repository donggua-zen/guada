<template>
  <GdDialog
    v-model="visible"
    :close-on-click-modal="false"
    size="md"
    destroy-on-close
    append-to-body
  >
    <template #header>
      <div class="flex items-center gap-2">
        <span class="text-base font-semibold">{{ t('assistant.settings') }}</span>
        <span class="text-xs text-gray-400">{{ t('ui.sidebar.navAssistant') }}</span>
      </div>
    </template>

    <div class="min-h-0 overflow-y-auto">
      <div class="rounded-xl border border-(--gd-color-border) p-4">
        <div class="mb-1 text-sm font-medium">{{ t('assistant.proactive.title') }}</div>
        <div class="mb-3 text-xs text-gray-400">{{ t('assistant.proactive.description') }}</div>
        <label class="mb-2 flex items-center gap-2 text-sm">
          <input v-model="proactive.enabled" type="checkbox" />
          <span>{{ t('assistant.proactive.enabled') }}</span>
        </label>
        <div v-if="proactive.enabled" class="ml-5 flex flex-col gap-2 text-sm">
          <label class="flex items-center gap-2">
            <input v-model="proactive.desktopNotifications" type="checkbox" />
            <span>{{ t('assistant.proactive.desktopNotifications') }}</span>
          </label>
          <div class="mt-1 text-xs text-gray-400">{{ t('assistant.proactive.channelsHint') }}</div>
          <div class="flex items-center gap-4">
            <label class="flex items-center gap-2">
              <input v-model="proactive.channels.wechat" type="checkbox" />
              <span>{{ t('assistant.channel.wechat') }}</span>
            </label>
            <label class="flex items-center gap-2">
              <input v-model="proactive.channels.feishu" type="checkbox" />
              <span>{{ t('assistant.channel.feishu') }}</span>
            </label>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <GdButton @click="close">{{ t('common.cancel') }}</GdButton>
      <GdButton type="primary" :loading="saving" @click="save">
        {{ t('common.save') }}
      </GdButton>
    </template>
  </GdDialog>
</template>

<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import { apiService } from '@/services/ApiService'
import { toast } from '@/components/ui/toastService'
import type { AssistantProactiveSettings } from '@/types/assistant'

const props = defineProps<{ show?: boolean }>()
const emit = defineEmits<{
  'update:show': [show: boolean]
}>()

const { t } = useI18n()
const visible = ref(false)
const saving = ref(false)
const proactive = reactive<AssistantProactiveSettings>({
  enabled: true,
  desktopNotifications: true,
  channels: { wechat: false, feishu: false },
})

watch(
  () => props.show,
  (value) => {
    visible.value = !!value
  },
  { immediate: true },
)

watch(visible, async (value) => {
  if (!value) {
    emit('update:show', false)
    return
  }
  try {
    const proactiveData = await apiService.fetchAssistantProactiveSettings()
    proactive.enabled = proactiveData.enabled
    proactive.desktopNotifications = proactiveData.desktopNotifications
    proactive.channels = { ...proactiveData.channels }
  } catch (err) {
    console.error('[AssistantSettingsDialog] 加载豆豆消息设置失败:', err)
    toast.error(t('assistant.channel.failed', { error: String(err) }))
  }
})

function close() {
  visible.value = false
}

async function save() {
  saving.value = true
  try {
    await apiService.updateAssistantProactiveSettings({
      enabled: proactive.enabled,
      desktopNotifications: proactive.desktopNotifications,
      channels: { ...proactive.channels },
    })
    toast.success(t('assistant.channel.success'))
    visible.value = false
  } catch (err) {
    console.error('[AssistantSettingsDialog] 保存失败:', err)
    const e = err as {
      response?: { data?: { error?: string } }
      message?: string
    }
    toast.error(
      t('assistant.channel.failed', {
        error: e?.response?.data?.error || e?.message || String(err),
      }),
    )
  } finally {
    saving.value = false
  }
}
</script>
