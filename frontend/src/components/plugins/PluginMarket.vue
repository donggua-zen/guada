<template>
    <!-- 插件市场：官网索引浏览 + 一键安装（走既有 git 协议安装任务）
         作为「插件」tab 的二级视图嵌入 LocalTools（视图条/搜索由父级持有） -->
    <div class="flex-1">
        <!-- 标签筛选 + 排序 -->
        <div v-show="tags.length > 0 || items.length > 0" class="plugins-filter-row">
            <button
                type="button"
                class="plugins-chip"
                :class="{ 'is-active': selectedTag === '' }"
                @click="handleSelectTag('')"
            >
                {{ t('plugins.market.tagAll') }}
            </button>
            <button
                v-for="tag in tags"
                :key="tag.name"
                type="button"
                class="plugins-chip"
                :class="{ 'is-active': tag.name === selectedTag }"
                @click="handleSelectTag(tag.name)"
            >
                {{ tag.name }}
                <span class="market-chip-count">{{ tag.count }}</span>
            </button>
            <span class="plugins-filter-row__spacer" />
            <div class="market-sort">
                <span class="market-sort__label">{{ t('plugins.market.sortLabel') }}</span>
                <div class="market-sort__control">
                    <GdSelect
                        v-model="sortBy"
                        :options="sortOptions"
                        size="small"
                        :aria-label="t('plugins.market.sortLabel')"
                        @change="handleSortChange"
                    />
                </div>
            </div>
        </div>

        <!-- 加载中骨架 -->
        <div v-if="loading" class="-mx-2 grid grid-cols-1 gap-x-6 gap-y-3 lg:grid-cols-2">
            <div v-for="i in 6" :key="i" class="plugins-skeleton" aria-hidden="true">
                <span class="plugins-skeleton__avatar"></span>
                <span class="plugins-skeleton__lines">
                    <span class="plugins-skeleton__line plugins-skeleton__line--name"></span>
                    <span class="plugins-skeleton__line"></span>
                </span>
            </div>
        </div>

        <!-- 错误（官网不可达等；本地插件不受影响） -->
        <div v-else-if="error"
            class="rounded-[var(--gd-size-surface-radius)] bg-(--gd-color-surface-subtle) p-6 text-center">
            <MailInbox24Regular class="mb-2 opacity-50 text-gray-400 w-8 h-8 mx-auto" />
            <div class="text-sm text-gray-500 dark:text-[#8b8d95]">{{ error }}</div>
            <GdButton class="mt-3" size="small" @click="handleRefresh">{{ t('common.retry') }}</GdButton>
        </div>

        <!-- 空结果 -->
        <div v-else-if="items.length === 0"
            class="rounded-[var(--gd-size-surface-radius)] bg-(--gd-color-surface-subtle) p-8 text-center text-sm text-gray-500 dark:text-[#8b8d95]">
            {{ t('plugins.market.empty') }}
        </div>

        <!-- 瀑布流：按容器宽度分栏，卡片高度不一致也不会出现整行空档。
             列由 JS 按「行优先」分发（waterfallColumns），视觉顺序才是左→中→右；
             CSS column-count 会先把第一列填满，阅读顺序会变成先左下再中下。 -->
        <div v-else class="-mx-2 market-waterfall">
            <div v-for="(column, ci) in waterfallColumns" :key="ci" class="market-waterfall__col">
            <div
                v-for="plugin in column"
                :key="plugin.id"
                class="market-waterfall__item"
            >
                <PluginListRow
                    :name="plugin.name"
                    :description="plugin.description || t('plugins.localTools.noDescription')"
                    :icon-src="plugin.icon || undefined"
                    @click="handleShowDialog(plugin)"
                >
                    <template #badges>
                        <GdTag v-if="installedIds.has(plugin.id)" type="primary" size="small" effect="plain">
                            {{ t('plugins.market.installed') }}
                        </GdTag>
                    </template>
                    <template #meta>
                        <div class="market-row-meta">
                            <span v-if="plugin.latest?.version" class="market-row-meta__item">v{{ plugin.latest.version }}</span>
                            <span v-if="plugin.author" class="market-row-meta__item">{{ plugin.author }}</span>
                        </div>
                        <!-- 胶囊统一排在卡片底部独立一行：标题行只保留「已安装」；
                             标签最多露 2 个，其余折成 +N，避免底部也挤成一排 -->
                        <div v-if="plugin.verified || plugin.tags.length > 0" class="market-row-tags">
                            <!-- 已审核：绿色小盾牌（悬停提示文案），不再占一个胶囊位 -->
                            <span
                                v-if="plugin.verified"
                                class="market-verified"
                                v-tooltip="t('plugins.market.verified')"
                                :aria-label="t('plugins.market.verified')"
                            >
                                <ShieldCheckmark16Filled />
                            </span>
                            <GdTag v-for="tag in plugin.tags.slice(0, 2)" :key="tag" size="small" effect="light">
                                {{ tag }}
                            </GdTag>
                            <GdTag v-if="plugin.tags.length > 2" size="small" effect="light">
                                +{{ plugin.tags.length - 2 }}
                            </GdTag>
                        </div>
                    </template>
                    <template #actions>
                        <GdButton
                            size="small"
                            plain
                            :loading="installing.has(plugin.id)"
                            @click.stop="handleInstall(plugin)"
                        >
                            {{ installedIds.has(plugin.id) ? t('plugins.market.reinstall') : t('plugins.market.install') }}
                        </GdButton>
                    </template>
                </PluginListRow>
            </div>
            </div>
        </div>

        <!-- 滚动到底加载更多：自动触发 + 失败可重试 -->
        <div
            v-show="!loading && !error && items.length > 0"
            ref="loadMoreSentinel"
            class="market-load-more"
        >
            <div v-if="loadingMore" class="-mx-2 grid w-full grid-cols-1 gap-x-6 gap-y-3 lg:grid-cols-2">
                <div v-for="i in 4" :key="i" class="plugins-skeleton" aria-hidden="true">
                    <span class="plugins-skeleton__avatar"></span>
                    <span class="plugins-skeleton__lines">
                        <span class="plugins-skeleton__line plugins-skeleton__line--name"></span>
                        <span class="plugins-skeleton__line"></span>
                    </span>
                </div>
            </div>
            <div v-else-if="moreError" class="market-load-more__error">
                <span>{{ moreError }}</span>
                <GdButton size="small" plain @click="handleLoadMore">
                    {{ t('common.retry') }}
                </GdButton>
            </div>
            <div v-else-if="!hasMore" class="market-load-more__end">
                {{ t('plugins.market.noMore') }}
            </div>
        </div>

        <!-- 详情弹窗 -->
        <GdDialog v-model="showDetailDialog" size="md" align-center destroy-on-close>
            <template #header>
                <div class="flex items-center gap-3">
                    <CardAvatar :src="currentPlugin?.icon || undefined" :name="currentPlugin?.name" size="md" />
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="text-base font-semibold text-gray-900 dark:text-[#e8e9ed] truncate">{{ currentPlugin?.name }}</span>
                        <span
                            v-if="currentPlugin?.verified"
                            class="market-verified"
                            v-tooltip="t('plugins.market.verified')"
                            :aria-label="t('plugins.market.verified')"
                        >
                            <ShieldCheckmark16Filled />
                        </span>
                    </div>
                </div>
            </template>

            <div v-if="currentPlugin" class="space-y-4">
                <div class="market-detail-meta">
                    <span v-if="currentPlugin.latest?.version">v{{ currentPlugin.latest.version }}</span>
                    <span v-if="currentPlugin.author">{{ t('plugins.market.author') }}: {{ currentPlugin.author }}</span>
                    <span>{{ t('plugins.market.downloads') }} {{ formatCount(currentPlugin.downloads) }}</span>
                </div>

                <!-- 截图（官网静态托管） -->
                <div v-if="detail?.screenshots?.length" class="market-shots">
                    <img
                        v-for="(shot, i) in detail.screenshots"
                        :key="i"
                        :src="shot"
                        class="market-shots__img"
                        loading="lazy"
                        alt=""
                    />
                </div>

                <div>
                    <div class="text-xs text-gray-500 dark:text-[#8b8d95] mb-1">{{ t('plugins.localTools.descLabel') }}</div>
                    <p class="text-sm text-gray-700 dark:text-[#d0d1d5] leading-relaxed whitespace-pre-wrap">{{ currentPlugin.description }}</p>
                </div>

                <div v-if="detail?.latest?.changelog">
                    <div class="text-xs text-gray-500 dark:text-[#8b8d95] mb-1">{{ t('plugins.market.changelog') }}</div>
                    <p class="text-sm text-gray-700 dark:text-[#d0d1d5] leading-relaxed">{{ detail.latest.changelog }}</p>
                </div>

                <div v-if="currentPlugin.tags.length > 0" class="flex flex-wrap gap-1.5">
                    <GdTag v-for="tag in currentPlugin.tags" :key="tag" size="small">{{ tag }}</GdTag>
                </div>

                <!-- 安装源（可复制，也可走一键安装） -->
                <div>
                    <div class="text-xs text-gray-500 dark:text-[#8b8d95] mb-1">{{ t('plugins.market.sourceLabel') }}</div>
                    <div class="market-source-row">
                        <code class="market-source-code">{{ pinnedSource(currentPlugin) }}</code>
                        <GdButton size="small" plain @click="copySource">{{ t('common.copy') }}</GdButton>
                    </div>
                </div>
            </div>

            <template #footer>
                <!-- 左下角：GitHub 源才显示镜像开关（与「安装插件」弹窗共用同一份全局偏好） -->
                <div
                    v-if="isGithubMarketPlugin"
                    class="market-mirror-toggle mr-auto flex items-center gap-2"
                    :title="t('plugins.localTools.useMirrorHint')"
                >
                    <GdCheckbox
                        v-model="useMirror"
                        :disabled="!!currentPlugin && installing.has(currentPlugin.id)"
                        :label="t('plugins.localTools.useMirror')"
                    />
                </div>
                <!-- 同一行按钮必须同 size 档位：之前「打开仓库」给了 small(28px)、
                     「安装」用默认 medium(32px)，同一行高度不一致 -->
                <GdButton v-if="currentPlugin?.repository" plain @click="openRepo">
                    {{ t('plugins.market.openRepo') }}
                </GdButton>
                <GdButton
                    v-if="currentPlugin"
                    type="primary"
                    :loading="installing.has(currentPlugin.id)"
                    @click="handleInstall(currentPlugin)"
                >
                    {{ installedIds.has(currentPlugin.id) ? t('plugins.market.reinstall') : t('plugins.market.install') }}
                </GdButton>
            </template>
        </GdDialog>

        <!-- 安装进度弹窗（复用假终端交互，与 LocalTools 一致） -->
        <GdDialog v-model="installDialogVisible" size="md" :close-on-click-modal="false" destroy-on-close @closed="cancelInstallPoll">
            <template #header>
                <span>{{ t('plugins.market.installingTitle') }}</span>
            </template>
            <div ref="installLogBox" class="market-install-terminal">
                <pre class="market-install-log">{{ installLog || t('plugins.localTools.installWaiting') }}</pre>
                <span v-if="installDialogActive" class="terminal-cursor"></span>
            </div>
            <template #footer>
                <GdButton v-if="installDialogActive" @click="cancelInstallPoll">{{ t('common.cancel') }}</GdButton>
                <GdButton v-else @click="installDialogVisible = false">{{ t('common.close') }}</GdButton>
            </template>
        </GdDialog>
    </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { ShieldCheckmark16Filled } from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import GdTag from '@/components/ui/GdTag.vue'
