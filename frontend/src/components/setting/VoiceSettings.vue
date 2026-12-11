<template>
  <div class="flex-1 overflow-hidden">
    <div class="space-y-8">
      <!-- 说明 -->
      <div
        class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3.5"
      >
        <div class="text-base font-semibold text-gray-900 dark:text-[#e8e9ed]">
          {{ t('settings.voice.title') }}
        </div>
        <p class="mt-1 text-xs leading-relaxed text-gray-500 dark:text-[#8b8d95]">
          {{ t('settings.voice.intro') }}
        </p>
        <p class="mt-1 text-xs leading-relaxed text-gray-500 dark:text-[#8b8d95]">
          {{ t('settings.voice.engineHint') }}
        </p>
        <p class="mt-1 text-xs leading-relaxed text-gray-500 dark:text-[#8b8d95]">
          {{ t('settings.voice.costHint') }}
        </p>
      </div>

      <!-- 语音输入 -->
      <div>
        <h3 class="mb-3 text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">
          {{ t('settings.voice.asrSection') }}
        </h3>
        <div
          class="overflow-hidden rounded-xl border border-gray-200 bg-(--gd-color-surface) dark:border-[#2e3035]"
        >
          <div
            class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
          >
            <div class="flex min-w-0 flex-col gap-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.voice.asrEnable') }}
              </span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                {{ t('settings.voice.asrEnableDesc') }}
              </span>
            </div>
            <GdSwitch v-model="form.asrEnabled" @change="handleAsrToggle" />
          </div>

          <template v-if="form.asrEnabled">
            <div
              v-if="asrEngines.length === 0"
              class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
            >
              <span class="text-xs text-amber-600 dark:text-amber-400">
                {{ t('settings.voice.engineNoEngines') }}
              </span>
            </div>

            <template v-else>
              <div
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
              >
                <div class="flex min-w-0 flex-col gap-1">
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                    {{ t('settings.voice.asrEngine') }}
                  </span>
                  <span
                    v-if="selectedAsrEngine?.available"
                    class="text-xs text-gray-500 dark:text-[#8b8d95]"
                  >
                    {{ engineDescription(selectedAsrEngine) }}
                  </span>
                </div>
                <div class="w-64 shrink-0">
                  <GdSelect
                    :model-value="form.asrEngineId ?? ''"
                    @update:model-value="handleAsrEngineChange"
                  >
                    <GdOption
                      v-for="engine in asrEngines"
                      :key="engine.id"
                      :label="engineLabel(engine)"
                      :value="engine.id"
                    />
                  </GdSelect>
                </div>
              </div>

              <div
                v-if="providers.length === 0 && asrHasVisibleProviderField"
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3 dark:border-[#2e3035]"
              >
                <span class="text-xs text-amber-600 dark:text-amber-400">
                  {{ t('settings.voice.noProviders') }}
                </span>
                <GdButton size="small" @click="goProviders">
                  {{ t('settings.voice.goProviders') }}
                </GdButton>
              </div>

              <div
                v-if="asrMissingLabels.length > 0"
                class="border-b border-gray-100 px-4 py-2.5 text-xs text-amber-600 dark:border-[#2e3035] dark:text-amber-400"
              >
                {{ t('settings.voice.engineMissingFields', { fields: asrMissingLabels.join('、') }) }}
              </div>

              <SpeechEngineConfigFields
                v-if="selectedAsrEngine"
                :engine="selectedAsrEngine"
                kind="asr"
                :config="asrConfig"
                :providers="providers"
                @update:field="handleAsrFieldUpdate"
              />

              <div
                v-if="asrLanguageOptions.length > 0"
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
              >
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                  {{ t('settings.voice.asrLanguage') }}
                </span>
                <div class="w-64 shrink-0">
                  <GdSelect v-model="form.asrLanguage">
                    <GdOption
                      v-for="option in asrLanguageOptions"
                      :key="option.value"
                      :label="option.label"
                      :value="option.value"
                    />
                  </GdSelect>
                </div>
              </div>
              <div
                v-else
                class="border-b border-gray-100 px-4 py-2.5 text-xs text-gray-500 dark:border-[#2e3035] dark:text-[#8b8d95]"
              >
                {{ t('settings.voice.languageAutoOnly') }}
              </div>

              <div
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
              >
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                  {{ t('settings.voice.asrMaxDuration') }}
                </span>
                <div class="w-64 shrink-0">
                  <GdSelect v-model="form.asrMaxDurationSeconds">
                    <GdOption
                      v-for="seconds in durationOptions"
                      :key="seconds"
                      :label="`${seconds} s`"
                      :value="seconds"
                    />
                  </GdSelect>
                </div>
              </div>

              <div
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
              >
                <div class="flex min-w-0 flex-col gap-1">
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                    {{ t('settings.voice.microphone') }}
                  </span>
                  <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                    {{ t('settings.voice.microphoneHint') }}
                  </span>
                </div>
                <div class="flex w-64 shrink-0 items-center gap-2">
                  <GdSelect
                    v-model="selectedMicrophone"
                    class="min-w-0 flex-1"
                    @change="handleMicrophoneChange"
                  >
                    <GdOption
                      :label="t('settings.voice.microphoneDefault')"
                      value="default"
                    />
                    <GdOption
                      v-for="device in microphones"
                      :key="device.id"
                      :label="device.label"
                      :value="device.id"
                    />
                  </GdSelect>
                  <GdButton size="small" @click="loadDevices">
                    {{ t('settings.voice.microphoneReload') }}
                  </GdButton>
                </div>
              </div>

              <div class="flex flex-col gap-2 px-4 py-3.5">
                <div class="flex items-center justify-between gap-4">
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                    {{ t('settings.voice.testRecord') }}
                  </span>
                  <GdButton
                    size="small"
                    :loading="testInput.isTranscribing.value"
                    :disabled="!selectedAsrEngine?.available"
                    @click="handleTestRecord"
                  >
                    {{ testButtonLabel }}
                  </GdButton>
                </div>
                <div
                  v-if="testText"
                  class="text-xs leading-relaxed text-emerald-600 dark:text-emerald-400"
                >
                  {{ t('settings.voice.testResult', { text: testText }) }}
                </div>
                <div
                  v-if="testError"
                  class="text-xs leading-relaxed text-red-500 dark:text-red-400"
                >
                  {{ testError }}
                </div>
              </div>
            </template>
          </template>
        </div>
      </div>

      <!-- 朗读 -->
      <div>
        <h3 class="mb-3 text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">
          {{ t('settings.voice.ttsSection') }}
        </h3>
        <div
          class="overflow-hidden rounded-xl border border-gray-200 bg-(--gd-color-surface) dark:border-[#2e3035]"
        >
          <div
            class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
          >
            <div class="flex min-w-0 flex-col gap-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.voice.ttsEnable') }}
              </span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                {{ t('settings.voice.ttsEnableDesc') }}
              </span>
            </div>
            <GdSwitch v-model="form.ttsEnabled" @change="handleTtsToggle" />
          </div>

          <template v-if="form.ttsEnabled">
            <div
              class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
            >
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.voice.ttsEngine') }}
              </span>
              <div class="w-64 shrink-0">
                <GdSelect
                  :model-value="form.ttsEngineId ?? 'browser'"
                  @update:model-value="handleTtsEngineChange"
                >
                  <GdOption
                    :label="t('settings.voice.ttsEngineBrowser')"
                    value="browser"
                  />
                  <GdOption
                    v-for="engine in ttsEngines"
                    :key="engine.id"
                    :label="engineLabel(engine)"
                    :value="engine.id"
                  />
                </GdSelect>
              </div>
            </div>

            <!-- 浏览器系统语音 -->
            <template v-if="isBrowserEngine">
              <div
                class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
              >
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                  {{ t('settings.voice.ttsBrowserVoice') }}
                </span>
                <div class="w-64 shrink-0">
                  <GdSelect v-model="browserVoiceValue" filterable>
                    <GdOption
                      :label="t('settings.voice.ttsBrowserVoiceDefault')"
                      value="__default__"
                    />
                    <GdOption
                      v-for="voice in browserVoices"
                      :key="`${voice.name}-${voice.lang}`"
                      :label="`${voice.name} (${voice.lang})`"
                      :value="voice.name"
                    />
                  </GdSelect>
                </div>
              </div>
            </template>

            <!-- 后端语音引擎 -->
            <template v-else>
              <div
                v-if="ttsEngines.length === 0"
                class="border-b border-gray-100 px-4 py-3.5 text-xs text-amber-600 dark:border-[#2e3035] dark:text-amber-400"
              >
                {{ t('settings.voice.engineNoEngines') }}
              </div>

              <template v-if="selectedTtsEngine">
                <div
                  v-if="providers.length === 0 && ttsHasVisibleProviderField"
                  class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3 dark:border-[#2e3035]"
                >
                  <span class="text-xs text-amber-600 dark:text-amber-400">
                    {{ t('settings.voice.noProviders') }}
                  </span>
                  <GdButton size="small" @click="goProviders">
                    {{ t('settings.voice.goProviders') }}
                  </GdButton>
                </div>

                <div
                  v-if="ttsMissingLabels.length > 0"
                  class="border-b border-gray-100 px-4 py-2.5 text-xs text-amber-600 dark:border-[#2e3035] dark:text-amber-400"
                >
                  {{ t('settings.voice.engineMissingFields', { fields: ttsMissingLabels.join('、') }) }}
                </div>

                <SpeechEngineConfigFields
                  :engine="selectedTtsEngine"
                  kind="tts"
                  :config="ttsConfig"
                  :providers="providers"
                  @update:field="handleTtsFieldUpdate"
                />

                <div
                  class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
                >
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                    {{ t('settings.voice.ttsVoice') }}
                  </span>
                  <div class="w-64 shrink-0">
                    <GdSelect
                      v-if="ttsVoiceOptions.length > 0"
                      :model-value="form.ttsVoice"
                      filterable
                      allow-create
                      :placeholder="t('settings.voice.ttsVoicePlaceholder')"
                      @update:model-value="(value) => (form.ttsVoice = String(value))"
                    >
                      <GdOption
                        v-for="voice in ttsVoiceOptions"
                        :key="voice.value"
                        :label="voice.label"
                        :value="voice.value"
                      />
                    </GdSelect>
                    <GdInput
                      v-else
                      :model-value="form.ttsVoice"
                      :placeholder="t('settings.voice.ttsVoicePlaceholder')"
                      @update:model-value="(value) => (form.ttsVoice = value)"
                    />
                  </div>
                </div>

                <div
                  v-if="selectedTtsEngine.capabilities.tts?.supportsSpeed"
                  class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
                >
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                    {{ t('settings.voice.ttsSpeed') }}
                  </span>
                  <div class="w-64 shrink-0">
                    <GdSlider
                      v-model="form.ttsSpeed"
                      :min="0.5"
                      :max="2"
                      :step="0.05"
                      show-input
                      show-tooltip
                    />
                  </div>
                </div>
              </template>
            </template>

            <!-- 浏览器引擎也支持语速 -->
            <div
              v-if="isBrowserEngine"
              class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
            >
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.voice.ttsSpeed') }}
              </span>
              <div class="w-64 shrink-0">
                <GdSlider
                  v-model="form.ttsSpeed"
                  :min="0.5"
                  :max="2"
                  :step="0.05"
                  show-input
                  show-tooltip
                />
              </div>
            </div>

            <div
              class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
            >
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                {{ t('settings.voice.ttsPreview') }}
              </span>
              <GdButton
                size="small"
                :loading="previewBusy"
                :disabled="!isBrowserEngine && !selectedTtsEngine?.available"
                @click="handlePreview"
              >
                {{ previewing ? t('settings.voice.ttsPreviewing') : t('settings.voice.ttsPreview') }}
              </GdButton>
            </div>

            <div class="flex items-center justify-between gap-4 px-4 py-3.5">
              <div class="flex min-w-0 flex-col gap-1">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
                  {{ t('settings.voice.ttsAutoRead') }}
                </span>
                <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                  {{ t('settings.voice.ttsAutoReadDesc') }}
                </span>
              </div>
              <GdSwitch v-model="form.ttsAutoRead" />
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import GdSwitch from '@/components/ui/GdSwitch.vue'
import GdSelect from '@/components/ui/GdSelect.vue'
import GdOption from '@/components/ui/GdSelectOption'
import GdSlider from '@/components/ui/GdSlider.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdInput from '@/components/ui/GdInput.vue'
import SpeechEngineConfigFields from './speech/SpeechEngineConfigFields.vue'
import { toast } from '@/components/ui/toastService'
import { getErrorMessage } from '@/utils/errorMessage'
import { useSpeechCatalog } from '@/composables/useSpeechCatalog'
import { useSpeechSynthesis } from '@/composables/useSpeechSynthesis'
import { useVoiceInput } from '@/composables/useVoiceInput'
import {
  getPreferredMicrophoneId,
  listMicrophoneDevices,
  setPreferredMicrophoneId,
} from '@/utils/voice/audio'
import {
  DEFAULT_SPEECH_SETTINGS,
  isSpeechFieldVisible,
  normalizeVoiceSettings,
} from '@/utils/voice/settings'
import type { SpeechGroupSettings } from '@/types/service'
import type {
  SpeechEngineConfigField,
  SpeechEngineOption,
  SpeechProviderOption,
} from '@/services/modules/speech.api'

const { t } = useI18n()
const router = useRouter()
const {
  providers,
  asrEngines,
  ttsEngines,
  refresh,
  update,
} = useSpeechCatalog()

const form = reactive<Required<SpeechGroupSettings>>({ ...DEFAULT_SPEECH_SETTINGS })
const loading = ref(true)
let saveTimer: ReturnType<typeof setTimeout> | null = null
/** 自动补选/补默认配置是否发生（加载结束后补一次保存） */
let selectionTouched = false

const isBrowserEngine = computed(
  () => !form.ttsEngineId || form.ttsEngineId === 'browser',
)

const selectedAsrEngine = computed(
  () => asrEngines.value.find((engine) => engine.id === form.asrEngineId) ?? null,
)
const selectedTtsEngine = computed(() =>
  isBrowserEngine.value
    ? null
    : ttsEngines.value.find((engine) => engine.id === form.ttsEngineId) ?? null,
)

const asrConfig = computed(() =>
  selectedAsrEngine.value
    ? form.engineConfigs[selectedAsrEngine.value.id] ?? {}
    : {},
)
const ttsConfig = computed(() =>
  selectedTtsEngine.value
    ? form.engineConfigs[selectedTtsEngine.value.id] ?? {}
    : {},
)

const asrMissingLabels = computed(() => {
  const engine = selectedAsrEngine.value
  if (!engine || engine.available) return []
  return engine.missingFields.map((key) => fieldLabel(engine, key))
})
const ttsMissingLabels = computed(() => {
  const engine = selectedTtsEngine.value
  if (!engine || engine.available) return []
  return engine.missingFields.map((key) => fieldLabel(engine, key))
})

/** 手动 Key 模式下 provider 字段被 showWhen 隐藏，不应再提示“没有供应商” */
const asrHasVisibleProviderField = computed(() => {
  const engine = selectedAsrEngine.value
  if (!engine) return false
  return engine.configFields.some(
    (field) =>
      field.type === 'provider' &&
      isSpeechFieldVisible(field, 'asr', asrConfig.value),
  )
})
const ttsHasVisibleProviderField = computed(() => {
  const engine = selectedTtsEngine.value
  if (!engine) return false
  return engine.configFields.some(
    (field) =>
      field.type === 'provider' &&
      isSpeechFieldVisible(field, 'tts', ttsConfig.value),
  )
})

const asrLanguageOptions = computed(() => {
  const capability = selectedAsrEngine.value?.capabilities.asr
  if (!capability?.supportsLanguageHint) return []
  const codes = capability.languages.length > 0 ? capability.languages : ['auto']
  return codes.map((code) => ({ value: code, label: languageLabel(code) }))
})

const maxDurationLimit = computed(() => {
  const engineLimit = selectedAsrEngine.value?.capabilities.asr?.maxAudioSeconds
  return Math.min(120, engineLimit ?? 120)
})
const durationOptions = computed(() =>
  [30, 60, 90, 120].filter((seconds) => seconds <= maxDurationLimit.value),
)

const ttsVoiceOptions = computed(() => {
  const engine = selectedTtsEngine.value
  if (!engine) return []
  const voices = engine.capabilities.tts?.voices ?? []
  if (voices.length > 0) {
    return voices.map((voice) => ({
      value: voice.id,
      label: voice.name ? `${voice.name} (${voice.id})` : voice.id,
    }))
  }
  const provider = providerForEngine(engine, 'tts')
  return (provider?.ttsVoices ?? []).map((voice) => ({
    value: voice,
    label: voice,
  }))
})

// ── i18n 辅助（后端内置中文标签，前端有翻译时优先）──
function tr(key: string): string | null {
  const translated = t(key)
  return translated === key ? null : translated
}

function engineLabel(engine: SpeechEngineOption): string {
  const name = tr(`settings.voice.engines.${engine.id}`) || engine.name
  return engine.available
    ? name
    : `${name} · ${t('settings.voice.engineUnavailableShort')}`
}

function engineDescription(engine: SpeechEngineOption | null): string {
  if (!engine) return ''
  return tr(`settings.voice.engineDescriptions.${engine.id}`) || engine.description || ''
}

function fieldLabel(engine: SpeechEngineOption, key: string): string {
  const field = engine.configFields.find((item) => item.key === key)
  return (
    tr(`settings.voice.engineFields.${key}`) ||
    field?.label ||
    key
  )
}

const LANGUAGE_I18N: Record<string, string> = {
  auto: 'languageAuto',
  zh: 'languageZh',
  yue: 'languageYue',
  en: 'languageEn',
  ja: 'languageJa',
  ko: 'languageKo',
  de: 'languageDe',
  fr: 'languageFr',
  es: 'languageEs',
  pt: 'languagePt',
  it: 'languageIt',
  ru: 'languageRu',
  ar: 'languageAr',
  hi: 'languageHi',
  id: 'languageId',
  vi: 'languageVi',
  th: 'languageTh',
  tr: 'languageTr',
  ms: 'languageMs',
}

function languageLabel(code: string): string {
  const key = LANGUAGE_I18N[code]
  return key ? t(`settings.voice.${key}`) : code
}

// ── 引擎配置辅助 ──
function providerOptions(field: SpeechEngineConfigField): SpeechProviderOption[] {
  return providers.value.filter((provider) => {
    if (
      field.excludeProviderTypes &&
      field.excludeProviderTypes.includes(provider.type)
    ) {
      return false;
    }
    if (field.providerTypes && field.providerTypes.length > 0) {
      return field.providerTypes.includes(provider.type);
    }
    if (
      field.providerProtocols &&
      field.providerProtocols.length > 0
    ) {
      return field.providerProtocols.includes(provider.protocol);
    }
    return true;
  });
}

function suggestionsFor(
  engine: SpeechEngineOption,
  field: SpeechEngineConfigField,
  config: Record<string, unknown>,
  kind: 'asr' | 'tts',
): string[] {
  if (!field.suggestionsFrom) return []
  const providerField = engine.configFields.find(
    (item) =>
      item.type === 'provider' &&
      isSpeechFieldVisible(item, kind, config),
  )
  if (!providerField) return []
  const providerId = String(config[providerField.key] ?? '')
  const provider = providers.value.find((item) => item.id === providerId)
  return provider?.[field.suggestionsFrom] ?? []
}

function providerForEngine(
  engine: SpeechEngineOption,
  kind: 'asr' | 'tts',
): SpeechProviderOption | null {
  const config = form.engineConfigs[engine.id] ?? {}
  const providerField = engine.configFields.find(
    (field) =>
      field.type === 'provider' &&
      isSpeechFieldVisible(field, kind, config),
  )
  if (!providerField) return null
  const providerId = String(config[providerField.key] ?? '')
  return providers.value.find((provider) => provider.id === providerId) ?? null
}

/** 首次选中引擎时补齐默认值（不覆盖用户已保存值） */
function ensureEngineConfig(
  engine: SpeechEngineOption,
  kind: 'asr' | 'tts',
): void {
  const current = { ...(form.engineConfigs[engine.id] ?? {}) }
  let changed = false

  // 第一阶段：应用字段默认值（含 credentialMode），供可见性判断使用
  for (const field of engine.configFields) {
    if (current[field.key] === undefined && field.default !== undefined) {
      current[field.key] = field.default
      changed = true
    }
  }

  // 第二阶段：只对可见字段自动选供应商/补建议
  for (const field of engine.configFields) {
    if (!isSpeechFieldVisible(field, kind, current)) continue;
    if (field.type === 'provider' && !current[field.key]) {
      const options = providerOptions(field)
      if (options.length > 0) {
        current[field.key] = options[0].id
        changed = true
      }
    }
    if (!current[field.key]) {
      const suggestions = suggestionsFor(engine, field, current, kind)
      if (suggestions.length > 0) {
        current[field.key] = suggestions[0]
        changed = true
      }
    }
  }

  if (changed) {
    form.engineConfigs = { ...form.engineConfigs, [engine.id]: current }
    selectionTouched = true
  }
}

function syncVoiceForEngine(
  engine: SpeechEngineOption,
  kind: 'asr' | 'tts',
): void {
  const voices = engine.capabilities.tts?.voices ?? []
  const provider = providerForEngine(engine, kind)
  const options =
    voices.length > 0
      ? voices.map((voice) => voice.id)
      : provider?.ttsVoices ?? []
  if (options.length === 0) return
  if (!form.ttsVoice || !options.includes(form.ttsVoice)) {
    form.ttsVoice = engine.defaultVoice || options[0]
    selectionTouched = true
  }
}

function updateEngineField(
  engine: SpeechEngineOption,
  key: string,
  value: unknown,
): void {
  const current = form.engineConfigs[engine.id] ?? {}
  form.engineConfigs = {
    ...form.engineConfigs,
    [engine.id]: { ...current, [key]: value },
  }
}

function handleAsrFieldUpdate(key: string, value: unknown): void {
  const engine = selectedAsrEngine.value
  if (!engine) return
  updateEngineField(engine, key, value)
  const field = engine.configFields.find((item) => item.key === key)
  const affectsVisibility = engine.configFields.some(
    (item) => item.showWhen?.key === key,
  )
  if (field?.type === 'provider' || affectsVisibility) {
    ensureEngineConfig(engine, 'asr')
  }
}

function handleTtsFieldUpdate(key: string, value: unknown): void {
  const engine = selectedTtsEngine.value
  if (!engine) return
  updateEngineField(engine, key, value)
  const field = engine.configFields.find((item) => item.key === key)
  const affectsVisibility = engine.configFields.some(
    (item) => item.showWhen?.key === key,
  )
  if (field?.type === 'provider' || affectsVisibility) {
    ensureEngineConfig(engine, 'tts')
  }
  // 供应商/模式切换后，旧音色可能不在新供应商的预设里
  if (field?.type === 'provider' || affectsVisibility) {
    syncVoiceForEngine(engine, 'tts')
  }
}

// ── 保存 ──
async function saveNow(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  try {
    await update({ ...form })
  } catch (error) {
    toast.error(`${t('settings.voice.saveFailed')}：${getErrorMessage(error)}`)
  }
}

function scheduleSave(): void {
  if (loading.value) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    void saveNow()
  }, 400)
}

