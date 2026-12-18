<template>
    <div class="gd-view-switch" :data-size="size" :data-value="modelValue" role="tablist"
        @keydown.left.prevent="move(-1)" @keydown.right.prevent="move(1)">
        <span class="gd-view-switch__indicator" :style="indicatorStyle" aria-hidden="true"></span>
        <button v-for="(item, index) in items" :key="item.value" :ref="el => setButton(index, el)"
            type="button" role="tab" :aria-selected="modelValue === item.value"
            :tabindex="modelValue === item.value ? 0 : -1" class="gd-view-switch__item"
            :class="{ 'is-active': modelValue === item.value }" @click="emit('update:modelValue', item.value)">
            <component :is="item.icon" v-if="item.icon" class="gd-view-switch__icon" />
            <span class="gd-view-switch__label">{{ item.label }}</span>
            <span v-if="item.badge" class="gd-view-switch__badge">{{ item.badge }}</span>
        </button>
    </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Component, type ComponentPublicInstance } from 'vue'

defineOptions({ name: 'GdViewSwitch' })

export interface GdViewSwitchItem {
    value: string
    label: string
    /** 可选图标；无图标时保持原侧栏的尺寸。 */
    icon?: Component
    /** 可选角标（数字或短文案）；0 / 空不渲染 */
    badge?: number | string
}

const props = withDefaults(defineProps<{
    modelValue: string
    items: GdViewSwitchItem[]
    /** small：24px 项高；medium：26px 项高。容器另含上下各 2px 内距。 */
    size?: 'small' | 'medium'
}>(), { size: 'medium' })
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const buttons = ref<HTMLElement[]>([])
const indicatorStyle = ref<Record<string, string>>({ opacity: '0' })
let disposed = false

function setButton(index: number, el: Element | ComponentPublicInstance | null) {
    if (el instanceof HTMLElement) buttons.value[index] = el
    else delete buttons.value[index]
}
function measure() {
    const index = props.items.findIndex(item => item.value === props.modelValue)
    const el = index >= 0 && index < props.items.length ? buttons.value[index] : null
    indicatorStyle.value = el
        ? { width: `${Math.round(el.offsetWidth)}px`, transform: `translateX(${Math.round(el.offsetLeft)}px)`, opacity: '1' }
        : { opacity: '0' }
}
async function remeasure() {
    await nextTick()
    if (!disposed) measure()
}
onMounted(() => {
    void remeasure()
    window.addEventListener('resize', measure)
})
onBeforeUnmount(() => {
    disposed = true
    window.removeEventListener('resize', measure)
})
// 本地化标签原位更新也需重测；post 保证按钮 DOM / refs 已更新，
// 避免 pre watcher 再 await nextTick 带来的额外一轮延迟。
watch([() => props.modelValue, () => props.items, () => props.size], measure, { deep: true, flush: 'post' })
function move(step: number) {
    const index = props.items.findIndex(item => item.value === props.modelValue)
    if (index < 0 || props.items.length < 2) return
    const next = (index + step + props.items.length) % props.items.length
    emit('update:modelValue', props.items[next].value)
    buttons.value[next]?.focus()
}
</script>

<style scoped>
.gd-view-switch {
    --view-switch-item-height: 26px;
    --view-switch-item-padding: 10px;
    --view-switch-font-size: var(--gd-size-text-sm);
    position: relative;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background-color: var(--gd-color-sidebar-bg-active);
    flex: 0 0 auto;
}
.gd-view-switch[data-size='small'] {
    --view-switch-item-height: 24px;
    --view-switch-item-padding: 8px;
    --view-switch-font-size: calc(var(--gd-size-text-sm) - 2px);
}
.gd-view-switch__indicator {
    position: absolute;
    top: 2px;
    left: 0;
    height: var(--view-switch-item-height);
    border-radius: 6px;
    background-color: var(--gd-color-surface);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    pointer-events: none;
    transition: transform var(--gd-motion-duration-base) var(--gd-motion-ease-spring),
        width var(--gd-motion-duration-base) var(--gd-motion-ease-spring), opacity var(--gd-motion-duration-fast) ease;
}
.gd-view-switch__item {
    position: relative;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: var(--view-switch-item-height);
    padding: 0 var(--view-switch-item-padding);
    border: 0;
    border-radius: 6px;
    background: transparent;
    cursor: pointer;
    font-size: var(--view-switch-font-size);
    line-height: 18px;
    color: var(--gd-color-text-gray);
    transition: color 0.15s;
    flex: 0 0 auto;
    white-space: nowrap;
}
.gd-view-switch__item:hover { color: var(--gd-color-text); }
.gd-view-switch__item.is-active { color: var(--gd-color-text); font-weight: 500; }
.gd-view-switch__icon { width: 14px; height: 14px; flex: none; }
/* 角标：浅底深字（方案 C），紧贴 label 右侧 */
.gd-view-switch__badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 9px;
    background-color: #fee2e2;
    color: #dc2626;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}
</style>
