<template>
  <div class="flex-1">
    <!-- 视图条：二级切换（本地 / 市场） + 当前视图的动作（与 Skills / MCP 同构） -->
    <div class="plugins-view-bar">
      <div class="plugins-view-bar__left">
        <PluginViewSwitch v-model="view" :items="viewItems" />
        <button v-tooltip="t('plugins.localTools.subtitle')" type="button" class="plugins-view-info" :aria-label="t('plugins.page.info')">
            <Info24Regular />
          </button>
      </div>
      <div class="plugins-view-bar__right">
        <template v-if="view === 'installed'">
          <GdButton circle :loading="loading" v-tooltip="t('common.refresh')" @click="refreshPlugins">
            <template #icon>
              <ArrowClockwise16Regular class="size-4" />
            </template>
          </GdButton>
          <GdButton type="primary" @click="startInstallDialog">{{ t('plugins.localTools.installPlugin') }}</GdButton>
        </template>
        <template v-else-if="view === 'market'">
          <GdInput
            v-model="marketKeyword"
            :placeholder="t('plugins.market.searchPlaceholder')"
            clearable
            size="default"
            class="plugins-search"
          >
            <template #prefix>
              <Search16Regular class="size-4" />
            </template>
          </GdInput>
          <GdButton circle size="small" v-tooltip="t('plugins.page.marketOpenWeb')" @click="handleOpenMarketSite">
            <template #icon>
              <ArrowUpRight16Regular />
            </template>
          </GdButton>
        </template>
      </div>
    </div>

    <!-- 本地视图：安装进度弹窗（输入 source → 假终端进度） -->
    <GdDialog v-model="installDialogVisible" size="md" :close-on-click-modal="false" destroy-on-close @closed="handleInstallClosed">
      <template #header>
        <span>{{ t('plugins.localTools.installTitle') }}</span>
      </template>
      <!-- 输入 + 安装按钮（并排） -->
      <div class="install-row">
        <GdInput
          v-model="installSource"
          :placeholder="t('plugins.localTools.installSourcePlaceholder')"
          clearable
          @keyup.enter="beginInstall"
        />
        <GdButton type="primary" :loading="installing" @click="beginInstall">{{ t('plugins.localTools.installBtn') }}</GdButton>
      </div>
      <!-- 假终端（常驻） -->
      <div ref="installLogBox" class="install-terminal">
        <pre class="install-log">{{ installLog || t('plugins.localTools.installWaiting') }}</pre>
        <span v-if="installing" class="terminal-cursor"></span>
      </div>
      <div class="text-xs text-gray-400 mt-2">{{ t('plugins.localTools.installSourceHint') }}</div>
      <div class="text-xs text-gray-400 mt-1">{{ t('plugins.localTools.providerPackHint') }}</div>
      <template #footer>
        <!-- 左下角：GitHub 源才显示镜像开关（全局记忆上次选择，缺省勾选） -->
        <div
          v-if="isGithubSource"
          class="install-mirror-toggle mr-auto flex items-center gap-2"
          :title="t('plugins.localTools.useMirrorHint')"
        >
          <GdCheckbox
            v-model="useMirror"
            :disabled="installing"
            :label="t('plugins.localTools.useMirror')"
          />
        </div>
        <GdButton v-if="installing" @click="cancelInstallDialog">{{ t('common.cancel') }}</GdButton>
        <GdButton v-else @click="installDialogVisible = false">{{ t('common.close') }}</GdButton>
      </template>
    </GdDialog>

    <!-- 本地视图：分区行列表（v-show 保留状态） -->
    <div v-show="view === 'installed'" class="plugins-view-fade">
      <template v-if="pluginGroups.length > 0">
        <PluginSection
          v-for="group in pluginGroups"
          :key="group.key"
          :title="t(`plugins.localTools.groups.${group.key}`)"
          :default-collapsed="isCollapsedByDefault(group.key)"
        >
          <!-- 折叠态：横排一行图标（点图标直接看详情） -->
          <template #collapsed>
            <button
              v-for="tool in group.items"
              :key="tool.pluginId"
              type="button"
              class="plugin-collapsed-icon"
              :class="{ 'plugin-collapsed-icon--disabled': !tool.enabled }"
              :aria-label="toolCollapsedTip(tool)"
              v-tooltip="toolCollapsedTip(tool)"
              @click="showDetail(tool)"
            >
              <CardAvatar :src="toolIconSrc(tool)" :name="toolDisplayName(tool)" size="sm" tray />
            </button>
          </template>
          <PluginListRow
            v-for="tool in group.items"
            :key="tool.pluginId"
            :name="toolDisplayName(tool)"
            :description="tool.description || t('plugins.localTools.noDescription')"
            :icon-src="toolIconSrc(tool)"
            :menu-items="getPluginMenuItems(tool)"
            @click="showDetail(tool)"
            @command="(command) => handlePluginCommand(command, tool)"
          >
            <template #badges>
              <GdTag v-if="tool.provides" size="small" type="primary" effect="plain">{{ t('plugins.localTools.sourceProvider') }}</GdTag>
              <GdTag v-if="tool.source === 'dev'" size="small" type="warning" effect="dark">{{ t('plugins.localTools.sourceDev') }}</GdTag>
              <GdTag v-else-if="tool.source === 'user'" size="small" type="success" effect="plain">{{ t('plugins.localTools.sourceUser') }}</GdTag>
            </template>
            <template #actions>
              <!-- 有配置表单的插件：行内直接给入口，与「…」并排 -->
              <GdButton
                v-if="tool.configSchema?.fields?.length"
                circle
                size="tiny"
                v-tooltip="t('plugins.localTools.config')"
                :aria-label="t('plugins.localTools.config')"
                @click.stop="openConfig(tool)"
              >
                <template #icon>
                  <Settings16Regular class="size-4" />
                </template>
              </GdButton>
              <!-- 系统插件恒启用、后端拒绝禁用，不提供启停控件 -->
              <GdSwitch
                v-if="!isPluginLocked(tool)"
                :model-value="tool.enabled"
                :loading="updatingTools.has(tool.pluginId)"
                @update:model-value="(val: string | number | boolean) => handleToggleTool(tool.pluginId, !!val)"
                @click.stop
                size="small"
              />
            </template>
          </PluginListRow>
        </PluginSection>
      </template>

      <div
        v-else-if="!loading"
        class="rounded-[var(--gd-size-surface-radius)] bg-(--gd-color-surface-subtle) p-10 text-center"
      >
        <div class="text-sm text-(--gd-color-text-gray)">{{ t('plugins.localTools.empty') }}</div>
        <div class="mt-1 text-xs text-(--gd-color-text-disabled)">{{ t('plugins.localTools.emptyHint') }}</div>
        <GdButton class="mt-4" @click="view = 'market'">{{ t('plugins.page.goMarket') }}</GdButton>
      </div>
    </div>

    <!-- 市场视图：v-show 保留实例，切回来不重新请求、搜索与筛选状态都在 -->
    <div v-show="view === 'market'" class="plugins-view-fade">
      <PluginMarket v-model:keyword="marketKeyword" :active="view === 'market'" @installed="loadGlobalTools" />
    </div>

    <!-- 可升级视图：切入自动检查；v-show 保留实例 -->
    <div v-show="view === 'updates'">
      <PluginUpdates :active="view === 'updates'" @updated="loadGlobalTools" />
    </div>

    <!-- Detail Dialog（v4.1：完整贡献概览，见 PluginDetailDialog） -->
    <PluginDetailDialog
      v-model:visible="detailVisible"
      :plugin="currentTool"
      :toggling="!!currentTool && updatingTools.has(currentTool.pluginId)"
      :can-toggle="!!currentTool && !isPluginLocked(currentTool)"
      @toggle="(val: boolean) => currentTool && handleToggleTool(currentTool.pluginId, val)"
      @open-config="currentTool && openConfig(currentTool)"
    />

    <!-- 通用插件配置弹窗（v2.1：manifest.configSchema → 表单） -->
    <PluginConfigDialog
      v-model:visible="configVisible"
      :plugin-id="configTarget?.pluginId || ''"
      :name="configTarget?.displayName || configTarget?.pluginId || ''"
      :schema="configTarget?.configSchema"
      :config="configTarget?.config"
      @saved="loadGlobalTools"
    />
  </div>
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, computed, onMounted, watch, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'

