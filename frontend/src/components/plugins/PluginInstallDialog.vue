<template>
  <GdDialog
    :model-value="modelValue"
    size="md"
    :close-on-click-modal="false"
    destroy-on-close
    @update:model-value="(value: boolean) => emit('update:modelValue', value)"
    @open="handleOpen"
  >
    <template #header>
      <span>{{ title }}</span>
    </template>

    <div class="pid-root">
      <!-- 本地安装的输入区（其他入口不传插槽时不渲染） -->
      <slot name="top" />

      <!-- 主状态横幅：始终回答「在做什么 / 成功还是失败 / 需不需要我操作」 -->
      <div v-if="status !== 'idle'" class="pid-status" :class="`pid-status--${tone}`" role="status" aria-live="polite">
        <span class="pid-status__badge" aria-hidden="true">
          <span v-if="status === 'running'" class="pid-spinner"></span>
          <template v-else>{{ glyph }}</template>
        </span>
        <div class="pid-status__body">
          <div class="pid-status__title">{{ statusTitle }}</div>

          <div v-if="status === 'failed'" class="pid-status__reason">
            {{ errorMessage || t('plugins.installDialog.failedFallback') }}
          </div>
          <div v-else-if="status === 'interrupted'" class="pid-status__reason">
            {{ t('plugins.installDialog.interrupted') }}
          </div>
          <div v-else-if="status === 'lost'" class="pid-status__reason">
            {{ t('plugins.installDialog.lost') }}
          </div>
          <div v-else-if="status === 'success'" class="pid-status__reason">
            {{ successHint }}
          </div>
          <div v-else-if="status === 'cancelled'" class="pid-status__reason">
            {{ t('plugins.installDialog.cancelled') }}
          </div>

          <div v-if="status === 'running'" class="pid-status__meta">
            <span v-if="pollState?.kind === 'retrying'" class="pid-meta pid-meta--warn">
              {{ t('plugins.installDialog.pollRetrying', { attempt: pollState.attempt, maxErrors: pollState.maxErrors }) }}
            </span>
            <template v-else>
              <span v-if="elapsedSeconds > 0" class="pid-meta">
                {{ t('plugins.installDialog.elapsed', { seconds: elapsedSeconds }) }}
              </span>
              <span v-if="attemptMeta" class="pid-meta" :class="{ 'pid-meta--warn': attemptOverdue }">
                {{ attemptMeta }}
              </span>
              <span v-if="progress?.percent != null" class="pid-meta">
                {{ t('plugins.installDialog.percent', { percent: progress.percent }) }}
              </span>
              <span v-if="idleSeconds >= 5" class="pid-meta">
                {{ t('plugins.installDialog.noOutput', { seconds: idleSeconds }) }}
              </span>
              <span v-else-if="progress?.attempt && idleSeconds >= 3" class="pid-meta pid-meta--muted">
                {{ t('plugins.installDialog.switchingHint') }}
              </span>
            </template>
          </div>
          <div v-else-if="status === 'success' && elapsedSeconds > 0" class="pid-status__meta">
            <span class="pid-meta">{{ t('plugins.installDialog.elapsed', { seconds: elapsedSeconds }) }}</span>
          </div>
        </div>
      </div>

      <!-- 日志区：默认跟随底部；用户上滚时暂停并出现「回到底部」 -->
      <div class="pid-log-header">
        <span>{{ t('plugins.installDialog.detail') }}</span>
      </div>
      <div class="pid-terminal-shell">
        <div ref="terminalRef" class="pid-terminal" @scroll.passive="onTerminalScroll">
          <div ref="contentRef" class="pid-terminal__content">
            <template v-if="events.length > 0">
              <div
                v-for="(event, index) in events"
                :key="index"
                class="pid-log-line"
                :class="`pid-log-line--${event.level}`"
              >
                <span class="pid-log-line__marker" aria-hidden="true">{{ marker(event.level) }}</span>
                <div class="pid-log-line__body">
                  <span class="pid-log-line__text">{{ event.text }}</span>
                  <details v-if="event.detail" class="pid-log-detail">
                    <summary>{{ t('plugins.installDialog.showDetail') }}</summary>
                    <pre class="pid-log-detail__pre">{{ event.detail }}</pre>
                  </details>
                </div>
              </div>
            </template>
            <span v-else class="pid-log-placeholder">{{ t('plugins.localTools.installWaiting') }}</span>
            <span v-if="status === 'running'" class="pid-cursor" aria-hidden="true"></span>
          </div>
        </div>
        <button
          v-if="!followTail"
          type="button"
          class="pid-back-bottom"
          @click="jumpToBottom"
        >
          {{ hasNewBelow ? t('plugins.installDialog.backToBottom') : t('plugins.installDialog.jumpToBottom') }}
        </button>
      </div>
    </div>

    <template #footer>
      <div class="pid-footer">
        <div class="pid-footer__leading">
          <slot name="footer-leading" />
        </div>
        <div class="pid-footer__actions">
          <template v-if="status === 'running'">
            <GdButton @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</GdButton>
          </template>
          <template v-else>
            <GdButton
              v-if="canRetry"
              type="primary"
              @click="emit('retry')"
            >
              {{ t('common.retry') }}
            </GdButton>
            <GdButton
              :type="status === 'success' || status === 'idle' ? 'primary' : 'default'"
              @click="emit('update:modelValue', false)"
            >
              {{ t('common.close') }}
            </GdButton>
          </template>
        </div>
      </div>
    </template>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import type { InstallJobEventLevel, InstallJobProgress } from '@/services/pluginInstallJob'
