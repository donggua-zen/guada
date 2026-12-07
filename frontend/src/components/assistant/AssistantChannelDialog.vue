<template>
  <GdDialog
    v-model="visible"
    :close-on-click-modal="false"
    size="lg"
    :style="{ maxWidth: '760px' }"
    destroy-on-close
    append-to-body
  >
    <template #header>
      <div class="flex flex-col gap-0.5">
        <span class="text-base font-semibold">{{ t('assistant.channel.title') }}</span>
        <span class="text-xs text-gray-400">{{ t('assistant.channel.subtitle') }}</span>
      </div>
    </template>

    <div class="max-h-[70vh] overflow-y-auto px-1 py-1 flex flex-col gap-4">
      <!-- 微信 -->
      <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] p-4">
        <header class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2">
            <span class="text-sm font-semibold">{{ t('assistant.channel.wechat') }}</span>
            <span :class="statusClass(wechat?.status)">{{ statusLabel(wechat?.status) }}</span>
          </div>
          <div class="flex items-center gap-2">
            <GdButton
              v-if="wechat?.status === 'connected'"
              size="small"
              @click="logout('wechat')"
            >
              {{ t('assistant.channel.logout') }}
            </GdButton>
            <GdButton
              v-else
              size="small"
              type="primary"
              :loading="wechatBusy"
              @click="startWechat"
            >
              {{ wechat?.enabled ? t('assistant.channel.rebind') : t('assistant.channel.startBind') }}
            </GdButton>
          </div>
        </header>

        <div v-if="wechat?.lastError" class="mt-2 text-xs text-red-500">
          {{ wechat.lastError }}
        </div>

        <div v-if="wechatQr" class="mt-4 flex flex-col items-center gap-2">
          <img :src="wechatQr" alt="WeChat QR" class="h-44 w-44 rounded-lg bg-white p-2" />
          <p class="text-xs text-gray-500">{{ t('assistant.channel.scanWechat') }}</p>
        </div>

        <div v-if="wechat?.verifyCodeRequired" class="mt-4 flex flex-col gap-2">
          <p class="text-xs text-gray-500">{{ t('assistant.channel.verifyCodeTitle') }}</p>
          <div class="flex items-center gap-2">
            <GdInput
              v-model="wechatPairCode"
              :placeholder="t('assistant.channel.verifyCodePlaceholder')"
              class="flex-1"
              @keyup.enter="submitWechatPairCode"
            />
            <GdButton type="primary" :loading="wechatBusy" @click="submitWechatPairCode">
              {{ t('assistant.channel.submit') }}
            </GdButton>
          </div>
        </div>

        <div v-if="wechat?.status === 'connected'" class="mt-4 flex flex-col gap-3">
          <OwnerAndBindCode :channel="wechat" @copy="copyText" @regenerate="regenerate('wechat')" @clear-owner="clearOwner('wechat')" />
        </div>
      </section>

      <!-- 飞书 -->
      <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] p-4">
        <header class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2">
            <span class="text-sm font-semibold">{{ t('assistant.channel.feishu') }}</span>
            <span :class="statusClass(feishu?.status)">{{ statusLabel(feishu?.status) }}</span>
            <span v-if="feishu?.appId" class="text-[11px] font-mono text-gray-400">{{ feishu.appId }}</span>
          </div>
          <div class="flex items-center gap-2">
            <GdButton
              v-if="feishu?.status === 'connected'"
              size="small"
              @click="logout('feishu')"
            >
              {{ t('assistant.channel.logout') }}
            </GdButton>
            <GdButton
              v-else
              size="small"
              type="primary"
              :loading="feishuBusy"
              @click="startFeishu"
            >
              {{ feishuBusy ? t('assistant.channel.feishuCreating') : t('assistant.channel.feishuCreate') }}
            </GdButton>
          </div>
        </header>

        <div v-if="feishu?.lastError" class="mt-2 text-xs text-red-500">
          {{ feishu.lastError }}
        </div>

        <div v-if="feishuQr" class="mt-4 flex flex-col items-center gap-2">
          <img :src="feishuQr" alt="Feishu QR" class="h-44 w-44 rounded-lg bg-white p-2" />
          <p class="text-xs text-gray-500">{{ t('assistant.channel.feishuScanHint') }}</p>
          <a
            v-if="feishuReg?.verificationUri"
            :href="feishuReg.verificationUri"
            target="_blank"
            rel="noopener noreferrer"
            class="text-xs text-blue-500 hover:underline"
          >
            {{ t('assistant.channel.openLink') }}
          </a>
        </div>

        <div v-if="feishu?.status === 'connected'" class="mt-4 flex flex-col gap-3">
          <OwnerAndBindCode :channel="feishu" @copy="copyText" @regenerate="regenerate('feishu')" @clear-owner="clearOwner('feishu')" />
        </div>

        <div class="mt-3">
          <button
            type="button"
            class="text-xs text-gray-400 hover:text-gray-600"
            @click="showManual = !showManual"
          >
            {{ t('assistant.channel.feishuManualToggle') }}
          </button>
          <div v-if="showManual" class="mt-2 flex flex-col gap-2">
            <GdInput v-model="manual.appId" :placeholder="t('assistant.channel.feishuAppId')" />
            <GdInput v-model="manual.appSecret" type="password" :placeholder="t('assistant.channel.feishuAppSecret')" />
            <GdInput v-model="manual.domain" :placeholder="t('assistant.channel.feishuDomain')" />
            <div class="flex justify-end">
              <GdButton size="small" :loading="feishuBusy" @click="saveManual">
                {{ t('assistant.channel.save') }}
              </GdButton>
            </div>
          </div>
        </div>
      </section>
    </div>
  </GdDialog>