import GdButton from '@/components/ui/GdButton.vue';
import GdTag from '@/components/ui/GdTag.vue';
import GdCheckbox from '@/components/ui/GdCheckbox.vue';
import { toast } from '@/components/ui/toastService';
import GdInput from '@/components/ui/GdInput.vue';
import GdSwitch from '@/components/ui/GdSwitch.vue';
import {
  ArrowClockwise16Regular,
  ArrowUpRight16Regular,
  Info24Regular,
  Search16Regular,
  Settings16Regular
} from '@vicons/fluent'
import { apiService } from '@/services/ApiService'
import { pollInstallJob } from '@/services/pluginInstallJob'
import { getLocale } from '@/locales'
import { usePopup } from '@/composables/usePopup'
import { groupPlugins, isLabHiddenPlugin, isPluginLocked } from '@/utils/pluginGroups'
import { resolvePluginIconUrl } from '@/utils/pluginIcon'
import { openInExternalBrowser } from '@/utils/browserUtils'
import GdDialog from '@/components/ui/GdDialog.vue'
import CardAvatar from '@/components/ui/CardAvatar.vue'
import PluginDetailDialog from './PluginDetailDialog.vue'
import PluginListRow from './PluginListRow.vue'
import PluginSection from './PluginSection.vue'
import PluginViewSwitch from './PluginViewSwitch.vue'
import PluginMarket from './PluginMarket.vue'
import PluginUpdates from './PluginUpdates.vue'
import PluginConfigDialog from './PluginConfigDialog.vue'
import type { PluginRowMenuItem, PluginViewSwitchItem } from './pluginList.types'
import type { PluginQueryPlugin } from '@/services/modules/settings.api'
import { usePluginViewQuery } from '@/composables/usePluginViewQuery'
import { usePluginMirrorPref } from '@/composables/usePluginMirrorPref'
import { isGithubPluginSource } from '@/utils/pluginSource'
import { usePluginSlots } from '@/stores/pluginSlots'
import { usePluginUpdatesStore } from '@/stores/pluginUpdates'
import { useLayoutStore } from '@/stores/layout'

