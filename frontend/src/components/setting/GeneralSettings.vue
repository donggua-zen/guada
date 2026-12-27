<template>
  <div class="flex-1 overflow-hidden">
    <div class="space-y-8">
      <!-- 语言设置 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('common.language') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.language') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.languageDesc') }}</span>
            </div>
            <div class="shrink-0 w-52">
              <GdSelect v-model="selectedLanguage" @change="handleLanguageChange" size="default">
                <GdOption label="简体中文" value="zh-CN" />
                <GdOption label="English" value="en-US" />
              </GdSelect>
            </div>
          </div>
        </div>
      </div>

      <NotificationSoundSettings />

      <!-- 工作目录分组 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.general.workspace') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <!-- 工作目录基路径 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.workspaceBaseDir') }}</span>
              <span
                class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.workspaceBaseDirDesc') }}</span>
            </div>
            <div class="flex gap-2 shrink-0 max-w-md w-full">
              <GdInput v-model="settingsForm.workspaceBaseDir" :placeholder="t('settings.general.workspaceBaseDirPlaceholder')" clearable />
              <GdButton @click="selectFolder()" type="primary" plain>
                {{ t('settings.general.selectFolder') }}
              </GdButton>
            </div>
          </div>
          <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-t border-gray-100 dark:border-[#2e3035]">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.chatUploadSubdir') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.chatUploadSubdirDesc') }}</span>
            </div>
            <div class="shrink-0 max-w-md w-full">
              <GdInput v-model="settingsForm.chatUploadSubdir"
                :placeholder="t('settings.general.chatUploadSubdirPlaceholder')" clearable />
            </div>
          </div>
        </div>
      </div>

      <!-- 知识库分组 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.general.knowledgeBase') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <!-- 知识库存储根 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.kbStorageRoot') }}</span>
              <span
                class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.kbStorageRootDesc') }}</span>
            </div>
            <div class="flex gap-2 shrink-0 max-w-md w-full">
              <GdInput v-model="settingsForm.kbStorageRoot" :placeholder="t('settings.general.kbStorageRootPlaceholder')" clearable />
              <GdButton @click="selectFolder('kbStorageRoot')" type="primary" plain>
                {{ t('settings.general.selectFolder') }}
              </GdButton>
            </div>
          </div>
          <div class="px-4 pb-3.5">
            <span class="text-xs text-amber-600 dark:text-amber-500">{{ t('settings.general.kbStorageRootRestartHint') }}</span>
          </div>
        </div>
      </div>

      <!-- Agent 设置分组 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.general.agent') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <!-- 请求超时 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035] last:border-b-0">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.llmRequestTimeout') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.llmRequestTimeoutDesc') }}</span>
            </div>
            <div class="shrink-0">
              <GdInputNumber v-model="settingsForm.llmRequestTimeoutMs" :min="10" :max="3600" :step="10" size="default">
                <template #suffix>{{ t('settings.general.secondsUnit') }}</template>
              </GdInputNumber>
            </div>
          </div>
          <!-- 空闲超时 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.llmIdleTimeout') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.llmIdleTimeoutDesc') }}</span>
            </div>
            <div class="shrink-0">
              <GdInputNumber v-model="settingsForm.llmIdleTimeoutMs" :min="5" :max="600" :step="5" size="default">
                <template #suffix>{{ t('settings.general.secondsUnit') }}</template>
              </GdInputNumber>
            </div>
          </div>
          <!-- 不完整输出处理：上游流中断/参数未收齐时，自动丢弃重试还是直接终止 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-t border-gray-100 dark:border-[#2e3035]">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.llmIncompleteOutputAction') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.llmIncompleteOutputActionDesc') }}</span>
            </div>
            <div class="shrink-0 w-52">
              <GdSelect v-model="settingsForm.llmIncompleteOutputAction" size="default">
                <GdOption :label="t('settings.general.llmIncompleteOutputActionRetry')" value="retry" />
                <GdOption :label="t('settings.general.llmIncompleteOutputActionError')" value="error" />
              </GdSelect>
            </div>
          </div>
        </div>
      </div>

      <!-- Shell 后端分组：run_command 与交互终端共用（Windows only；后端非 win32 时 capabilities 无此设置） -->
      <div v-if="isWindowsBackend">
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.general.shellBackendGroup') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.shellBackend') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.shellBackendDesc') }}</span>
            </div>
            <div class="shrink-0 w-52">
              <GdSelect v-model="settingsForm.shellBackend" size="default">
                <GdOption :label="t('settings.general.shellBackendAuto')" value="auto" />
                <GdOption :label="shellOptionLabel('gitbash', t('settings.general.shellBackendGitbash'))" value="gitbash" :disabled="!capabilities.isShellAvailable('gitbash')" />
                <GdOption :label="shellOptionLabel('powershell', t('settings.general.shellBackendPowershell'))" value="powershell" :disabled="!capabilities.isShellAvailable('powershell')" />
                <GdOption :label="shellOptionLabel('cmd', t('settings.general.shellBackendCmd'))" value="cmd" />
              </GdSelect>
            </div>
          </div>
          <div class="px-4 pb-3.5">
            <span class="text-xs text-amber-600 dark:text-amber-500">{{ t('settings.general.shellBackendRestartHint') }}</span>
          </div>
        </div>
      </div>

      <!-- 桌面行为分组：防休眠由 Electron 主进程持 powerSaveBlocker 实现，Web 端只存不生效 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.general.desktop') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.general.keepAwake') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.general.keepAwakeDesc') }}</span>
            </div>
            <div class="shrink-0">
              <GdSegmented v-model="settingsForm.keepAwakeMode" :options="keepAwakeOptions" @change="handleKeepAwakeChange" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- Web 模式：服务端目录浏览器（Electron 走原生对话框，不渲染） -->
  <DirectoryBrowserDialog v-if="!isElectronEnv" v-model="browserVisible"
    :initial-path="browserTarget === 'kbStorageRoot' ? (settingsForm.kbStorageRoot || '') : (settingsForm.workspaceBaseDir || '')"
    @select="handleBrowserSelect" />
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, reactive, computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import GdButton from '@/components/ui/GdButton.vue';
import GdSegmented from '@/components/ui/GdSegmented.vue';
import { toast, notify } from '@/components/ui/toastService';
import GdInputNumber from '@/components/ui/GdInputNumber.vue';
import GdSelect from '@/components/ui/GdSelect.vue';
import GdOption from '@/components/ui/GdSelectOption';
import GdInput from '@/components/ui/GdInput.vue';