import GdCheckbox from '@/components/ui/GdCheckbox.vue'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdSelect from '@/components/ui/GdSelect.vue'
import CardAvatar from '@/components/ui/CardAvatar.vue'
import PluginListRow from './PluginListRow.vue'
// 引入视图条组件仅为加载其全局样式块（.plugins-chip / .plugins-skeleton 为非 scoped 共享样式）
import PluginViewSwitch from './PluginViewSwitch.vue'
import { toast } from '@/components/ui/toastService'
import { apiService } from '@/services/ApiService'
import { pollInstallJob } from '@/services/pluginInstallJob'
import { getErrorMessage } from '@/utils/errorMessage'
import { writeTextToClipboard } from '@/utils/clipboard'
import { usePluginMirrorPref } from '@/composables/usePluginMirrorPref'
import { isGithubPluginSource } from '@/utils/pluginSource'
import { distributeToColumns, waterfallColumnCount } from '@/utils/waterfall'
import { getLocale } from '@/locales'
import type { MarketPlugin, MarketPluginDetail, MarketTag } from '@/services/modules/plugin.api'

// PluginViewSwitch 不渲染，只为样式副作用
void PluginViewSwitch

const props = defineProps<{
    /** 父级视图条是否已切到市场（首次进入才拉数据，与 McpMarket/SkillHubMarket 同契约） */
    active: boolean
}>()

