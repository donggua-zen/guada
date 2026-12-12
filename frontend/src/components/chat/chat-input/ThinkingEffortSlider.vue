<template>
  <section v-if="options.length" class="thinking-effort-slider">
    <div class="effort-heading">
      <span>{{ t('chat.input.reasoningEffort') }}</span>
      <span class="effort-value" aria-live="polite">{{ currentLabel }}</span>
    </div>
    <div v-if="options.length > 1" class="effort-control" :style="activityStyle"
      :class="{ 'is-disabled': disabled, 'is-off': isOff, 'is-highest': isHighest }">
      <!-- 视觉层和原生 range 共用 24px thumb 行程，首尾、刻度与命中区保持一致。 -->
      <div class="effort-track" aria-hidden="true">
        <div class="effort-fill" :style="{ width: fillWidth }">
          <div class="effort-gradient"></div>
        </div>
        <!-- 动效覆盖轨道：最低档填充被 thumb 遮住时，仍能看见轻微活动。 -->
        <div v-if="!isOff" class="effort-bubbles">
          <i v-for="bubble in activeBubbles" :key="bubble.left"
            :style="{
              top: `${bubble.top}%`, animationDelay: `${bubble.delay * activityDuration}s`,
              '--effort-breath-delay': `${bubble.delay * 3}s`,
              '--effort-breath-duration': `${(2.2 + bubble.top / 100).toFixed(2)}s`,
            }"></i>
        </div>
      </div>
      <div class="effort-stops" aria-hidden="true">
        <span v-for="(option, index) in options" :key="option" class="effort-stop"
          :class="{ 'is-filled': !isOff && index <= previewIndex }"
          :style="{ left: `${index / (options.length - 1) * 100}%` }"></span>
      </div>
      <div class="effort-thumb" aria-hidden="true" :style="{ left: thumbLeft }"></div>
      <input type="range" class="effort-range" min="0" :max="options.length - 1" step="1"
        :value="previewIndex" :disabled="disabled" :aria-label="t('chat.input.reasoningEffort')"
        :aria-valuetext="currentLabel" :aria-valuenow="previewIndex" aria-orientation="horizontal"
        @input="onInput" @change="onChange" @pointerdown="onPointerDown" @pointerup="onPointerUp"
        @pointercancel="cancelPreview" @keydown="onKeyDown" @keyup="onKeyUp" @blur="onBlur" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { getThinkingEffortLabel } from '@/utils/modelUtils'

const props = withDefaults(defineProps<{
  options: string[]
  modelValue: string
  disabled?: boolean
  /** 未显式选择过时，允许用户把当前默认档固定下来。 */
  explicit?: boolean
}>(), { disabled: false, explicit: true })

const emit = defineEmits<{
  change: [effort: string]
  'interaction-start': []
}>()
const { t } = useI18n()
const previewIndex = ref(0)
let lastSubmitted = props.explicit ? props.modelValue : undefined
let keyboardActive = false
let touched = false
const navigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

const currentEffort = computed(() => props.options[previewIndex.value])
const currentLabel = computed(() => getThinkingEffortLabel(currentEffort.value ?? props.modelValue))
const progress = computed(() => props.options.length > 1 ? previewIndex.value / (props.options.length - 1) : 0)
const thumbLeft = computed(() => `calc((100% - 24px) * ${progress.value})`)
const isOff = computed(() => currentEffort.value === 'none')
const isHighest = computed(() => !isOff.value && previewIndex.value === props.options.length - 1)
const fillWidth = computed(() => isOff.value ? '0px' : `calc(12px + (100% - 24px) * ${progress.value})`)
const bubbles = [
  { left: 7, top: 52, delay: -0.33 }, { left: 29, top: 30, delay: -0.13 },
  { left: 53, top: 42, delay: -0.53 }, { left: 84, top: 58, delay: -0.43 },
  { left: 17, top: 72, delay: -0.9 }, { left: 65, top: 77, delay: -0.27 },
  { left: 41, top: 64, delay: -0.7 }, { left: 73, top: 25, delay: -0.8 },
  { left: 93, top: 36, delay: -0.2 }, { left: 36, top: 50, delay: -0.6 },
]
// 按当前模型的非关闭档位归一化；none 不占用活跃度，纯开关模型用中等动效。
const activity = computed(() => {
  if (isOff.value) return 0
  const levels = props.options.filter(effort => effort !== 'none')
  if (levels.length <= 1) return 0.5
  return Math.max(0, levels.indexOf(currentEffort.value ?? '')) / (levels.length - 1)
})
const activityDuration = computed(() => 6.8 - activity.value * 4.5)
const activeBubbles = computed(() => bubbles.slice(0, 4 + Math.round(activity.value * 6)))
const activityStyle = computed(() => ({
  '--effort-activity-duration': `${activityDuration.value.toFixed(2)}s`,
  '--effort-bubble-size': `${(2.7 + activity.value * 0.8).toFixed(2)}px`,
  '--effort-bubble-opacity': (0.5 + activity.value * 0.3).toFixed(2),
  '--effort-bubble-travel': `${(1 + activity.value * 2).toFixed(2)}px`,
}))

function cancelPreview() {
  keyboardActive = false
  touched = false
  previewIndex.value = Math.max(0, props.options.indexOf(props.modelValue))
}

// 外部值/能力变化优先于尚未提交的预览；初始化不会被当作用户选择。
watch(() => [props.modelValue, props.options.slice(), props.disabled, props.explicit] as const, () => {
  lastSubmitted = props.explicit ? props.modelValue : undefined
  cancelPreview()
}, { immediate: true, flush: 'sync' })

