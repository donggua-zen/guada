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

  routerInstance.replace({ name: 'Login', query: { redirect: pagePath } })
}

/**
 * 手动触发认证错误处理
 * 可在任何地方调用此函数来触发登录跳转
 */
export function triggerAuthRedirect() {
  console.log('手动触发认证重定向')
  handleAuthError()
}