const emit = defineEmits<{
    /** 安装成功（父级刷新本地列表，同步已安装徽标） */
    installed: []
}>()

/** 搜索词由父级视图条持有（v-model:keyword） */
const keywordModel = defineModel<string>('keyword', { default: '' })

const { t, locale } = useI18n()

/** 市场索引按语言取标签（meta.tags 里是 `安全:zh` / `Security:en` 成对存储） */
function marketLang(): 'zh' | 'en' {
    return getLocale() === 'en-US' ? 'en' : 'zh'
}

// ── 列表状态 ──
/** 首屏 24 条，滚动到底继续追加 */
const PAGE_SIZE = 24
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')
const moreError = ref('')
const hasMore = ref(true)
const items = ref<MarketPlugin[]>([])
const tags = ref<MarketTag[]>([])
const currentPage = ref(1)
const selectedTag = ref('')
/** 排序：默认按热度（安装量）；可选发布时间。与官网 /api/plugin-market/list?sort= 一致 */
const sortBy = ref('downloads')
/** 排序下拉项（GdSelect options） */
const sortOptions = computed(() => [
    { label: t('plugins.market.sortDownloads'), value: 'downloads' },
    { label: t('plugins.market.sortPublished'), value: 'recent' },
])
const activated = ref(false)
const loadMoreSentinel = ref<HTMLElement | null>(null)
/** 重置/筛选后丢弃过期的分页响应 */
let loadSeq = 0