function readIndex(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) {
    previewIndex.value = Math.max(0, Math.min(props.options.length - 1, Math.round(value)))
  }
}

function commit() {
  if (props.disabled || !touched) return
  const effort = currentEffort.value
  touched = false
  if (effort !== undefined && effort !== lastSubmitted) {
    lastSubmitted = effort
    emit('change', effort)
  }
}

function onInput(event: Event) {
  if (props.disabled) return
  touched = true
  readIndex(event)
}

function onChange(event: Event) {
  if (props.disabled || !touched) return
  readIndex(event)
  // 原生 range 的键盘 change 会在每次 keydown 触发，等 keyup 再提交。
  // 鼠标在控件外松手也会产生 change，不能依赖 input 收到 pointerup。
  if (!keyboardActive) commit()
}

function onPointerDown() {
  if (props.disabled) return
  touched = true
  emit('interaction-start')
}

function onPointerUp(event: PointerEvent) {
  if (props.disabled || !touched) return
  readIndex(event)
  commit()
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    cancelPreview()
  } else if (!props.disabled && navigationKeys.has(event.key)) {
    keyboardActive = true
    touched = true
    emit('interaction-start')
  }
}

function onKeyUp(event: KeyboardEvent) {
  if (!navigationKeys.has(event.key)) return
  keyboardActive = false
  commit()
}

function onBlur() {
  keyboardActive = false
  commit()
}
</script>

<style scoped>
.thinking-effort-slider {
  padding: 8px;
  color: var(--gd-color-text);
  --effort-fill-color: var(--gd-color-success);
  --effort-gradient-end: #009dff;
}
.effort-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 12px;
}
.effort-value { color: var(--gd-color-text-gray); }
.effort-control { position: relative; height: 32px; }
.effort-track {
  position: absolute;
  inset: 6px 0;
  overflow: hidden;
  border-radius: 999px;
  background: var(--gd-color-field-bg-hover);
}
.effort-fill {
  position: relative;
  height: 100%;
  overflow: hidden;
  border-radius: inherit;
  background: var(--effort-fill-color);
  transition: width 120ms ease-out;
}
.effort-gradient {
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, var(--effort-fill-color), var(--effort-gradient-end));
  opacity: 0;
  transition: opacity 200ms ease-out;
}
.is-highest .effort-gradient { opacity: 1; }
.effort-stops { position: absolute; inset: 0 12px; }
.effort-stop {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--gd-color-text-disabled);
  transform: translate(-50%, -50%);
}
.effort-stop.is-filled { background: rgb(255 255 255 / 40%); }
.effort-thumb {
  position: absolute;
  top: 4px;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 4px rgb(0 0 0 / 18%);
  transition: left 120ms ease-out;
}
.effort-track, .effort-stops, .effort-thumb { pointer-events: none; }
.effort-range {
  position: relative;
  display: block;
  width: 100%;
  height: 32px;
  padding: 0;
  margin: 0;
  appearance: none;
  background: transparent;
  cursor: pointer;
  border-radius: 999px;
  touch-action: pan-y;
}
.effort-range:focus-visible { outline: 2px solid var(--gd-color-primary); outline-offset: 2px; }
.effort-range::-webkit-slider-runnable-track { height: 32px; background: transparent; }
.effort-range::-webkit-slider-thumb {
  appearance: none;
  width: 24px;
  height: 24px;
  margin-top: 4px;
  border: 0;
  border-radius: 50%;
  background: transparent;
}
.effort-range::-moz-range-track { height: 32px; background: transparent; }
.effort-range::-moz-range-progress { background: transparent; }
.effort-range::-moz-range-thumb { width: 24px; height: 24px; border: 0; border-radius: 50%; background: transparent; }
.is-disabled { opacity: 0.5; }
.is-disabled .effort-range { cursor: not-allowed; }
.effort-bubbles { position: absolute; inset: 0; overflow: hidden; }
.effort-bubbles i {
  position: absolute;
  left: -6px;
  /* 动画载体与轨道等宽，translateX(100%) 才是穿过整条轨道，而非移动一个点的宽度。 */
  width: calc(100% + 12px);
  height: var(--effort-bubble-size);
  animation: effort-flow var(--effort-activity-duration) linear infinite;
}
.effort-bubbles i::after {
  content: '';
  display: block;
  width: var(--effort-bubble-size);
  height: 100%;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 1px rgb(255 255 255 / 30%);
  /* 呼吸与外层流动分离，错峰明暗/缩放，不改变粒子前进速度。 */
  animation: effort-breathe var(--effort-breath-duration) ease-in-out var(--effort-breath-delay) infinite;
}
@keyframes effort-breathe {
  0%, 100% { transform: scale(0.8); opacity: 0.6; }
  50% { transform: scale(1); opacity: 1; }
}
@keyframes effort-flow {
  0% {
    transform: translate(0, 0);
    opacity: 0;
  }
  12% { opacity: var(--effort-bubble-opacity); }
  50% {
    transform: translate(50%, calc(-1 * var(--effort-bubble-travel)));
    opacity: var(--effort-bubble-opacity);
  }
  88% { opacity: var(--effort-bubble-opacity); }
  100% {
    transform: translate(100%, 0);
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .effort-fill, .effort-thumb, .effort-gradient { transition: none; }
  .effort-bubbles i, .effort-bubbles i::after { animation: none; }
}
</style>
