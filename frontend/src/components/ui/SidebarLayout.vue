<template>
  <div class="flex relative overflow-hidden" :class="{ 'mobile-drawer-mode': isMobileDrawer }"
    @pointerdown.capture="onPointerDown" @pointerleave="leavePanel" @pointercancel="leavePanel">
    <!-- 遮罩层：仅移动端悬浮抽屉启用时显示（与抽屉容器同级 1500，低于 GdDialog 遮罩 2000） -->
    <div v-if="isMobileDrawer && sidebarVisible" class="absolute inset-0 bg-black opacity-40"
      style="z-index: 1500"
      @click="$emit('update:sidebarVisible', false)"></div>
    <!-- 侧边栏容器 -->
    <!-- 并排时保持在内容卡片下方；临时展开只抬升零宽容器，移动端仍走原抽屉。 -->
    <div :class="[
      'h-full relative transform transition-all duration-300 ease-in-out justify-content-end shrink-0 isolate',
      isMobileDrawer ? 'max-lg:absolute' : '',
      { 'sidebar-resizing': isResizing, 'sidebar-previewable': canPreview,
        'sidebar-previewing': previewing, 'sidebar-docking': dockingPreview }
    ]" :style="{
          width: sidebarContainerWidth,
          maxWidth: sidebarContainerWidth,
          minWidth: sidebarContainerWidth,
          zIndex: isMobileDrawer ? 1500 : undefined
        }">
      <div ref="panel" class="sidebar-panel absolute right-0 h-full"
        :inert="sidebarVisible === false && !previewing ? true : undefined"
        @pointerenter="enterPanel" @pointerleave="leavePanel"
        :style="{ width: panelWidth }">
        <slot name="sidebar" :sidebar-visible="sidebarVisible" :previewing="previewing" :dismiss="dismiss" />
      </div>

      <!-- 折叠展开按钮：仅显式开启时渲染。移动端抽屉不显示——标题栏左上角按钮
           已实现同一功能，边缘把手悬浮在内容左缘碍事；关闭抽屉可点遮罩或选中条目 -->
      <button v-if="showToggleButton" @click="$emit('update:sidebarVisible', !sidebarVisible)"
        class="absolute  top-1/2 right-0 transition-all transform -translate-y-1/2 w-4 h-16 flex items-center justify-center bg-(--gd-color-surface) dark:bg-gray-800 shadow-sm hover:bg-(--gd-color-surface-hover) focus:outline-none z-10  border-(--gd-color-surface-border) dark:border-gray-800 dark:hover:bg-gray-600"
        v-tooltip="sidebarVisible ? '折叠侧边栏' : '展开侧边栏'"
        :class="sidebarVisible ? 'translate-x-1/2 rounded-lg border' : 'translate-x-full rounded-lg border'">
        <slot name="toggle-icon" :sidebar-visible="sidebarVisible">
          <component :is="sidebarVisible ? ArrowLeftTwotone : ArrowRightTwotone"
            class="text-gray-600 dark:text-gray-200" />
        </slot>
      </button>

      <!-- 拖拽调宽把手：并排布局（含小窗）且未折叠时显示。整条落在侧栏一侧（不再外探半个跨到内容卡上）：
           外探版本要跨到卡片上去，z-index 得压过整张卡片——而卡片层叠上下文里的模态浮层
           （插件把弹窗渲染在 .content-card 里，fixed 也被困在该上下文里）永远比卡片外的层低，
           表现为弹窗打开后把手竖线仍浮在遮罩上、还能拖动。现在把手在侧栏容器内（容器已 isolate，
           z-10 只在容器内生效）高于侧栏内容、低于卡片，遮罩一盖就不响应。 -->
      <div v-if="resizable && sidebarVisible"
        class="sidebar-resize-handle absolute top-0 bottom-0 right-0 z-10 w-1.5 cursor-col-resize"
        :class="{ 'sidebar-resize-handle--active': isResizing }" @mousedown="handleResizeMouseDown"
        @dblclick="handleResizeReset"></div>
    </div>

    <!-- 主体内容 -->
    <div class="h-full flex-1 min-w-0">
      <slot name="content" />
    </div>

    <!-- Electron 按 DOM 顺序合并拖窗区，不能靠 z-index 覆盖后面的 PageHeader。
         在内容区之后按悬浮面板实际宽度扣除重叠的标题行；不拦截鼠标，不影响右侧拖窗。 -->
    <div v-if="previewing" aria-hidden="true" class="sidebar-drag-exclusion absolute top-0 left-0 h-10 pointer-events-none"
      :style="{ width: panelWidth }"></div>

    <!-- 拖拽时全屏遮罩：阻止下层 webview/iframe 截获 mousemove 中断拖拽。
         必须留在根 div 内部保持组件单根：Teleport 若作第二根节点会把组件变成
         fragment root，禁用 Vue 的 attribute 透传，外部传入的 class（如
         MainLayout 的 flex-1 撑高度）会静默丢失导致整页塌陷。
         遮罩渲染位置由 Teleport 决定（body），模板里的位置无实际影响 -->
    <Teleport to="body">
      <div v-if="isResizing" class="sidebar-resize-overlay"></div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch, onUnmounted } from "vue";
