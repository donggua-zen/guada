<template>
  <div class="flex-1 overflow-hidden">
    <!-- Web 端（docker 部署）没有移动访问概念：只提示桌面端可用 -->
    <div v-if="!isElectronEnv" class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) p-6 text-sm text-gray-500 dark:text-[#8b8d95]">
      {{ t('settings.mobileAccess.desktopOnly') }}
    </div>

    <div v-else class="space-y-8">
      <!-- 安全提示：登录保护是移动访问的唯一门禁 -->
      <div v-if="!config.authRequired" class="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-4 py-3.5 flex items-center justify-between gap-4">
        <div class="flex flex-col gap-1 min-w-0 flex-1">
          <span class="text-sm font-medium text-amber-700 dark:text-amber-400">{{ t('settings.mobileAccess.passwordRequired') }}</span>
          <span class="text-xs text-amber-600/80 dark:text-amber-500/80">{{ t('settings.mobileAccess.passwordRequiredDesc') }}</span>
        </div>
        <GdButton type="warning" plain @click="goSetPassword">{{ t('settings.mobileAccess.goSetPassword') }}</GdButton>
      </div>

      <!-- 局域网访问：开关即时保存 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.mobileAccess.lanTitle') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.lanToggle') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.lanDesc') }}</span>
              <span v-if="!config.authRequired" class="text-xs text-amber-600 dark:text-amber-500">
                {{ t('settings.mobileAccess.switchRequiresPassword') }}
              </span>
            </div>
            <div class="shrink-0">
              <GdSwitch v-model="config.lanEnabled" :disabled="!config.authRequired || savingLan" :loading="savingLan" @change="handleLanToggle" />
            </div>
          </div>
          <div v-if="status?.lan.enabled" class="px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035]">
            <template v-if="lanUrls.length">
              <div class="flex items-center justify-between gap-4">
                <div class="flex flex-col gap-1 min-w-0 flex-1">
                  <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.lanAddress') }}</span>
                  <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.lanAddressDesc') }}</span>
                </div>
                <div class="shrink-0 flex items-center gap-2">
                  <code class="text-sm text-blue-600 dark:text-blue-400 select-all">{{ lanUrls[0] }}</code>
                  <GdButton size="small" @click="copyUrl(lanUrls[0])">{{ t('settings.mobileAccess.copy') }}</GdButton>
                </div>
              </div>
            </template>
            <div v-else class="flex items-center justify-between gap-4">
              <span class="text-xs text-amber-600 dark:text-amber-500">{{ t('settings.mobileAccess.lanPendingRestart') }}</span>
              <GdButton size="small" type="warning" plain @click="restartApp">{{ t('settings.mobileAccess.restartNow') }}</GdButton>
            </div>
          </div>
        </div>
      </div>

      <!-- 公网访问：开关即时保存；详细服务器配置在弹窗中手动保存 -->
      <div>
        <h3 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed] mb-3">{{ t('settings.mobileAccess.publicTitle') }}</h3>
        <div class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
          <div class="px-4 py-3.5 flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-base text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.publicToggleGeneric') }}</span>
              </div>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.publicDescGeneric') }}</span>
              <span v-if="!config.authRequired" class="text-xs text-amber-600 dark:text-amber-500">
                {{ t('settings.mobileAccess.switchRequiresPassword') }}
              </span>
            </div>
            <div class="shrink-0 flex items-center gap-3">
              <span :class="['text-xs flex items-center gap-1.5', publicStatusClass]">
                <span :class="['w-1.5 h-1.5 rounded-full', publicStatusDotClass]"></span>
                {{ publicStatusLabel }}
              </span>
              <GdSwitch v-model="config.publicEnabled" :disabled="!config.authRequired || savingPublic" :loading="savingPublic" @change="handlePublicToggle" />
            </div>
          </div>

          <!-- 服务器配置入口（当前已保存配置的摘要） -->
          <div class="px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex items-center justify-between gap-4">
            <div class="flex flex-col gap-1 min-w-0 flex-1">
              <span class="text-sm text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.serverConfig') }}</span>
              <div class="flex items-center gap-2 min-w-0 text-xs text-gray-500 dark:text-[#8b8d95]">
                <span class="shrink-0">{{ config.publicMode === 'relay' ? t('settings.mobileAccess.modeRelay') : t('settings.mobileAccess.modeSsh') }}</span>
                <span>·</span>
                <span class="truncate">{{ serverConfigSummary }}</span>
              </div>
            </div>
            <div class="shrink-0">
              <GdButton size="small" @click="openConfigDialog">{{ t('settings.mobileAccess.configureServer') }}</GdButton>
            </div>
          </div>

          <!-- 连接状态 / 公网地址（当前已保存配置） -->
          <div v-if="status?.public.enabled" class="px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] space-y-2">
            <div class="flex items-center justify-between gap-4">
              <span class="text-sm text-gray-600 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.publicUrlLabel') }}</span>
              <div class="flex items-center gap-2 min-w-0">
                <code class="text-sm text-blue-600 dark:text-blue-400 truncate select-all">{{ publicUrl || '—' }}</code>
                <GdButton size="small" :disabled="!publicUrl" @click="copyUrl(publicUrl!)">{{ t('settings.mobileAccess.copy') }}</GdButton>
              </div>
            </div>
            <div v-if="status?.public.lastError" class="text-xs text-red-600 dark:text-red-400 break-all">
              {{ t('settings.mobileAccess.lastError') }}: {{ status.public.lastError }}
              <button v-if="config.publicMode === 'ssh' && gatewayPortsError" type="button"
                class="text-blue-600 dark:text-blue-400 hover:underline ml-1"
                @click="gatewayPortsDialogVisible = true">
                {{ t('settings.mobileAccess.gatewayPortsHowTo') }}
              </button>
            </div>
            <div class="flex items-center gap-3 pt-1">
              <GdButton size="small" :loading="reconnecting" :disabled="reconnecting || savingPublic" @click="reconnectTunnel">{{ t('settings.mobileAccess.reconnect') }}</GdButton>
              <span class="text-xs text-gray-400 dark:text-[#6f7178]">{{ t('settings.mobileAccess.immediateActionHint') }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 详细服务器配置弹窗：步骤引导 + 手动保存 -->
      <GdDialog v-model="configDialogVisible" :title="t('settings.mobileAccess.configDialogTitle')" size="lg">
        <div class="flex flex-col gap-4 pb-1">
          <!-- 接入方式 -->
          <div class="flex items-center justify-between gap-4 rounded-xl border border-gray-100 dark:border-[#2a2c32] bg-gray-50/60 dark:bg-[#1c1d21] px-4 py-3">
            <div class="flex flex-col gap-0.5 min-w-0">
              <span class="text-sm font-medium text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.publicModeLabel') }}</span>
              <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ dialogModeHint }}</span>
            </div>
            <div class="shrink-0">
              <GdSegmented :model-value="dialogPublicMode" :options="publicModeOptions" :disabled="savingDialog" @update:model-value="onDialogModeChange" />
            </div>
          </div>

          <!-- relay 引导步骤 -->
          <div v-if="dialogPublicMode === 'relay'" class="space-y-3.5">
            <!-- Step 1：部署 relay -->
            <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden">
              <div class="px-4 pt-3.5 pb-3 flex items-start gap-3">
                <span class="mt-0.5 w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold bg-(--gd-color-primary) text-white shadow-sm">1</span>
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-3">
                    <h4 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.stepDeployTitle') }}</h4>
                    <button type="button" class="shrink-0 text-xs text-(--gd-color-primary) hover:underline font-medium" @click="openRelayDocs">
                      {{ t('settings.mobileAccess.deployDocs') }} ↗
                    </button>
                  </div>
                  <p class="text-xs text-gray-500 dark:text-[#8b8d95] mt-0.5 leading-relaxed">{{ t('settings.mobileAccess.stepDeployDesc') }}</p>
                </div>
              </div>
              <div class="px-4 pb-3.5 space-y-2">
                <div class="relay-deploy-markdown">
                  <MarkdownContent :content="relayDeployMarkdown" />
                </div>
                <p class="text-xs text-gray-500 dark:text-[#8b8d95] leading-relaxed">{{ t('settings.mobileAccess.deployHint') }}</p>
              </div>
            </section>

            <!-- Step 2：填入地址与令牌 -->
            <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3.5 space-y-3.5">
              <div class="flex items-start gap-3">
                <span class="mt-0.5 w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold bg-(--gd-color-primary) text-white shadow-sm">2</span>
                <div class="min-w-0 flex-1">
                  <h4 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.stepCredentialsTitle') }}</h4>
                  <p class="text-xs text-gray-500 dark:text-[#8b8d95] mt-0.5 leading-relaxed">{{ t('settings.mobileAccess.stepCredentialsDesc') }}</p>
                </div>
              </div>

              <div class="space-y-3.5 pl-9">
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.relayServerUrl') }}</span>
                  <GdInput v-model="relayForm.serverUrl" :placeholder="t('settings.mobileAccess.relayServerUrlPlaceholder')" :disabled="savingDialog" clearable />
                  <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.relayServerUrlHint') }}</span>
                </div>
                <div class="flex flex-col gap-1.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.relayToken') }}</span>
                    <span v-if="config.relay.hasToken" class="text-[11px] text-emerald-600 dark:text-emerald-400">{{ t('settings.mobileAccess.tokenSavedBadge') }}</span>
                  </div>
                  <div class="flex items-center gap-2">
                    <div class="flex-1 min-w-0">
                      <GdInput v-model="relayForm.token" type="password" show-password clearable :disabled="savingDialog"
                        :placeholder="config.relay.hasToken ? t('settings.mobileAccess.relayTokenKept') : t('settings.mobileAccess.relayTokenPlaceholder')" />
                    </div>
                    <GdButton class="shrink-0" :loading="testingRelay" :disabled="savingDialog || testingRelay || !relayForm.serverUrl.trim()" @click="testRelayConnection">
                      {{ testingRelay ? t('settings.mobileAccess.testing') : t('settings.mobileAccess.testConnection') }}
                    </GdButton>
                  </div>
                  <div v-if="relayTestResult" :class="['text-xs rounded-lg px-2.5 py-2 leading-relaxed break-all', relayTestResult.ok
                    ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400'
                    : 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400']">
                    <template v-if="relayTestResult.ok">
                      {{ t('settings.mobileAccess.testOk') }}
                      <template v-if="relayTestResult.publicUrl"> · {{ relayTestResult.publicUrl }}</template>
                    </template>
                    <template v-else>{{ relayTestResult.error || t('settings.mobileAccess.testFailed') }}</template>
                  </div>
                  <span v-else class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.relayTokenHint') }}</span>
                </div>
              </div>
            </section>

          </div>

          <!-- SSH 配置（已弃用但保留） -->
          <div v-else class="space-y-3.5">
            <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3.5 space-y-3.5">
              <div class="flex items-start gap-3">
                <span class="mt-0.5 w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold bg-(--gd-color-primary) text-white shadow-sm">1</span>
                <div class="min-w-0 flex-1">
                  <h4 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.sshStepBasic') }}</h4>
                </div>
              </div>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-3.5 pl-9">
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.sshHost') }}</span>
                  <GdInput v-model="sshForm.host" :placeholder="t('settings.mobileAccess.sshHostPlaceholder')" :disabled="savingDialog" clearable />
                </div>
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.sshPort') }}</span>
                  <GdInputNumber v-model="sshForm.port" :min="1" :max="65535" :disabled="savingDialog" class="w-full" />
                </div>
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.sshUsername') }}</span>
                  <GdInput v-model="sshForm.username" placeholder="root" :disabled="savingDialog" clearable />
                </div>
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.authMethod') }}</span>
                  <GdSegmented v-model="sshForm.authMethod" :options="authMethodOptions" :disabled="savingDialog" />
                </div>
                <div v-if="sshForm.authMethod === 'password'" class="flex flex-col gap-1.5 md:col-span-2">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.sshPassword') }}</span>
                  <GdInput v-model="sshForm.password" type="password" show-password clearable :disabled="savingDialog"
                    :placeholder="config.hasPassword ? t('settings.mobileAccess.passwordKept') : ''" />
                </div>
                <div v-else class="flex flex-col gap-1.5 md:col-span-2">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.privateKeyPath') }}</span>
                  <div class="flex gap-2">
                    <GdInput v-model="sshForm.privateKeyPath" :placeholder="t('settings.mobileAccess.privateKeyPathPlaceholder')" :disabled="savingDialog" clearable />
                    <GdButton v-if="isElectronEnv" :disabled="savingDialog" @click="selectPrivateKey">{{ t('settings.mobileAccess.selectFile') }}</GdButton>
                  </div>
                </div>
              </div>
            </section>

            <section class="rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3.5 space-y-3.5">
              <div class="flex items-start gap-3">
                <span class="mt-0.5 w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold bg-gray-100 dark:bg-[#2a2b30] text-gray-600 dark:text-[#c0c1c5]">2</span>
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <h4 class="text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.sshStepAdvanced') }}</h4>
                    <span class="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-[#2a2b30] text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.optionalTag') }}</span>
                  </div>
                </div>
              </div>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-3.5 pl-9">
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.remoteBind') }}</span>
                  <GdSelect v-model="sshForm.remoteBindAddress" :disabled="savingDialog" @change="handleRemoteBindChange">
                    <GdOption value="127.0.0.1" :label="t('settings.mobileAccess.remoteBindLoopback')" />
                    <GdOption value="0.0.0.0" :label="t('settings.mobileAccess.remoteBindAll')" />
                  </GdSelect>
                  <span class="text-xs text-gray-500 dark:text-[#8b8d95]">
                    {{ t('settings.mobileAccess.remoteBindHint') }}
                    <button type="button" class="text-(--gd-color-primary) hover:underline ml-1" @click="gatewayPortsDialogVisible = true">
                      {{ t('settings.mobileAccess.gatewayPortsHowTo') }}
                    </button>
                  </span>
                </div>
                <div class="flex flex-col gap-1.5">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.remotePort') }}</span>
                  <GdInputNumber v-model="sshForm.remotePort" :min="1" :max="65535" :disabled="savingDialog" class="w-full" />
                </div>
                <div class="flex flex-col gap-1.5 md:col-span-2">
                  <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.publicUrl') }}</span>
                  <GdInput v-model="sshForm.publicUrl" :placeholder="t('settings.mobileAccess.publicUrlPlaceholder')" :disabled="savingDialog" clearable />
                  <span class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.publicUrlHint') }}</span>
                </div>
                <div v-if="config.ssh.hostFingerprint" class="flex items-center justify-between gap-4 md:col-span-2">
                  <div class="flex flex-col gap-1 min-w-0">
                    <span class="text-xs font-medium text-gray-700 dark:text-[#c0c1c5]">{{ t('settings.mobileAccess.fingerprint') }}</span>
                    <code class="text-xs text-gray-500 dark:text-[#8b8d95] break-all">{{ config.ssh.hostFingerprint }}</code>
                  </div>
                  <GdButton size="small" :disabled="savingDialog" @click="clearFingerprint">{{ t('settings.mobileAccess.clearFingerprint') }}</GdButton>
                </div>
              </div>
            </section>
          </div>
        </div>
        <template #footer>
          <div class="w-full flex items-center justify-between gap-3 flex-wrap">
            <span class="text-xs" :class="dialogDirty ? 'text-amber-600 dark:text-amber-400' : 'text-gray-400 dark:text-[#8b8d95]'">
              {{ dialogDirty ? t('settings.mobileAccess.dialogUnsavedHint') : t('settings.mobileAccess.dialogSavedHint') }}
            </span>
            <div class="flex items-center gap-2">
              <GdButton :disabled="savingDialog" @click="configDialogVisible = false">{{ t('settings.mobileAccess.cancel') }}</GdButton>
              <GdButton type="primary" :loading="savingDialog" :disabled="!dialogDirty || savingDialog" @click="saveDialogConfig">{{ t('settings.mobileAccess.save') }}</GdButton>
            </div>
          </div>
        </template>
      </GdDialog>

      <!-- GatewayPorts 配置说明（仅旧 SSH 模式使用） -->
      <GdDialog v-model="gatewayPortsDialogVisible" :title="t('settings.mobileAccess.gatewayPortsTitle')" size="md">
        <div class="space-y-4 text-sm text-gray-700 dark:text-[#c0c1c5]">
          <p>{{ t('settings.mobileAccess.gatewayPortsIntro') }}</p>

          <div class="space-y-2">
            <p class="font-medium text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.gatewayPortsEnableTitle') }}</p>
            <div class="relative">
              <pre class="bg-gray-900 text-gray-100 rounded-lg p-3 pr-20 text-xs overflow-x-auto"><code>{{ gatewayPortsEnableCommand }}</code></pre>
              <GdButton class="!absolute right-2 top-2" size="small" @click="copyUrl(gatewayPortsEnableCommand)">{{ t('settings.mobileAccess.copy') }}</GdButton>
            </div>
            <p class="text-xs text-gray-500 dark:text-[#8b8d95]">{{ t('settings.mobileAccess.gatewayPortsEnableNote') }}</p>
          </div>

          <div class="space-y-2">
            <p class="font-medium text-gray-900 dark:text-[#e8e9ed]">{{ t('settings.mobileAccess.gatewayPortsVerifyTitle') }}</p>
            <div class="relative">
              <pre class="bg-gray-900 text-gray-100 rounded-lg p-3 pr-20 text-xs overflow-x-auto"><code>{{ gatewayPortsVerifyCommand }}</code></pre>
              <GdButton class="!absolute right-2 top-2" size="small" @click="copyUrl(gatewayPortsVerifyCommand)">{{ t('settings.mobileAccess.copy') }}</GdButton>
            </div>
          </div>

          <div class="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-700 dark:text-amber-400 space-y-1.5">
            <p>{{ t('settings.mobileAccess.gatewayPortsSecurity') }}</p>
            <p>{{ t('settings.mobileAccess.gatewayPortsAlternative') }}</p>
          </div>
        </div>
        <template #footer>
          <GdButton type="primary" @click="gatewayPortsDialogVisible = false">{{ t('settings.mobileAccess.gatewayPortsGotIt') }}</GdButton>
        </template>
      </GdDialog>
    </div>
  </div>
