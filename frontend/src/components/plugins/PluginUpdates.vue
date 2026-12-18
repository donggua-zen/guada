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

    <!-- 更新进度终端（与安装弹窗同款交互） -->
    <GdDialog v-model="logVisible" size="md" :close-on-click-modal="false" destroy-on-close @closed="handleLogClosed">
      <template #header>
        <span>{{ t('plugins.updates.updateTitle') }}</span>
      </template>
      <div class="update-terminal">
        <pre class="update-log">{{ updateLog || t('plugins.localTools.installWaiting') }}</pre>
      </div>
      <template #footer>
        <GdButton v-if="updatingId" @click="cancelUpdate">{{ t('common.cancel') }}</GdButton>
        <GdButton v-else @click="logVisible = false">{{ t('common.close') }}</GdButton>
      </template>
    </GdDialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowClockwise16Regular } from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import GdCheckbox from '@/components/ui/GdCheckbox.vue'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdTag from '@/components/ui/GdTag.vue'
import PluginListRow from './PluginListRow.vue'
import { apiService } from '@/services/ApiService'
import { pollInstallJob } from '@/services/pluginInstallJob'
import { getErrorMessage } from '@/utils/errorMessage'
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

// ── 更新：job 式（后端 updatePluginJob），复用安装日志轮询 ──
const updatingId = ref<string | null>(null)
const logVisible = ref(false)
const updateLog = ref('')
let pollCancelled = false
let activeJobId: string | null = null

async function startUpdate(item: PluginUpdateItem) {
  if (updatingId.value) return
  updatingId.value = item.pluginId
  updateLog.value = ''
  pollCancelled = false
  logVisible.value = true
  try {
    const { jobId } = await apiService.updatePlugin(item.pluginId, readPluginMirrorPref())
    activeJobId = jobId
    const outcome = await pollInstallJob(jobId, {
      fetchLog: (id) => apiService.getInstallLog(id),
      onLog: (text) => {
        updateLog.value = text
      },
      isCancelled: () => pollCancelled,
    })
    activeJobId = null
    updatingId.value = null
    if (outcome.kind === 'cancelled') return
    if (outcome.kind === 'done') {
      if (outcome.success) {
        updateLog.value += `\n\n✅ ${t('plugins.updates.updateSuccessLog')}`
        emit('updated')
        void store.check()
      } else if (outcome.interrupted) {
        updateLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
        emit('updated')
      } else {
        updateLog.value += `\n\n❌ ${t('plugins.updates.updateFailedLog')}`
      }
      return
    }
    // 失联：后端可能已重启，刷新列表再确认
    emit('updated')
    updateLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
  } catch (err) {
    updateLog.value += '\n❌ ' + getErrorMessage(err)
    updatingId.value = null
  }
}

function cancelUpdate() {
  if (activeJobId) {
    apiService.cancelInstall(activeJobId).catch(() => {})
  }
  pollCancelled = true
  activeJobId = null
  updatingId.value = null
  logVisible.value = false
}

function handleLogClosed() {
  if (updatingId.value) cancelUpdate()
}
</script>

<style scoped>
.update-terminal {
  border-radius: 8px;
  background: #0b0f14;
  color: #c9d1d9;
  padding: 12px;
  min-height: 220px;
  max-height: 320px;
  overflow-y: auto;
}
.update-log {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