import { beginResizeActivity, markResizeMoved } from '@/composables/useResizeActivity';
import {
  ChevronLeft16Regular as ArrowLeftTwotone,
  ChevronRight16Regular as ArrowRightTwotone
} from "@vicons/fluent";
import { isMobileDevice } from '@/composables/useDevice'
import { useSidebarPreview } from '@/composables/useSidebarPreview'

/** 移动设备（手机/平板浏览器）：侧栏改为覆盖内容区的悬浮抽屉。
 *  判定基准是设备类型而非窗口宽度——Electron 小窗（700-800px）绝不触发抽屉。
 *  抽屉层 z-index=1500：低于 GdDialog 遮罩（2000），弹窗在抽屉打开时仍正常置顶；
 *  实现方式给抽屉容器与遮罩统一挂 CSS 变量 --sidebar-drawer-z，模板不再写死。 */
const isMobileDrawer = computed(() => isMobileDevice)
// Props 类型化
const props = withDefaults(defineProps<{
  sidebarVisible?: boolean;
  sidebarWidth?: number;
  showToggleButton?: boolean;
  sidebarPosition?: 'left' | 'right';
  /** 仅主会话侧栏使用；设置页和移动抽屉不启用。 */
  hoverPreview?: boolean;
  /** 子菜单或拖拽尚未结束，暂缓离开收起。 */
  previewHeld?: boolean;
  /** @deprecated 抽屉态 z-index 已固定为 1500（低于 GdDialog 遮罩 2000），保留参数避免外部调用报错 */
  zIndex?: number;
  /** 是否启用桌面端拖拽调宽把手 */
  resizable?: boolean;
  /** 拖拽宽度下限（px） */
  minSidebarWidth?: number;
  /** 拖拽宽度上限（px） */
  maxSidebarWidth?: number;
}>(), {
  resizable: false,
  minSidebarWidth: 200,
  maxSidebarWidth: 480,
});

// 计算侧边栏实际位置类 - 类型化
// 拖拽期间读 liveWidth（本地逐帧值），松手后回落 props —— 两者同一时刻只有一个生效，
// 避免拖拽中 props 更新滞后造成「把手跟手、面板不跟手」的割裂
const effectiveSidebarWidth = computed(() => liveWidth.value ?? props.sidebarWidth ?? 278);

const sidebarContainerWidth = computed((): string => {
  if (props.sidebarVisible === false)
    return '0';
  const width = effectiveSidebarWidth.value;
  return width < 0 ? '100%' : width + 'px';
});

// Emits 类型化
const emit = defineEmits<{
  'update:sidebarVisible': [value: boolean]
  toggle: []
  'update:sidebarWidth': [value: number]
}>();

// 悬浮不改 sidebarVisible 和容器宽度，所以不会触发下方聊天区的尺寸调整逻辑。
const canPreview = computed(() => props.hoverPreview === true && !isMobileDrawer.value
  && props.sidebarPosition !== 'right' && props.sidebarVisible === false);
const panelWidth = computed(() => effectiveSidebarWidth.value < 0 ? '100vw' : `${effectiveSidebarWidth.value}px`);
const panel = useTemplateRef<HTMLElement>('panel');
const { previewing, dismiss, enterPanel, leavePanel, onPointerDown } =
  useSidebarPreview(panel, canPreview, () => !!props.previewHeld);
const dockingPreview = ref(false);
watch(() => props.hoverPreview, dismiss);

// ==================== 开合动画的调整态 ====================

/**
 * 侧栏开合的宽度过渡（模板上的 `duration-300`）会让整个内容区逐帧重排。
 * 把它挂进与拖分割条同一套调整态，动画期间自动获得：
 * - `html.gd-resizing`：暂停 shimmer / spin / pulse、关掉 backdrop-blur；
 * - `html.gd-resizing-moved`：冻结回合高度 + 离屏回合 content-visibility。
 *
 * 320ms = 300ms 过渡 + 20ms 余量；常量与模板类名绑在同一文件，改动画时长要同步改这里。
 * 连续快速开关复用同一张票据、只续期，避免动画中途解冻再重冻。
 */