</template>

<script setup lang="ts">
import GdButton from '@/components/ui/GdButton.vue';
import GdSegmented from '@/components/ui/GdSegmented.vue';
import GdInputNumber from '@/components/ui/GdInputNumber.vue';
import GdSelect from '@/components/ui/GdSelect.vue';
import GdOption from '@/components/ui/GdSelectOption';
import GdInput from '@/components/ui/GdInput.vue';
import GdSwitch from '@/components/ui/GdSwitch.vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { notify } from '@/components/ui/toastService';
import { getErrorMessage } from '@/utils/errorMessage'
import { writeTextToClipboard } from '@/utils/clipboard'
import { openExternalBrowserTarget } from '@/utils/browserUtils'
import GdDialog from '@/components/ui/GdDialog.vue'
import MarkdownContent from '@/components/ui/MarkdownContent.vue'
import { apiService } from '@/services/ApiService'
import type {
  MobileAccessConfigView,
  MobileAccessPublicMode,
  MobileAccessStatusView,
  MobileAccessTunnelState,
  RelayTestResult,
} from '@/services/modules/mobile-access.api'

const { t } = useI18n()
const router = useRouter()

const isElectronEnv = typeof window !== 'undefined' && !!window.electronAPI

const config = reactive<MobileAccessConfigView>({
  lanEnabled: false,
  publicEnabled: false,
  publicMode: 'relay',
  hasPassword: false,
  passwordSet: false,
  authRequired: false,
  lanActive: false,
  port: null,
  ssh: {
    host: '',
    port: 22,
    username: '',
    authMethod: 'privateKey',
    privateKeyPath: '',
    remoteBindAddress: '127.0.0.1',
    remotePort: 8787,
    publicUrl: '',
    hostFingerprint: '',
  },
  relay: {
    serverUrl: '',
    publicUrl: '',
    hasToken: false,
  },
})

