<template>
  <div class="providers-panel flex flex-col">
    <!-- 已添加的供应商 -->
    <div class="section-title text-sm font-medium text-gray-500 dark:text-[#8b8d95] mb-3">已添加的供应商</div>
    <div class="grid gap-y-4 gap-x-3 mb-8" style="grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));">
      <div v-for="provider in items" :key="provider.id"
        class="provider-card group flex flex-col overflow-hidden p-2.5 rounded-[var(--gd-size-surface-radius)] border border-(--gd-color-surface-border) bg-(--gd-color-surface) transition-all hover:bg-(--gd-color-surface-hover) hover:shadow-sm cursor-pointer"
        @click="$emit('item-click', provider)">
        <!-- Header: avatar + name -->
        <div class="flex items-center gap-2.5 mb-3">
          <CardAvatar :src="getProviderIcon(provider)" :name="provider.name" />
          <h3 class="font-semibold text-gray-900 dark:text-[#e8e9ed] truncate flex-1 min-w-0" style="font-size: var(--gd-size-text-sm);"
            v-tooltip="provider.name">
            {{ provider.name }}
          </h3>
          <span v-if="provider.typeAvailable === false" class="text-[10px] text-orange-500 shrink-0" v-tooltip="'贡献该类型的插件已卸载或禁用'">类型不可用</span>
          <span v-else-if="provider.protocolAvailable === false" class="text-[10px] text-orange-500 shrink-0" v-tooltip="'该协议适配器已禁用或卸载'">协议不可用</span>
          <GdSwitch
            :model-value="provider.enabled !== false"
            size="small"
            @click.stop
            @change="(v) => $emit('item-toggle', provider, v)" />
        </div>

        <!-- Description -->
        <div class="text-(--gd-color-text-gray) line-clamp-2 h-[2.5rem]" style="font-size: calc(var(--gd-size-text-base) - 2px);">
          {{ provider.description || '暂无简介' }}
        </div>

        <!-- Footer: protocol + 编辑/删除（hover 显示；启停用右上角开关，不重复） -->
        <div class="flex items-center justify-between gap-2 mt-3">
          <span class="text-xs text-(--gd-color-text-gray)">{{ getProtocolLabel(provider.protocol) }}</span>
          <div class="flex items-center gap-3">
            <span v-if="provider.enabled === false" class="text-xs text-(--gd-color-text-gray)">已禁用</span>
            <button
              class="edit-btn opacity-0 group-hover:opacity-100 transition-opacity text-xs text-gray-400 hover:text-blue-500"
              @click.stop="$emit('item-edit', provider)">
              编辑
            </button>
            <button
              class="delete-btn opacity-0 group-hover:opacity-100 transition-opacity text-xs text-gray-400 hover:text-red-500"
              @click.stop="$emit('item-delete', provider)">
              删除
            </button>
          </div>
        </div>
      </div>
      <div v-if="items.length === 0" class="col-span-full py-8 text-center text-(--gd-color-text-gray) text-sm">
        暂无数据
      </div>
    </div>

    <!-- 可添加的供应商（模板全量展示：同类型可再建多实例；单实例类型标记「已添加」） -->
    <div class="section-title text-sm font-medium text-gray-500 dark:text-[#8b8d95] mb-3">可添加的供应商</div>
    <div class="grid gap-y-4 gap-x-3" style="grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));">
      <div v-for="template in templates" :key="template.id"
        class="provider-card flex flex-col overflow-hidden p-2.5 rounded-[var(--gd-size-surface-radius)] border border-(--gd-color-surface-border) bg-(--gd-color-surface) transition-all hover:bg-(--gd-color-surface-hover) hover:shadow-sm"
        :class="{ 'cursor-pointer': template.protocolAvailable !== false, 'opacity-60': template.protocolAvailable === false }"
        @click="handleTemplateClick(template)">
        <div class="flex items-center gap-2.5 mb-3">
          <CardAvatar :src="getProviderIcon(template)" :name="template.name" />
          <h3 class="font-semibold text-gray-700 dark:text-[#e8e9ed] truncate flex-1 min-w-0" style="font-size: var(--gd-size-text-sm);"
            v-tooltip="template.name">
            {{ template.name }}
          </h3>
          <GdTag v-if="template.source === 'plugin'" size="small" type="info" effect="plain" class="shrink-0">插件</GdTag>
        </div>
        <div class="text-(--gd-color-text-gray) line-clamp-2 h-[2.5rem]" style="font-size: calc(var(--gd-size-text-base) - 2px);">
          {{ template.description || '点击添加到您的供应商列表' }}
        </div>
        <div class="flex items-center justify-between gap-2 mt-3">
          <span class="text-xs text-(--gd-color-text-gray)">{{ getProtocolLabel(template.protocol) }}</span>
          <span v-if="isSingleInstanceAdded(template)" class="text-xs text-(--gd-color-text-gray)" v-tooltip="'该供应商同一时间只能有一个实例'">
            已添加（不支持多实例）
          </span>
          <span v-else-if="template.protocolAvailable === false" class="text-xs text-orange-500">协议不可用</span>
          <span v-else class="text-xs text-(--gd-color-text-gray)">点击添加</span>
        </div>
      </div>
      <div v-if="templates.length === 0" class="col-span-full py-8 text-center text-(--gd-color-text-gray) text-sm">
        暂无数据
      </div>
    </div>
  </div>