import type {
  PluginInstallPollState,
  PluginInstallUiEvent,
  PluginInstallUiStatus,
} from '@/composables/usePluginInstallJob'

const props = withDefaults(defineProps<{
  modelValue: boolean
  title: string
  /** install：安装；update：更新（决定成功/失败文案） */
  kind?: 'install' | 'update'
  status: PluginInstallUiStatus
  progress?: InstallJobProgress | null
  events?: PluginInstallUiEvent[]
  elapsedSeconds?: number
  idleSeconds?: number
  attemptElapsedSeconds?: number
  errorMessage?: string
  pollState?: PluginInstallPollState
}>(), {
  kind: 'install',
  progress: null,
  events: () => [],
  elapsedSeconds: 0,
  idleSeconds: 0,
  attemptElapsedSeconds: 0,
  errorMessage: '',
  pollState: null,
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  retry: []
}>()

const { t } = useI18n()

const tone = computed(() => {
  switch (props.status) {
    case 'success': return 'success'
    case 'failed': return 'error'
    case 'interrupted':
    case 'lost': return 'warning'
    case 'cancelled': return 'muted'
    default: return 'info'
  }
})

const glyph = computed(() => {
  switch (props.status) {
    case 'success': return '✓'
    case 'failed': return '✕'
    case 'interrupted':
    case 'lost': return '!'
    case 'cancelled': return '×'
    default: return '…'
  }
})

const runningTitle = computed(() => {
  const progress = props.progress
  const code = progress?.code
  const attempt = progress?.attempt
  if (code === 'preparing') return t('plugins.installDialog.preparing')
  if (code === 'copy_local') return t('plugins.installDialog.copyLocal')
  if (code === 'trying_source' && attempt) {
    const params = { label: attempt.label, index: attempt.index, total: attempt.total }
    if (attempt.kind === 'zip') {
      return attempt.viaMirror
        ? t('plugins.installDialog.zipMirror', params)
        : t('plugins.installDialog.zipDirect', params)
    }
    return attempt.viaMirror
      ? t('plugins.installDialog.gitMirror', params)
      : t('plugins.installDialog.gitDirect', params)
  }
  if (code === 'fallback_zip') return t('plugins.installDialog.fallbackZip')
  if (code === 'verifying') return t('plugins.installDialog.verifying')
  if (code === 'installing') return t('plugins.installDialog.installing')
  if (code === 'loading_plugin') return t('plugins.installDialog.loadingPlugin')
  return props.kind === 'update'
    ? t('plugins.updates.updating')
    : t('plugins.installDialog.running')
})

const statusTitle = computed(() => {
  switch (props.status) {
    case 'idle': return t('plugins.installDialog.idle')
    case 'running': return runningTitle.value
    case 'success':
      return props.kind === 'update'
        ? t('plugins.updates.updateSuccessLog')
        : t('plugins.localTools.installSuccessLog')
    case 'failed':
      return props.kind === 'update'
        ? t('plugins.updates.updateFailedLog')
        : t('plugins.localTools.installFailedLog')
    case 'interrupted':
    case 'lost':
      return t('plugins.installDialog.interruptedTitle')
    case 'cancelled':
      return t('plugins.installDialog.cancelledTitle')
    default:
      return ''
  }
})

const successHint = computed(() =>
  props.kind === 'update'
    ? t('plugins.installDialog.updateSuccessHint')
    : t('plugins.installDialog.successHint'),
)

const attemptMeta = computed(() => {
  const progress = props.progress
  const attempt = progress?.attempt
  if (!attempt || props.status !== 'running') return ''
  const parts = [
    t('plugins.installDialog.attemptWait', { seconds: props.attemptElapsedSeconds }),
  ]
  const timeoutSeconds = Math.round((attempt.timeoutMs || 0) / 1000)
  if (timeoutSeconds > 0) {
    parts.push(t('plugins.installDialog.attemptTimeout', { timeout: timeoutSeconds }))
  }
  return parts.join('，')
})

const attemptOverdue = computed(() => {
  const timeoutMs = props.progress?.attempt?.timeoutMs
  if (!timeoutMs) return false
  return props.attemptElapsedSeconds * 1000 >= timeoutMs
})

const canRetry = computed(() =>
  props.status === 'failed' || props.status === 'interrupted' || props.status === 'lost',
)

function marker(level: InstallJobEventLevel): string {
  switch (level) {
    case 'error': return '✕'
    case 'warn': return '!'
    case 'success': return '✓'
    case 'progress': return '›'
    default: return '·'
  }
}

// ── 自动跟随底部（粘底） ──
const terminalRef = ref<HTMLElement | null>(null)
const contentRef = ref<HTMLElement | null>(null)
const followTail = ref(true)
const hasNewBelow = ref(false)
let resizeObserver: ResizeObserver | null = null
const BOTTOM_THRESHOLD = 24

function nearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD
}