const authMethodOptions = [
  { label: t('settings.mobileAccess.authPrivateKey'), value: 'privateKey' },
  { label: t('settings.mobileAccess.authPassword'), value: 'password' },
];

const publicModeOptions = computed(() => [
  { label: t('settings.mobileAccess.modeRelay'), value: 'relay' },
  { label: t('settings.mobileAccess.modeSsh'), value: 'ssh' },
]);

/** 弹窗内的草稿表单（点击弹窗保存后才写回后端） */
const sshForm = reactive({
  host: '',
  port: 22,
  username: '',
  authMethod: 'privateKey' as 'password' | 'privateKey',
  password: '',
  privateKeyPath: '',
  remoteBindAddress: '127.0.0.1' as '127.0.0.1' | '0.0.0.0',
  remotePort: 8787,
  publicUrl: '',
})

const relayForm = reactive({
  serverUrl: '',
  token: '',
  publicUrl: '',
})

const dialogPublicMode = ref<MobileAccessPublicMode>('relay')
const relayDeployCommand =
  'curl -fsSL https://ai.dingd.cn/plugins/guada-relay/install.sh | sudo bash -s -- --addr :8787'
const relayDeployMarkdown = `\`\`\`bash
${relayDeployCommand}
\`\`\``
const RELAY_GUIDE_URL = 'https://ai.dingd.cn/plugins/guada-relay/guide.html'