// ── 瀑布流分栏（行优先）──
/** 断点与原 CSS 多列一致：<1024 一列、≥1024 两列、≥1536 三列 */
const columnCount = ref(1)
function updateColumnCount() {
    columnCount.value = waterfallColumnCount(typeof window !== 'undefined' ? window.innerWidth : 1280)
}
/**
 * 按行优先把卡片分到各列：第 i 张进第 i % 列。
 * 这样视觉顺序才是「左 → 中 → 右，再下一行」；CSS column-count 会先把第一列填满。
 */
const waterfallColumns = computed<MarketPlugin[][]>(() =>
    distributeToColumns(items.value, columnCount.value),
)

function handleSortChange() {
    void loadPage(true)
}

// 已安装集合（与本地 /plugins/query 结果比对出徽标）
const installedIds = ref<Set<string>>(new Set())

const installing = ref<Set<string>>(new Set())

// ── 详情弹窗 ──
const showDetailDialog = ref(false)
const currentPlugin = ref<MarketPlugin | null>(null)
const detail = ref<MarketPluginDetail | null>(null)

// ── 安装镜像开关：与「安装插件」弹窗共用同一份全局偏好（缺省勾选，改了就记住）──
const { useMirror: useMirrorPref, setUseMirror } = usePluginMirrorPref()
const useMirror = computed({
    get: () => useMirrorPref.value,
    set: (value: boolean) => setUseMirror(value),
})
/** 只有 GitHub 源才显示开关（gitee/gitcode/local 不套镜像，与后端一致） */
const isGithubMarketPlugin = computed(() =>
    isGithubPluginSource(currentPlugin.value?.source?.install || ''),
)

// ── 安装假终端（与 LocalTools 同款交互） ──
const installDialogVisible = ref(false)
const installLog = ref('')
const installLogBox = ref<HTMLElement | null>(null)
// 弹窗内是否处于"安装中"：控制终端光标与 取消/关闭 按钮。
// 不能用 installing（Set）判断——Set 对象恒为真，安装结束后按钮永远是「取消」且点了不关窗
const installDialogActive = ref(false)
let installPollCancelled = false
let activeInstallJobId: string | null = null

// 父级搜索词 → 列表查询（防抖 400ms，与官网 Skills 页一致）
let keywordDebounce: ReturnType<typeof setTimeout> | null = null
watch(keywordModel, () => {
    if (!activated.value) return
    if (keywordDebounce) clearTimeout(keywordDebounce)
    keywordDebounce = setTimeout(() => {
        void loadPage(true)
    }, 400)
})

