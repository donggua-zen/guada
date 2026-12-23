<template>
  <div class="flex-1 overflow-hidden">
    <div class="space-y-8">
      <!-- 主题模式分组（含主题预设） -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">主题模式</h3>
        <div
          class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden"
        >
          <!-- 显示模式 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">显示模式</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                选择浅色、深色或跟随系统主题
              </span>
            </div>
            <div class="flex items-center gap-1 p-1 rounded-lg bg-gray-100 dark:bg-[#1a1b1e] shrink-0">
              <button
                v-for="option in themeOptions"
                :key="option.value"
                @click="setTheme(option.value)"
                class="px-3 py-1.5 rounded-md text-sm font-medium transition-all duration-200 flex items-center gap-1.5"
                :class="themeMode === option.value
                  ? 'bg-white dark:bg-[#3a3b3f] text-gray-900 dark:text-[#e8e9ed] shadow-sm'
                  : 'text-gray-500 dark:text-[#8b8d95] hover:text-gray-700 dark:hover:text-[#c0c1c5]'"
              >
                <component :is="option.icon" class="w-4 h-4" />
                {{ option.label }}
              </button>
            </div>
          </div>

          <!-- 配色主题（当前模式） -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">配色主题</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
               <template v-if="!isMobileDevice">浅色/深色可分别设置, 当前：<span class="font-bold">{{ isDark ? '深色' : '浅色' }}</span></template>
               <template v-else>移动端不加载配色主题，仅响应浅色/深色；选择会被记住，回到桌面端生效</template>
              </span>
            </div>
            <div class="shrink-0 w-52" :class="{ 'opacity-50 pointer-events-none': isMobileDevice }">
              <GdSelect
                v-model="selectedThemePreset"
                @change="handleThemePresetChange"
                placeholder="选择主题"
                size="default"
              >
                <GdOption
                  v-for="theme in themePresetList"
                  :key="theme.id"
                  :label="themeName(theme)"
                  :value="theme.id"
                  :disabled="themeUnavailable(theme)"
                >
                  <div class="flex items-center gap-2">
                    <span
                      class="inline-block w-3 h-3 rounded-full shrink-0"
                      :style="{ backgroundColor: theme.primaryColor }"
                    />
                    <span
                      class="inline-block w-3 h-3 rounded-full shrink-0"
                      :style="{ backgroundColor: theme.secondaryColor }"
                    />
                    <span>{{ themeName(theme) }}</span>
                    <GdTag
                      v-if="theme.runtimeScript || theme.assetBase"
                      size="small"
                      type="primary"
                      effect="plain"
                    >
                      {{ t('settings.appearance.richTheme') }}
                    </GdTag>
                  </div>
                </GdOption>
                <template #prefix>
                  <span
                    v-if="currentThemeInfo"
                    class="inline-block w-3 h-3 rounded-full shrink-0"
                    :style="{ backgroundColor: currentThemeInfo.primaryColor }"
                  />
                </template>
              </GdSelect>
            </div>
          </div>

          <!-- 富主题（原「皮肤」）：显示配置入口 + 接管背景提示 -->
          <div
            v-if="currentRichTheme"
            class="px-4 py-3.5 flex items-center justify-between gap-4 border-t border-gray-100 dark:border-[#2e3035]"
          >
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.appearance.themeConfigTitle') }}
              </span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                <template v-if="currentRichTheme.ownsBackground">
                  {{ t('settings.appearance.themeConfigOwnsBackground') }}
                </template>
                <template v-else>
                  {{ t('settings.appearance.themeConfigHint') }}
                </template>
              </span>
            </div>
            <GdButton
              v-if="currentRichTheme.settings?.length"
              @click="openThemeConfig"
            >
              {{ t('settings.appearance.themeConfigOpen') }}
            </GdButton>
          </div>
        </div>
      </div>

      <!-- 壁纸设置分组 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">背景壁纸</h3>
        <div
          class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden"
        >
          <!-- 壁纸预览与上传 -->
          <div class="px-4 py-3.5 flex flex-col gap-4">
            <div class="flex items-center justify-between gap-4">
              <div class="flex flex-col gap-1 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">自定义壁纸</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                  上传一张图片作为应用背景，支持 JPG、PNG、WebP 格式
                </span>
              </div>
            </div>

            <!-- 壁纸预览区域 -->
            <div
              v-if="previewUrl"
              class="relative w-full h-40 rounded-lg overflow-hidden border border-gray-200 dark:border-[#2e3035]"
            >
              <img :src="previewUrl" class="w-full h-full object-cover" />
              <div
                class="absolute inset-0 bg-black/30 opacity-0 hover:opacity-100 transition-opacity flex items-center justify-center gap-2"
              >
                <GdButton type="danger" size="small" @click="handleRemoveWallpaper">
                  
                    <Delete16Regular class="mr-1 size-4"  />
                  
                  删除
                </GdButton>
              </div>
            </div>

            <!-- 上传区域：单层虚线框（此前内外两层同款 div 套在一起，会画出两圈虚线） -->
            <div
              v-else
              class="wallpaper-uploader w-full h-40 rounded-lg border-2 border-dashed border-gray-300 dark:border-[#2e3035] flex flex-col items-center justify-center cursor-pointer hover:border-(--gd-color-primary) transition-colors"
              @click="triggerWallpaperSelect"
              @dragover.prevent
              @drop.prevent="handleWallpaperDrop"
            >
              <input ref="wallpaperInputRef" type="file" accept="image/jpeg,image/png,image/webp" class="sr-only" @change="handleWallpaperNativeChange" />
              <Add24Regular class="mb-2 size-6 text-gray-400" />
              <span class="text-sm text-gray-500 dark:text-[#8b8d95]">
                点击或拖拽上传壁纸
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- 透明度设置分组（仅在有壁纸时显示） -->
      <div v-if="previewUrl">
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">透明度调节</h3>
        <div
          class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden"
        >
          <!-- 侧边栏透明度 -->
          <div
            class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]"
          >
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">侧边栏透明度</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                调节侧边栏背景的不透明度；壁纸启用时会按明暗自动调整侧栏文字与底色
              </span>
            </div>
            <div class="flex items-center gap-3 shrink-0 w-48">
              <GdSlider
                v-model="settingsForm.sidebarOpacity"
                :min="0"
                :max="100"
                :step="1"
                class="flex-1"
                @change="handleOpacityChange"
              />
              <span class="text-sm text-gray-600 dark:text-[#8b8d95] w-10 text-right">
                {{ settingsForm.sidebarOpacity }}%
              </span>
            </div>
          </div>

          <!-- 内容区透明度 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">内容区透明度</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                调节主内容区域背景的不透明度
              </span>
            </div>
            <div class="flex items-center gap-3 shrink-0 w-48">
              <GdSlider
                v-model="settingsForm.contentOpacity"
                :min="0"
                :max="100"
                :step="1"
                class="flex-1"
                @change="handleOpacityChange"
              />
              <span class="text-sm text-gray-600 dark:text-[#8b8d95] w-10 text-right">
                {{ settingsForm.contentOpacity }}%
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- 重置按钮 -->
      <div class="flex justify-end">
        <GdButton @click="handleReset">恢复默认设置</GdButton>
      </div>
    </div>
  </div>

  <!-- 富主题配置弹窗（复用通用插件配置组件） -->
  <PluginConfigDialog
    v-if="currentRichTheme?.pluginId"
    v-model:visible="themeConfigVisible"
    :plugin-id="currentRichTheme.pluginId"
    :name="themeName(currentRichTheme)"
    :schema="currentRichTheme.settings ? { fields: currentRichTheme.settings } : undefined"
    :config="themeConfigValues"
    @saved="handleThemeConfigSaved"
  />
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, reactive, onMounted, watch, markRaw, computed } from 'vue'
import GdButton from '@/components/ui/GdButton.vue';
import { toast } from '@/components/ui/toastService';
import GdSlider from '@/components/ui/GdSlider.vue';
import GdSelect from '@/components/ui/GdSelect.vue';
import GdOption from '@/components/ui/GdSelectOption';