watch(form, scheduleSave, { deep: true })

// ── 开关/引擎联动 ──
function handleAsrToggle(value: boolean | string | number): void {
  form.asrEnabled = Boolean(value)
  if (!form.asrEnabled) return
  let engine = selectedAsrEngine.value
  if (!engine) {
    engine = asrEngines.value.find((item) => item.available) ?? asrEngines.value[0] ?? null
    if (engine) form.asrEngineId = engine.id
  }
  if (engine) ensureEngineConfig(engine, 'asr')
}

function handleTtsToggle(value: boolean | string | number): void {
  form.ttsEnabled = Boolean(value)
  if (!form.ttsEnabled) return
  if (!form.ttsEngineId) form.ttsEngineId = 'browser'
  if (!isBrowserEngine.value) {
    let engine = selectedTtsEngine.value
    if (!engine) {
      engine =
        ttsEngines.value.find((item) => item.available) ??
        ttsEngines.value[0] ??
        null
      form.ttsEngineId = engine ? engine.id : 'browser'
    }
    if (engine) {
      ensureEngineConfig(engine, 'tts')
      syncVoiceForEngine(engine, 'tts')
    }
  }
}

function handleAsrEngineChange(value: string | number | (string | number)[]): void {
  const id = String(Array.isArray(value) ? value[0] : value)
  form.asrEngineId = id || null
  const engine = asrEngines.value.find((item) => item.id === id)
  if (!engine) return
  ensureEngineConfig(engine, 'asr')
  if (form.asrMaxDurationSeconds > maxDurationLimit.value) {
    form.asrMaxDurationSeconds = maxDurationLimit.value
  }
}