const { t } = useI18n()
const { confirm } = usePopup()
const pluginSlots = usePluginSlots()
const pluginUpdatesStore = usePluginUpdatesStore()
const layoutStore = useLayoutStore()

const loading = ref(false)
const error = ref<string | null>(null)
const updatingTools = ref<Set<string>>(new Set())
const installSource = ref('')
const installing = ref(false)

// ── 安装镜像开关（GitHub 源）：全局记忆上次选择，缺省勾选 ──
const { useMirror: useMirrorPref, setUseMirror } = usePluginMirrorPref()
const useMirror = computed({
  get: () => useMirrorPref.value,
  set: (value: boolean) => setUseMirror(value),
})
/** 只有 GitHub 源才显示开关（与后端一致：gitee/git/local 不套镜像） */
const isGithubSource = computed(() => isGithubPluginSource(installSource.value))

// ── 二级视图：本地 / 市场（状态落 route query，刷新与前进后退不丢）──
const view = usePluginViewQuery('installed', ['installed', 'market', 'updates'], 'local-tools')
/** 市场搜索词由页面工具栏持有，市场组件常驻不销毁，切回来仍保留 */
const marketKeyword = ref('')

const viewItems = computed<PluginViewSwitchItem[]>(() => [
  { value: 'installed', label: t('plugins.localTools.viewLocal') },
  { value: 'market', label: t('plugins.page.viewMarket') },
  {
    value: 'updates',
    label: t('plugins.localTools.viewUpdates'),
    badge: pluginUpdatesStore.count || undefined,
  },
])

function handleOpenMarketSite() {
  openInExternalBrowser('https://ai.dingd.cn/plugins')
}

const globalTools = ref<PluginQueryPlugin[]>([])
// 个人助理能力包是实验功能：实验室开关关闭时不在列表里显示
const pluginGroups = computed(() =>
  groupPlugins(globalTools.value.filter((tool) => !isLabHiddenPlugin(tool, layoutStore.labAssistantEnabled))),
)

// ── 分组默认折叠（系统 / 核心插件属于内置能力，平时不需要占一屏）──
const DEFAULT_COLLAPSED_GROUPS = new Set(['system', 'core'])
function isCollapsedByDefault(groupKey: string): boolean {
  return DEFAULT_COLLAPSED_GROUPS.has(groupKey)
}
function toolDisplayName(tool: PluginQueryPlugin): string {
  return tool.displayName || tool.name || tool.pluginId
}
function toolIconSrc(tool: PluginQueryPlugin): string | null {
  return tool.icon ? resolvePluginIconUrl(tool.pluginId, tool.iconRev) : null
}
/** 折叠态图标的气泡文案：停用的插件带上「已禁用」提示 */
function toolCollapsedTip(tool: PluginQueryPlugin): string {
  const name = toolDisplayName(tool)
  return tool.enabled ? name : `${name} · ${t('plugins.localTools.collapsedDisabledTip')}`
}