const configDialogVisible = ref(false)
const status = ref<MobileAccessStatusView | null>(null)
const savingLan = ref(false)
const savingPublic = ref(false)
const savingDialog = ref(false)
const testingRelay = ref(false)
const relayTestResult = ref<RelayTestResult | null>(null)
const reconnecting = ref(false)
const gatewayPortsDialogVisible = ref(false)
let pollTimer: ReturnType<typeof setInterval> | null = null

const serverConfigSummary = computed(() => {
  if (config.publicMode === 'relay') {
    return config.relay.serverUrl || t('settings.mobileAccess.notConfigured')
  }
  return config.ssh.host || t('settings.mobileAccess.notConfigured')
})

const dialogModeHint = computed(() =>
  dialogPublicMode.value === 'relay'
    ? t('settings.mobileAccess.modeRelayDesc')
    : t('settings.mobileAccess.modeSshDesc'),
)

const dialogDirty = computed(() => {
  if (dialogPublicMode.value !== config.publicMode) return true
  if (dialogPublicMode.value === 'relay') {
    return (
      relayForm.serverUrl !== config.relay.serverUrl ||
      !!relayForm.token
    )
  }
  return (
    sshForm.host !== config.ssh.host ||
    Number(sshForm.port) !== Number(config.ssh.port) ||
    sshForm.username !== config.ssh.username ||
    sshForm.authMethod !== config.ssh.authMethod ||
    !!sshForm.password ||
    sshForm.privateKeyPath !== config.ssh.privateKeyPath ||
    sshForm.remoteBindAddress !== config.ssh.remoteBindAddress ||
    Number(sshForm.remotePort) !== Number(config.ssh.remotePort) ||
    sshForm.publicUrl !== config.ssh.publicUrl
  )
})