import { useDebounceFn } from '@vueuse/core'
import type { SystemGroupSettings } from '@/types/service'
import { apiService } from '@/services/ApiService'
import { useLanguage } from '@/composables/useLanguage'
import { useCapabilitiesStore } from '@/stores/capabilities'
import DirectoryBrowserDialog from '@/components/DirectoryBrowserDialog.vue'
import NotificationSoundSettings from './NotificationSoundSettings.vue'

const { t } = useI18n()
const { locale: currentLocale, setLanguage } = useLanguage()
const selectedLanguage = ref(currentLocale.value)

// Shell 后端选项的可用性来自 /capabilities（未安装的置灰）
const capabilities = useCapabilitiesStore()
const isWindowsBackend = computed(() => capabilities.platform === 'win32')

/** 未安装的 shell 在标签后缀提示（已装/探测未知则原样显示） */
function shellOptionLabel(kind: 'gitbash' | 'powershell' | 'cmd', base: string): string {
  return capabilities.isShellAvailable(kind) ? base : `${base} (${t('settings.general.shellBackendNotInstalled')})`
}

function handleLanguageChange(val: string | number | (string | number)[]) {
  setLanguage(String(val) as 'zh-CN' | 'en-US')
}

// 表单数据
const settingsForm = reactive({
  workspaceBaseDir: '',
  // 会话工作目录下的聊天附件子目录名（空 = 用默认 uploads）
  chatUploadSubdir: '',
  kbStorageRoot: '',
  llmRequestTimeoutMs: 600,   // 秒（后端存储为毫秒）
  llmIdleTimeoutMs: 120,     // 秒
  // 不完整输出：retry 自动丢弃重试（默认）/ error 直接终止报错
  llmIncompleteOutputAction: 'retry' as 'retry' | 'error',
  keepAwakeMode: 'busy' as 'off' | 'busy' | 'always',
  // Shell 后端：auto = 自动检测（Git Bash → PowerShell → cmd）
  shellBackend: 'auto' as 'auto' | 'gitbash' | 'powershell' | 'cmd',
})

