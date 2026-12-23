<template>
    <GdDialog v-model="visible" :close-on-click-modal="false" size="xl"
        :style="{ height: '70vh', maxWidth: '90vw' }" class="agent-setting-dialog" destroy-on-close append-to-body>
        <template #header>
            <div class="dialog-header">
                <span class="dialog-title">{{ modalTitle }}</span>
                <span v-if="showPluginBadge" class="ml-2 inline-flex items-center px-2 py-0.5 text-xs rounded-full border border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-300">
                    {{ t('agents.modal.pluginBadge') }}
                </span>
            </div>
        </template>

        <div class="dialog-content">
            <AgentSettingPanel ref="settingPanelRef" :data="currentAgent" :is-new="!props.agentId" :simple="false"
                :prompt-locked="promptLocked" :plugin-lock="pluginLock" class="flex-1" />
        </div>

        <template #footer>
            <GdButton @click="handleClose">{{ t('common.cancel') }}</GdButton>
            <GdButton type="primary" @click="handleSave" :loading="saving" :disabled="!panelHasChanges">{{ t('agents.modal.applyAll') }}</GdButton>
        </template>
    </GdDialog>
</template>

<script setup lang="ts">
import GdButton from '@/components/ui/GdButton.vue';
import { ref, watch, computed } from 'vue'
import { useI18n } from 'vue-i18n'

import AgentSettingPanel from './AgentSettingPanel.vue'
import { apiService } from '../../services/ApiService'
import { toast } from '@/components/ui/toastService';
import GdDialog from '@/components/ui/GdDialog.vue'
import type { Agent } from '@/types/agent'
import {
    isAvatarEditable,
    isPluginCapabilitiesLocked,
    isPromptLocked,
    showPluginBadge as shouldShowPluginBadge,
} from '@/utils/agentPolicy'

const { t } = useI18n()

// Props
const props = defineProps<{
    show?: boolean;
    agentId?: string;
}>()

// Emits
const emit = defineEmits<{
    'saved': [agent: Partial<Agent>]
    'update:show': [show: boolean]
}>()

// 响应式数据
const visible = ref(false)
const saving = ref(false)
// 未选中/加载失败时为空对象占位（模板据此展示"新建"标题）
const currentAgent = ref<Partial<Agent>>({})
const settingPanelRef = ref<InstanceType<typeof AgentSettingPanel> | null>(null)
const panelHasChanges = ref(true)

// v4.1：插件注册的智能体 → 提示词锁定；能力/头像按后端策略区分
// （普通插件智能体能力锁定，默认助手等系统插件智能体其余配置自由）
const pluginCapabilitiesLocked = computed(() =>
    isPluginCapabilitiesLocked(currentAgent.value),
)
const showPluginBadge = computed(() =>
    shouldShowPluginBadge(currentAgent.value),
)
const promptLocked = computed(() => isPromptLocked(currentAgent.value))
const avatarEditable = computed(() => isAvatarEditable(currentAgent.value))

// 锁定面：插件绑定的工具包 key（`${pluginId}::${kitId}`，与面板 visibleKitCards 的 key 同构）
// 与技能 id，传给 AgentSettingPanel 禁用对应开关
const pluginLock = computed(() => {
    if (!pluginCapabilitiesLocked.value) return null
    const lockedKitKeys = new Set<string>()
    for (const ref of currentAgent.value?.lockedToolkits ?? []) {
        const sep = String(ref).indexOf(':')
        if (sep <= 0) continue
        lockedKitKeys.add(`${ref.slice(0, sep)}::${ref.slice(sep + 1)}`)
    }
    const lockedSkillIds = new Set<string>(
        (currentAgent.value?.lockedSkills ?? []).map(String),
    )
    return { lockedKitKeys, lockedSkillIds }
})
const modalTitle = computed(() => {
    if (pluginCapabilitiesLocked.value) return t('agents.modal.pluginViewTitle')
    return currentAgent.value?.id ? t('agents.modal.editTitle') : t('agents.modal.createTitle')
})

// 监听显示状态
watch(() => props.show, (newVal) => {
    visible.value = newVal
}, { immediate: true })

// 对话框每次打开：清空旧数据 + 重新 fetch（统一入口，避免重复请求）
watch(visible, async (newVal) => {
    if (!newVal) {
        emit('update:show', false)
        return
    }
    currentAgent.value = {};
    if (props.agentId) {
        try {
            currentAgent.value = await apiService.fetchAgent(props.agentId);
        } catch (error) {
            console.error("[AgentModal] Failed to fetch agent:", error);
            currentAgent.value = {};
        }
    }
})

