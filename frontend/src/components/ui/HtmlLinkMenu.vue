<template>
    <ContextMenu :visible="visible" :x="target.x" :y="target.y" :items="items" @close="emit('close')" />
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Copy16Regular, Edit16Regular, Globe16Regular } from '@vicons/fluent'
import { useWorkspaceTreeStore } from '@/stores/workspaceTree'
import { writeTextToClipboard } from '@/utils/clipboard'
import { openHtmlInBrowser } from '@/utils/htmlBrowser'
import { isAbsoluteLocalPath } from '@/utils/localPath'
import ContextMenu, { type ContextMenuItem } from './ContextMenu.vue'
import { toast } from './toastService'

/** 只接受已解析的磁盘路径，不接收带预览票据的资源地址。 */
export interface HtmlLinkTarget {
    sessionId: string
    path: string
    suffix: string
    x: number
    y: number
}

const props = defineProps<{ target: HtmlLinkTarget }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()

// 仅在触发右键时挂载；ContextMenu 在 visible 变为 true 时才定位并注册关闭监听。
const visible = ref(false)
onMounted(() => { visible.value = true })

const items = computed<ContextMenuItem[]>(() => {
    const { path, sessionId, suffix } = props.target
    return [
        {
            label: t('chat.workspace.openHtmlInBrowser'),
            icon: Globe16Regular,
            onClick: () => { void openHtmlInBrowser(path, sessionId, suffix) },
        },
        {
            label: t('chat.workspace.editHtml'),
            icon: Edit16Regular,
            onClick: () => { void import('@/utils/workspacePreview').then(({ previewFile }) => previewFile(path, sessionId)) },
        },
        {
            label: t('chat.workspace.copyFilePath'),
            icon: Copy16Regular,
            divider: true,
            onClick: () => copyFilePath(path, sessionId),
        },
    ]
})

async function copyFilePath(path: string, sessionId: string): Promise<void> {
    let absolute = path
    if (!isAbsoluteLocalPath(path)) {
        const root = await useWorkspaceTreeStore().ensureWorkspacePath(sessionId)
        if (!root) {
            toast.error(t('chat.workspace.workspacePathError'))
            return
        }
        absolute = `${root.replace(/[\\/]+$/, '')}/${path}`
    }
    if (await writeTextToClipboard(absolute)) toast.success(t('chat.workspace.pathCopied'))
    else toast.error(t('chat.workspace.copyFailed'))
}
</script>