/** 选择 0.0.0.0 时提醒服务器需开启 GatewayPorts（多数服务器默认关闭） */
function handleRemoteBindChange(val: string | number | (string | number)[]) {
  if (val === '0.0.0.0') {
    gatewayPortsDialogVisible.value = true
  }
}

const gatewayPortsEnableCommand = [
  "echo 'GatewayPorts clientspecified' | sudo tee -a /etc/ssh/sshd_config",
  "sudo sshd -t && sudo systemctl restart sshd",
].join('\n')

const gatewayPortsVerifyCommand = computed(() =>
  [
    'sudo sshd -T | grep -i gatewayports',
    `ss -lntp | grep ${sshForm.remotePort || 8787}`,
  ].join('\n'),
)

const lanUrls = computed(() => status.value?.lan.urls ?? [])
const publicUrl = computed(() => status.value?.public.url ?? null)
const gatewayPortsError = computed(() => {
  const err = status.value?.public.lastError ?? ''
  return /GatewayPorts|端口转发失败|administratively prohibited/i.test(err)
})

const publicStatusLabel = computed(() => {
  const state: MobileAccessTunnelState = status.value?.public.status ?? 'stopped'
  const map: Record<MobileAccessTunnelState, string> = {
    stopped: t('settings.mobileAccess.statusStopped'),
    connecting: t('settings.mobileAccess.statusConnecting'),
    connected: t('settings.mobileAccess.statusConnected'),
    error: t('settings.mobileAccess.statusError'),
  }
  return map[state]
})

