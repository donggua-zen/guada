/**
 * 全局错误处理器
 * 
 * 负责统一处理应用中的未捕获异常，特别是认证过期等需要全局响应的错误。
 */

import { useRouter } from 'vue-router'

let routerInstance: ReturnType<typeof useRouter> | null = null

/**
 * 初始化全局错误处理器
 * 必须在应用启动时调用，传入 router 实例
 */
export function initGlobalErrorHandler(router: ReturnType<typeof useRouter>) {
  routerInstance = router
  
  // 监听未处理的 Promise rejection
  window.addEventListener('unhandledrejection', (event) => {
    const error = event.reason
    
    // 检查是否为认证错误
    if (error?.isAuthError || error?.statusCode === 401) {
      console.log('全局捕获到未处理的认证错误，跳转到登录页')
      handleAuthError()
      // 阻止默认的 console 警告
      event.preventDefault()
    }
  })
  
  // 监听全局错误
  window.addEventListener('error', (event) => {
    const error = event.error
    
    // 检查是否为认证错误
    if (error?.isAuthError || error?.statusCode === 401) {
      console.log('全局捕获到同步认证错误，跳转到登录页')
      handleAuthError()
    }
  })
  
  console.log('全局错误处理器已初始化')
}

/**
 * 当前页面的地址（站内路径 + 查询串，不含 hash 模式的 #）。
 *
 * 必须读 window.location 而不是 router.currentRoute：整页加载时，路由要等目标页
 * 组件的代码块加载完才完成首次导航，在那之前 currentRoute 一直是初始值 "/"。
 * 此时若因 401 跳转，就会把用户真正要去的页面打断。
 */
function currentPagePath(): string {
  const { pathname, search, hash } = window.location
  return hash ? hash.substring(1) : `${pathname}${search}`
}

/**
 * 登录跳转单飞：401 往往成批到达（回前台时 WS 重连、侧栏对账、页面补拉同时发）。
 * 若每个 401 都 router.replace，后一次会取消前一次在途导航，NProgress 跟着
 * start/done 反复启停，看起来就是进度条一会长一会短。导航 settle 前只跳一次。
 */
let redirecting = false
let releaseTimer: ReturnType<typeof setTimeout> | null = null
/** 兜底释放：replace 的 Promise 迟迟不 settle 时也不能永久锁死后续跳转 */
const REDIRECT_RELEASE_TIMEOUT_MS = 15_000

function releaseAuthRedirect(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }
  redirecting = false
}

function isOnLoginRoute(): boolean {
  // 导航提交前 window.location 仍是旧路径，currentRoute 覆盖在途窗口
  if (routerInstance?.currentRoute?.value?.name === 'Login') return true
  return currentPagePath().split(/[?#]/)[0] === '/login'
}

/**
 * 处理认证错误，执行跳转
 *
 * 带上当前页作为 redirect：登录页登录成功后会跳回来
 * （外部登录要经过一次整页跳转，不带的话用户登录完总是落回首页）。
 */
function handleAuthError() {
  if (!routerInstance) {
    console.error('Router 实例未初始化，无法执行跳转')
    return
  }

  const pagePath = currentPagePath()
  const pageRoute = pagePath.split(/[?#]/)[0]
  // 这些页面上的 401 不跳转：
  // - 登录页：会形成循环
  // - 外部登录回调页：地址里的一次性授权码不能丢，成功与失败由页面自己处理
  // - 后端等待页：冷启动时的 401 是后端未就绪所致，就绪后路由守卫自会把用户送到该去的页面
  if (pageRoute === '/login' || pageRoute === '/auth/callback' || pageRoute === '/empty') {
    return
  }
  if (redirecting || isOnLoginRoute()) return

  redirecting = true
  releaseTimer = setTimeout(releaseAuthRedirect, REDIRECT_RELEASE_TIMEOUT_MS)

  const navigation = routerInstance.replace({ name: 'Login', query: { redirect: pagePath } })
  // 同步返回（测试桩/旧实现）立即释放，避免把后续跳转锁死
  if (navigation && typeof navigation.then === 'function') {
    navigation.then(releaseAuthRedirect, releaseAuthRedirect)
  } else {
    releaseAuthRedirect()
  }
}

/**
 * 手动触发认证错误处理
 * 可在任何地方调用此函数来触发登录跳转
 */
export function triggerAuthRedirect() {
  console.log('手动触发认证重定向')
  handleAuthError()
}
