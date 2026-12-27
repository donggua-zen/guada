<template>
  <GdDialog
    :model-value="modelValue"
    class="mobile-access-dialog"
    :width="448"
    :title="showDownload ? t('ui.mobileAccess.downloadTitle') : t('ui.mobileAccess.title')"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="access-body flex flex-col gap-4 pb-5">
      <template v-if="showDownload || anyEnabled">
        <div class="flex items-center justify-between gap-2 text-[13px] leading-5">
          <template v-if="showDownload">
            <span class="flex items-center gap-2 font-medium">
              <Globe20Regular class="size-4 shrink-0" aria-hidden="true" />
              {{ t('ui.mobileAccess.downloadSource') }}
            </span>
            <GdButton text size="small" @click="openDownload">
              {{ t('ui.mobileAccess.openDownload') }}
              <ArrowUpRight16Regular class="ml-1 size-4" aria-hidden="true" />
            </GdButton>
          </template>
          <template v-else>
            <div class="flex items-center gap-2.5 pl-1" role="status">
              <span class="status-dot" :class="{ pending: connectionIssue, failed: publicFailed }"></span>
              <div>
                <span class="font-medium">{{ connectionIssue || t('ui.mobileAccess.statusWaiting') }}</span>
                <span v-if="!connectionIssue" class="detail">
                  {{ selectedMode === 'lan' ? t('ui.mobileAccess.lanActive') : t('ui.mobileAccess.publicConnected') }}
                </span>
              </div>
            </div>
            <div class="actions flex shrink-0 items-center">
              <GdButton text size="small" @click="goSettings">
                <template #icon><Settings20Regular aria-hidden="true" /></template>
                {{ t('ui.mobileAccess.openSettings') }}
              </GdButton>
              <span class="mx-1 h-3 w-px bg-(--gd-color-border)"></span>
              <GdButton text size="small" class="stop" :title="t('ui.mobileAccess.stopAll')" :loading="stopping" @click="stopAccess">
                {{ t('ui.mobileAccess.stop') }}
              </GdButton>
            </div>
          </template>
        </div>

        <GdSegmented
          v-if="!showDownload && modeOptions.length > 1"
          v-model="selectedMode"
          class="self-center"
          :aria-label="t('ui.mobileAccess.network')"
          :options="modeOptions"
        />

        <figure v-if="qrUrl" class="flex flex-col items-center gap-3 text-center" aria-live="polite">
          <div class="qr-frame">
            <img v-if="qrDataUrl" :src="qrDataUrl" :alt="showDownload ? t('ui.mobileAccess.downloadQr') : t('ui.mobileAccess.connectQr')" />
            <span v-else class="px-6 text-sm text-gray-600">{{ qrFailed ? t('ui.mobileAccess.qrFailed') : t('common.loading') }}</span>
          </div>
          <figcaption v-if="!qrFailed" class="text-[13px] leading-5 text-(--gd-color-text-gray)">
            {{ showDownload ? t('ui.mobileAccess.downloadHint') : t('ui.mobileAccess.scanHint') }}
          </figcaption>
        </figure>
        <div v-else class="placeholder" role="status">
          <QrCode24Regular class="size-8" aria-hidden="true" />
          {{ t('ui.mobileAccess.qrPending') }}
        </div>

        <div v-if="displayUrl" class="link-row flex items-center gap-2 rounded-[10px] py-1.5 pl-3 pr-1.5">
          <Link20Regular class="size-4 shrink-0" aria-hidden="true" />
          <code class="min-w-0 flex-1 truncate select-all text-xs" :title="displayUrl">{{ displayUrl }}</code>
          <GdButton size="small" plain class="shrink-0" @click="copyLink">
            <template #icon><Copy20Regular aria-hidden="true" /></template>
            {{ t('ui.mobileAccess.copyLink') }}
          </GdButton>
        </div>

        <div v-if="!showDownload && !authRequired" class="password-notice flex flex-wrap items-center justify-between gap-2 rounded-lg p-3 text-xs">
          <span>{{ t('ui.mobileAccess.needPassword') }}</span>
          <GdButton size="small" plain @click="goSecurity">{{ t('ui.mobileAccess.setPassword') }}</GdButton>
        </div>
      </template>

      <div v-else-if="!status" class="placeholder" role="status">
        {{ statusFailed ? t('ui.mobileAccess.statusFailed') : t('common.loading') }}
        <GdButton v-if="statusFailed" size="small" :loading="refreshing" @click="loadStatus">{{ t('common.retry') }}</GdButton>
      </div>
      <div v-else class="placeholder">
        <Phone24Regular class="size-10" aria-hidden="true" />
        <div class="space-y-1">
          <p class="text-base font-semibold text-(--gd-color-text)">{{ t('ui.mobileAccess.emptyTitle') }}</p>
          <p>{{ t('ui.mobileAccess.emptyDesc') }}</p>
        </div>
        <GdButton type="primary" @click="goSettings">{{ t('ui.mobileAccess.goEnable') }}</GdButton>
      </div>

      <!-- 原位切换，始终只有一个可扫描的二维码。 -->
      <button type="button" class="app-banner" @click="showDownload = !showDownload">
        <img :src="appIcon" alt="" class="app-icon" />
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-semibold">{{ showDownload ? t('ui.mobileAccess.installed') : t('ui.mobileAccess.androidApp') }}</span>
          <span class="mt-0.5 block text-xs text-(--gd-color-text-gray)">
            {{ showDownload ? t('ui.mobileAccess.addServer') : t('ui.mobileAccess.androidFeatures') }}
          </span>
        </span>
        <span class="app-action">
          <ArrowLeft20Regular v-if="showDownload" class="size-4" aria-hidden="true" />
          <ArrowDownload20Regular v-else class="size-4" aria-hidden="true" />
          {{ showDownload ? t('ui.mobileAccess.backToConnect') : t('ui.mobileAccess.getApp') }}
        </span>
      </button>
    </div>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import QRCode from 'qrcode'