const publicStatusDotClass = computed(() => {
  const state = status.value?.public.status ?? 'stopped'
  return {
    stopped: 'bg-gray-400',
    connecting: 'bg-amber-500 animate-pulse',
    connected: 'bg-emerald-500',
    error: 'bg-red-500',
  }[state]
})

const publicStatusClass = computed(() => {
  const state = status.value?.public.status ?? 'stopped'
  return {
    stopped: 'text-gray-500 dark:text-[#8b8d95]',
    connecting: 'text-amber-600 dark:text-amber-500',
    connected: 'text-emerald-600 dark:text-emerald-400',
    error: 'text-red-600 dark:text-red-400',
  }[state]
})

/** 用后端视图更新已保存配置（不触碰弹窗外的任何草稿状态） */
function applyView(view: MobileAccessConfigView) {
  Object.assign(config, {
    lanEnabled: view.lanEnabled,
    publicEnabled: view.publicEnabled,
    publicMode: view.publicMode,
    hasPassword: view.hasPassword,
    passwordSet: view.passwordSet,
    authRequired: view.authRequired,
    lanActive: view.lanActive,
    port: view.port,
    ssh: { ...view.ssh },
    relay: { ...view.relay },
  })
}

async function loadConfig() {
  try {
    applyView(await apiService.getMobileAccessConfig())
  } catch (error) {
    console.error('获取移动访问配置失败:', error)
  }
}