const SIDEBAR_TOGGLE_DEGRADE_MS = 320;

let sidebarToggleRelease: (() => void) | null = null;
let sidebarToggleTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => props.sidebarVisible,
  (visible) => {
    // 悬浮转固定时面板保持在原位，只让内容区向右让开。
    dockingPreview.value = !!visible && previewing.value;
    dismiss();
    // 移动端是覆盖式抽屉：内容区宽度不变，冻结/cv 没有收益
    if (isMobileDrawer.value) return;

    if (!sidebarToggleRelease) {
      // watch 默认 pre：先冻住旧宽度下的回合高度，再让宽度过渡开始，
      // 首帧不会因为 content-visibility 首次生效而塌陷。
      sidebarToggleRelease = beginResizeActivity();
      markResizeMoved();
    }

    if (sidebarToggleTimer !== null) clearTimeout(sidebarToggleTimer);
    sidebarToggleTimer = setTimeout(() => {
      sidebarToggleTimer = null;
      dockingPreview.value = false;
      sidebarToggleRelease?.();
      sidebarToggleRelease = null;
    }, SIDEBAR_TOGGLE_DEGRADE_MS);
  },
);

// ==================== 拖拽调宽 ====================

/** 双击把手重置的默认宽度（MainLayout 历史固定值） */
const DEFAULT_SIDEBAR_WIDTH = 285;

const isResizing = ref(false);
let resizeStartX = 0;
let resizeStartWidth = 0;
let resizeRafId: number | null = null;
let pendingResizeEvent: MouseEvent | null = null;
/** 拖拽期间持有的全局调整态票据（mouseup / 卸载时归还）。 */
let releaseResizeActivity: (() => void) | null = null;

/**
 * 拖拽期间的实时宽度。
 *
 * 只在本地 ref 里逐帧更新，**不 emit**——emit 会经 MainLayout 打到
 * layoutStore.setSidebarWidth，而 sidebarWidth 是 useStorage 支撑的：每次赋值都
 * 同步 JSON 序列化 + localStorage.setItem + 派发 StorageEvent，等于每帧一次磁盘写。
 * FloatingChatPanel 早已按同一思路绕开（见其 commitSize 注释），这里对齐。
 * 松手时才提交一次，持久化语义不变。
 */
const liveWidth = ref<number | null>(null);

function clampSidebarWidth(width: number): number {
  // max 防御性取不小于 min，避免异常 props 把钳制区间变成空集
  const max = Math.max(props.maxSidebarWidth, props.minSidebarWidth);
  return Math.min(Math.max(Math.round(width), props.minSidebarWidth), max);
}

function applyResizeDelta(e: MouseEvent): void {
  // sidebarPosition 为 right 时把手在左缘，拖拽方向取反
  const dir = (props.sidebarPosition ?? 'left') === 'left' ? 1 : -1;
  const next = clampSidebarWidth(resizeStartWidth + dir * (e.clientX - resizeStartX));
  // 只有真的算出不同宽度才算「已移动」——按下不动时不触发会改布局的降级，
  // 否则侧栏宽度虽然没变，聊天区的离屏回合也会先塌陷一次。
  if (next !== liveWidth.value) markResizeMoved();
  liveWidth.value = next;
}

function handleResizeMouseDown(e: MouseEvent): void {
  e.preventDefault();
  e.stopPropagation();

  isResizing.value = true;
  releaseResizeActivity = beginResizeActivity();
  resizeStartX = e.clientX;
  // 负值是「占满视口」哨兵（见 sidebarContainerWidth），拖拽没有可用的起点宽度：
  // 按上限起步，用户一拖就落到常规区间，不会出现「从 200px 突然跳到满宽」的错觉
  const startWidth = props.sidebarWidth ?? 278;
  resizeStartWidth = startWidth < 0 ? props.maxSidebarWidth : startWidth;
  liveWidth.value = resizeStartWidth;

  document.addEventListener('mousemove', handleResizeMouseMove);
  document.addEventListener('mouseup', handleResizeMouseUp);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}

function handleResizeMouseMove(e: MouseEvent): void {
  pendingResizeEvent = e;
  if (resizeRafId !== null) return;

  resizeRafId = requestAnimationFrame(() => {
    resizeRafId = null;
    if (!pendingResizeEvent) return;
    applyResizeDelta(pendingResizeEvent);
    pendingResizeEvent = null;
  });
}

