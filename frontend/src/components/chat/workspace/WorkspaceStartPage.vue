<template>
  <!-- 无活动标签或点击 + 时显示；下方快捷入口由父组件处理实际跳转。 -->
  <div class="workspace-start-page">
    <section class="start-content" :aria-labelledby="`${pageId}-title`">
      <WorkspaceSearch ref="search" :key="sessionId" :session-id="sessionId" />
      <h2 :id="`${pageId}-title`" class="start-heading">{{ t('common.open') }}</h2>
      <ul class="start-list">
        <li v-for="item in items" :key="item.id" class="start-item" :data-action="item.id" @click="item.open">
          <span class="start-item-icon" aria-hidden="true">
            <component :is="item.icon" class="start-icon" :class="item.iconClass" />
          </span>
          <span class="start-item-text">
            <span class="start-item-title">{{ t(item.title) }}</span>
            <span :id="`${pageId}-${item.id}-desc`" class="start-item-desc" :title="t(item.description)">
              {{ t(item.description) }}
            </span>
          </span>
          <!-- 按钮是唯一键盘焦点；阻止冒泡，避免整行点击重复创建标签或辅助会话。 -->
          <GdButton class="start-item-open" size="tiny" round-full
            :aria-label="`${t('common.open')} ${t(item.title)}`"
            :aria-describedby="`${pageId}-${item.id}-desc`" @click.stop="item.open">
            {{ t('common.open') }}
          </GdButton>
        </li>
      </ul>
    </section>
  </div>
</template>

<script setup lang="ts">
import { useId, useTemplateRef } from 'vue';
import WorkspaceSearch from './WorkspaceSearch.vue';
import { useI18n } from 'vue-i18n';
import {
  Folder24Regular,
  WindowConsole20Regular,
  Globe24Regular,
  Branch24Regular,
  Bot24Regular,
  Flowchart24Regular,
  Notepad24Regular,
  DataUsage24Regular,
  ChatMultiple24Regular,
} from '@vicons/fluent';
import GdButton from '@/components/ui/GdButton.vue';

defineProps<{ sessionId: string }>();
const search = useTemplateRef('search');
defineExpose({ focusSearch: () => search.value?.focus() });

const { t } = useI18n();
const pageId = useId();

const emit = defineEmits<{
  'open-file': [];
  'open-terminal': [];
  'open-browser': [];
  'open-git': [];
  'open-subagents': [];
  'open-workflow': [];
  'open-plan': [];
  'open-trajectory': [];
  'open-side-chat': [];
}>();

// 顺序与原页面一致；列表入口不因当前没有记录而隐藏。
const items = [
  {
    id: 'file',
    title: 'chat.workspace.newFile',
    description: 'chat.workspace.startPageFileDesc',
    icon: Folder24Regular,
    open: () => emit('open-file'),
  },
  {
    id: 'terminal',
    title: 'chat.workspace.terminal',
    description: 'chat.workspace.startPageTerminalDesc',
    icon: WindowConsole20Regular,
    iconClass: 'start-icon-console',
    open: () => emit('open-terminal'),
  },
  {
    id: 'browser',
    title: 'chat.workspace.newBrowser',
    description: 'chat.workspace.startPageBrowserDesc',
    icon: Globe24Regular,
    open: () => emit('open-browser'),
  },
  {
    id: 'git',
    title: 'chat.workspace.gitTab',
    description: 'chat.workspace.startPageGitDesc',
    icon: Branch24Regular,
    open: () => emit('open-git'),
  },
  {
    id: 'subagents',
    title: 'chat.workspace.subagents',
    description: 'chat.workspace.startPageSubagentDesc',
    icon: Bot24Regular,
    open: () => emit('open-subagents'),
  },
  {
    id: 'side-chat',
    title: 'chat.workspace.sideChat',
    description: 'chat.workspace.startPageSideChatDesc',
    icon: ChatMultiple24Regular,
    open: () => emit('open-side-chat'),
  },
  {
    id: 'workflow',
    title: 'chat.workspace.workflowTab',
    description: 'chat.workspace.startPageWorkflowDesc',
    icon: Flowchart24Regular,
    open: () => emit('open-workflow'),
  },
  {
    id: 'plan',
    title: 'chat.workspace.planTab',
    description: 'chat.workspace.startPagePlanDesc',
    icon: Notepad24Regular,
    open: () => emit('open-plan'),
  },
  {
    id: 'trajectory',
    title: 'chat.workspace.trajectoryTab',
    description: 'chat.workspace.startPageTrajectoryDesc',
    icon: DataUsage24Regular,
    open: () => emit('open-trajectory'),
  },
];
</script>

<style scoped>
.workspace-start-page {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  padding: 32px 16px;
  box-sizing: border-box;
  overflow: auto;
}

.start-content {
  width: 100%;
  max-width: 800px;
  min-width: 0;
  margin: 0 auto auto;
}

.start-heading {
  margin: 0 8px 16px;
  color: var(--gd-color-text);
  font-size: 16px;
  font-weight: 600;
  line-height: 24px;
}

.start-list {
  display: grid;
  /* 随工作区面板本身的宽度换列，不依赖整个窗口宽度；最多两列。 */
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
  gap: 8px 32px;
  width: 100%;
  margin: 0;
  padding: 0;
  list-style: none;
}

.start-item {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  min-height: 72px;
  padding: 8px;
  border-radius: var(--gd-size-surface-radius);
  color: var(--gd-color-text);
  cursor: pointer;
  transition: background-color 0.15s ease;
}

.start-item:hover,
.start-item:focus-within {
  background: var(--gd-color-surface-subtle);
}

.start-item-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 48px;
  height: 48px;
  border-radius: var(--gd-size-surface-radius);
  background: var(--gd-color-surface-subtle-hover);
  color: var(--gd-color-text-gray);
}

.start-icon {
  width: 24px;
  height: 24px;
}

/* Fluent 的控制台图标仅提供 20px 版本，按原生尺寸渲染。 */
.start-icon-console {
  width: 20px;
  height: 20px;
}

.start-item-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.start-item-title {
  color: var(--gd-color-text);
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.start-item-desc {
  display: -webkit-box;
  overflow: hidden;
  color: var(--gd-color-text-gray);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.start-item-open {
  flex-shrink: 0;
}

.start-item-open:focus-visible {
  outline: 2px solid var(--gd-color-primary);
  outline-offset: 3px;
}
</style>