function handleTtsEngineChange(value: string | number | (string | number)[]): void {
  const id = String(Array.isArray(value) ? value[0] : value) || 'browser'
  form.ttsEngineId = id
  if (id === 'browser') return
  const engine = ttsEngines.value.find((item) => item.id === id)
  if (!engine) return
  ensureEngineConfig(engine, 'tts')
  syncVoiceForEngine(engine, 'tts')
}

/** 加载后修正失效选择并补齐默认配置 */
function ensureEngineSelections(): void {
  if (form.asrEnabled) {
    let engine = selectedAsrEngine.value
    if (!engine) {
      engine = asrEngines.value.find((item) => item.available) ?? asrEngines.value[0] ?? null
      if (engine) {
        form.asrEngineId = engine.id
        selectionTouched = true
      }
    }
    if (engine) ensureEngineConfig(engine, 'asr')
  }
  if (form.ttsEnabled) {
    if (!form.ttsEngineId) {
      form.ttsEngineId = 'browser'
      selectionTouched = true
    }
    if (!isBrowserEngine.value) {
      let engine = selectedTtsEngine.value
      if (!engine) {
        engine = ttsEngines.value.find((item) => item.available) ?? ttsEngines.value[0] ?? null
        if (engine) {
          form.ttsEngineId = engine.id
          selectionTouched = true
        } else {
          form.ttsEngineId = 'browser'
          selectionTouched = true
        }
      }
      if (engine) {
        ensureEngineConfig(engine, 'tts')
        syncVoiceForEngine(engine, 'tts')
      }
    }
  }
}

