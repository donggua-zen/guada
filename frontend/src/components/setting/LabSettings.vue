<template>
  <div class="flex-1 overflow-hidden">
    <div class="space-y-8">
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">
          {{ t('settings.system.lab.title') }}
        </h3>
        <p class="mb-3 text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.system.lab.hint') }}</p>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.system.lab.assistantTitle') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.system.lab.assistantDesc') }}</span>
            </div>
            <GdSwitch v-model="assistantEnabled" @change="onAssistantEnabledChange" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import GdSwitch from '@/components/ui/GdSwitch.vue'
import { toast } from '@/components/ui/toastService'

import { apiService } from '@/services/ApiService'
import { useLayoutStore } from '@/stores/layout'

const { t } = useI18n()
const layoutStore = useLayoutStore()

// 初值取启动期缓存（后端 lab 分组随启动批同批下发）
const assistantEnabled = ref(layoutStore.labAssistantEnabled)

onMounted(async () => {
  // 启动批成功过这里是空操作；失败过才重试一次
  await layoutStore.loadBootSettings()
  assistantEnabled.value = layoutStore.labAssistantEnabled
})

async function onAssistantEnabledChange(value: boolean | string | number | undefined): Promise<void> {
  const enabled = value === true
  const previous = layoutStore.labAssistantEnabled
  // 先让侧边栏入口立即出现/消失，再落后端
  layoutStore.setLabAssistantEnabled(enabled)
  try {
    await apiService.updateGroupSettings('lab', { assistantEnabled: enabled })
  } catch (error) {
    console.error('保存实验室开关失败:', error)
    layoutStore.setLabAssistantEnabled(previous)
    assistantEnabled.value = previous
    toast.error(t('common.saveFailed'))
  }
}
</script>