import {
  ArrowDownload20Regular, ArrowLeft20Regular, ArrowUpRight16Regular, Copy20Regular,
  Globe20Regular, Link20Regular, Phone24Regular, QrCode24Regular, Settings20Regular,
} from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdSegmented from '@/components/ui/GdSegmented.vue'
import { toast } from '@/components/ui/toastService'
import { apiService } from '@/services/ApiService'
import type { MobileAccessStatusView } from '@/services/modules/mobile-access.api'
import { openExternalBrowserTarget } from '@/utils/browserUtils'
import { writeTextToClipboard } from '@/utils/clipboard'
import { fixFrontendAssetUrl } from '@/utils/url'

const ANDROID_DOWNLOAD_URL = 'https://ai.dingd.cn/download-mobile'
const appIcon = fixFrontendAssetUrl('/images/guada_logo_small.png')
const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
const { t } = useI18n()
const router = useRouter()

const status = ref<MobileAccessStatusView | null>(null)
const statusFailed = ref(false)
const stopping = ref(false)
const selectedMode = ref<'lan' | 'public'>('lan')
const showDownload = ref(false)
const qrDataUrl = ref('')
const qrFailed = ref(false)

const modeOptions = computed(() => {
  const options: Array<{ value: 'lan' | 'public'; label: string }> = []
  if (status.value?.lan.enabled) options.push({ value: 'lan', label: t('ui.mobileAccess.lanTab') })
  if (status.value?.public.enabled) options.push({ value: 'public', label: t('ui.mobileAccess.publicTab') })
  return options
})
const anyEnabled = computed(() => modeOptions.value.length > 0)
const authRequired = computed(() => status.value?.authRequired ?? status.value?.passwordSet ?? true)
const displayUrl = computed(() => {
  if (showDownload.value) return ANDROID_DOWNLOAD_URL
  if (!anyEnabled.value || !status.value) return null
  return selectedMode.value === 'lan' ? status.value.lan.urls[0] : status.value.public.url
})

