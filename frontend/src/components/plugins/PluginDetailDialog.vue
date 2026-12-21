<template>
  <GdDialog :model-value="visible" @update:model-value="(v: boolean) => emit('update:visible', v)" size="md"
    align-center destroy-on-close>
    <template #header>
      <div class="flex items-center gap-3 min-w-0 flex-1">
        <CardAvatar :src="iconSrc" :name="displayName" size="md" tray />
        <div class="flex items-center gap-2 flex-wrap min-w-0">
          <span class="text-base font-semibold text-gray-900 dark:text-[#e8e9ed] truncate">{{ displayName }}</span>
          <GdTag v-if="plugin?.version" size="small" type="info" effect="plain">v{{ plugin.version }}</GdTag>
          <GdTag v-if="plugin?.source === 'dev'" size="small" type="warning" effect="dark">
            {{ t('plugins.localTools.sourceDev') }}
          </GdTag>
          <GdTag v-if="data && !isEnabled" size="small" type="warning" effect="dark">
            {{ t('plugins.localTools.detail.disabledTag') }}
          </GdTag>
        </div>
        <!-- 启停开关：靠右、紧挨关闭按钮；系统插件恒启用（isPluginLocked）不显示 -->
        <div
          v-if="canToggle"
          class="ml-auto flex shrink-0 items-center gap-2"
          :title="isEnabled ? t('plugins.localTools.disable') : t('plugins.localTools.enable')"
        >
          <GdSwitch
            :model-value="isEnabled"
            :loading="toggling"
            :aria-label="isEnabled ? t('plugins.localTools.disable') : t('plugins.localTools.enable')"
            size="small"
            @update:model-value="(val: string | number | boolean) => emit('toggle', !!val)"
            @click.stop
          />
        </div>
      </div>
    </template>

    <div class="space-y-4">
      <!-- 第三方插件强制提醒：不依赖插件自身描述，由客户端统一给出（官方/已审核插件不显示） -->
      <GdAlert
        v-if="showThirdPartyNotice"
        type="warning"
        show-icon
        :title="t('plugins.localTools.detail.thirdPartyTitle')"
        :description="t('plugins.localTools.detail.thirdPartyDesc')"
      />

      <!-- 描述 -->
      <p v-if="description" class="text-sm text-gray-700 dark:text-[#d0d1d5] leading-relaxed">{{ description }}</p>

      <!-- 停用提示：贡献仍完整展示，但不是生效面 -->
      <GdAlert v-if="data && !isEnabled" type="warning" :title="t('plugins.localTools.detail.disabledHint')" />

      <!-- 加载态 -->
      <div v-if="loading" class="flex items-center justify-center gap-2 py-8 text-sm text-gray-500">
        <ArrowSync16Regular class="w-4 h-4 animate-spin" />
        {{ t('plugins.localTools.detail.loading') }}
      </div>

      <template v-else-if="data">
        <!-- 能力概览芯片：只显示 > 0 的类别 -->
        <div v-if="overviewChips.length > 0" class="flex flex-wrap gap-1.5">
          <GdTag v-for="chip in overviewChips" :key="chip.key" size="small" type="info" effect="plain">
            {{ chip.label }} {{ chip.count }}
          </GdTag>
        </div>

        <!-- 智能体 -->
        <section v-if="data.counts.agents > 0" class="pd-section">
          <div class="pd-section-head">
            <Bot20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.agents') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ data.counts.agents }}</GdTag>
          </div>
          <div class="pd-list">
            <div v-for="a in data.contributions.agents" :key="a.agentId" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ a.name || a.defId }}</span>
                <span v-if="a.description" class="pd-desc">{{ a.description }}</span>
              </div>
              <span class="pd-meta">{{ a.agentId }}</span>
            </div>
          </div>
        </section>

        <!-- 技能：仅插件级（未归属能力包）的技能；能力包技能随包展示 -->
        <section v-if="standaloneSkills.length > 0" class="pd-section">
          <div class="pd-section-head">
            <BookOpen20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.skills') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ standaloneSkills.length }}</GdTag>
          </div>
          <div class="pd-list">
            <div v-for="s in standaloneSkills" :key="s.id" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ s.name || s.id }}</span>
                <span v-if="s.description" class="pd-desc">{{ s.description }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 提示词 -->
        <section v-if="data.counts.promptSections > 0" class="pd-section">
          <div class="pd-section-head">
            <TextDescription20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.prompts') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ data.counts.promptSections }}</GdTag>
          </div>
          <div class="pd-list">
            <div v-for="s in data.contributions.promptSections" :key="s.name" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ s.description || s.name }}</span>
                <div class="flex flex-wrap items-center gap-1 mt-0.5">
                  <GdTag v-if="s.toolkitId" size="small" type="info" effect="plain">{{ s.toolkitId }}</GdTag>
                  <GdTag v-if="s.scope === 'agent'" size="small" type="info" effect="plain">
                    {{ t('plugins.localTools.detail.scopeAgent') }}
                  </GdTag>
                  <GdTag v-if="s.visibleTo?.length" size="small" type="primary" effect="plain">
                    {{ t('plugins.localTools.detail.visibleToTag') }}
                  </GdTag>
                  <GdTag v-if="s.complete" size="small" type="warning" effect="plain">
                    {{ t('plugins.localTools.detail.completeTag') }}
                  </GdTag>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 能力包（包内工具/技能缩进、可折叠）；无能力包时退化为"工具"区 -->
        <section v-if="data.counts.toolkits > 0 || looseTools.length > 0" class="pd-section">
          <div class="pd-section-head">
            <Wrench16Regular class="pd-section-icon" />
            <span>{{ packsSectionLabel }}</span>
            <GdTag v-if="data.counts.toolkits > 0" size="small" type="info" effect="plain">
              {{ t('plugins.localTools.detail.toolkitCount', { count: data.counts.toolkits }) }}
            </GdTag>
            <GdTag size="small" type="info" effect="plain">
              {{ t('plugins.localTools.detail.toolCount', { count: data.counts.tools }) }}
            </GdTag>
            <GdTag v-if="kitBoundSkills.length > 0" size="small" type="info" effect="plain">
              {{ t('plugins.localTools.detail.skillCount', { count: kitBoundSkills.length }) }}
            </GdTag>
          </div>

          <!-- 能力包分组：工具与技能归属在包内 -->
          <div v-if="data.counts.toolkits > 0" class="pd-list mb-1.5">
            <div v-for="k in data.contributions.toolkits" :key="k.id" class="pd-kit-group">
              <button type="button" class="pd-row pd-kit-head w-full text-left"
                @click="toggleKitCollapsed(k.id)">
                <ChevronRight16Regular class="pd-kit-chevron"
                  :class="{ 'pd-kit-chevron-open': !isKitCollapsed(k.id) }" />
                <div class="pd-row-main">
                  <span class="pd-name">{{ k.name || k.id }}</span>
                  <span v-if="k.description" class="pd-desc">{{ k.description }}</span>
                </div>
                <span class="pd-meta">
                  {{ t('plugins.localTools.detail.kitMeta', { tools: k.toolCount || 0, prompts: k.promptCount || 0 }) }}
                </span>
              </button>
              <div v-show="!isKitCollapsed(k.id)" class="pd-kit-tools">
                <!-- 包内工具 -->
                <div v-if="toolsOfKit(k.id).length > 0" class="pd-kit-subsection">
                  <div v-if="kitSkills(k.id).length > 0" class="pd-kit-sublabel">
                    {{ t('plugins.localTools.detail.tools') }}
                  </div>
                  <div v-for="tool in toolsOfKit(k.id)" :key="tool.name" class="pd-row pd-row-nested">
                    <div class="pd-row-main">
                      <span class="pd-name">{{ tool.name }}</span>
                      <span v-if="tool.description" class="pd-desc pd-ellipsis">{{ tool.description }}</span>
                    </div>
                  </div>
                </div>
                <!-- 包内技能 -->
                <div v-if="kitSkills(k.id).length > 0" class="pd-kit-subsection">
                  <div v-if="toolsOfKit(k.id).length > 0" class="pd-kit-sublabel">
                    {{ t('plugins.localTools.detail.skills') }}
                  </div>
                  <div v-for="s in kitSkills(k.id)" :key="s.id" class="pd-row pd-row-nested">
                    <div class="pd-row-main">
                      <span class="pd-name">{{ s.name || s.id }}</span>
                      <span v-if="s.description" class="pd-desc">{{ s.description }}</span>
                    </div>
                    <GdTag size="small" type="info" effect="plain">
                      {{ t('plugins.localTools.detail.kitSkillTag') }}
                    </GdTag>
                  </div>
                </div>
                <div v-if="toolsOfKit(k.id).length === 0 && kitSkills(k.id).length === 0"
                  class="pd-empty-hint">
                  {{ t('plugins.localTools.detail.noToolsInKit') }}
                </div>
              </div>
            </div>
          </div>

          <!-- 未归属能力包的顶层工具 -->
          <div v-if="looseTools.length > 0" class="pd-list">
            <div v-if="data.counts.toolkits > 0" class="pd-subtitle">
              {{ t('plugins.localTools.detail.looseTools') }}
            </div>
            <div v-for="tool in looseTools" :key="tool.name" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ tool.name }}</span>
                <span v-if="tool.description" class="pd-desc pd-ellipsis">{{ tool.description }}</span>
              </div>
              <span v-if="tool.toolkitId" class="pd-meta">{{ tool.toolkitId }}</span>
            </div>
          </div>
        </section>

        <!-- 界面：主题 / 插槽 / 设置页 / 附件类型 / 连接类型 -->
        <section v-if="interfaceCount > 0" class="pd-section">
          <div class="pd-section-head">
            <Color20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.interface') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ interfaceCount }}</GdTag>
          </div>
          <div v-if="data.counts.themes > 0" class="pd-list mb-1.5">
            <div v-for="th in data.contributions.themes" :key="th.id" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ th.name || th.id }}</span>
                <div class="flex items-center gap-1 mt-0.5">
                  <span v-if="th.primaryColor" class="pd-swatch" :style="{ backgroundColor: th.primaryColor }" />
                  <GdTag size="small" type="info" effect="plain">{{ th.mode || 'all' }}</GdTag>
                  <GdTag v-if="th.rich" size="small" type="primary" effect="plain">
                    {{ t('plugins.localTools.detail.richTheme') }}
                  </GdTag>
                </div>
              </div>
            </div>
          </div>
          <div v-if="data.counts.slots > 0" class="pd-list mb-1.5">
            <div v-for="(slot, i) in data.contributions.slots" :key="`${slot.name}-${slot.component}-${i}`" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ slot.label || slot.component }}</span>
                <span class="pd-desc">{{ slot.name }}</span>
              </div>
            </div>
          </div>
          <div v-if="data.counts.uiPages > 0" class="pd-list mb-1.5">
            <div v-for="p in data.contributions.uiPages" :key="p.id" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ p.tab || p.id }}</span>
                <span class="pd-desc">{{ p.group }}</span>
              </div>
            </div>
          </div>
          <div v-if="data.counts.attachmentTypes > 0" class="pd-list mb-1.5">
            <div v-for="a in data.contributions.attachmentTypes" :key="a.id" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ a.label || a.id }}</span>
              </div>
            </div>
          </div>
          <div v-if="data.counts.workspaceProviders > 0" class="pd-list">
            <div v-for="w in data.contributions.workspaceProviders" :key="w.scheme" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ w.label || w.scheme }}</span>
                <span class="pd-desc">{{ w.scheme }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 命令 -->
        <section v-if="data.counts.localCommands > 0" class="pd-section">
          <div class="pd-section-head">
            <Apps20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.commands') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ data.counts.localCommands }}</GdTag>
          </div>
          <div class="pd-list">
            <div v-for="c in data.contributions.localCommands" :key="c.name" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">/{{ c.name }}</span>
                <span v-if="c.description" class="pd-desc">{{ c.description }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 扩展接口（默认折叠） -->
        <section v-if="advancedCount > 0" class="pd-section">
          <button type="button" class="pd-section-head w-full text-left" @click="advancedOpen = !advancedOpen">
            <Code16Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.advanced') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ advancedCount }}</GdTag>
            <ChevronRight16Regular class="pd-chevron" :class="{ 'pd-chevron-open': advancedOpen }" />
          </button>
          <div v-show="advancedOpen" class="space-y-2 mt-1.5">
            <div v-for="group in advancedGroups" :key="group.key">
              <div class="pd-subtitle">{{ group.label }}</div>
              <div class="pd-list">
                <div v-for="(row, i) in group.rows" :key="i" class="pd-row">
                  <span class="pd-name pd-mono">{{ row }}</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 语音引擎 -->
        <section v-if="data.counts.speechEngines > 0" class="pd-section">
          <div class="pd-section-head">
            <Mic20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.speechEngines') }}</span>
            <GdTag size="small" type="info" effect="plain">{{ data.counts.speechEngines }}</GdTag>
          </div>
          <div class="pd-list">
            <div v-for="e in data.contributions.speechEngines" :key="e.id" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ e.name || e.id }}</span>
                <span v-if="e.description" class="pd-desc">{{ e.description }}</span>
                <div class="flex flex-wrap items-center gap-1 mt-0.5">
                  <GdTag v-if="e.asr" size="small" type="info" effect="plain">
                    {{ t('plugins.localTools.detail.asr') }}
                  </GdTag>
                  <GdTag v-if="e.tts" size="small" type="primary" effect="plain">
                    {{ t('plugins.localTools.detail.tts') }}
                  </GdTag>
                  <GdTag v-if="e.active === false" size="small" type="warning" effect="plain">
                    {{ t('plugins.localTools.detail.inactive') }}
                  </GdTag>
                </div>
              </div>
              <span class="pd-meta">{{ e.id }}</span>
            </div>
          </div>
        </section>

        <!-- 供应商能力 -->
        <section v-if="data.counts.providerTypes > 0 || data.counts.providerProtocols > 0" class="pd-section">
          <div class="pd-section-head">
            <PuzzleCube20Regular class="pd-section-icon" />
            <span>{{ t('plugins.localTools.detail.provider') }}</span>
            <GdTag size="small" type="info" effect="plain">
              {{ data.counts.providerTypes + data.counts.providerProtocols }}
            </GdTag>
          </div>
          <div class="pd-list">
            <div v-for="t in data.contributions.providerTypes" :key="t.type" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ t.name || t.type }}</span>
                <span class="pd-desc">{{ t.protocol }}</span>
              </div>
              <span class="pd-meta">{{ t.modelCount || 0 }} models</span>
            </div>
            <div v-for="p in data.contributions.providerProtocols" :key="p.protocol" class="pd-row">
              <div class="pd-row-main">
                <span class="pd-name">{{ p.displayName || p.protocol }}</span>
                <span class="pd-desc">{{ p.protocol }}</span>
              </div>
              <GdTag v-if="p.active === false" size="small" type="warning" effect="plain">
                {{ t('plugins.localTools.detail.providerInactive') }}
              </GdTag>
            </div>
          </div>
        </section>
      </template>

      <!-- 降级：贡献接口失败时回退到 query 的基础工具列表 -->
      <div v-else class="space-y-2">
        <p class="text-xs text-amber-600 dark:text-amber-400">{{ t('plugins.localTools.detail.loadFailed') }}</p>
        <div v-if="plugin?.tools?.length" class="pd-list">
          <div v-for="sub in plugin.tools" :key="sub.name" class="pd-row">
            <div class="pd-row-main">
              <span class="pd-name">{{ sub.name }}</span>
              <span v-if="sub.description" class="pd-desc">{{ sub.description }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <GdButton v-if="plugin?.configSchema?.fields?.length" type="primary" @click="emit('open-config')">
        {{ t('plugins.config.open') }}
      </GdButton>
      <GdButton @click="emit('update:visible', false)">{{ t('common.close') }}</GdButton>
    </template>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import GdDialog from '@/components/ui/GdDialog.vue'
import GdTag from '@/components/ui/GdTag.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdSwitch from '@/components/ui/GdSwitch.vue'
import GdAlert from '@/components/ui/GdAlert.vue'
import CardAvatar from '@/components/ui/CardAvatar.vue'
import {
  ArrowSync16Regular,
  Bot20Regular,
  BookOpen20Regular,
  TextDescription20Regular,
  Wrench16Regular,
  Color20Regular,
  Apps20Regular,
  Code16Regular,
  ChevronRight16Regular,
  PuzzleCube20Regular,
  Mic20Regular,
} from '@vicons/fluent'
import { apiService } from '@/services/ApiService'
import { getLocale } from '@/locales'
import { resolvePluginIconUrl } from '@/utils/pluginIcon'
import type { PluginContributions, PluginQueryPlugin } from '@/services/modules/settings.api'

/**
 * 插件详情弹窗（v4.1）
 *
 * 完整展示一个插件的各类贡献（智能体/技能/提示词/工具/界面/命令/扩展接口/供应商），
 * 只到摘要级：名称 + 一行描述 + 数量，不展示工具 parameters / 提示词正文。
 * 数据来自 GET /plugins/:pluginId/contributions；失败时降级到列表已有的 tools 数据。
 */
const props = defineProps<{
  visible: boolean
  plugin: PluginQueryPlugin | null
  /** 启停请求进行中（按钮转 loading） */
  toggling?: boolean
  /** 是否允许切换启停；系统插件恒启用（isPluginLocked）传 false */
  canToggle?: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  'open-config': []
  /** 用户在标题栏拨动启停开关 */
  'toggle': [value: boolean]
}>()

const { t } = useI18n()

const data = ref<PluginContributions | null>(null)
const loading = ref(false)
const failed = ref(false)
const advancedOpen = ref(false)

/** 启停状态以列表行的 plugin.enabled 为准（父级乐观更新后会立刻反映），缺失时回落贡献接口 */
const isEnabled = computed(
  () => props.plugin?.enabled ?? (data.value ? data.value.enabled : true),
)

const pluginId = computed(() => props.plugin?.pluginId || '')
const iconSrc = computed(() =>
  pluginId.value ? resolvePluginIconUrl(pluginId.value, props.plugin?.iconRev) : null,
)
const displayName = computed(() => props.plugin?.displayName || pluginId.value)
const description = computed(
  () => data.value?.manifest?.description || props.plugin?.description || '',
)

/** 概览芯片：类别计数（只显示 > 0） */
const overviewChips = computed(() => {
  const c = data.value?.counts
  if (!c) return []
  const items: Array<{ key: keyof typeof c; label: string }> = [
    { key: 'toolkits', label: t('plugins.localTools.detail.chipToolkits') },
    { key: 'tools', label: t('plugins.localTools.detail.chipTools') },
    { key: 'promptSections', label: t('plugins.localTools.detail.chipPrompts') },
    { key: 'skills', label: t('plugins.localTools.detail.chipSkills') },
    { key: 'agents', label: t('plugins.localTools.detail.chipAgents') },
    { key: 'speechEngines', label: t('plugins.localTools.detail.chipSpeech') },
    { key: 'themes', label: t('plugins.localTools.detail.chipThemes') },
    { key: 'localCommands', label: t('plugins.localTools.detail.chipCommands') },
  ]
  const extra =
    (c.slots || 0) + (c.uiPages || 0) + (c.attachmentTypes || 0) + (c.workspaceProviders || 0)
  if (extra > 0) items.push({ key: 'slots', label: t('plugins.localTools.detail.chipInterface') })
  if ((c.providerTypes || 0) + (c.providerProtocols || 0) > 0) {
    items.push({ key: 'providerTypes', label: t('plugins.localTools.detail.chipProvider') })
  }
  // key 仅用于 v-for；count 取真实值（界面芯片用合计）
  return items
    .map((item) => ({
      ...item,
      count:
        item.key === 'slots'
          ? extra
          : item.key === 'providerTypes'
            ? (c.providerTypes || 0) + (c.providerProtocols || 0)
            : c[item.key] || 0,
    }))
    .filter((item) => item.count > 0)
})

const interfaceCount = computed(() => {
  const c = data.value?.counts
  if (!c) return 0
  return (c.themes || 0) + (c.slots || 0) + (c.uiPages || 0) + (c.attachmentTypes || 0) + (c.workspaceProviders || 0)
})

const advancedCount = computed(() => {
  const c = data.value?.counts
  if (!c) return 0
  return (c.httpRoutes || 0) + (c.rpcMethods || 0) + (c.hooks || 0) + (c.turnReminders || 0) + (c.promptTransforms || 0)
})

/** 扩展接口分组（开发者向，默认折叠） */
const advancedGroups = computed(() => {
  const ct = data.value?.contributions
  if (!ct) return []
  return [
    {
      key: 'httpRoutes',
      label: t('plugins.localTools.detail.httpRoutes'),
      rows: ct.httpRoutes.map((r) => `${r.method} ${r.path}`),
    },
    { key: 'rpcMethods', label: t('plugins.localTools.detail.rpcMethods'), rows: ct.rpcMethods },
    {
      key: 'hooks',
      label: t('plugins.localTools.detail.hooks'),
      rows: ct.hooks.map((h) => `${h.event}${h.order !== undefined ? ` (#${h.order})` : ''}`),
    },
    {
      key: 'turnReminders',
      label: t('plugins.localTools.detail.turnReminders'),
      rows: ct.turnReminders.map((r) => `${r.id}${r.order !== undefined ? ` (#${r.order})` : ''}`),
    },
    {
      key: 'promptTransforms',
      label: t('plugins.localTools.detail.promptTransforms'),
      rows: ct.promptTransforms.map((p) => `${p.id}${p.order !== undefined ? ` (#${p.order})` : ''}`),
    },
  ].filter((g) => g.rows.length > 0)
})

// ── 工具按能力包分组 ──

/** 折叠的能力包 id（默认全部展开；点包头切换） */
const collapsedKits = ref<Set<string>>(new Set())

function isKitCollapsed(kitId: string): boolean {
  return collapsedKits.value.has(kitId)
}

function toggleKitCollapsed(kitId: string) {
  const next = new Set(collapsedKits.value)
  if (next.has(kitId)) next.delete(kitId)
  else next.add(kitId)
  collapsedKits.value = next
}

/** 某能力包内的工具（toolkitId 精确匹配） */
function toolsOfKit(kitId: string) {
  return (data.value?.contributions.tools || []).filter(
    (tool) => tool.toolkitId === kitId,
  )
}

/** 未归属任何已注册能力包的顶层工具 */
const looseTools = computed(() => {
  const ct = data.value?.contributions
  if (!ct) return []
  const kitIds = new Set(ct.toolkits.map((k) => k.id))
  return ct.tools.filter((tool) => !tool.toolkitId || !kitIds.has(tool.toolkitId))
})

/** 某能力包绑定的技能（toolkitId 精确匹配） */
function kitSkills(kitId: string) {
  return (data.value?.contributions.skills || []).filter(
    (s) => s.toolkitId === kitId,
  )
}

/** 全部能力包绑定的技能（用于计数徽标） */
const kitBoundSkills = computed(() => {
  const ct = data.value?.contributions
  if (!ct) return []
  const kitIds = new Set(ct.toolkits.map((k) => k.id))
  return ct.skills.filter((s) => s.toolkitId && kitIds.has(s.toolkitId))
})

/** 插件级（未归属能力包）技能 */
const standaloneSkills = computed(() => {
  const ct = data.value?.contributions
  if (!ct) return []
  const kitIds = new Set(ct.toolkits.map((k) => k.id))
  return ct.skills.filter((s) => !s.toolkitId || !kitIds.has(s.toolkitId))
})

/** 区块标题：有能力包时称「能力包」，纯顶层工具时退回「工具」 */
const packsSectionLabel = computed(() =>
  (data.value?.counts.toolkits || 0) > 0
    ? t('plugins.localTools.detail.packs')
    : t('plugins.localTools.detail.tools'),
)

async function load(pluginId: string) {
  data.value = null
  failed.value = false
  advancedOpen.value = false
  if (!pluginId) return
  loading.value = true
  try {
    data.value = await apiService.fetchPluginContributions(pluginId, getLocale())
  } catch (err) {
    console.warn('[PluginDetailDialog] contributions failed:', err)
    failed.value = true
  } finally {
    loading.value = false
  }
}

/**
 * 是否经过官网核验（绿盾）：仅第三方提醒用。
 * null = 查询中/未知；true = 已核验（官方或已审核）；false = 未核验（第三方）。
 */
const marketVerified = ref<boolean | null>(null)
let verifiedSeq = 0
const isUserInstalled = computed(() => props.plugin?.source === 'user')

async function lookupVerified(id: string) {
  const seq = ++verifiedSeq
  marketVerified.value = null
  if (!id) return
  try {
    const detail = await apiService.fetchMarketDetail(id, getLocale() === 'en-US' ? 'en' : 'zh')
    if (seq !== verifiedSeq) return
    marketVerified.value = detail?.verified === true
  } catch {
    // 未上架市场（或离线）→ 视为未经核验
    if (seq !== verifiedSeq) return
    marketVerified.value = false
  }
}

/** 第三方插件（用户自行安装、未通过官网核验）才显示强制提醒 */
const showThirdPartyNotice = computed(
  () => isUserInstalled.value && marketVerified.value === false,
)

watch(
  () => [props.visible, pluginId.value] as const,
  ([visible, id]) => {
    if (visible && id) {
      void load(id)
      if (isUserInstalled.value) void lookupVerified(id)
      else marketVerified.value = null
    }
  },
  { immediate: true },
)
</script>

<style scoped>
.pd-section {
  border-top: 1px solid transparent;
}

.pd-section-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--gd-color-text);
  margin-bottom: 0.375rem;
}

.pd-section-icon {
  width: 1rem;
  height: 1rem;
  color: var(--gd-color-text-gray);
  flex-shrink: 0;
}

.pd-chevron {
  margin-left: auto;
  width: 1rem;
  height: 1rem;
  color: var(--gd-color-text-gray);
  transition: transform 0.15s ease;
}

.pd-chevron-open {
  transform: rotate(90deg);
}

.pd-subtitle {
  font-size: 0.6875rem;
  color: var(--gd-color-text-gray);
  margin-bottom: 0.25rem;
}

.pd-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  max-height: 14rem;
  overflow-y: auto;
}

.pd-row {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.375rem 0.75rem;
  border-radius: var(--gd-size-surface-radius);
  background: rgba(0, 0, 0, 0.03);
}

:global(.dark .pd-row) {
  background: #2a2a2e;
}

.pd-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.pd-name {
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--gd-color-text);
  word-break: break-all;
}

.pd-desc {
  font-size: 0.6875rem;
  color: var(--gd-color-text-gray);
  line-height: 1.4;
}

.pd-ellipsis {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pd-meta {
  font-size: 0.6875rem;
  color: var(--gd-color-text-gray);
  flex-shrink: 0;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pd-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.75rem;
}

.pd-swatch {
  width: 0.75rem;
  height: 0.75rem;
  border-radius: 9999px;
  border: 1px solid rgba(0, 0, 0, 0.1);
  display: inline-block;
  flex-shrink: 0;
}

/* ── 能力包分组（工具缩进在包内） ── */

.pd-kit-group {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.pd-kit-head {
  cursor: pointer;
  user-select: none;
}

.pd-kit-head:hover {
  filter: brightness(0.98);
}

.pd-kit-chevron {
  width: 0.875rem;
  height: 0.875rem;
  margin-top: 0.125rem;
  color: var(--gd-color-text-gray);
  flex-shrink: 0;
  transition: transform 0.15s ease;
}

.pd-kit-chevron-open {
  transform: rotate(90deg);
}

.pd-kit-tools {
  margin-left: 1.125rem;
  padding-left: 0.625rem;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

:global(.dark .pd-kit-tools) {
  border-left-color: rgba(255, 255, 255, 0.12);
}

.pd-row-nested {
  background: transparent;
  padding-top: 0.25rem;
  padding-bottom: 0.25rem;
}

.pd-kit-subsection {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.pd-kit-subsection + .pd-kit-subsection {
  margin-top: 0.375rem;
}

.pd-kit-sublabel {
  font-size: 0.625rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--gd-color-text-gray);
  padding: 0 0.75rem;
  margin-bottom: 0.125rem;
}

.pd-empty-hint {
  font-size: 0.6875rem;
  color: var(--gd-color-text-gray);
  padding: 0.25rem 0.75rem;
}
</style>
