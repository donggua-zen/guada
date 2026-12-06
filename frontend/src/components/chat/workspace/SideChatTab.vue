<template>
  <!-- 辅助对话标签：可写 ChatPanel 实例（与中央主会话同屏并存）。
       子会话上下文由后端在创建时复制，时间线只显示子会话自己的回合；
       历史加载/流式跟随/滚动均为 ChatPanel 实例内部状态。 -->
  <div class="h-full w-full flex flex-col overflow-hidden">
    <ChatPanel
      :session="session"
      :session-id="sideSessionId"
      hide-header
      disable-branch
      disable-side-chat
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import ChatPanel from '../ChatPanel.vue';
import { useSessionStore } from '@/stores/session';

const props = defineProps<{
  /** 辅助对话子会话 ID（标签 key `sidechat:<id>` 的 id 部分） */
  sideSessionId: string;
}>();

const sessionStore = useSessionStore();

// 创建时已写入 store；缺失时 ChatPanel 会按 sessionId 自行加载详情
const session = computed(() => sessionStore.getSession(props.sideSessionId) ?? null);
</script>
