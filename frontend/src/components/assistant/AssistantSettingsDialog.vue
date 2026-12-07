<template>
  <GdDialog
    v-model="visible"
    :close-on-click-modal="false"
    size="xl"
    :style="{ height: '72vh', maxWidth: '92vw' }"
    destroy-on-close
    append-to-body
  >
    <template #header>
      <div class="flex items-center gap-2">
        <span class="text-base font-semibold">{{ t('assistant.settings') }}</span>
        <span class="text-xs text-gray-400">{{ t('ui.sidebar.navAssistant') }}</span>
      </div>
    </template>

    <div class="h-full min-h-0">
      <AgentSettingPanel
        ref="panelRef"
        :data="agent"
        :is-new="false"
        :simple="false"
        variant="assistant"
        class="h-full"
      />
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
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import AgentSettingPanel from '@/components/agents/AgentSettingPanel.vue'
import { apiService } from '@/services/ApiService'
import { toast } from '@/components/ui/toastService'
import { ASSISTANT_AGENT_ID } from '@/constants'
import type { Agent } from '@/types/agent'

const props = defineProps<{ show?: boolean }>()
const emit = defineEmits<{
  'update:show': [show: boolean]
  saved: [agent: Agent]
}>()

const { t } = useI18n()
const visible = ref(false)
const agent = ref<Partial<Agent>>({})
const saving = ref(false)
const panelRef = ref<InstanceType<typeof AgentSettingPanel> | null>(null)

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
  agent.value = {}
  try {
    // 助理专用接口：不返回固定提示词正文
    agent.value = await apiService.fetchAssistantAgent()
  } catch (err) {
    console.error('[AssistantSettingsDialog] 加载助理智能体失败:', err)
    toast.error(t('assistant.channel.failed', { error: String(err) }))
  }
})

function close() {
  visible.value = false
}

async function save() {
  if (!panelRef.value) return
  const valid = await panelRef.value.validate()
  if (!valid) return

  saving.value = true
  try {
    const data = panelRef.value.getFormData()
    const { avatarFile, avatarUrl: _avatarUrl, ...agentData } = data
    let updated = await apiService.updateAgent(ASSISTANT_AGENT_ID, agentData)
    if (updated && avatarFile) {
      const uploaded = await apiService.uploadAvatar(updated.id, avatarFile)
      updated.avatarUrl = uploaded.url
      panelRef.value.clearAvatarFile()
    }
    if (updated) {
      agent.value = updated
      emit('saved', updated)
    }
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