import { Add24Regular, Delete16Regular, WeatherSunny20Regular, WeatherMoon20Filled, Desktop16Regular } from '@vicons/fluent'
import { useDebounceFn } from '@vueuse/core'
import { apiService } from '@/services/ApiService'
import { useLayoutStore } from '@/stores/layout'
import { useTheme, type ThemeMode } from '@/composables/useTheme'
import { isMobileDevice } from '@/composables/useDevice'
import { themePresets, type ThemePresetInfo } from '@/themes'
import { notifyThemeSetting } from '@/services/theme-runtime'
import PluginConfigDialog from '@/components/plugins/PluginConfigDialog.vue'
import type { AppearanceGroupSettings } from '@/types/service'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

// 主题名称：内置主题用 i18n key，外部插件用 name 字段
function themeName(theme: ThemePresetInfo): string {
  return theme.nameKey ? t(theme.nameKey) : theme.name
}

// 仅暗色/仅亮色主题在当前模式下不可选（置灰）
function themeUnavailable(theme: ThemePresetInfo): boolean {
  if (!theme.mode || theme.mode === 'all') return false
  return (theme.mode === 'dark' && !isDark.value) || (theme.mode === 'light' && isDark.value)
}

const layoutStore = useLayoutStore()
const { themeMode, setTheme, isDark, activeThemePreset, setActiveThemePreset,
        setLightThemePreset, setDarkThemePreset } = useTheme()