/**
 * 加载一页。
 * reset=true 用于首屏/搜索/标签切换；reset=false 用于滚动追加。
 */
async function loadPage(reset: boolean) {
    if (!activated.value) return

    if (!reset) {
        if (loading.value || loadingMore.value || !hasMore.value) return
        loadingMore.value = true
        moreError.value = ''
    } else {
        loadSeq += 1
        loading.value = true
        loadingMore.value = false
        error.value = ''
        moreError.value = ''
        hasMore.value = true
        currentPage.value = 1
    }

    const seq = loadSeq
    const page = reset ? 1 : currentPage.value + 1

    try {
        const keyword = (keywordModel.value || '').trim()
        const res = await apiService.fetchMarketList({
            page,
            pageSize: PAGE_SIZE,
            keyword: keyword || undefined,
            tag: selectedTag.value || undefined,
            lang: marketLang(),
            sort: sortBy.value,
        })
        if (seq !== loadSeq) return

        const before = items.value.length
        if (reset) {
            items.value = res.items
        } else {
            const existing = new Set(items.value.map((plugin) => plugin.id))
            items.value = items.value.concat(
                res.items.filter((plugin) => !existing.has(plugin.id)),
            )
        }
        currentPage.value = res.pagination.page

        const added = items.value.length - before
        hasMore.value =
            res.items.length > 0 &&
            res.pagination.page < res.pagination.totalPages &&
            (reset || added > 0)
    } catch (err) {
        if (seq !== loadSeq) return
        const message = getErrorMessage(err) || t('plugins.market.loadFailed')
        if (reset) {
            error.value = message
            items.value = []
            hasMore.value = false
        } else {
            moreError.value = message
        }
    } finally {
        if (seq === loadSeq) {
            loading.value = false
            loadingMore.value = false
        }
    }
}

function handleLoadMore() {
    void loadPage(false)
}

async function loadTags() {
    try {
        const res = await apiService.fetchMarketTags(marketLang())
        tags.value = res.tags
    } catch {
        tags.value = [] // 标签失败不阻塞列表
    }
}

async function loadInstalledIds() {
    try {
        const res = await apiService.queryPlugins(undefined, undefined, { includeSystem: false })
        const list = (res?.plugins ?? []) as Array<{ pluginId?: string; id?: string }>
        installedIds.value = new Set(list.map((p) => (p.pluginId ?? p.id ?? '') as string).filter(Boolean))
    } catch {
        installedIds.value = new Set() // 本地列表失败只影响徽标
    }
}

function handleRefresh() {
    void loadTags()
    void loadInstalledIds()
    void loadPage(true)
}

function handleSelectTag(tag: string) {
    selectedTag.value = tag
    void loadPage(true)
}

/** 首次切到市场视图才拉数据（与 McpMarket 的 activate 语义一致） */
function activate() {
    if (activated.value) return
    activated.value = true
    handleRefresh()
}

defineExpose({
    refresh: handleRefresh,
    loading,
})

// 首次进入市场视图激活；onMounted 只兜 "直接以 market 视图打开" 的场景
watch(() => props.active, (value) => {
    if (value) activate()
}, { immediate: true })

// 切换语言：标签是分语言返回的（zh / en），需要重拉标签与列表
watch(locale, () => {
    if (!activated.value) return
    selectedTag.value = ''
    void loadTags()
    void loadPage(true)
})

// ── 详情 ──
async function handleShowDialog(plugin: MarketPlugin) {
    currentPlugin.value = plugin
    detail.value = null
    showDetailDialog.value = true
    try {
        detail.value = await apiService.fetchMarketDetail(plugin.id, marketLang())
    } catch {
        // 详情失败不阻塞弹窗（列表数据仍可展示/安装）
    }
}

/**
 * 展示/复制用的安装源。
 *
 * 市场索引里的 source.install 是仓库基地址（不带 ref）；拼上 `#v{latest.version}`
 * 才是「这个版本」的锁定源（仓库每次发布打不可变 tag `v{version}`）。
 */