// 原始设置备份，用于对比是否有改动
const originalSettings = ref<Record<string, unknown> | null>(null)

// 计算是否有改动
const hasChanges = computed(() => {
  if (!originalSettings.value) return false
  return JSON.stringify(settingsForm) !== JSON.stringify(originalSettings.value)
})

// 自动保存（防抖 300ms）
const debouncedSave = useDebounceFn(async () => {
  if (!hasChanges.value) return
  await handleSave()
}, 300)

// 监听设置变化自动保存
watch(() => ({ workspaceBaseDir: settingsForm.workspaceBaseDir, chatUploadSubdir: settingsForm.chatUploadSubdir, kbStorageRoot: settingsForm.kbStorageRoot, llmRequestTimeoutMs: settingsForm.llmRequestTimeoutMs, llmIdleTimeoutMs: settingsForm.llmIdleTimeoutMs, llmIncompleteOutputAction: settingsForm.llmIncompleteOutputAction, keepAwakeMode: settingsForm.keepAwakeMode, shellBackend: settingsForm.shellBackend }), () => {
  debouncedSave()
}, { deep: true })

/**
 * 防休眠模式：除了防抖落盘，还要立刻推给 Electron 主进程。
 * 主进程不订阅后端设置变更，慢一拍会让「刚开就休眠」的窗口继续存在。
 */
const keepAwakeOptions = [
  { label: t('settings.general.keepAwakeOff'), value: 'off' },
  { label: t('settings.general.keepAwakeBusy'), value: 'busy' },
  { label: t('settings.general.keepAwakeAlways'), value: 'always' },
];

function handleKeepAwakeChange(val: string | number | (string | number)[]) {
  handleKeepAwakeChangeValue(Array.isArray(val) ? val[0] : val);
}

function handleKeepAwakeChangeValue(val: string | number | boolean | undefined) {
  if (val === 'off' || val === 'busy' || val === 'always') {
    window.electronAPI?.updateKeepAwakeMode(val)
  }
}

// 加载 system 分组设置
const loadSettings = async () => {
  try {
    const response = await apiService.fetchGroupSettings<SystemGroupSettings>('system')

    // 填充表单
    settingsForm.workspaceBaseDir = response.workspaceBaseDir || ''
    settingsForm.chatUploadSubdir = response.chatUploadSubdir || ''
    settingsForm.kbStorageRoot = response.kbStorageRoot || ''
    settingsForm.llmRequestTimeoutMs = Math.round(Number(response.llmRequestTimeoutMs) / 1000) || 600
    settingsForm.llmIdleTimeoutMs = Math.round(Number(response.llmIdleTimeoutMs) / 1000) || 120
    settingsForm.llmIncompleteOutputAction = response.llmIncompleteOutputAction === 'error' ? 'error' : 'retry'
    settingsForm.keepAwakeMode = response.keepAwakeMode || 'busy'
    // Shell 后端：历史值/非法值收敛为 auto（后端校验也会拒非法值）
    const shellBackend = response.shellBackend
    settingsForm.shellBackend = shellBackend === 'gitbash' || shellBackend === 'powershell' || shellBackend === 'cmd' ? shellBackend : 'auto'
    // 读到的值顺手推一次主进程：主进程启动时直接读文件，这里是二者的兜底对账点
    handleKeepAwakeChange(settingsForm.keepAwakeMode)
    // 备份原始数据
    originalSettings.value = JSON.parse(JSON.stringify(settingsForm))
  } catch (error) {
    console.error('获取通用设置失败:', error)
    notify.error(t('settings.general.loadFailed'), getErrorMessage(error) || t('common.error.unknown'))
  }
}