// 主题预设
const themePresetList = themePresets
// 下拉绑定当前生效的预设（浅色/暗色自动切换）
const selectedThemePreset = ref<string>(activeThemePreset.value)
const currentThemeInfo = computed<ThemePresetInfo | undefined>(() =>
  themePresets.find(t => t.id === selectedThemePreset.value)
)

/** 当前选中的是否为富主题（原「皮肤」：带 runtimeScript/assetBase） */
const currentRichTheme = computed<ThemePresetInfo | undefined>(() => {
  const theme = currentThemeInfo.value
  if (!theme) return undefined
  return theme.runtimeScript || theme.assetBase ? theme : undefined
})

/** 富主题配置弹窗 */
const themeConfigVisible = ref(false)
const themeConfigValues = ref<Record<string, unknown>>({})

function openThemeConfig() {
  const theme = currentRichTheme.value
  if (!theme?.pluginId) return
  themeConfigValues.value = {}
  void apiService
    .getPluginData(theme.pluginId)
    .then((data) => {
      themeConfigValues.value = (data as Record<string, unknown>) || {}
      themeConfigVisible.value = true
    })
    .catch(() => {
      themeConfigVisible.value = true
    })
}

/** 保存后即时通知主题运行时（不重新加载 CSS/脚本） */
function handleThemeConfigSaved() {
  const theme = currentRichTheme.value
  if (!theme) return
  void apiService
    .getPluginData(theme.pluginId!)
    .then((data) => {
      const values = (data as Record<string, unknown>) || {}
      for (const [key, value] of Object.entries(values)) {
        notifyThemeSetting(key, value)
      }
    })
    .catch(() => {})
}

// 显示模式切换时，下拉同步到对应模式的预设
watch(activeThemePreset, (val) => {
  selectedThemePreset.value = val
})

const handleThemePresetChange = (val: string | number | (string | number)[]) => {
  const preset = String(val)
  setActiveThemePreset(preset)
  handleSave()
}

const themeOptions = computed(() => [
  { label: t('settings.appearance.light'), value: 'light' as ThemeMode, icon: markRaw(WeatherSunny20Regular) },
  { label: t('settings.appearance.dark'), value: 'dark' as ThemeMode, icon: markRaw(WeatherMoon20Filled) },
  { label: t('settings.appearance.system'), value: 'system' as ThemeMode, icon: markRaw(Desktop16Regular) },
])

// 表单数据
const settingsForm = reactive({
  sidebarOpacity: 100,
  contentOpacity: 100,
})

const previewUrl = ref<string | null>(null)

/**
 * 将相对路径拼接为完整 URL（用于预览和显示）
 * 根据当前 apiService.baseURL 动态拼接，适配 Electron 随机端口
 */
const resolveWallpaperUrl = (storedUrl: string | null): string | null => {
  if (!storedUrl) return null
  if (storedUrl.startsWith('http://') || storedUrl.startsWith('https://')) {
    return storedUrl
  }
  const baseUrl = apiService.baseURL.replace(/\/api\/v1$/, '')
  return `${baseUrl}${storedUrl.startsWith('/') ? '' : '/'}${storedUrl}`
}

/**
 * 从完整 URL 中提取相对路径（用于保存到后端）
 */
const extractRelativePath = (fullUrl: string | null): string | null => {
  if (!fullUrl) return null
  if (!fullUrl.startsWith('http://') && !fullUrl.startsWith('https://')) {
    return fullUrl
  }
  try {
    const url = new URL(fullUrl)
    return url.pathname
  } catch {
    return fullUrl
  }
}

// 防抖保存（300ms）
const debouncedSave = useDebounceFn(async () => {
  await handleSave()
}, 300)

// 监听透明度变化自动保存（仅在有壁纸时生效）
watch(
  () => [settingsForm.sidebarOpacity, settingsForm.contentOpacity],
  () => {
    if (previewUrl.value) {
      debouncedSave()
    }
  },
)