async function loadStatus() {
  try {
    status.value = await apiService.getMobileAccessStatus()
  } catch {
    // 轮询失败保持上一次状态
  }
}

/** 局域网开关：即时保存（监听地址变更需重启应用） */
async function handleLanToggle(val: string | number | boolean | undefined) {
  savingLan.value = true
  try {
    const view = await apiService.updateMobileAccessConfig({ lanEnabled: val === true })
    applyView(view)
    if (view.restartRequired) {
      notify.success(t('common.saveSuccess'), t('settings.mobileAccess.lanRestartRequired'))
    } else {
      notify.success(t('common.saveSuccess'), t('settings.mobileAccess.saved'))
    }
    await loadStatus()
  } catch (error) {
    config.lanEnabled = !config.lanEnabled
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  } finally {
    savingLan.value = false
  }
}

/** 公网开关：即时保存（使用已保存的服务器配置） */
async function handlePublicToggle(val: string | number | boolean | undefined) {
  savingPublic.value = true
  try {
    const view = await apiService.updateMobileAccessConfig({ publicEnabled: val === true })
    applyView(view)
    notify.success(t('common.saveSuccess'), t('settings.mobileAccess.saved'))
    await loadStatus()
  } catch (error) {
    config.publicEnabled = !config.publicEnabled
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  } finally {
    savingPublic.value = false
  }
}

function openConfigDialog() {
  dialogPublicMode.value = config.publicMode
  Object.assign(sshForm, {
    host: config.ssh.host,
    port: config.ssh.port,
    username: config.ssh.username,
    authMethod: config.ssh.authMethod,
    password: '',
    privateKeyPath: config.ssh.privateKeyPath,
    remoteBindAddress: config.ssh.remoteBindAddress,
    remotePort: config.ssh.remotePort,
    publicUrl: config.ssh.publicUrl,
  })
  Object.assign(relayForm, {
    serverUrl: config.relay.serverUrl,
    token: '',
    publicUrl: config.relay.publicUrl,
  })
  relayTestResult.value = null
  configDialogVisible.value = true
}

function onDialogModeChange(val: string | number | (string | number)[]) {
  if (savingDialog.value) return
  dialogPublicMode.value = val === 'ssh' ? 'ssh' : 'relay'
}

function sshPayload() {
  return {
    host: sshForm.host,
    port: sshForm.port,
    username: sshForm.username,
    authMethod: sshForm.authMethod,
    privateKeyPath: sshForm.privateKeyPath,
    remoteBindAddress: sshForm.remoteBindAddress,
    remotePort: sshForm.remotePort,
    publicUrl: sshForm.publicUrl,
    ...(sshForm.password ? { password: sshForm.password } : {}),
  }
}

