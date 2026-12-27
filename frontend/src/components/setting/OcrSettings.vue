<template>
  <div class="flex-1 overflow-hidden">
    <div class="space-y-8">
      <!-- OCR 设置分组 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.ocr.title') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <!-- OCR 提供商 -->
          <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.ocr.provider') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.providerDesc') }}<span class="text-[#409eff] cursor-pointer hover:underline" @click="openOcrDocs">{{ t('settings.ocr.viewDocs') }}</span></span>
            </div>
            <GdSelect v-model="settingsForm.provider" :placeholder="t('settings.ocr.selectProvider')" style="width: 200px;" class="shrink-0">
              <GdOption :label="t('settings.ocr.disabled')" value="none" />
              <GdOption :label="t('settings.ocr.umiLocal')" value="umi" />
              <GdOption :label="t('settings.ocr.baiduCloud')" value="baidu" />
              <GdOption :label="t('settings.ocr.deepseek')" value="deepseek" />
            </GdSelect>
          </div>

          <!-- 扫描件识别策略 -->
          <div v-if="settingsForm.provider !== 'none'" class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
            <div class="flex flex-col gap-1 min-w-0">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.ocr.scanStrategy') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.scanStrategyDesc') }}</span>
            </div>
            <GdSelect v-model="settingsForm.ocrMode" style="width: 200px;" class="shrink-0">
              <GdOption :label="t('settings.ocr.strategyAuto')" value="auto" />
              <GdOption :label="t('settings.ocr.strategyForce')" value="force" />
            </GdSelect>
          </div>

          <!-- UMI-OCR 配置 -->
          <template v-if="settingsForm.provider === 'umi'">
            <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
              <div class="flex flex-col gap-1 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.ocr.serviceHost') }}</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.serviceHostDesc') }}</span>
              </div>
              <GdInput v-model="settingsForm.umiHost" placeholder="127.0.0.1" style="width: 200px;" class="shrink-0" />
            </div>

            <div class="px-4 py-3.5 flex items-center justify-between gap-4">
              <div class="flex flex-col gap-1 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.ocr.servicePort') }}</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.servicePortDesc') }}</span>
              </div>
              <!-- 宽度必须显式给：GdInputNumber 内部的 GdInput 壳自带 w-full，
                   不给宽度 + shrink-0 会占满整行，把左侧标签挤成单字竖排 -->
              <GdInputNumber v-model="settingsForm.umiPort" :min="1" :max="65535" placeholder="1224"
                style="width: 200px;" class="shrink-0" />
            </div>
          </template>

          <!-- 百度 OCR 配置 -->
          <template v-if="settingsForm.provider === 'baidu'">
            <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
              <div class="flex flex-col gap-1 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">API Key</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.baiduApiKeyDesc') }}</span>
              </div>
              <GdInput v-model="settingsForm.baiduApiKey" :placeholder="t('settings.ocr.enterApiKey')" style="width: 320px;" class="shrink-0" />
            </div>

            <div class="px-4 py-3.5 flex items-center justify-between gap-4">
              <div class="flex flex-col gap-1 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">Secret Key</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.baiduSecretKeyDesc') }}</span>
              </div>
              <GdInput v-model="settingsForm.baiduSecretKey" :placeholder="t('settings.ocr.enterSecretKey')" type="password" show-password style="width: 320px;" class="shrink-0" />
            </div>
          </template>

          <!-- DeepSeek OCR 配置 -->
          <template v-if="settingsForm.provider === 'deepseek'">
            <div class="px-4 py-3.5 flex items-center justify-between gap-4 border-b border-gray-100 dark:border-[#2e3035]">
              <div class="flex flex-col gap-1 min-w-0 flex-1">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">DeepSeek API Key</span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.ocr.deepseekApiKeyDesc') }}<span
                    class="text-[#409eff] cursor-pointer hover:underline" @click="openDeepSeekUrl">{{ t('settings.ocr.getApiKey') }}</span></span>
              </div>
              <div class="flex flex-col items-end gap-1.5 shrink-0">
                <GdInput v-model="settingsForm.deepseekApiKey" type="password" show-password
                  :placeholder="deepseekUseProviderKey ? t('settings.ocr.deepseekUseProviderKeyPlaceholder') : 'sk-...'"
                  :disabled="deepseekUseProviderKey" style="width: 360px;" clearable />
                <GdCheckbox v-model="deepseekUseProviderKey" size="small"
                  :title="t('settings.ocr.deepseekUseProviderKeyDesc')">
                  {{ t('settings.ocr.deepseekUseProviderKey') }}
                </GdCheckbox>
              </div>
            </div>
          </template>

          <!-- 提示信息 -->
          <div class="px-4 py-3.5 bg-gray-50 dark:bg-[#1e1f23] border-t border-gray-100 dark:border-[#2e3035]">
            <div class="text-xs text-gray-500 dark:text-[#8b8d95] space-y-1">
              <template v-if="settingsForm.provider === 'none'">
                <div>{{ t('settings.ocr.disabledTip') }}</div>
              </template>
              <template v-else-if="settingsForm.provider === 'umi'">
                <div>{{ t('settings.ocr.umiTip1') }}</div>
                <div>{{ t('settings.ocr.umiTip2') }}</div>
                <div>{{ t('settings.ocr.umiTip3') }}</div>
              </template>
              <template v-else-if="settingsForm.provider === 'baidu'">
                <div>{{ t('settings.ocr.baiduTip1') }}</div>
                <div>{{ t('settings.ocr.baiduTip2') }}</div>
                <div>{{ t('settings.ocr.baiduTip3') }}</div>
              </template>
              <template v-else-if="settingsForm.provider === 'deepseek'">
                <div>{{ t('settings.ocr.deepseekTip1') }}</div>
                <div>{{ t('settings.ocr.deepseekTip2') }}</div>
                <div>{{ t('settings.ocr.deepseekTip3') }}</div>
              </template>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, reactive, computed, onMounted, watch } from 'vue'