function pinnedSource(p: MarketPlugin | MarketPluginDetail | null | undefined): string {
    const base = p?.source?.install || ''
    if (!base) return ''
    const v = String(p?.latest?.version || '').trim().replace(/^v/i, '')
    if (!v || base.includes('#')) return base
    return `${base}#v${v}`
}

async function copySource() {
    const src = pinnedSource(currentPlugin.value)
    if (!src) return
    // 必须走 utils/clipboard（Electron IPC → preload → Web API → execCommand 回退）：
    // 正式版页面源是 guada-app://，navigator.clipboard 在非安全上下文里不可用
    const ok = await writeTextToClipboard(src)
    if (ok) toast.success(t('plugins.market.copied'))
    else toast.error(t('plugins.market.copyFailed'))
}

function openRepo() {
    const repo = currentPlugin.value?.repository
    if (repo && /^https:\/\//.test(repo)) window.open(repo, '_blank')
}

// ── 安装 ──
async function handleInstall(plugin: MarketPlugin) {
    if (installing.value.has(plugin.id)) return
    showDetailDialog.value = false
    installing.value.add(plugin.id)
    installLog.value = ''
    installPollCancelled = false
    installDialogActive.value = true
    installDialogVisible.value = true
    try {
        // 已安装时走覆盖安装（重新安装）：不带 overwrite 会被后端以「已安装」拒绝
        // 镜像：沿用详情弹窗里记住的全局选择（未改动过则取上次的选择）
        const { jobId } = await apiService.installFromMarket(plugin.id, {
            overwrite: installedIds.value.has(plugin.id),
            useMirror: useMirror.value && isGithubPluginSource(plugin.source?.install || ''),
        })
        activeInstallJobId = jobId
        // 轮询断了不代表任务死了：连接失联时刷新已安装列表核对，别把装好的报成失败
        const outcome = await pollInstallJob(jobId, {
            fetchLog: (id) => apiService.getInstallLog(id),
            onLog: (text) => {
                installLog.value = text
            },
            isCancelled: () => installPollCancelled,
        })
        activeInstallJobId = null
        if (outcome.kind === 'done') {
            if (outcome.success) {
                installLog.value += `\n\n✅ ${t('plugins.localTools.installSuccessLog')}`
                installedIds.value.add(plugin.id)
                emit('installed')
                void loadInstalledIds()
            } else if (outcome.interrupted) {
                // 后端安装途中重启：结论未知，刷新列表核对，别报 ❌
                await loadInstalledIds()
                installLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
            } else {
                installLog.value += `\n\n❌ ${t('plugins.localTools.installFailedLog')}`
            }
        } else if (outcome.kind === 'lost') {
            await loadInstalledIds()
            installLog.value += `\n\n⚠️ ${t('plugins.localTools.installLostLog')}`
        }
    } catch (err) {
        installLog.value += '\n❌ ' + (getErrorMessage(err) || t('plugins.localTools.installFailedLog'))
    } finally {
        installing.value.delete(plugin.id)
        installDialogActive.value = false
    }
}

function cancelInstallPoll() {
    if (activeInstallJobId) {
        apiService.cancelInstall(activeInstallJobId).catch(() => {})
    }
    installPollCancelled = true
    activeInstallJobId = null
    installDialogActive.value = false
    // 取消 = 终止本次安装并关闭弹窗（此前只停轮询不关窗，点击看起来毫无反应）
    installDialogVisible.value = false
}

// 自动滚动假终端到底部
watch(installLog, () => {
    nextTick(() => {
        if (installLogBox.value) {
            installLogBox.value.scrollTop = installLogBox.value.scrollHeight
        }
    })
})

// 哨兵接近视口底部即加载下一页。
// 插件页是嵌套 overflow-auto，用 getBoundingClientRect 判断比绑定某个滚动容器更稳。
function isNearBottom(): boolean {
    const el = loadMoreSentinel.value
    if (!el || el.offsetParent === null) return false
    return el.getBoundingClientRect().top <= window.innerHeight + 240
}

function maybeLoadMore() {
    if (!hasMore.value || loading.value || loadingMore.value || moreError.value) return
    if (items.value.length === 0) return
    if (!isNearBottom()) return
    void loadPage(false)
}

function handleScroll() {
    maybeLoadMore()
}

function handleResize() {
    updateColumnCount()
    handleScroll()
}

onMounted(() => {
    updateColumnCount()
    // scroll 不冒泡，捕获阶段能收到任意滚动容器的滚动
    document.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize, { passive: true })
    void nextTick(maybeLoadMore)
})