// 加载外观设置
const loadSettings = async () => {
  try {
    // 复用启动期已拉取的分组（同一份 payload）：外观分组只读一次，本页不再二次请求
    await layoutStore.loadAppearanceSettings()
    const response = layoutStore.appearanceSettings
    if (!response) throw new Error('外观分组不可用')

    settingsForm.sidebarOpacity = response.sidebarOpacity ?? 100
    settingsForm.contentOpacity = response.contentOpacity ?? 100
    previewUrl.value = resolveWallpaperUrl(response.wallpaperUrl || null)

    // 主题预设不从这里同步：运行时真值是 useTheme refs（localStorage 同步），
    // 回读启动期快照会把用户已保存的主题回滚，下拉回显直接绑定 activeThemePreset
    selectedThemePreset.value = activeThemePreset.value

    // 同步到 layout store
    syncToLayoutStore()
  } catch (error) {
    console.error('获取外观设置失败:', error)
    // 使用默认值
  }
}

// 同步表单数据到 layout store
const syncToLayoutStore = () => {
  layoutStore.setSidebarOpacity(settingsForm.sidebarOpacity)
  layoutStore.setContentOpacity(settingsForm.contentOpacity)
  layoutStore.setWallpaperUrl(previewUrl.value)
}

// 保存设置
const handleSave = async () => {
  try {
    const { lightThemePreset, darkThemePreset } = useTheme()
    const dataToSave = {
      sidebarOpacity: settingsForm.sidebarOpacity,
      contentOpacity: settingsForm.contentOpacity,
      wallpaperUrl: extractRelativePath(previewUrl.value),
      lightThemePreset: lightThemePreset.value,
      darkThemePreset: darkThemePreset.value,
    }

    const saved = await apiService.updateGroupSettings('appearance', dataToSave)
    // 用后端返回的合并结果刷新 layout store 缓存，防止重挂载时回读启动期旧值
    layoutStore.updateAppearanceSettingsCache(saved as Partial<AppearanceGroupSettings>)

    // 同步到 layout store
    syncToLayoutStore()
  } catch (error) {
    console.error('保存外观设置失败:', error)
    toast.error('保存失败: ' + (getErrorMessage(error) || '未知错误'))
  }
}

const wallpaperInputRef = ref<HTMLInputElement | null>(null)
const triggerWallpaperSelect = (): void => wallpaperInputRef.value?.click()
const handleWallpaperNativeChange = (e: Event): void => {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) void handleWallpaperFile(file)
}
const handleWallpaperDrop = (e: DragEvent): void => {
  const file = e.dataTransfer?.files?.[0]
  if (file) void handleWallpaperFile(file)
}
// 处理文件选择
const handleWallpaperFile = async (file: File) => {
  if (!file) return

  // 验证文件类型
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp']
  if (!allowedTypes.includes(file.type)) {
    toast.error('不支持的文件类型，请上传 JPG、PNG 或 WebP 格式图片')
    return
  }

  // 验证文件大小（最大 10MB）
  const maxSize = 10 * 1024 * 1024
  if (file.size > maxSize) {
    toast.error('图片大小不能超过 10MB')
    return
  }

  try {
    const response = await apiService.uploadWallpaper(file)
    previewUrl.value = resolveWallpaperUrl(extractRelativePath(response.url))
    await handleSave()
    toast.success('壁纸上传成功')
  } catch (error) {
    console.error('壁纸上传失败:', error)
    toast.error('壁纸上传失败: ' + (getErrorMessage(error) || '未知错误'))
  }
}

// 删除壁纸
const handleRemoveWallpaper = async () => {
  try {
    await apiService.deleteWallpaper()
    previewUrl.value = null
    await handleSave()
    toast.success('壁纸已删除')
  } catch (error) {
    console.error('壁纸删除失败:', error)
    toast.error('壁纸删除失败: ' + (getErrorMessage(error) || '未知错误'))
  }
}

// 透明度变化实时同步到 layout store
const handleOpacityChange = () => {
  layoutStore.setSidebarOpacity(settingsForm.sidebarOpacity)
  layoutStore.setContentOpacity(settingsForm.contentOpacity)
}

// 恢复默认设置
const handleReset = async () => {
  settingsForm.sidebarOpacity = 100
  settingsForm.contentOpacity = 100

  // 重置主题预设
  setLightThemePreset('default')
  setDarkThemePreset('default')
  selectedThemePreset.value = 'default'

  if (previewUrl.value) {
    try {
      await apiService.deleteWallpaper()
    } catch (error) {
      console.error('删除壁纸失败:', error)
    }
    previewUrl.value = null
  }

  await handleSave()
  toast.success('已恢复默认设置')
}

// 生命周期
onMounted(() => {
  loadSettings()
})
</script>