// 公网隧道异常不影响局域网；状态说明只对应当前选中的连接码。
const publicFailed = computed(() => selectedMode.value === 'public' && status.value?.public.status === 'error')
const connectionIssue = computed(() => {
  if (!status.value) return ''
  if (selectedMode.value === 'lan') {
    if (!status.value.lan.active) return t('ui.mobileAccess.lanPendingRestart')
  } else {
    if (publicFailed.value) return t('ui.mobileAccess.statusPublicError')
    if (status.value.public.status === 'connecting') return t('ui.mobileAccess.statusPublicConnecting')
    if (status.value.public.status === 'stopped') return t('ui.mobileAccess.statusStopped')
  }
  return displayUrl.value ? '' : t('ui.mobileAccess.qrUnavailable')
})

// 未连通时后端可能仍返回配置地址。允许复制，但不把它作为可用的连接码。
const qrUrl = computed(() => showDownload.value || !connectionIssue.value ? displayUrl.value : null)

const refreshing = ref(false)
let statusRequest = 0
async function loadStatus() {
  const request = ++statusRequest
  refreshing.value = true
  try {
    const next = await apiService.getMobileAccessStatus()
    if (request !== statusRequest) return
    status.value = next
    if (modeOptions.value.length && !next[selectedMode.value].enabled) {
      selectedMode.value = modeOptions.value[0].value
    }
  } catch {
    // 轮询失败保留上次状态；首次获取失败才显示重试入口。
    if (request === statusRequest && !status.value) statusFailed.value = true
  } finally {
    if (request === statusRequest) refreshing.value = false
  }
}

watch(() => props.modelValue, (open, _, onCleanup) => {
  if (!open) return
  showDownload.value = false
  status.value = null
  statusFailed.value = false
  void loadStatus()
  const timer = setInterval(() => {
    if (!refreshing.value) void loadStatus()
  }, 4000)
  onCleanup(() => {
    clearInterval(timer)
    statusRequest++
  })
}, { immediate: true })

watch(qrUrl, async (url, _, onCleanup) => {
  qrDataUrl.value = ''
  qrFailed.value = false
  if (!url) return
  // 切换连接方式或下载页时，不让上一次的异步结果覆盖当前二维码。
  let stale = false
  onCleanup(() => { stale = true })
  try {
    const data = await QRCode.toDataURL(url, {
      width: 768,
      margin: 4,
      errorCorrectionLevel: 'M',
      color: { dark: '#171721', light: '#ffffff' },
    })
    if (!stale) qrDataUrl.value = data
  } catch {
    if (!stale) qrFailed.value = true
  }
})

async function stopAccess() {
  stopping.value = true
  try {
    await apiService.updateMobileAccessConfig({ lanEnabled: false, publicEnabled: false })
    toast.success(t('ui.mobileAccess.stopped'))
    if (props.modelValue) await loadStatus()
  } catch (error) {
    toast.error(error instanceof Error ? error.message : t('common.saveFailed'))
  } finally {
    stopping.value = false
  }
}

async function copyLink() {
  if (!displayUrl.value) return
  const ok = await writeTextToClipboard(displayUrl.value)
  if (ok) toast.success(t('ui.mobileAccess.copied'))
  else toast.error(t('ui.mobileAccess.copyFailed'))
}

async function openDownload() {
  const result = await openExternalBrowserTarget({ kind: 'url', value: ANDROID_DOWNLOAD_URL })
  if (!result.success) toast.error(t('ui.mobileAccess.openFailed'))
}

function goSettings() {
  emit('update:modelValue', false)
  router.push({ name: 'SystemSettings', params: { tab: 'mobile-access' } })
}

