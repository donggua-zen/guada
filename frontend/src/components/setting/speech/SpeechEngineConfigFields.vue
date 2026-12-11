<template>
  <div
    v-for="field in visibleFields"
    :key="field.key"
    class="flex items-center justify-between gap-4 border-b border-gray-100 px-4 py-3.5 dark:border-[#2e3035]"
  >
    <div class="flex min-w-0 flex-col gap-1">
      <span class="text-base text-gray-900 dark:text-[#e8e9ed]">
        {{ fieldLabel(field) }}
      </span>
      <span
        v-if="fieldDescription(field)"
        class="text-xs text-gray-500 dark:text-[#8b8d95]"
      >
        {{ fieldDescription(field) }}
      </span>
    </div>

    <div class="w-64 shrink-0">
      <!-- 供应商选择 -->
      <GdSelect
        v-if="field.type === 'provider'"
        :model-value="stringValue(field.key)"
        :placeholder="field.placeholder || t('settings.voice.engineProviderPlaceholder')"
        @update:model-value="(value) => emitField(field, value)"
      >
        <GdOption
          v-for="provider in providerOptions(field)"
          :key="provider.id"
          :label="provider.name"
          :value="provider.id"
        />
      </GdSelect>

      <!-- 显式声明的分段控件（凭据来源等 2-3 个短选项） -->
      <div
        v-else-if="field.type === 'segmented'"
        class="flex w-full justify-end"
      >
        <PluginViewSwitch
          :model-value="stringValue(field.key)"
          :items="segmentedItems(field)"
          @update:model-value="(value) => emitField(field, value)"
        />
      </div>

      <!-- 选项较多：保留下拉 -->
      <GdSelect
        v-else-if="field.type === 'select'"
        :model-value="stringValue(field.key)"
        :placeholder="field.placeholder"
        @update:model-value="(value) => emitField(field, value)"
      >
        <GdOption
          v-for="option in field.options || []"
          :key="option.value"
          :label="optionLabel(field, option)"
          :value="option.value"
        />
      </GdSelect>

      <!-- 模型/音色建议（可手填） -->
      <GdSelect
        v-else-if="suggestions(field).length > 0"
        :model-value="stringValue(field.key)"
        filterable
        allow-create
        :placeholder="field.placeholder"
        @update:model-value="(value) => emitField(field, value)"
      >
        <GdOption
          v-for="suggestion in suggestions(field)"
          :key="suggestion"
          :label="suggestion"
          :value="suggestion"
        />
      </GdSelect>

      <!-- 密码：已有值显示为空，留空表示保持 -->
      <GdInput
        v-else-if="field.type === 'password'"
        type="password"
        :model-value="passwordValue(field)"
        :placeholder="
          isSecretKeep(field)
            ? t('settings.voice.secretKeep')
            : field.placeholder
        "
        @update:model-value="(value) => emitPassword(field, value)"
      />

      <!-- 布尔 -->
      <div v-else-if="field.type === 'boolean'" class="flex justify-end">
        <GdSwitch
          :model-value="booleanValue(field.key)"
          @update:model-value="(value) => emitField(field, value)"
        />
      </div>

      <!-- 数字 -->
      <GdInput
        v-else-if="field.type === 'number'"
        type="number"
        :model-value="numberValue(field.key)"
        :placeholder="field.placeholder"
        @update:model-value="(value) => emitField(field, Number(value))"
      />

      <!-- 普通文本 -->
      <GdInput
        v-else
        :model-value="stringValue(field.key)"
        :placeholder="placeholderFor(field)"
        @update:model-value="(value) => emitField(field, value)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import GdSelect from "@/components/ui/GdSelect.vue";