// 关闭弹窗
const handleClose = (): void => {
    visible.value = false
}

// 同步子组件表单变更状态
watch(() => settingPanelRef.value, (instance) => {
    if (!instance) return;
    watch(() => instance.hasChanges, (val) => {
        panelHasChanges.value = val
    }, { immediate: true })
}, { immediate: true })

// 保存逻辑
const handleSave = async (): Promise<void> => {
    // 触发子组件的验证与数据获取
    if (!settingPanelRef.value) return;

    const isValid = await settingPanelRef.value.validate();
    if (!isValid) return;

    saving.value = true;
    try {
        const data = settingPanelRef.value.getFormData();
        let agent: Agent | null = null;
        const { avatarFile, avatarUrl: _avatarUrl, ...agentData } = data;

        if (currentAgent.value && currentAgent.value.id) {
            const response = await apiService.updateAgent(currentAgent.value.id, agentData);
            agent = response;
        } else {
            const response = await apiService.createAgent(agentData);
            agent = response;
        }

        if (agent && avatarFile && avatarEditable.value) {
            // 普通插件智能体头像由插件提供（后端返回 400）；系统插件智能体允许自定义
            const response = await apiService.uploadAvatar(agent['id'], avatarFile);
            agent.avatarUrl = response.url;
            settingPanelRef.value.clearAvatarFile();
        }

        if (agent) {
            currentAgent.value = agent;
        }

        toast.success(t('agents.modal.saveSuccess'));
        emit('saved', currentAgent.value);
        visible.value = false;
    } catch (error) {
        console.error("智能体保存失败:", error);
        toast.error(t('agents.modal.saveFailed'));
    } finally {
        saving.value = false;
    }
}
</script>

<style scoped>
.dialog-header {
    display: flex;
    align-items: center;
    width: 100%;
}

.dialog-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--gd-color-text);
}

/* GdDialog 的 .l-dialog__body 是普通 block 容器，flex 属性在此不生效；
   必须用百分比高度撑满它（.l-dialog 有确定的 70vh），面板才能拿到确定高度，
   否则内容溢出会由 body 滚动，左侧导航跟着一起滚。 */
.dialog-content {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: hidden;
}
</style>

<style>
/* GdDialog scoped styles handle dialog body/header.
   本对话框内容自带内边距（面板侧栏 py-3、各 tab px-4 py-6），
   body 的 12px 顶部内边距是纯叠加，会让标题栏与内容之间留白过大 → 仅去掉顶部。
   agent-setting-dialog 类名仅本组件使用，故用全局选择器（Teleport 内容上
   没有本组件的 scope id，scoped :deep 选不中 .l-dialog__body）。 */
.l-dialog.agent-setting-dialog .l-dialog__body {
    padding-top: 0;
}

/* 移动端：全屏。GdDialog 把 width/max-width/height 以内联样式下发（含 AgentModal 传入的
   70vh / 90vw），只能用 !important 覆盖；.agent-setting-dialog 类名仅本组件使用。
   遮罩的 5vh/16px 内边距一并清零，否则全宽对话框会被内边距挤出视口。 */
html.mobile .l-dialog__overlay:has(> .agent-setting-dialog) {
    padding: 0;
    align-items: stretch;
}

html.mobile .l-dialog.agent-setting-dialog {
    /* 100% 而不是 100vw/vh：遮罩已清零内边距，百分比按视口内容盒算，
       不会被桌面端滚动条宽度顶出横向溢出 */
    width: 100% !important;
    max-width: 100% !important;
    height: 100% !important;
    max-height: 100% !important;
    border: none !important;
    border-radius: 0 !important;
}

html.mobile .l-dialog.agent-setting-dialog .l-dialog__header {
    padding: 10px 12px 8px;
}

html.mobile .l-dialog.agent-setting-dialog .l-dialog__body {
    padding: 0;
}

html.mobile .l-dialog.agent-setting-dialog .l-dialog__footer {
    padding: 8px 12px calc(8px + env(safe-area-inset-bottom, 0px));
}

/* 底部按钮等宽铺满（取消/应用全部设置） */
html.mobile .l-dialog.agent-setting-dialog .l-dialog__footer > * {
    flex: 1;
}
</style>