// ── 麦克风设备 ──
const microphones = ref<Array<{ id: string; label: string }>>([])
const selectedMicrophone = ref('default')

async function loadDevices(): Promise<void> {
  const devices = await listMicrophoneDevices()
  microphones.value = devices
    .filter((device) => device.deviceId)
    .map((device, index) => ({
      id: device.deviceId,
      label: device.label || t('settings.voice.microphoneN', { n: index + 1 }),
    }))
  const preferred = getPreferredMicrophoneId()
  selectedMicrophone.value =
    preferred && microphones.value.some((device) => device.id === preferred)
      ? preferred
      : 'default'
}

function handleMicrophoneChange(value: string | number | (string | number)[]): void {
  const id = String(Array.isArray(value) ? value[0] : value ?? 'default')
  selectedMicrophone.value = id
  setPreferredMicrophoneId(id === 'default' ? null : id)
}

// ── 浏览器系统语音 ──
const browserVoices = ref<Array<{ name: string; lang: string }>>([])

function refreshBrowserVoices(): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return
  const voices = window.speechSynthesis.getVoices()
  browserVoices.value = voices.map((voice) => ({ name: voice.name, lang: voice.lang }))
  if (voices.length === 0) {
    window.speechSynthesis.addEventListener('voiceschanged', refreshBrowserVoices, {
      once: true,
    })
  }
}

