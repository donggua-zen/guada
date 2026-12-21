<template>
    <teleport to="body">
        <transition name="popover-fade">
            <div v-if="show" ref="popoverRef"
                class="gd-popover fixed rounded-(--gd-size-dialog-rounded-radius) border border-white/40 dark:border-white/10 shadow-[0_0_16px_rgba(0,0,0,0.10)] dark:shadow-[0_0_8px_rgba(0,0,0,0.4)] overflow-hidden flex flex-col z-(--gd-z-popover) pointer-events-auto px-1 py-1 bg-(--gd-color-surface)/70 backdrop-blur-xl backdrop-saturate-150"
                :class="popperClass" :style="popoverStyle" @click.stop
                @mouseenter="$emit('mouseenter', $event)" @mouseleave="$emit('mouseleave', $event)">
                <!-- Header 槽位 -->
                <div v-if="$slots.header" class="">
                    <slot name="header"></slot>
                </div>
                <!-- 默认内容 -->
                <div class="popover-content">
                    <slot></slot>
                </div>
            </div>
        </transition>
    </teleport>
</template>
<style scoped>
.popover-content {
    overflow-y: auto;
}
</style>
<script setup lang="ts">
import { computed, ref, watch, nextTick, onUnmounted, type CSSProperties } from 'vue'

interface Props {
    show: boolean
    width?: number | string
    maxHeight?: number | string
    popperClass?: string
    anchorEl?: HTMLElement | null
    /** 直接指定 fixed 坐标 { left, top }，跳过自动定位 */
    position?: { left: number; top: number } | null
    /** position 模式下生效：把该选择器命中的第一个元素（子菜单首行）顶边对齐到 position.top。
     *  弹窗内部首行之前还有内边距/分组标题等留白，按外框对齐会让首行明显低于触发项 */
    alignItemSelector?: string
    /** 为 true 时暂停"点击外部/Esc 关闭"（面板内有 teleport 到 body 的子弹窗/确认框时使用） */
    pauseAutoClose?: boolean
    /** 水平对齐方式：center 以锚点居中（默认，原有行为）；start 左缘对齐锚点（GdSelect 等选择面板用） */
    align?: 'center' | 'start'
    /** 垂直方向偏好：默认 false=优先向上（输入区工具菜单的历史行为）；
     *  true=优先向下（GdSelect 等表单选择面板，与原生 select 阅读方向一致），
     *  仅在下方空间不足时才向上翻转 */
    preferBelow?: boolean
    /** 与锚点的垂直间距（px），默认 8；表单选择面板可收紧到 4 */
    spacing?: number
    /** 水平展开方向：auto=锚点上方/下方；right=锚点右侧（右侧空间不足时回退 auto） */
    placement?: 'auto' | 'right'
}

const props = withDefaults(defineProps<Props>(), {
    show: false,
    width: 320,
    maxHeight: 400,
    popperClass: '',
    anchorEl: null,
    position: null,
    alignItemSelector: '',
    pauseAutoClose: false,
    align: 'center',
    preferBelow: false,
    spacing: 8,
    placement: 'auto',
})

const emit = defineEmits<{
    'update:show': [value: boolean]
    mouseenter: [event: MouseEvent]
    mouseleave: [event: MouseEvent]
}>()

const popoverRef = ref<HTMLElement | null>(null)
const positionStyle = ref<CSSProperties>({})
let resizeObserver: ResizeObserver | null = null