import { useDebounceFn } from '@vueuse/core'
import { apiService } from '@/services/ApiService'
import { notify } from '@/components/ui/toastService';
import type { OcrGroupSettings } from '@/types/service'
import { openInExternalBrowser } from '@/utils/browserUtils'
import { guideUrl } from '@/utils/guideLinks'
import { useI18n } from 'vue-i18n'
import GdInput from '@/components/ui/GdInput.vue';
import GdInputNumber from '@/components/ui/GdInputNumber.vue';
import GdCheckbox from '@/components/ui/GdCheckbox.vue';
import GdSelect from '@/components/ui/GdSelect.vue';
import GdOption from '@/components/ui/GdSelectOption';

const { t } = useI18n()

// 表单数据
const settingsForm = reactive({
  provider: 'none',
  umiHost: '127.0.0.1',
  umiPort: 1224,
  baiduApiKey: '',
  baiduSecretKey: '',
  deepseekApiKey: '',
  ocrMode: 'auto',
})

// DeepSeek：复用「模型服务」中同类型供应商的 Key（与搜索设置同语义）
const deepseekUseProviderKey = ref(true)

// 原始设置备份，用于对比是否有改动
const originalSettings = ref<Record<string, unknown> | null>(null)
const originalUseProviderKey = ref(true)

// 计算是否有改动（含 DeepSeek 复用开关）
const hasChanges = computed(() => {
  if (!originalSettings.value) return false
  return JSON.stringify(settingsForm) !== JSON.stringify(originalSettings.value)
    || deepseekUseProviderKey.value !== originalUseProviderKey.value
})

// 自动保存（防抖 300ms）
const debouncedSave = useDebounceFn(async () => {
  if (!hasChanges.value) return
  await handleSave()
}, 300)

// 监听设置变化自动保存（含全部密钥字段，避免百度/DeepSeek Key 改动不触发保存）
watch(() => ({
  provider: settingsForm.provider,
  umiHost: settingsForm.umiHost,
  umiPort: settingsForm.umiPort,
  baiduApiKey: settingsForm.baiduApiKey,
  baiduSecretKey: settingsForm.baiduSecretKey,
  deepseekApiKey: settingsForm.deepseekApiKey,
  ocrMode: settingsForm.ocrMode,
  deepseekUseProviderKey: deepseekUseProviderKey.value,
}), () => {
  debouncedSave()
}, { deep: true })

// 打开 OCR 使用说明
const openOcrDocs = () => {
  openInExternalBrowser(guideUrl('knowledge--ocr'))
}

// 打开 DeepSeek API Key 获取页
const openDeepSeekUrl = () => openInExternalBrowser('https://platform.deepseek.com/api_keys')

// 加载 OCR 分组设置
const loadSettings = async () => {
  try {
    const response = await apiService.fetchGroupSettings<OcrGroupSettings>('ocr')

    // 填充表单
    settingsForm.provider = response.provider || 'none'
    settingsForm.umiHost = response.umiHost || '127.0.0.1'
    settingsForm.umiPort = response.umiPort || 1224
    settingsForm.baiduApiKey = response.baiduApiKey || ''
    settingsForm.baiduSecretKey = response.baiduSecretKey || ''
    settingsForm.deepseekApiKey = response.deepseek?.apiKey || ''
    // 未显式保存过开关时：没填 Key 默认勾选复用模型服务 Key
    deepseekUseProviderKey.value = response.deepseek?.useProviderKey ?? !settingsForm.deepseekApiKey
    settingsForm.ocrMode = response.ocrMode === 'force' ? 'force' : 'auto'

    // 备份原始数据
    originalSettings.value = JSON.parse(JSON.stringify(settingsForm))
    originalUseProviderKey.value = deepseekUseProviderKey.value
  } catch (error) {
    console.error('获取 OCR 设置失败:', error)
    // OCR 分组可能不存在，使用默认值
    originalSettings.value = JSON.parse(JSON.stringify(settingsForm))
  }
}

// 保存设置
const handleSave = async () => {
  try {
    // 构造保存数据
    const dataToSave: OcrGroupSettings = {
      provider: settingsForm.provider,
      ocrMode: settingsForm.ocrMode === 'force' ? 'force' : 'auto',
    }

    if (settingsForm.provider === 'umi') {
      dataToSave.umiHost = settingsForm.umiHost || '127.0.0.1'
      dataToSave.umiPort = settingsForm.umiPort || 1224
    } else if (settingsForm.provider === 'baidu') {
      dataToSave.baiduApiKey = settingsForm.baiduApiKey || ''
      dataToSave.baiduSecretKey = settingsForm.baiduSecretKey || ''
    } else if (settingsForm.provider === 'deepseek') {
      dataToSave.deepseek = {
        apiKey: settingsForm.deepseekApiKey || '',
        useProviderKey: deepseekUseProviderKey.value,
      }
    }

    // 使用分组设置接口更新 ocr 分组
    await apiService.updateGroupSettings('ocr', { ...dataToSave })

    // 保存成功后更新原始数据备份
    originalSettings.value = JSON.parse(JSON.stringify(settingsForm))
    originalUseProviderKey.value = deepseekUseProviderKey.value

    notify.success(t('common.saveSuccess'), t('settings.ocr.updated'))
  } catch (error) {
    console.error('保存 OCR 设置失败:', error)
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  }
}

// 生命周期
onMounted(() => {
  loadSettings()
})
</script>