const browserVoiceValue = computed({
  get: () => form.ttsBrowserVoice || '__default__',
  set: (value: string | number) => {
    form.ttsBrowserVoice = String(value) === '__default__' ? '' : String(value)
  },
})

// ── 测试识别（录 5 秒）──
const testInput = useVoiceInput()
const testText = ref('')
const testError = ref('')
let testTimer: ReturnType<typeof setTimeout> | null = null

const testButtonLabel = computed(() => {
  if (testInput.isTranscribing.value) return t('settings.voice.testTranscribing')
  if (testInput.isRecording.value) return t('settings.voice.testStop')
  return t('settings.voice.testRecord')
})

async function handleTestRecord(): Promise<void> {
  if (testInput.isTranscribing.value) return
  if (testInput.isRecording.value) {
    await finishTest()
    return
  }
  testText.value = ''
  testError.value = ''
  await saveNow()
  const capability = selectedAsrEngine.value?.capabilities.asr
  const started = await testInput.start({
    maxDurationSeconds: maxDurationLimit.value,
    language: capability?.supportsLanguageHint ? form.asrLanguage : undefined,
  })
  if (!started) {
    testError.value = testInput.error.value?.message || t('settings.voice.testFailed')
    return
  }
  testTimer = setTimeout(() => {
    void finishTest()
  }, 5000)
}