</template>

<script setup>

import { fixFrontendAssetUrl } from '@/utils/url'
import { apiService } from '@/services/ApiService'
import CardAvatar from '@/components/ui/CardAvatar.vue'
import GdSwitch from '@/components/ui/GdSwitch.vue';
import GdTag from '@/components/ui/GdTag.vue';

const props = defineProps({
  items: {
    type: Array,
    default: () => []
  },
  templates: {
    type: Array,
    default: () => []
  },
  /** 可用协议（含插件贡献），用于协议标签展示 */
  protocols: {
    type: Array,
    default: () => []
  }
})

const emit = defineEmits(['item-click', 'item-toggle', 'item-edit', 'item-delete', 'template-click'])

// 单实例类型（multiInstance: false）已有实例时，模板卡点击直接打开该实例详情，
// 不再走创建弹窗（后端 addProvider 同样会拒绝第二次创建）。
const existingInstanceOf = (template) =>
  props.items.find((p) => p.provider === template.id)

const isSingleInstanceAdded = (template) =>
  template.multiInstance === false && !!existingInstanceOf(template)

const handleTemplateClick = (template) => {
  const existing = existingInstanceOf(template)
  if (template.multiInstance === false && existing) {
    emit('item-click', existing)
    return
  }
  if (template.protocolAvailable === false) return
  emit('template-click', template)
}

const getProviderIcon = (item) => {
  // 插件类型卡的 avatarUrl 为 `plugin:<pluginId>/<path>`：
  // 前端按 api base 拼插件 assets 地址（与主题/slot 资源规则一致）。
  const avatar = item?.avatarUrl
  if (avatar) {
    if (avatar.startsWith('plugin:')) {
      const base = String(apiService.baseURL || '/api/v1').replace(/\/$/, '')
      return `${base}/plugins/${avatar.slice('plugin:'.length)}`
    }
    if (/^(https?:|data:|\/)/i.test(avatar)) {
      return fixFrontendAssetUrl(avatar)
    }
  }
  const providerId = (item.provider || item.id || '').toLowerCase();
  if (providerId && providerId !== 'custom') {
    const ext = providerId === 'xqapi' ? 'png' : 'svg';
    return fixFrontendAssetUrl(`/images/providers/${providerId}.${ext}`);
  }
  return null
}

const BUILTIN_PROTOCOL_LABELS = {
  'openai': 'OpenAI',
  'openai-response': 'OpenAI-Response',
  'gemini': 'Gemini',
  'anthropic': 'Anthropic'
}

const getProtocolLabel = (protocol) => {
  const hit = props.protocols.find((p) => p.protocol === protocol)
  if (hit) return hit.displayName || hit.protocol
  return BUILTIN_PROTOCOL_LABELS[protocol] || protocol || '未知协议'
}
</script>

<style scoped>
</style>