import GdOption from "@/components/ui/GdSelectOption";
import GdInput from "@/components/ui/GdInput.vue";
import GdSwitch from "@/components/ui/GdSwitch.vue";
import PluginViewSwitch from "@/components/plugins/PluginViewSwitch.vue";
import {
  SPEECH_SECRET_KEEP,
  type SpeechEngineConfigField,
  type SpeechEngineOption,
  type SpeechProviderOption,
} from "@/services/modules/speech.api";
import { isSpeechFieldVisible } from "@/utils/voice/settings";

const props = defineProps<{
  engine: SpeechEngineOption;
  kind: "asr" | "tts";
  config: Record<string, unknown>;
  providers: SpeechProviderOption[];
}>();

const emit = defineEmits<{
  (e: "update:field", key: string, value: unknown): void;
}>();

const { t } = useI18n();

const visibleFields = computed(() =>
  props.engine.configFields.filter((field) =>
    isSpeechFieldVisible(field, props.kind, props.config),
  ),
);

const providerField = computed(() =>
  visibleFields.value.find((field) => field.type === "provider"),
);

const selectedProvider = computed(() => {
  const field = providerField.value;
  if (!field) return null;
  const id = stringValue(field.key);
  return props.providers.find((provider) => provider.id === id) ?? null;
});

function tr(key: string): string | null {
  const translated = t(key);
  return translated === key ? null : translated;
}

function fieldLabel(field: SpeechEngineConfigField): string {
  return (
    tr(`settings.voice.engineFields.${field.key}`) ||
    field.label ||
    field.key
  );
}

function fieldDescription(field: SpeechEngineConfigField): string {
  return (
    tr(`settings.voice.engineFields.${field.key}Desc`) ||
    field.description ||
    ""
  );
}

/** 占位提示：按所选供应商推导实际会使用的地址（手动模式回退到字段静态示例） */
function placeholderFor(field: SpeechEngineConfigField): string {
  if (field.placeholderFrom === "providerBaseUrl" && selectedProvider.value) {
    return selectedProvider.value.baseUrl || field.placeholder || "";
  }
  return field.placeholder ?? "";
}

function optionLabel(
  field: SpeechEngineConfigField,
  option: { label: string; value: string },
): string {
  return (
    tr(
      `settings.voice.engineFieldOptions.${field.key}.${option.value}`,
    ) || option.label
  );
}

/** 分段控件选项（value/label 结构由 PluginViewSwitch 消费） */
function segmentedItems(
  field: SpeechEngineConfigField,
): Array<{ value: string; label: string }> {
  return (field.options ?? []).map((option) => ({
    value: option.value,
    label: optionLabel(field, option),
  }));
}

function providerOptions(field: SpeechEngineConfigField): SpeechProviderOption[] {
  return props.providers.filter((provider) => {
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

/** 模型/音色建议来自当前选中供应商的预设 */
function suggestions(field: SpeechEngineConfigField): string[] {
  if (!field.suggestionsFrom) return [];
  const provider = selectedProvider.value;
  if (!provider) return [];
  return provider[field.suggestionsFrom] ?? [];
}

function stringValue(key: string): string {
  const value = props.config[key];
  if (value === undefined || value === null) return "";
  return String(value);
}

function numberValue(key: string): number | null {
  const value = props.config[key];
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function booleanValue(key: string): boolean {
  return props.config[key] === true;
}

function isSecretKeep(field: SpeechEngineConfigField): boolean {
  return props.config[field.key] === SPEECH_SECRET_KEEP;
}

function passwordValue(field: SpeechEngineConfigField): string {
  return isSecretKeep(field) ? "" : stringValue(field.key);
}

function emitField(field: SpeechEngineConfigField, value: unknown): void {
  emit("update:field", field.key, value);
}

function emitPassword(field: SpeechEngineConfigField, value: string): void {
  // 留空且原本已配置：回传哨兵，由后端保留旧密钥
  if (!value && isSecretKeep(field)) {
    emit("update:field", field.key, SPEECH_SECRET_KEEP);
    return;
  }
  emit("update:field", field.key, value);
}
</script>