// Detail dialog
const detailVisible = ref(false)
const currentTool = ref<PluginQueryPlugin | null>(null)
const configVisible = ref(false)
const configTarget = ref<PluginQueryPlugin | null>(null)

function openConfig(tool: PluginQueryPlugin) {
  configTarget.value = tool
  detailVisible.value = false
  configVisible.value = true
}

function showDetail(tool: PluginQueryPlugin) {
  currentTool.value = tool
  detailVisible.value = true
}

function getPluginMenuItems(tool: PluginQueryPlugin): PluginRowMenuItem[] {
  // 系统插件不可卸载：dev 模式下 source 会是 'dev'（从仓库 plugins/ 目录加载），
  // 但后端 uninstall 只拦 builtin，不拦 dev —— 这里必须先挡住，避免删掉仓库目录。
  if (isPluginLocked(tool)) return []
  if (tool.source !== 'dev' && tool.source !== 'user') return []
  return [{ command: 'uninstall', label: t('plugins.localTools.uninstall'), danger: true }]
}

function handlePluginCommand(command: string, tool: PluginQueryPlugin) {
  if (command === 'uninstall') void handleUninstall(tool.pluginId)
}

// ── 安装假终端（轮询日志）──
const installDialogVisible = ref(false)
const installLog = ref('')
const installLogBox = ref<HTMLElement | null>(null)
let installPollCancelled = false
let activeInstallJobId: string | null = null

function startInstallDialog() {
  // 打开弹窗，进入输入阶段（不立即安装）
  installSource.value = ''
  installLog.value = ''
  installDialogVisible.value = true
}

function beginInstall() {
  const src = installSource.value.trim()
  if (!src || installing.value) return
  void startInstall()
}

async function startInstall() {
  installing.value = true
  installLog.value = ''
  installPollCancelled = false
  try {
    const { jobId } = await apiService.installPlugin(installSource.value.trim(), useMirror.value)
    activeInstallJobId = jobId
    // 轮询断了不代表任务死了：连接失联时去本地列表核对，别把装好的报成失败
    const outcome = await pollInstallJob(jobId, {
      fetchLog: (id) => apiService.getInstallLog(id),
      onLog: (text) => {
        installLog.value = text
      },
      isCancelled: () => installPollCancelled,
    })
    activeInstallJobId = null
    installing.value = false
    if (outcome.kind === 'cancelled') return
    if (outcome.kind === 'done') {
      if (outcome.success) {
        installLog.value += `\n\n✅ ${t('plugins.localTools.installSuccessLog')}`
        installSource.value = ''
        await loadGlobalTools()
      } else if (outcome.interrupted) {
        // 后端安装途中重启：结论未知，去列表核对，别报 ❌
        await loadGlobalTools()
        installLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
      } else {
        installLog.value += `\n\n❌ ${t('plugins.localTools.installFailedLog')}`
      }
      return
    }
    await loadGlobalTools()
    installLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
  } catch (err) {
    installLog.value += '\n❌ ' + (getErrorMessage(err))
    installing.value = false
  }
}

function cancelInstallDialog() {
  if (activeInstallJobId) {
    apiService.cancelInstall(activeInstallJobId).catch(() => {})
  }
  installPollCancelled = true
  activeInstallJobId = null
  installing.value = false
  // 取消 = 终止本次安装并关闭弹窗（只停轮询不关窗，按钮看起来没反应）
  installDialogVisible.value = false
}

function handleInstallClosed() {
  cancelInstallDialog()
}

// 自动滚动假终端到底部
watch(installLog, () => {
  nextTick(() => {
    if (installLogBox.value) {
      installLogBox.value.scrollTop = installLogBox.value.scrollHeight
    }
  })
})

async function loadGlobalTools() {
  loading.value = true
  error.value = null

  try {
    // 插件管理页需要看到系统插件（只读展示，无启停控件）
    const response = await apiService.queryPlugins(undefined, getLocale(), { includeSystem: true })
    globalTools.value = response.plugins
  } catch (err) {
    console.error('加载全局工具失败:', err)
    const errorMsg = getErrorMessage(err) || t('plugins.localTools.loadFailed')
    error.value = errorMsg
    toast.error(errorMsg)
  } finally {
    loading.value = false
  }
}

/**
 * 刷新：先让后端重扫插件目录，再拉列表。
 *
 * 后端只在启动时扫描一次 plugins/ 目录，若这里只 queryPlugins（读内存注册表），
 * 手工拷进目录的插件永远不出现。重扫是幂等的：只有新增/变更/删除才会动运行态。
 */