</template>

<script setup lang="ts">
import { onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import QRCode from 'qrcode'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdInput from '@/components/ui/GdInput.vue'
import OwnerAndBindCode from './OwnerAndBindCode.vue'
import { apiService } from '@/services/ApiService'
import { writeTextToClipboard } from '@/utils/clipboard'
import { toast } from '@/components/ui/toastService'
import type {
  AssistantChannelId,
  AssistantChannelStatus,
  AssistantChannelView,
  FeishuRegistrationStart,
} from '@/types/assistant'

const props = defineProps<{ show?: boolean }>()
const emit = defineEmits<{ 'update:show': [show: boolean] }>()
const { t } = useI18n()

const visible = ref(false)
const wechat = ref<AssistantChannelView | null>(null)
const feishu = ref<AssistantChannelView | null>(null)
const wechatQr = ref('')
const feishuQr = ref('')
const wechatPairCode = ref('')
const wechatBusy = ref(false)
const feishuBusy = ref(false)
const showManual = ref(false)
const manual = reactive({
  appId: '',
  appSecret: '',
  domain: 'https://open.feishu.cn',
})
const feishuReg = ref<FeishuRegistrationStart | null>(null)

let refreshTimer: ReturnType<typeof setInterval> | null = null
let registrationTimer: ReturnType<typeof setTimeout> | null = null

const statusMeta: Record<AssistantChannelStatus, { label: string; cls: string }> = {
  disabled: { label: t('assistant.channel.status.disabled'), cls: 'text-gray-400' },
  login_required: { label: t('assistant.channel.status.login_required'), cls: 'text-amber-500' },
  connecting: { label: t('assistant.channel.status.connecting'), cls: 'text-blue-500' },
  qr_ready: { label: t('assistant.channel.status.qr_ready'), cls: 'text-blue-500' },
  verify_code_required: { label: t('assistant.channel.status.verify_code_required'), cls: 'text-amber-500' },
  connected: { label: t('assistant.channel.status.connected'), cls: 'text-green-500' },
  error: { label: t('assistant.channel.status.error'), cls: 'text-red-500' },
}

function statusLabel(status?: AssistantChannelStatus) {
  return status ? statusMeta[status]?.label ?? status : ''
}
function statusClass(status?: AssistantChannelStatus) {
  return `text-[11px] ${status ? statusMeta[status]?.cls ?? '' : ''}`
}

watch(
  () => props.show,
  (value) => {
    visible.value = !!value
  },
  { immediate: true },
)

watch(visible, async (value) => {
  if (!value) {
    emit('update:show', false)
    stopTimers()
    return
  }
  await refresh()
  refreshTimer = setInterval(() => {
    void refresh()
  }, 3000)
})

onUnmounted(stopTimers)

function stopTimers() {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
  if (registrationTimer) clearTimeout(registrationTimer)
  registrationTimer = null
}

async function refresh() {
  try {
    const channels = await apiService.fetchAssistantChannels()
    wechat.value = channels.wechat
    feishu.value = channels.feishu
    const showWechatQr =
      channels.wechat.status === 'qr_ready' ||
      channels.wechat.status === 'connecting' ||
      channels.wechat.status === 'verify_code_required'
    await updateWechatQr(showWechatQr ? channels.wechat.qrCodeUrl : undefined)
    if (feishu.value.status === 'connected') {
      feishuReg.value = null
      feishuQr.value = ''
    }
  } catch (err) {
    console.warn('[AssistantChannelDialog] 刷新通道状态失败', err)
  }
}

async function updateWechatQr(url?: string) {
  if (!url) {
    wechatQr.value = ''
    return
  }
  try {
    wechatQr.value = await QRCode.toDataURL(url, {
      width: 480,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#111827', light: '#ffffff' },
    })
  } catch {
    wechatQr.value = ''
  }
}

async function startWechat() {
  wechatBusy.value = true
  try {
    const channel = await apiService.startWechatAssistantLogin()
    wechat.value = channel
    await updateWechatQr(channel.qrCodeUrl)
    void refresh()
  } catch (err) {
    toast.error(errorMessage(err))
  } finally {
    wechatBusy.value = false
  }
}

async function submitWechatPairCode() {
  if (!wechatPairCode.value.trim()) return
  wechatBusy.value = true
  try {
    const channel = await apiService.submitWechatAssistantVerification(
      wechatPairCode.value.trim(),
    )
    wechat.value = channel
    wechatPairCode.value = ''
    void refresh()
  } catch (err) {
    toast.error(errorMessage(err))
  } finally {
    wechatBusy.value = false
  }
}

async function startFeishu() {
  feishuBusy.value = true
  try {
    const reg = await apiService.startFeishuAssistantRegistration()
    feishuReg.value = reg
    feishuQr.value = await QRCode.toDataURL(reg.verificationUri, {
      width: 480,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#111827', light: '#ffffff' },
    })
    scheduleRegistrationPoll(reg.intervalMs)
  } catch (err) {
    toast.error(errorMessage(err))
  } finally {
    feishuBusy.value = false
  }
}

function scheduleRegistrationPoll(delay: number) {
  if (registrationTimer) clearTimeout(registrationTimer)
  registrationTimer = setTimeout(() => {
    void pollRegistration()
  }, Math.max(1000, delay || 5000))
}

async function pollRegistration() {
  const reg = feishuReg.value
  if (!reg) return
  try {
    const result = await apiService.pollFeishuAssistantRegistration(reg.id)
    if (result.status === 'pending' || result.status === 'slow_down') {
      scheduleRegistrationPoll(result.intervalMs)
      return
    }
    if (result.status === 'success') {
      feishuReg.value = null
      feishuQr.value = ''
      toast.success(t('assistant.channel.success'))
      await refresh()
      return
    }
    feishuReg.value = null
    feishuQr.value = ''
    if (result.status === 'access_denied') {
      toast.error(t('assistant.channel.accessDenied'))
    } else if (result.status === 'expired_token') {
      toast.error(t('assistant.channel.qrExpired'))
    } else {
      const detail = 'error' in result ? result.error : undefined
      toast.error(t('assistant.channel.failed', { error: detail || result.status }))
    }
  } catch (err) {
    toast.error(errorMessage(err))
    feishuReg.value = null
    feishuQr.value = ''
  }
}

async function saveManual() {
  if (!manual.appId.trim() || !manual.appSecret.trim()) return
  feishuBusy.value = true
  try {
    await apiService.saveFeishuAssistantManual({
      appId: manual.appId.trim(),
      appSecret: manual.appSecret.trim(),
      domain: manual.domain.trim() || undefined,
    })
    manual.appSecret = ''
    showManual.value = false
    toast.success(t('assistant.channel.success'))
    await refresh()
  } catch (err) {
    toast.error(errorMessage(err))
  } finally {
    feishuBusy.value = false
  }
}

async function logout(channel: AssistantChannelId) {
  const ok = window.confirm(
    channel === 'wechat'
      ? t('assistant.channel.logoutWechatConfirm')
      : t('assistant.channel.logoutFeishuConfirm'),
  )
  if (!ok) return
  try {
    if (channel === 'wechat') {
      await apiService.logoutWechatAssistant()
      wechatQr.value = ''
    } else {
      await apiService.logoutFeishuAssistant()
      feishuQr.value = ''
    }
    await refresh()
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

async function regenerate(channel: AssistantChannelId) {
  try {
    const result = await apiService.regenerateAssistantBindCode(channel)
    if (channel === 'wechat') wechat.value = result.channel
    else feishu.value = result.channel
    toast.success(t('assistant.channel.success'))
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

async function clearOwner(channel: AssistantChannelId) {
  try {
    const result = await apiService.clearAssistantOwner(channel)
    if (channel === 'wechat') wechat.value = result.channel
    else feishu.value = result.channel
    toast.success(t('assistant.channel.success'))
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

async function copyText(text: string) {
  const ok = await writeTextToClipboard(text)
  if (ok) toast.success(t('assistant.channel.copied'))
}

function errorMessage(err: unknown): string {
  const e = err as {
    response?: { data?: { error?: string; message?: string } }
    message?: string
  };
  return (
    e?.response?.data?.error ||
    e?.response?.data?.message ||
    e?.message ||
    String(err)
  );
}
</script>
