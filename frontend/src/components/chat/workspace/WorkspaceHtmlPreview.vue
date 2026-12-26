<template>
    <!-- 与普通网页相同的浏览器标签和视口，但不加载自动化 preload。真实导航走受限 IPC。 -->
    <webview ref="guest" v-show="!failed" partition="guada-html-preview" src="about:blank" allowpopups
        @dom-ready.once="onReady" @did-navigate="onNavigation" @did-navigate-in-page="onNavigation"
        @did-start-loading="loading(true)" @did-stop-loading="loading(false)"
        @did-fail-load="onFailure" @render-process-gone="fail" />
    <div v-if="failed" class="html-error flex flex-col gap-3 items-center justify-center h-full bg-(--gd-color-bg)">
        <span class="text-sm text-(--gd-color-text-secondary)">{{ t('chat.workspace.htmlOpenFailed') }}</span>
        <div class="flex gap-2">
            <GdButton size="small" @click="refresh">{{ t('common.retry') }}</GdButton>
            <GdButton size="small" @click="edit">{{ t('chat.workspace.editHtml') }}</GdButton>
        </div>
    </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiService } from '@/services/ApiService'
import { previewFile, previewUrl } from '@/utils/workspacePreview'
import { htmlPageAddress, htmlPageFromUrl, openDesktopHtmlTab, type HtmlTab } from '@/utils/htmlBrowser'
import { useBrowserWebviewStore } from '@/stores/browserWebview'
import { baseNameOf } from '@/utils/localPath'
import GdButton from '@/components/ui/GdButton.vue'

const props = defineProps<{ windowId: string; tab: HtmlTab }>()
const emit = defineEmits<{ attach: [el: ElectronWebviewElement | null]; navigation: [] }>()
const { t } = useI18n()
const store = useBrowserWebviewStore()
const guest = ref<ElectronWebviewElement | null>(null)
const failed = ref(false)
let ready = false
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
let offLink: (() => void) | undefined

function edit() {
    void previewFile(props.tab.path, props.tab.sessionId)
}

function fail() {
    failed.value = true
    loading(false)
}

function loading(isLoading: boolean) {
    if (store.activeWindowId === props.windowId) store.setNavState({ isLoading })
    if (!isLoading) emit('navigation')
}

function onFailure(event: Event) {
    const e = event as Event & { isMainFrame: boolean; errorCode: number }
    if (e.isMainFrame && e.errorCode !== -3) fail() // ERR_ABORTED：被下一次导航取代
}

function onNavigation(event: ElectronWebviewNavigateEvent) {
    if (event.isMainFrame === false) return
    const page = htmlPageFromUrl(props.tab.entry, event.url)
    const current = store.webviews.get(props.windowId)?.html
    if (!page || !current) return
    failed.value = false
    Object.assign(current, page)
    store.updateWebview(props.windowId, { title: baseNameOf(page.path), url: page.path + page.suffix })
    emit('navigation')
}

function onReady() {
    const el = guest.value
    if (!el) return
    ready = true
    const guestId = el.getWebContentsId()
    emit('attach', el)
    offLink = window.electronAPI?.onWorkspaceHtmlLink?.((id, url) => {
        if (id !== guestId || store.activeWindowId !== props.windowId || store.currentSessionId !== props.tab.sessionId) return
        const page = htmlPageFromUrl(props.tab.entry, url)
        if (page) void openDesktopHtmlTab(props.tab.sessionId, page, props.tab.entry)
        else if (/^https?:\/\//i.test(url)) void previewUrl(url)
    })
    void refresh()
}

async function refresh() {
    if (!ready || !guest.value) return
    clearTimeout(timer)
    const current = ++generation
    const { sessionId, entry } = props.tab
    const target = htmlPageAddress(props.tab)
    try {
        const url = await apiService.getWorkspaceHtmlPreviewUrl(sessionId, entry, 'desktop')
        if (current !== generation || target !== htmlPageAddress(props.tab)) return
        const ok = await window.electronAPI!.loadWorkspaceHtmlPreview(guest.value.getWebContentsId(), url, target)
        if (current === generation && !ok && target === htmlPageAddress(props.tab)) fail()
    } catch {
        if (current === generation) fail()
    }
}

// 保存与工作区事件可能紧邻到达。只重载仍在该路径的标签，保持当前浏览历史和原生 Storage。
watch(() => props.tab.revision, () => {
    clearTimeout(timer)
    const page = htmlPageAddress(props.tab)
    timer = setTimeout(() => {
        if (page === htmlPageAddress(props.tab)) void refresh()
    }, 150)
})
watch(() => store.isMuted, muted => { if (ready) guest.value?.setAudioMuted(muted) })
onBeforeUnmount(() => {
    generation++
    clearTimeout(timer)
    offLink?.()
    emit('attach', null)
})
</script>

<style scoped>
webview { display: flex; width: 100%; height: 100%; }
</style>