async function refreshPlugins() {
  loading.value = true
  error.value = null

  try {
    const rescan = await apiService.rescanPlugins()
    /*
     * 即使后端指纹判定 unchanged（只改了 frontend/dist，manifest/入口未变），
     * 前端产物 rev 也可能变化。强制重拉 slot 清单，让 prepareExternal 检测 rev
     * 并卸载旧模块；否则插件 UI 会一直用 loader 里缓存的旧代码。
     */
    try {
      await pluginSlots.refresh()
    } catch (e) {
      console.warn('刷新插件 slots 失败:', e)
    }
    const changed =
      rescan.added.length + rescan.reloaded.length + rescan.removed.length > 0
    if (rescan.errors.length) {
      // 单个插件加载失败不阻塞整个列表：仍然展示已加载的插件，但要让用户知道
      toast.error(
        `${t('plugins.localTools.rescanPartial')}: ${rescan.errors[0].message}`,
      )
    } else if (changed) {
      toast.success(
        t('plugins.localTools.rescanChanged', {
          added: rescan.added.length,
          reloaded: rescan.reloaded.length,
          removed: rescan.removed.length,
        }),
      )
    }
  } catch (err) {
    // 重扫失败（如后端旧版本无该接口）时退化为纯刷新，不把列表卡住
    console.warn('插件目录重扫失败，退化为仅刷新列表:', err)
  }

  await loadGlobalTools()
}

async function updateGlobalToolStatus(pluginId: string, enabled: boolean) {
  try {
    const response = await apiService.updateGlobalToolStatus(pluginId, enabled)
    if (response.success) {
      const tool = globalTools.value.find(t => t.pluginId === pluginId)
      if (tool) {
        tool.enabled = enabled
      }
    }
  } catch (err) {
    console.error('更新全局工具状态失败:', err)
    toast.error(getErrorMessage(err) || t('plugins.localTools.updateFailed'))
    throw err
  }
}

async function handleToggleTool(pluginId: string, enabled: boolean) {
  const tool = globalTools.value.find(t => t.pluginId === pluginId)
  if (!tool) return

  const previousState = tool.enabled
  tool.enabled = enabled // 乐观更新
  updatingTools.value.add(pluginId)

  try {
    await updateGlobalToolStatus(pluginId, enabled)
  } catch {
    tool.enabled = previousState
  } finally {
    updatingTools.value.delete(pluginId)
  }
}

async function handleUninstall(pluginId: string) {
  const ok = await confirm(t('plugins.localTools.uninstallTitle'), t('plugins.localTools.uninstallConfirm'), {
    confirmText: t('plugins.localTools.uninstallBtn'),
    cancelText: t('common.cancel'),
    type: 'warning',
  })
  if (!ok) return

  try {
    const response = await apiService._request(`/plugins/${pluginId}`, { method: 'DELETE' })
    if (response.success) {
      toast.success(t('plugins.localTools.uninstallSuccess'))
      await loadGlobalTools()
    }
  } catch (err) {
    toast.error(getErrorMessage(err) || t('plugins.localTools.uninstallFailed'))
  }
}

onMounted(() => {
  loadGlobalTools()
})
</script>

<style scoped>
.install-row { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; }
.install-terminal {
  background-color: #0d1117;
  color: #c9d1d9;
  border-radius: 8px;
  padding: 12px;
  min-height: 220px;
  max-height: 320px;
  overflow-y: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
}
.install-log {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
}
.terminal-cursor {
  display: inline-block;
  width: 7px;
  height: 14px;
  background: #58a6ff;
  animation: blink 1s step-end infinite;
  vertical-align: text-bottom;
}
@keyframes blink {
  50% { opacity: 0; }
}
/* 折叠态图标行：只露图标，hover 给一点底托反馈，点击进详情 */
.plugin-collapsed-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
  transition: background-color 0.15s ease;
}
.plugin-collapsed-icon:hover {
  background-color: var(--gd-color-surface-subtle-hover);
}
/* 已停用的插件：折叠态图标置灰（与列表行的禁用观感一致，一眼看出没启用） */
.plugin-collapsed-icon--disabled {
  filter: grayscale(1);
  opacity: 0.45;
}
.plugin-collapsed-icon--disabled:hover {
  opacity: 0.7;
}
.plugin-collapsed-icon:focus-visible {
  outline: 2px solid var(--gd-color-primary);
  outline-offset: 2px;
}
</style>