// 选择文件夹（target 决定写入哪个设置项）
// Electron 走原生对话框；Web 打开服务端目录浏览器（后端 fs/browse 列目录）
const isElectronEnv = typeof window !== 'undefined' && !!window.electronAPI

const browserVisible = ref(false)
const browserTarget = ref<'workspaceBaseDir' | 'kbStorageRoot'>('workspaceBaseDir')

const selectFolder = async (target: 'workspaceBaseDir' | 'kbStorageRoot' = 'workspaceBaseDir') => {
  if (isElectronEnv && window.electronAPI?.selectFolder) {
    try {
      const selectedPath = await window.electronAPI.selectFolder()
      if (selectedPath) {
        settingsForm[target] = selectedPath
        toast.success(t('settings.general.folderSelected'))
      }
    } catch (error) {
      toast.error(t('settings.general.selectFolderFailed'))
    }
    return
  }
  browserTarget.value = target
  browserVisible.value = true
}

function handleBrowserSelect(path: string) {
  settingsForm[browserTarget.value] = path
  toast.success(t('settings.general.folderSelected'))
}

// 保存设置
const handleSave = async () => {
  try {
    // 验证工作目录基路径
    const path = settingsForm.workspaceBaseDir.trim()
    if (path) {
      const isAbsolute = /^[a-zA-Z]:\\/.test(path) || path.startsWith('/')
      if (!isAbsolute) {
        toast.error(t('settings.general.pathMustBeAbsolute'))
        return
      }
    }

    // 验证知识库存储根（后端也会校验，这里先给即时反馈）
    const kbRoot = settingsForm.kbStorageRoot.trim()
    if (kbRoot) {
      const isAbsolute = /^[a-zA-Z]:\\/.test(kbRoot) || kbRoot.startsWith('/')
      // UNC 网络路径必须挡掉：SQLite WAL 在网络共享上锁不可靠
      const isUnc = /^[\\/]{2}[^\\/]/.test(kbRoot)
      if (!isAbsolute || isUnc) {
        toast.error(t('settings.general.kbStorageRootMustBeAbsolute'))
        return
      }
    }

    // 验证附件子目录名：只能是单层目录名（后端也会拒，这里先给即时反馈）
    const subdir = settingsForm.chatUploadSubdir.trim()
    if (subdir && (/[\\/:]/.test(subdir) || subdir === '.' || subdir === '..')) {
      toast.error(t('settings.general.chatUploadSubdirInvalid'))
      return
    }

    // 构造保存数据
    const dataToSave = {
      workspaceBaseDir: path || null,
      chatUploadSubdir: subdir || null,
      kbStorageRoot: kbRoot || null,
      llmRequestTimeoutMs: settingsForm.llmRequestTimeoutMs * 1000,
      llmIdleTimeoutMs: settingsForm.llmIdleTimeoutMs * 1000,
      llmIncompleteOutputAction: settingsForm.llmIncompleteOutputAction,
      keepAwakeMode: settingsForm.keepAwakeMode,
      shellBackend: settingsForm.shellBackend,
    }

    // 使用分组设置接口更新 system 分组
    await apiService.updateGroupSettings('system', dataToSave)

    // 保存成功后更新原始数据备份
    originalSettings.value = JSON.parse(JSON.stringify(settingsForm))

    notify.success(t('common.saveSuccess'), t('settings.general.updated'))
  } catch (error) {
    console.error('保存设置失败:', error)
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  }
}

// 生命周期
onMounted(() => {
  // 平台与 shell 可用性（未装的选项置灰）来自 /capabilities
  capabilities.ensureLoaded()
  loadSettings()
})
</script>
