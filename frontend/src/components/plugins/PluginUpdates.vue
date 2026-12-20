<template>
  <div class="plugins-view-fade">
    <!-- 顶部动作行：自动检查开关 + 上次检查 + 立即检查 -->
    <div class="plugins-filter-row">
      <GdCheckbox
        :model-value="store.autoCheck"
        :disabled="store.checking"
        :label="t('plugins.updates.autoCheck')"
        @change="onAutoCheck"
      />
      <span class="text-xs text-gray-400">{{ lastCheckedText }}</span>
      <span class="plugins-filter-row__spacer" />
      <GdButton size="small" :loading="store.checking" @click="store.check()">
        <template #icon>
          <ArrowClockwise16Regular class="size-4" />
        </template>
        {{ t('plugins.updates.checkNow') }}
      </GdButton>
    </div>

    <!-- 检查失败：保留上次结果，只在上方提示 -->
    <div v-if="store.error" class="mb-3 text-xs text-amber-600 dark:text-amber-400">
      {{ t('plugins.updates.checkFailed', { message: store.error }) }}
    </div>

    <!-- 有可更新插件 -->
    <template v-if="store.updates.length > 0">
      <!-- -mx-2 抵消 PluginListRow 的 px-2：图标左边与上方复选框/标题对齐（与 LocalTools/PluginMarket 同一约定） -->
      <div class="-mx-2 grid grid-cols-1 gap-y-3">
        <PluginListRow
          v-for="item in store.updates"
          :key="item.pluginId"
          :name="item.name"
          :description="`v${item.currentVersion} → v${item.latestVersion}`"
          :icon-src="iconSrc(item)"
        >
          <template #badges>
            <GdTag size="small" type="warning" effect="plain">{{ t('plugins.updates.updateAvailable') }}</GdTag>
          </template>
          <template #actions>
            <GdButton
              size="small"
              type="primary"
              :loading="updatingId === item.pluginId"
              :disabled="updatingId !== null && updatingId !== item.pluginId"
              @click.stop="startUpdate(item)"
            >
              {{ updatingId === item.pluginId ? t('plugins.updates.updating') : t('plugins.updates.updateBtn') }}
            </GdButton>
          </template>
        </PluginListRow>
      </div>
    </template>

    <!-- 空态：检查中 / 全部最新 -->
    <div
      v-else-if="!store.checking"
      class="rounded-[var(--gd-size-surface-radius)] bg-(--gd-color-surface-subtle) p-10 text-center"
    >
      <div class="text-sm text-(--gd-color-text-gray)">{{ t('plugins.updates.allUpToDate') }}</div>
      <div class="mt-1 text-xs text-(--gd-color-text-disabled)">{{ t('plugins.updates.allUpToDateHint') }}</div>
    </div>
    <div
      v-else
      class="rounded-[var(--gd-size-surface-radius)] bg-(--gd-color-surface-subtle) p-10 text-center text-sm text-(--gd-color-text-gray)"
    >
      {{ t('plugins.updates.checking') }}
    </div>

    <!-- 更新进度弹窗（共享进度组件，与安装弹窗同款交互） -->
    <PluginInstallDialog
      v-model="updateVisible"
      :title="t('plugins.updates.updateTitle')"
      kind="update"
      :status="updateStatus"
      :progress="updateProgress"
      :events="updateEvents"
      :elapsed-seconds="updateElapsedSeconds"
      :idle-seconds="updateIdleSeconds"
      :attempt-elapsed-seconds="updateAttemptElapsedSeconds"
      :error-message="updateErrorMessage"
      :poll-state="updatePollState"
      @retry="retryUpdate"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowClockwise16Regular } from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import GdCheckbox from '@/components/ui/GdCheckbox.vue'
import GdTag from '@/components/ui/GdTag.vue'
import PluginListRow from './PluginListRow.vue'
import PluginInstallDialog from './PluginInstallDialog.vue'
import { apiService } from '@/services/ApiService'
import { usePluginInstallJob } from '@/composables/usePluginInstallJob'
import { resolvePluginIconUrl } from '@/utils/pluginIcon'
import { readPluginMirrorPref } from '@/composables/usePluginMirrorPref'
import { usePluginUpdatesStore } from '@/stores/pluginUpdates'
import type { PluginUpdateItem } from '@/services/modules/plugin.api'

const props = defineProps<{
  /** 当前是否处于「可升级」视图（切入即自动检查一次） */
  active: boolean
}>()

const emit = defineEmits<{
  /** 更新成功后通知父级刷新已安装列表 */
  updated: []
}>()

const { t } = useI18n()
const store = usePluginUpdatesStore()

// ── 进入视图即检查（「点进去自动检查一下」；日常靠 store 的 6h 定时）──
watch(
  () => props.active,
  (active) => {
    if (active) void store.check()
  },
  { immediate: true },
)

function onAutoCheck(value: boolean) {
  store.setAutoCheck(value)
}

const lastCheckedText = computed(() => {
  if (!store.lastCheckedAt) return t('plugins.updates.neverChecked')
  const d = new Date(store.lastCheckedAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const time = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return t('plugins.updates.lastChecked', { time })
})

function iconSrc(item: PluginUpdateItem): string | null {
  return resolvePluginIconUrl(item.pluginId)
}

// ── 更新：job 式（后端 updatePluginJob），复用共享安装进度弹窗 ──
const updatingId = ref<string | null>(null)
let lastUpdateItem: PluginUpdateItem | null = null
const {
  visible: updateVisible,
  status: updateStatus,
  progress: updateProgress,
  events: updateEvents,
  elapsedSeconds: updateElapsedSeconds,
  idleSeconds: updateIdleSeconds,
  attemptElapsedSeconds: updateAttemptElapsedSeconds,
  errorMessage: updateErrorMessage,
  pollState: updatePollState,
  running: updateRunning,
  start: startUpdateJob,
} = usePluginInstallJob({
  onSuccess: () => {
    emit('updated')
    void store.check()
  },
  // 后端更新途中重启/失联：结论未知，刷新列表核对，别报 ❌
  onInterrupted: () => {
    emit('updated')
  },
  onLost: () => {
    emit('updated')
  },
})

async function startUpdate(item: PluginUpdateItem) {
  if (updatingId.value || updateRunning.value) return
  updatingId.value = item.pluginId
  lastUpdateItem = item
  try {
    await startUpdateJob(() =>
      apiService.updatePlugin(item.pluginId, readPluginMirrorPref()),
    )
  } finally {
    updatingId.value = null
  }
}

function retryUpdate() {
  if (lastUpdateItem) void startUpdate(lastUpdateItem)
}
</script>
