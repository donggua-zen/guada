<template>
  <div class="file-changes-bar">
    <!-- 折叠态：摘要行（图标块 + 半粗标题 + 增删统计） -->
    <div class="fcb__header" @click="expanded = !expanded">
      <span class="fcb__icon-chip">
        <EditIcon class="fcb__icon-glyph" />
      </span>
      <span class="fcb__summary">
        {{ t('chat.fileChanges.summary', { count: changes.length }) }}
      </span>
      <span class="fcb__stats">
        <span class="fcb__added">+{{ totalAdded }}</span>
        <span class="fcb__removed">−{{ totalRemoved }}</span>
      </span>
      <ChevronDown12Regular class="fcb__chevron w-3 h-3" :class="{ 'is-open': expanded }" />
    </div>

    <!-- 展开态：文件列表（点文件名 → 打开文件标签；点行其余部分 → 侧边栏「编辑记录」标签） -->
    <transition name="fcb-expand">
      <div v-if="expanded" class="fcb__list">
        <div
          v-for="entry in changes"
          :key="entry.filePath"
          class="fcb__file-row"
          @click="$emit('openDiff', entry)"
        >
          <span class="fcb__file-path is-link" v-tooltip="entry.filePath"
            @click.stop="$emit('openFile', entry)">{{ entry.fileName }}</span>
          <span class="fcb__file-dir">{{ dirPath(entry.filePath) }}</span>
          <span class="fcb__file-stats">
            <span class="fcb__added" v-if="entry.totalAdded">+{{ entry.totalAdded }}</span>
            <span class="fcb__removed" v-if="entry.totalRemoved">−{{ entry.totalRemoved }}</span>
          </span>
        </div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, h } from "vue";
import { useI18n } from "vue-i18n";
import {
  ChevronDown12Regular,
} from "@vicons/fluent";
import type { FileChangeEntry } from "@/composables/useFileChanges";
import { getDisclosure, setDisclosure } from "@/utils/disclosureState";
import { interactionVersion, turnPartKey } from "@/utils/turnInteractionState";

const { t } = useI18n();

// Leading edit/diff glyph for the summary chip (inline SVG, no extra dep)
const EditIcon = () =>
  h("svg", { viewBox: "0 0 16 16", fill: "none", xmlns: "http://www.w3.org/2000/svg" }, [
    h("path", {
      d: "M11.5 2.5l2 2L6 12l-2.8.8.8-2.8 7.5-7.5z",
      stroke: "currentColor",
      "stroke-width": "1.3",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  ]);

const props = defineProps<{
  changes: FileChangeEntry[];
  sessionId?: string;
  turnId?: string;
}>();

defineEmits<{
  openDiff: [entry: FileChangeEntry];
  openFile: [entry: FileChangeEntry];
}>();

// 同一轮重新生成时工具调用可能已替换。只取摘要和调用 ID 做版本，不遍历 diff 正文。
const persistKey = computed(() => {
  if (!props.turnId || !props.sessionId) return;
  const summary = props.changes.map(e => [
    e.filePath, e.totalAdded, e.totalRemoved, e.operations.map(op => op.toolCallId),
  ]);
  return turnPartKey(props.turnId, props.sessionId, "files", interactionVersion(JSON.stringify(summary)));
});
const localExpanded = ref(false);
const expanded = computed({
  get: () => persistKey.value ? getDisclosure(persistKey.value) ?? false : localExpanded.value,
  set: (open: boolean) => {
    if (persistKey.value) setDisclosure(persistKey.value, open);
    else localExpanded.value = open;
  },
});

const totalAdded = computed(() =>
  props.changes.reduce((sum, e) => sum + e.totalAdded, 0),
);
const totalRemoved = computed(() =>
  props.changes.reduce((sum, e) => sum + e.totalRemoved, 0),
);

function dirPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  if (parts.length <= 1) return "";
  return parts.slice(0, -1).join("/");
}
</script>

<style scoped>
.file-changes-bar {
  margin-top: 8px;
  border: 1px solid var(--gd-color-border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--gd-color-surface);
  font-size: 12px;
  /* 卡片是 .assistant-section（flex 列，align-items 非 stretch）的 shrink-to-fit 子项：
     文件名 nowrap + 目录 nowrap 会把 max-content 撑出消息列，窄屏（移动端）下
     列宽变成 max-content → 消息区出现横向滚动。宽度上限跟消息列走，行内再自行收缩。 */
  max-width: 100%;
}

.fcb__header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  user-select: none;
  transition: background 0.15s;
}

.fcb__header:hover {
  background: var(--gd-color-surface-hover);
}

.fcb__icon-chip {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: var(--gd-color-field-bg-hover);
  color: var(--gd-color-text-gray);
  flex-shrink: 0;
}

.fcb__icon-glyph {
  /* 14px（偶数）：20px 圆形块内居中余量 3px 整数；13px 会得到 3.5px 半像素 */
  width: 14px;
  height: 14px;
}

.fcb__summary {
  font-size: 13px;
  /* 整数行高：13px 继承 html 的 line-height:1.5 会得到 19.5px 行盒（半像素），
     行盒高度又会把整行/后续内容顶到小数 y 上 */
  line-height: 20px;
  font-weight: 600;
  color: var(--gd-color-text);
  flex: 1;
}

.fcb__stats {
  display: flex;
  gap: 8px;
  font-size: 12px;
  font-family: var(--font-mono, "SF Mono", Consolas, monospace);
}

.fcb__chevron {
  color: var(--gd-color-text-gray);
  transition: transform 0.2s ease;
  flex-shrink: 0;
}

.fcb__chevron.is-open {
  transform: rotate(180deg);
}

.fcb__added {
  color: var(--gd-color-success);
}

.fcb__removed {
  color: var(--gd-color-danger);
}

.fcb__list {
  border-top: 1px solid var(--gd-color-border);
  padding: 4px 0;
}

.fcb__file-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  min-width: 0;
  cursor: pointer;
  transition: background 0.15s;
}

.fcb__file-row:hover {
  background: var(--gd-color-field-bg-hover);
}

.fcb__file-path {
  font-size: 13px;
  /* 整数行高：同上，13px 字号的继承行高是 19.5px */
  line-height: 20px;
  color: var(--gd-color-text);
  font-weight: 500;
  white-space: nowrap;
  /* 文件名可收缩并省略：默认 min-width:auto 会锁在内容宽度，长文件名/长目录
     互相顶宽，把整行撑出卡片 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 文件名＝「打开文件」入口：用链接样式提示（hover 主题色 + 下划线），不加 tooltip；
   行的其余部分（目录/增删统计/空白）仍是「编辑记录」入口 */
.fcb__file-path.is-link {
  cursor: pointer;
}

.fcb__file-path.is-link:hover {
  color: var(--gd-color-primary);
  text-decoration: underline;
}

.fcb__file-dir {
  font-size: 12px;
  color: var(--gd-color-text-disabled);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

.fcb__file-stats {
  display: flex;
  gap: 8px;
  font-size: 12px;
  font-family: var(--font-mono, "SF Mono", Consolas, monospace);
  flex-shrink: 0;
}

/* 展开动画 */
.fcb-expand-enter-active,
.fcb-expand-leave-active {
  transition: all 0.2s ease;
  max-height: 500px;
  opacity: 1;
}

.fcb-expand-enter-from,
.fcb-expand-leave-to {
  max-height: 0;
  opacity: 0;
}
</style>