onBeforeUnmount(() => {
    document.removeEventListener('scroll', handleScroll, true)
    window.removeEventListener('resize', handleResize)
})

// 列表追加后如果仍接近底部（首屏不足一屏等），继续加载下一页
watch(items, () => {
    void nextTick(maybeLoadMore)
})

function formatCount(n: number): string {
    if (!Number.isFinite(n)) return '0'
    if (n >= 10000) return `${(n / 1000).toFixed(1)}k`
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
    return String(n)
}
</script>

<style scoped>
.market-chip-count {
    margin-left: 4px;
    font-size: 11px;
    opacity: 0.65;
}

.market-row-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 12px;
    color: var(--gd-color-text-gray, #8b8d95);
}

/* 卡片底部独立一行：只放胶囊，与上方版本/作者信息分开 */
/* 标签行固定一行高度：换行会把卡片撑高，同一排的卡片高度就对不齐。
   单语言标签（安全 / 工作流 / 工具）本来就短，超长时裁掉，不做换行。 */
.market-row-tags {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    height: 22px;
    overflow: hidden;
}

.market-row-tags > * {
    flex: 0 0 auto;
}

/* 瀑布流：列由 JS 按行优先分发（见 waterfallColumns），这里只负责并排与间距 */
.market-waterfall {
    display: flex;
    align-items: flex-start;
    gap: 24px;
}

.market-waterfall__col {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
}

.market-waterfall__item {
    width: 100%;
    margin-bottom: 12px;
}

/* 排序下拉：与官网市场工具条同款轻量样式 */
.market-sort {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--gd-color-text-gray, #8b8d95);
}

/* GdSelect 基准宽度是 w-full：宽度必须由外层容器决定（不能直接给组件加 w-*，
   同元素上两个宽度工具类特异性相同，谁生效取决于 Tailwind 产物顺序） */
.market-sort__control {
    width: 116px;
}

/* 已审核：绿色小盾牌（替代原「已审核」胶囊），悬停 title 提示文案 */
.market-verified {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    color: var(--gd-color-success, #67c23a);
}

.market-verified svg {
    width: 16px;
    height: 16px;
}

.market-load-more {
    display: flex;
    justify-content: center;
    padding: 12px 0 4px;
}

.market-load-more__error {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--gd-color-text-gray, #8b8d95);
    font-size: 12px;
}

.market-load-more__end {
    color: var(--gd-color-text-gray, #8b8d95);
    font-size: 12px;
    opacity: 0.75;
}

.market-detail-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    font-size: 12px;
    color: var(--gd-color-text-gray, #8b8d95);
}

.market-shots {
    display: grid;
    gap: 8px;
}

.market-shots__img {
    width: 100%;
    border-radius: var(--gd-size-surface-radius);
    border: 1px solid var(--gd-color-border, rgba(0, 0, 0, 0.08));
}

.market-source-row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.market-source-code {
    flex: 1;
    min-width: 0;
    overflow-x: auto;
    white-space: nowrap;
    padding: 6px 10px;
    border-radius: 6px;
    background: var(--gd-color-surface-subtle, rgba(127, 127, 127, 0.1));
    font-size: 12px;
}

/* 假终端（与 LocalTools 的 install-terminal 同款） */
.market-install-terminal {
    position: relative;
    height: 220px;
    overflow-y: auto;
    padding: 10px 12px;
    border-radius: 8px;
    background: #16181d;
}

.market-install-log {
    margin: 0;
    font-family: var(--gd-font-mono, ui-monospace, monospace);
    font-size: 12px;
    /* 12 × 1.6 = 19.2 → 取整 */
    line-height: 19px;
    color: #9ecb8f;
    white-space: pre-wrap;
    word-break: break-all;
}

.terminal-cursor {
    position: absolute;
    bottom: 12px;
    left: 14px;
    width: 7px;
    height: 14px;
    background: #9ecb8f;
    animation: market-cursor-blink 1s step-end infinite;
}

@keyframes market-cursor-blink {
    50% {
        opacity: 0;
    }
}
</style>