function relayPayload() {
  return {
    serverUrl: relayForm.serverUrl,
    // 公网访问地址由 relay 下发；地址栏填域名/反代地址时会自动包含在下发地址里
    publicUrl: '',
    ...(relayForm.token ? { token: relayForm.token } : {}),
  }
}

/** 弹窗内手动保存：持久化接入方式与详细配置（不改公网开关状态） */
async function saveDialogConfig() {
  if (!dialogDirty.value || savingDialog.value) return
  savingDialog.value = true
  try {
    const view = await apiService.updateMobileAccessConfig({
      publicMode: dialogPublicMode.value,
      ...(dialogPublicMode.value === 'relay'
        ? { relay: relayPayload() }
        : { ssh: sshPayload() }),
    })
    applyView(view)
    configDialogVisible.value = false
    notify.success(t('common.saveSuccess'), t('settings.mobileAccess.saved'))
    await loadStatus()
  } catch (error) {
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  } finally {
    savingDialog.value = false
  }
}

/** 立即执行的动作：重连当前公网隧道（不修改配置） */
async function reconnectTunnel() {
  reconnecting.value = true
  try {
    await apiService.reconnectMobileAccessTunnel()
    notify.success(t('common.saveSuccess'), t('settings.mobileAccess.reconnecting'))
    await loadStatus()
  } catch (error) {
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  } finally {
    reconnecting.value = false
  }
}

async function selectPrivateKey() {
  try {
    const selected = await window.electronAPI?.selectFile?.()
    if (selected) sshForm.privateKeyPath = selected
  } catch (error) {
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  }
}

/** 立即执行的动作：清除已保存的 SSH 主机指纹（不修改弹窗里其它未保存草稿） */
async function clearFingerprint() {
  try {
    const view = await apiService.updateMobileAccessConfig({
      ssh: { clearHostFingerprint: true },
    })
    config.ssh.hostFingerprint = view.ssh.hostFingerprint
    notify.success(t('common.saveSuccess'), t('settings.mobileAccess.fingerprintCleared'))
  } catch (error) {
    notify.error(t('common.saveFailed'), getErrorMessage(error) || t('common.error.unknown'))
  }
}

watch(
  () => [relayForm.serverUrl, relayForm.token],
  () => {
    relayTestResult.value = null
  },
)

async function testRelayConnection() {
  if (testingRelay.value || savingDialog.value) return
  testingRelay.value = true
  relayTestResult.value = null
  try {
    relayTestResult.value = await apiService.testMobileAccessRelay({
      serverUrl: relayForm.serverUrl.trim(),
      ...(relayForm.token.trim() ? { token: relayForm.token.trim() } : {}),
    })
  } catch (error) {
    relayTestResult.value = {
      ok: false,
      publicUrl: null,
      route: null,
      error: getErrorMessage(error) || t('settings.mobileAccess.testFailed'),
    }
  } finally {
    testingRelay.value = false
  }
}

async function openRelayDocs() {
  const result = await openExternalBrowserTarget({ kind: 'url', value: RELAY_GUIDE_URL })
  if (!result.success) {
    notify.error(t('common.saveFailed'), result.error || t('common.error.unknown'))
  }
}

async function copyUrl(url: string) {
  const ok = await writeTextToClipboard(url)
  if (ok) {
    notify.success(t('common.saveSuccess'), t('settings.mobileAccess.copied'))
  } else {
    notify.error(t('common.saveFailed'), t('settings.mobileAccess.copyFailed'))
  }
}

function goSetPassword() {
  router.push({ name: 'SystemSettings', params: { tab: 'security' } })
}

function restartApp() {
  if (window.electronAPI?.relaunchApp) {
    void window.electronAPI.relaunchApp()
  }
}

onMounted(async () => {
  if (!isElectronEnv) return
  await Promise.all([loadConfig(), loadStatus()])
  pollTimer = setInterval(loadStatus, 4000)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
})
</script>

<style scoped>
/* 部署命令默认折行显示，不需要折行切换按钮 */
.relay-deploy-markdown :deep(.custom-code-block code.hljs) {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: normal;
}
.relay-deploy-markdown :deep(.custom-code-block .code-scroll) {
  overflow-x: hidden;
}
.relay-deploy-markdown :deep(.custom-code-block .code-wrap-button) {
  display: none;
}
</style>