// 计算并更新位置
const updatePosition = () => {
    // 外部给定首选锚点（级联菜单）：按实测尺寸做视口收缩。
    // 调用方只负责"贴在触发项哪一侧、与触发项顶边对齐"，它拿不到渲染后的真实高度；
    // 若由调用方按假定高度收缩，矮菜单会被顶到离触发项很远的视口边缘
    if (props.position) {
        const popoverElement = popoverRef.value
        let left = props.position.left
        let top = props.position.top

        if (popoverElement) {
            const width = popoverElement.offsetWidth
            const height = popoverElement.offsetHeight

            // 首行对齐：减掉首行之前的内边距/分组标题留白，让首行与触发项同高（偏移量与坐标无关）
            if (props.alignItemSelector) {
                const firstItem = popoverElement.querySelector(props.alignItemSelector)
                if (firstItem) {
                    top -= firstItem.getBoundingClientRect().top - popoverElement.getBoundingClientRect().top
                }
            }

            left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - width - 8))
            top = Math.min(Math.max(8, top), Math.max(8, window.innerHeight - height - 8))
        }

        positionStyle.value = {
            position: 'fixed',
            left: `${left}px`,
            top: `${top}px`,
            bottom: 'auto'
        }
        return
    }

    if (!props.anchorEl || !popoverRef.value) return

    const rect = props.anchorEl.getBoundingClientRect()
    const popoverElement = popoverRef.value

    // 同步测量并定位：调用方已 await nextTick，DOM 已挂载，offsetHeight 可直接读。
    // 不能用 requestAnimationFrame 包裹——后台/节流标签页 rAF 会被挂起，
    // 面板会停在未定位的默认位置（视口底部）
    {
        const actualHeight = popoverElement.offsetHeight
        // 用实测宽度而不是 props.width：元素可能被 max-width 收缩（移动端视口兜底），
        // 拿声明宽度做边界计算会让"右移量"偏小，面板右缘仍溢出
        const popoverWidth = popoverElement.offsetWidth
            || (typeof props.width === 'number' ? props.width : 320)
        const spacing = props.spacing

        // 优先向右展开（侧边栏「更多」等）：贴着锚点右侧，纵向与锚点顶部对齐；
        // 右侧剩余空间不够时继续走下面的上方/下方逻辑，窄屏自动回退。
        if (props.placement === 'right') {
            const rightLeft = rect.right + spacing
            if (rightLeft + popoverWidth <= window.innerWidth - 10) {
                const top = Math.min(
                    Math.max(10, rect.top),
                    Math.max(10, window.innerHeight - actualHeight - 10),
                )
                delete popoverElement.dataset.showAbove
                popoverElement.dataset.placement = 'right'
                positionStyle.value = {
                    position: 'fixed',
                    left: `${rightLeft}px`,
                    top: `${top}px`,
                    bottom: 'auto'
                }
                return
            }
        }
        delete popoverElement.dataset.placement

        // 计算水平位置：start 左缘对齐锚点，center 以按钮为中心对齐（默认）
        let left = props.align === 'start'
            ? rect.left
            : rect.left + (rect.width / 2) - (popoverWidth / 2)

        // 边界检查：确保不超出视口左右边界
        const viewportWidth = window.innerWidth
        if (left < 10) {
            left = 10
        } else if (left + popoverWidth > viewportWidth - 10) {
            left = viewportWidth - popoverWidth - 10
        }

        // 计算垂直位置：preferBelow=false 时优先向上（输入区工具菜单的历史行为），
        // =true 时优先向下（GdSelect 表单面板）；两侧都放不下时取空间更大的一侧
        const spaceAbove = rect.top
        const spaceBelow = window.innerHeight - rect.bottom

        let showAbove: boolean

        if (props.preferBelow) {
            if (spaceBelow >= actualHeight + spacing) {
                showAbove = false
            } else if (spaceAbove >= actualHeight + spacing) {
                showAbove = true
            } else {
                showAbove = spaceBelow < spaceAbove
            }
        } else if (spaceAbove >= actualHeight + spacing) {
            showAbove = true
        } else if (spaceBelow >= actualHeight + spacing) {
            showAbove = false
        } else {
            showAbove = spaceAbove > spaceBelow
        }

        // 方向暴露给模板：进出场动画按弹出方向反演位移（下方弹出→从上 4px 落下；上方→从下 4px 升起）
        popoverElement.dataset.showAbove = showAbove ? 'true' : 'false'

        if (showAbove) {
            // 上方：用 bottom 定位，高度变化时底部不变，不跳动
            positionStyle.value = {
                position: 'fixed',
                left: `${left}px`,
                bottom: `${window.innerHeight - rect.top + spacing}px`,
                top: 'auto'
            }
        } else {
            // 下方：用 top 定位
            positionStyle.value = {
                position: 'fixed',
                left: `${left}px`,
                top: `${rect.bottom + spacing}px`,
                bottom: 'auto'
            }
        }
    }
}

// 处理全局点击事件 - 点击外部关闭弹窗
const handleGlobalClick = (e: MouseEvent) => {
    if (!props.show) return

    // 子弹窗/确认框打开期间冻结自动关闭
    if (props.pauseAutoClose) return

    const target = e.target as HTMLElement

    // 如果点击在弹窗内部，不关闭
    if (popoverRef.value && popoverRef.value.contains(target)) {
        return
    }

    // 如果点击在锚点元素上，不关闭（避免触发 toggle 后立即关闭）
    if (props.anchorEl && props.anchorEl.contains(target)) {
        return
    }

    // 如果有 position（级联模式），检查是否在触发元素上
    if (props.position) {
        // 级联模式下点击外部直接关闭
        if (popoverRef.value && popoverRef.value.contains(target)) return
    }

    // 否则关闭弹窗
    emit('update:show', false)
}