async function finishTest(): Promise<void> {
  if (testTimer) {
    clearTimeout(testTimer)
    testTimer = null
  }
  const text = await testInput.stop()
  if (testInput.error.value) {
    testError.value = testInput.error.value.message || t('settings.voice.testFailed')
    return
  }
  testText.value = text ?? ''
  if (!testText.value) testError.value = t('settings.voice.testEmpty')
}

// ── 试听（先落库再朗读）──
const PREVIEW_TURN_ID = 'voice-settings-preview'
const { speak, stop: stopSpeaking, speakingTurnId } = useSpeechSynthesis()
const previewBusy = ref(false)
const previewing = computed(() => speakingTurnId.value === PREVIEW_TURN_ID)

async function handlePreview(): Promise<void> {
  if (previewing.value) {
    stopSpeaking()
    return
  }
  previewBusy.value = true
  try {
    await saveNow()
  } finally {
    previewBusy.value = false
  }
  void speak(PREVIEW_TURN_ID, t('settings.voice.ttsPreviewText'))
}

function goProviders(): void {
  void router.push('/setting/providers')
}

onMounted(async () => {
  refreshBrowserVoices()
  const catalog = await refresh()
  if (catalog) {
    Object.assign(form, normalizeVoiceSettings(catalog.settings))
  } else {
    toast.error(t('settings.voice.loadFailed'))
  }
  await loadDevices()
  ensureEngineSelections()
  await nextTick()
  loading.value = false
  if (selectionTouched) {
    selectionTouched = false
    await saveNow()
  }
})

onBeforeUnmount(() => {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
    void saveNow()
  }
  if (testTimer) clearTimeout(testTimer)
  testInput.cancel()
  if (previewing.value) stopSpeaking()
})
</script>
