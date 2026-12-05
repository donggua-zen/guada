<template>
  <div class="flex flex-col h-full">
    <CustomTitlebar />
    <div class="flex-1 flex items-center justify-center bg-(--gd-color-bg) p-5">
      <div class="w-full max-w-md p-10 text-center">
        <h1 class="text-4xl font-semibold text-(--gd-color-text) m-0 mb-4">GuaDa</h1>

        <template v-if="error">
          <p class="text-sm text-(--gd-color-text-gray) m-0 mb-6 break-all">{{ error }}</p>
          <GdButton type="primary" size="large" class="h-11 text-base font-medium rounded-xl" @click="backToLogin">
            {{ t('ui.login.backToLogin') }}
          </GdButton>
        </template>
        <p v-else class="text-sm text-(--gd-color-text-gray) m-0">{{ t('ui.login.callbackWorking') }}</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { getErrorMessage } from '@/utils/errorMessage'
import GdButton from '@/components/ui/GdButton.vue'
import CustomTitlebar from './CustomTitlebar.vue'

/**
 * 外部登录（如 OIDC）的回调页：外部体系把用户带回到这里，
 * 页面把地址栏里的 code + state 交给后端换取本应用的凭据，然后跳回来源页。
 *
 * 这是公开路由：进来时还没有凭据，页面本身不发任何需要登录的请求。
 */
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()

const error = ref('')

const queryString = (name: string): string => {
  const value = route.query[name]
  return typeof value === 'string' ? value : ''
}

onMounted(async () => {
  // 外部体系直接报错（用户取消、客户端配置不对等）：不带 code，展示原因后回登录页重来
  const externalError = queryString('error')
  if (externalError) {
    const reason = queryString('error_description') || externalError
    error.value = t('ui.login.redirectFailed', { reason })
    return
  }

  try {
    const target = await authStore.completeRedirectLogin(queryString('code'), queryString('state'))
    await router.replace(target)
  } catch (e) {
    console.error('外部登录回调失败:', e)
    error.value = getErrorMessage(e) || t('ui.login.failed')
  }
})

const backToLogin = () => {
  router.replace({ name: 'Login' })
}
</script>

<style scoped>
</style>