// 处理 Esc 键关闭弹窗
const handleEscKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && props.show && !props.pauseAutoClose) {
        emit('update:show', false)
    }
}

// 计算弹窗位置和样式
const popoverStyle = computed(() => {
    const style: CSSProperties = {
        width: typeof props.width === 'number' ? `${props.width}px` : props.width,
        maxHeight: typeof props.maxHeight === 'number' ? `${props.maxHeight}px` : props.maxHeight
    }

    // 合并动态位置
    return { ...style, ...positionStyle.value }
})

// 处理窗口 resize 和 scroll 事件，更新位置
const handleWindowEvent = (e: Event) => {
    if (!props.show) return
    // 如果 scroll 事件来自弹窗内部，忽略
    // scroll 事件不冒泡，但捕获阶段可以拦截
    const target = e.target as HTMLElement
    if (popoverRef.value && popoverRef.value.contains(target)) return
    updatePosition()
}

// 监听可见性变化，统一管理所有副作用
watch(() => props.show, async (newVal) => {
    if (newVal) {
        // DOM 更新后计算位置
        await nextTick()
        updatePosition()

        // 监听内容尺寸变化，自动重新定位
        if (popoverRef.value && !resizeObserver) {
            resizeObserver = new ResizeObserver(() => {
                if (props.show) updatePosition()
            })
            resizeObserver.observe(popoverRef.value)
        }

        // 延迟添加监听器，避免立即触发关闭
        await nextTick()
        document.addEventListener('click', handleGlobalClick, true)
        document.addEventListener('keydown', handleEscKey)
        window.addEventListener('resize', handleWindowEvent)
        window.addEventListener('scroll', handleWindowEvent, true)
    } else {
        // 移除所有监听器
        if (resizeObserver) {
            resizeObserver.disconnect()
            resizeObserver = null
        }
        document.removeEventListener('click', handleGlobalClick, true)
        document.removeEventListener('keydown', handleEscKey)
        window.removeEventListener('resize', handleWindowEvent)
        window.removeEventListener('scroll', handleWindowEvent, true)
    }
})

// 组件卸载时清理监听器
onUnmounted(() => {
    if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
    }
    document.removeEventListener('click', handleGlobalClick, true)
    document.removeEventListener('keydown', handleEscKey)
    window.removeEventListener('resize', handleWindowEvent)
    window.removeEventListener('scroll', handleWindowEvent, true)
})
</script>

<style scoped>
/* 进出场：opacity + 按弹出方向的 4px 位移（方向由 updatePosition 写入 data-show-above）。
   只过渡这两个属性，定位用的 left/top/bottom 不参与 */
.popover-fade-enter-active,
.popover-fade-leave-active {
    transition: opacity var(--gd-motion-duration-base) var(--gd-motion-ease-out),
        transform var(--gd-motion-duration-base) var(--gd-motion-ease-out);
}

/* 下方弹出：从锚点方向（上方 -4px）落下；leave 反向收回 */
.popover-fade-enter-from[data-show-above="false"],
.popover-fade-leave-to[data-show-above="false"] {
    opacity: 0;
    transform: translateY(-4px);
}

/* 上方弹出：从锚点方向（下方 +4px）升起 */
.popover-fade-enter-from[data-show-above="true"],
.popover-fade-leave-to[data-show-above="true"] {
    opacity: 0;
    transform: translateY(4px);
}

/* position 模式（级联菜单）未标 data-show-above：退化为纯淡入淡出 */
.popover-fade-enter-from:not([data-show-above]),
.popover-fade-leave-to:not([data-show-above]) {
    opacity: 0;
}

/* 向右展开：从侧栏方向轻微滑入（覆盖上面的上下位移动画） */
.popover-fade-enter-from[data-placement="right"],
.popover-fade-leave-to[data-placement="right"] {
    opacity: 0;
    transform: translateX(-4px);
}

/* 移动端适配：宽度不得超过视口。
   （此前选择器写成已不存在的 .custom-popover，规则从未生效，
   固定 width="373" 的弹窗在 360px 级视口上右侧被裁掉） */
@media (max-width: 768px) {
    .gd-popover {
        max-width: calc(100vw - 20px);
        max-height: 50vh;
    }
}
</style>