function handleResizeMouseUp(): void {
  // 先消费尚未被 rAF 消费的最后一次移动，保证落点与松手位置一致
  if (resizeRafId !== null) {
    cancelAnimationFrame(resizeRafId);
    resizeRafId = null;
  }
  if (pendingResizeEvent) {
    applyResizeDelta(pendingResizeEvent);
    pendingResizeEvent = null;
  }

  isResizing.value = false;
  releaseResizeActivity?.();
  releaseResizeActivity = null;
  document.removeEventListener('mousemove', handleResizeMouseMove);
  document.removeEventListener('mouseup', handleResizeMouseUp);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';

  // 松手提交一次：既落盘持久化，也让父组件重新成为宽度的真相来源
  const finalWidth = liveWidth.value;
  liveWidth.value = null;
  if (finalWidth !== null && finalWidth !== (props.sidebarWidth ?? 278)) {
    emit('update:sidebarWidth', finalWidth);
  }
}

/** 双击把手：重置为默认宽度 */
function handleResizeReset(): void {
  emit('update:sidebarWidth', DEFAULT_SIDEBAR_WIDTH);
}

onUnmounted(() => {
  if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
  // 拖拽中被卸载：归还调整态票据，否则 html.gd-resizing 永不摘除
  releaseResizeActivity?.();
  releaseResizeActivity = null;
  document.removeEventListener('mousemove', handleResizeMouseMove);
  document.removeEventListener('mouseup', handleResizeMouseUp);
  // 开合动画未结束就被卸载：同样归还票据，避免 class 残留
  if (sidebarToggleTimer !== null) {
    clearTimeout(sidebarToggleTimer);
    sidebarToggleTimer = null;
  }
  sidebarToggleRelease?.();
  sidebarToggleRelease = null;
});
</script>

<style scoped>
/* isolate 容器本身必须高于浏览器预览层（40），仍低于悬浮聊天（100）、插件和模态框。
   收回时保持层级，避免退场第一帧就被内容卡片盖住。 */
.sidebar-previewable,
.sidebar-docking {
  z-index: 60;
}

.sidebar-drag-exclusion {
  -webkit-app-region: no-drag;
}

.sidebar-previewable > .sidebar-panel {
  transition: transform 180ms var(--gd-motion-ease-out), box-shadow 180ms ease;
  border-radius: 0 var(--gd-layout-card-radius) var(--gd-layout-card-radius) 0;
  overflow: hidden;
  --sidebar-opacity: 1;
  background: var(--gd-color-surface);
}

.sidebar-previewing > .sidebar-panel {
  /* 零宽容器的右缘就是窗口左缘。入场只展开裁剪区域，不让工具按钮横穿鼠标落点。 */
  transform: translateX(100%);
  transition-property: box-shadow;
  animation: sidebar-preview-reveal 180ms var(--gd-motion-ease-out);
  box-shadow: var(--gd-dialog-shadow);
}

@keyframes sidebar-preview-reveal {
  from { clip-path: inset(0 100% 0 0); }
  to { clip-path: inset(0 -48px 0 0); }
}

.sidebar-docking > .sidebar-panel {
  left: 0;
  right: auto;
}

@media (prefers-reduced-motion: reduce) {
  .sidebar-previewable > .sidebar-panel {
    transition: none;
    animation: none;
  }
}

/* 拖拽调宽期间禁用折叠过渡：每次 1px 更新若被 300ms 动画拖住会明显滞后 */
.sidebar-resizing {
  transition: none !important;
}

/* 把手本体只是透明命中区（6px，整条在侧栏一侧），竖线用伪元素贴在侧栏右缘 */
.sidebar-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: 2px;
  border-radius: 1px;
  background-color: transparent;
  transition: background-color 0.2s ease;
}

.sidebar-resize-handle:hover::after,
.sidebar-resize-handle--active::after {
  background-color: var(--gd-color-primary-200);
}

.dark .sidebar-resize-handle:hover::after,
.dark .sidebar-resize-handle--active::after {
  background-color: var(--gd-color-primary-200);
}

/* 拖拽时全屏遮罩，阻止下层元素收到 hover/mousemove */
.sidebar-resize-overlay {
  position: fixed;
  inset: 0;
  z-index: 99999;
  cursor: col-resize;
}

/* 移动端抽屉：覆盖内容区而非并排挤压。模板里 max-lg:absolute 只在小窗（<1024）命中，
   移动平板 ≥1024 或细窄屏兜底为恒 absolute；遮罩与容器同层级（1500），
   低于 GdDialog 遮罩 2000，弹窗浮层不受抽屉开合影响。
   选择器用 .h-full.relative（抽屉容器），不用 nth-child——遮罩按需渲染会改变子序 */
.mobile-drawer-mode>div.h-full.relative {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
}

/* 触屏：抽屉里禁用拖宽把手与 hover 高亮（无鼠标，把手无意义） */
.mobile-drawer-mode .sidebar-resize-handle {
  display: none;
}
</style>