const scrollToBottom = (force = false) => {
  const el = terminalRef.value
  if (!el) return
  if (!force && !followTail.value) return
  el.scrollTop = el.scrollHeight
  followTail.value = true
  hasNewBelow.value = false
}

function onTerminalScroll() {
  const el = terminalRef.value
  if (!el) return
  const near = nearBottom(el)
  followTail.value = near
  if (near) hasNewBelow.value = false
}

function jumpToBottom() {
  followTail.value = true
  hasNewBelow.value = false
  nextTick(() => scrollToBottom(true))
}

function handleOpen() {
  followTail.value = true
  hasNewBelow.value = false
  nextTick(() => {
    scrollToBottom(true)
    if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(() => scrollToBottom(true))
    }
  })
}

function afterContentChange() {
  nextTick(() => {
    const el = terminalRef.value
    if (!el) return
    if (followTail.value) {
      scrollToBottom(true)
    } else if (!nearBottom(el)) {
      hasNewBelow.value = true
    }
  })
}

watch(
  () => [
    props.events.length,
    props.events[props.events.length - 1]?.text,
    props.events[props.events.length - 1]?.detail,
    props.progress?.percent,
    props.progress?.code,
    props.pollState?.kind,
  ],
  () => afterContentChange(),
  { flush: 'post' },
)

// 结束（成功/失败/中断/取消）时强制滚到底，确保最终日志状态可见
watch(
  () => props.status,
  (next, prev) => {
    if (next === 'running' && prev !== 'running') {
      followTail.value = true
      hasNewBelow.value = false
      nextTick(() => {
        scrollToBottom(true)
        if (typeof requestAnimationFrame !== 'undefined') {
          requestAnimationFrame(() => scrollToBottom(true))
        }
      })
    } else if (next !== 'running' && prev === 'running') {
      nextTick(() => {
        if (typeof requestAnimationFrame !== 'undefined') {
          requestAnimationFrame(() => scrollToBottom(true))
        } else {
          scrollToBottom(true)
        }
      })
    }
  },
  { flush: 'post' },
)

watch(
  [terminalRef, contentRef],
  ([terminal, content], _old, onCleanup) => {
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (terminal && content && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (followTail.value) {
          scrollToBottom(true)
        } else if (!nearBottom(terminal)) {
          hasNewBelow.value = true
        }
      })
      resizeObserver.observe(terminal)
      resizeObserver.observe(content)
    }
    onCleanup(() => {
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
    })
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
})
</script>