function goSecurity() {
  emit('update:modelValue', false)
  router.push({ name: 'SystemSettings', params: { tab: 'security' } })
}
</script>

<style scoped>
:global(.mobile-access-dialog) {
  --gd-dialog-padding-x: 20px;
  --gd-dialog-padding-y: 0px;
  --gd-dialog-title-size: 16px;
  --gd-size-dialog-rounded-radius: 18px;
}

.access-body {
  color: var(--gd-color-text);
}

.access-body :deep(button:focus-visible) {
  outline: 2px solid var(--gd-color-primary) !important;
  outline-offset: 2px;
}

.status-dot {
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  border-radius: 50%;
  color: #10b981;
  background: currentColor;
  box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 12%, transparent);
}
.status-dot.pending { color: var(--gd-color-warning); }
.status-dot.failed { color: var(--gd-color-danger); }

.detail {
  display: inline-block;
  font-size: 12px;
  color: var(--gd-color-text-gray);
}
.detail::before {
  content: '·';
  margin: 0 8px;
}
.actions .gd-button {
  color: var(--gd-color-text-gray);
  font-size: 13px;
}
.actions .stop:hover { color: var(--gd-color-danger); }

.qr-frame {
  position: relative;
  display: grid;
  place-items: center;
  width: min(256px, 100%);
  aspect-ratio: 1;
  border-radius: 20px;
  background: white;
  box-shadow: 0 0 0 1px var(--gd-color-border), 0 6px 24px rgb(0 0 0 / 5%);
}
.qr-frame img {
  width: 100%;
  border-radius: inherit;
  image-rendering: pixelated;
}
/* 取景框只落在外沿，保留码内四个模块宽的白色静区。 */
.qr-frame::after {
  content: '';
  position: absolute;
  inset: -1px;
  border: 3px solid var(--gd-color-primary);
  border-radius: inherit;
  mask: linear-gradient(#000 0 0) 0 0, linear-gradient(#000 0 0) 100% 0,
        linear-gradient(#000 0 0) 0 100%, linear-gradient(#000 0 0) 100% 100%;
  mask-size: 30px 30px;
  mask-repeat: no-repeat;
  pointer-events: none;
}

.link-row, .placeholder {
  background: var(--gd-color-surface-subtle);
  color: var(--gd-color-text-gray);
}
.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 32px 16px;
  gap: 16px;
  min-height: 212px;
  border-radius: 14px;
  font-size: 13px;
  line-height: 20px;
}
.password-notice {
  background: color-mix(in srgb, var(--gd-color-warning) 12%, transparent);
}

.app-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  border-radius: 14px;
  padding: 14px;
  cursor: pointer;
  text-align: left;
  background: linear-gradient(105deg, color-mix(in srgb, var(--gd-color-primary) 12%, transparent),
                                     color-mix(in srgb, var(--gd-color-primary) 5%, transparent));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gd-color-primary) 14%, transparent);
}
.app-icon {
  width: 42px;
  height: 42px;
  padding: 4px;
  background: white;
  border-radius: 12px;
  box-shadow: 0 2px 6px rgb(0 0 0 / 8%);
}
.app-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  background: var(--gd-color-text);
  color: var(--gd-color-surface);
  transition: opacity 0.15s;
}
.app-banner:hover .app-action { opacity: 0.82; }

@media (max-height: 680px) {
  .access-body { gap: 12px; }
  .qr-frame { width: min(220px, 100%); }
}
@media (max-height: 640px) {
  .access-body { gap: 10px; padding-bottom: 14px; }
  .qr-frame { width: min(200px, 100%); }
}
@media (max-width: 460px) {
  :global(.mobile-access-dialog) { --gd-dialog-padding-x: 14px; }
  .detail { display: block; }
  .detail::before { display: none; }
  .app-banner { flex-wrap: wrap; gap: 8px; padding: 12px; }
  .app-banner .app-action { justify-content: center; width: 100%; }
}
</style>