<style scoped>
.pid-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pid-status {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--gd-color-border);
  background: var(--gd-color-surface-subtle, rgba(127, 127, 127, 0.08));
}

.pid-status--success {
  border-color: color-mix(in srgb, #22c55e 35%, transparent);
  background: color-mix(in srgb, #22c55e 10%, transparent);
}

.pid-status--error {
  border-color: color-mix(in srgb, #ef4444 35%, transparent);
  background: color-mix(in srgb, #ef4444 10%, transparent);
}

.pid-status--warning {
  border-color: color-mix(in srgb, #f59e0b 40%, transparent);
  background: color-mix(in srgb, #f59e0b 12%, transparent);
}

.pid-status--info {
  border-color: color-mix(in srgb, #3b82f6 30%, transparent);
  background: color-mix(in srgb, #3b82f6 8%, transparent);
}

.pid-status__badge {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  color: var(--gd-color-text, #e5e7eb);
  background: color-mix(in srgb, currentColor 14%, transparent);
}

.pid-status--success .pid-status__badge { color: #16a34a; }
.pid-status--error .pid-status__badge { color: #dc2626; }
.pid-status--warning .pid-status__badge { color: #d97706; }
.pid-status--info .pid-status__badge { color: #2563eb; }
.pid-status--muted .pid-status__badge { color: var(--gd-color-text-disabled, #9ca3af); }

.pid-spinner {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  animation: pid-spin 0.8s linear infinite;
}

@keyframes pid-spin {
  to { transform: rotate(360deg); }
}

.pid-status__body {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pid-status__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--gd-color-text);
  word-break: break-word;
}

.pid-status__reason {
  font-size: 12px;
  line-height: 1.5;
  color: var(--gd-color-text-gray, #6b7280);
  word-break: break-word;
}

.pid-status__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--gd-color-text-gray, #6b7280);
}

.pid-meta--warn { color: #d97706; }
.pid-meta--muted { opacity: 0.8; }

.pid-log-header {
  font-size: 12px;
  color: var(--gd-color-text-gray, #6b7280);
}

.pid-terminal-shell {
  position: relative;
}

.pid-terminal {
  height: 220px;
  overflow-y: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: #16181d;
}

.pid-terminal__content {
  font-family: var(--gd-font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 19px;
  color: #c9d1d9;
}

.pid-log-placeholder {
  color: #7d8590;
}

.pid-log-line {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 1px 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.pid-log-line__marker {
  flex-shrink: 0;
  width: 12px;
  text-align: center;
  color: #6e7681;
}

.pid-log-line__body {
  min-width: 0;
  flex: 1;
}

.pid-log-line__text {
  white-space: pre-wrap;
  word-break: break-word;
}

.pid-log-line--info .pid-log-line__marker { color: #58a6ff; }
.pid-log-line--warn .pid-log-line__marker,
.pid-log-line--warn .pid-log-line__text { color: #d29922; }
.pid-log-line--error .pid-log-line__marker,
.pid-log-line--error .pid-log-line__text { color: #f85149; }
.pid-log-line--success .pid-log-line__marker,
.pid-log-line--success .pid-log-line__text { color: #3fb950; }

.pid-log-detail {
  margin-top: 2px;
  color: #8b949e;
}

.pid-log-detail summary {
  cursor: pointer;
  user-select: none;
  font-size: 11px;
  color: #8b949e;
}

.pid-log-detail__pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(110, 118, 129, 0.16);
  color: #9aa4b2;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}

.pid-cursor {
  display: inline-block;
  width: 7px;
  height: 14px;
  margin-left: 2px;
  background: #58a6ff;
  vertical-align: text-bottom;
  animation: pid-blink 1s step-end infinite;
}

@keyframes pid-blink {
  50% { opacity: 0; }
}

.pid-back-bottom {
  position: absolute;
  right: 12px;
  bottom: 12px;
  padding: 5px 10px;
  border: 1px solid #30363d;
  border-radius: 999px;
  background: #21262d;
  color: #c9d1d9;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.pid-back-bottom:hover {
  background: #30363d;
}

.pid-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}

.pid-footer__leading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.pid-footer__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
</style>
