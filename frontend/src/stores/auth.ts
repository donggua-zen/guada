// stores/auth.ts
import { defineStore } from 'pinia'
import { ref, computed, type Ref, type ComputedRef } from 'vue'
import { apiService } from '@/services/ApiService'
import { t } from '@/locales'
import { NetworkError } from '@/utils/errors'
import { getApiErrorStatus, getErrorMessage } from '@/utils/errorMessage'
import type { AuthMethod, AuthStatus, LoginRequest, User } from '@/types/service'
import type { AuthResult } from '@/services/modules/auth.api'

/**
 * 跳转登录期间暂存在 sessionStorage 的信息：回来后核对 state，并跳回原来的页面。
 * sessionStorage 绑定发起登录的那个标签页，整页跳到外部登录页再回来仍然读得到。
 */
const PENDING_REDIRECT_KEY = 'auth.redirect'

/**
 * 旧版本在浏览器里保存过登录令牌。凭据现在只在 HttpOnly 会话 Cookie 里，
 * 启动时把这些遗留键清掉（清不掉的旧令牌也不再有意义，后端已不接受 Bearer）。
 */
const LEGACY_STORAGE_KEYS = ['token', 'user'] as const

function clearLegacyStorage(): void {
    for (const key of LEGACY_STORAGE_KEYS) {
        try {
            localStorage.removeItem(key)
            sessionStorage.removeItem(key)
        } catch {
            /* 隐私模式等场景下 storage 不可写：忽略 */
        }
    }
}

interface PendingRedirect {
    methodId: string
    state: string
    redirectAfter: string
}

/**
 * 会话探测三态：
 * - valid：服务端确认 Cookie 有效
 * - invalid：服务端明确拒绝（401 / 缺用户视图）
 * - unknown：网络错误、超时、5xx、2xx 非 JSON——这次没问出来，不能当成已登录
 */
type SessionProbe = 'valid' | 'invalid' | 'unknown'

/**
 * 只接受站内相对路径，堵住开放重定向：必须以单个 / 开头。
 * `//host` 与 `/\host` 浏览器都会当成绝对地址。
 */
export function isSafeRedirectTarget(target: unknown): target is string {
    return (
        typeof target === 'string' &&
        target.startsWith('/') &&
        !target.startsWith('//') &&
        !target.includes('\\')
    )
}

/** 兼容只返回 { passwordSet } 的旧响应：按「本地账户 + 账号密码」处理 */
function normalizeAuthStatus(raw: Partial<AuthStatus> | null | undefined): AuthStatus {
    const passwordSet = raw?.passwordSet === true
    const provider = raw?.provider
    return {
        passwordSet,
        authRequired: typeof raw?.authRequired === 'boolean' ? raw.authRequired : passwordSet,
        provider: {
            id: provider?.id ?? 'local',
            displayName: provider?.displayName ?? '',
            methods: Array.isArray(provider?.methods)
                ? provider.methods
                : [{ id: 'password', kind: 'password' as const, label: '' }],
            managesPassword: provider?.managesPassword !== false,
            editableProfile: provider?.editableProfile !== false,
        },
    }
}

function readPendingRedirect(): PendingRedirect | null {
    const raw = sessionStorage.getItem(PENDING_REDIRECT_KEY)
    if (!raw) return null
    try {
        return JSON.parse(raw) as PendingRedirect
    } catch {
        return null
    }
}

/**
 * 认证状态 Store
 *
 * 登录方式由后端的认证 provider 决定（authStatus.provider）：本地账户是账号密码，
 * 外部体系是跳转登录。本 store 只区分「要不要登录」和「有哪些登录入口」，
 * 不关心具体是哪一种。
 *
 * **浏览器侧不持有任何凭据**：会话在 HttpOnly Cookie 里，页面脚本读不到。
 * 因此 `authenticated` 只是「服务端刚确认过这个浏览器已进入」的内存标记，
 * 刷新后由 `ensureEntry` 向服务端重新确认（凭 Cookie 自动恢复）。
 */
export const useAuthStore = defineStore('auth', () => {
    // 启动即清理旧版本遗留的令牌（用户最多重新登录一次）
    clearLegacyStorage()

    // 状态：user 只用于展示；刷新后由服务端重新拉取
    const user: Ref<User | null> = ref(null)
    /** 服务端确认过当前浏览器处于已进入状态（内存标记，不落盘） */
    const authenticated: Ref<boolean> = ref(false)

    // 是否已设本地密码（安全页的「访问密码」开关；取代原 autoLoginEnabled 开关）
    const passwordSet: Ref<boolean> = ref(false)

    // 当前部署的登录方式描述；null = 尚未取到（后端未就绪，或查询失败）
    const authStatus: Ref<AuthStatus | null> = ref(null)

    // 计算属性
    const isAuthenticated: ComputedRef<boolean> = computed(() => authenticated.value)

    /** 是否需要登录。状态未知时退回「是否设了密码」，与引入登录方式之前的行为一致 */
    const authRequired: ComputedRef<boolean> = computed(() => authStatus.value?.authRequired ?? passwordSet.value)
    /** 密码是否由本应用管理（外部体系托管时为 false） */
    const managesPassword: ComputedRef<boolean> = computed(() => authStatus.value?.provider.managesPassword ?? true)
    /** 用户名 / 昵称 / 头像是否可改 */
    const editableProfile: ComputedRef<boolean> = computed(() => authStatus.value?.provider.editableProfile ?? true)
    const passwordMethods: ComputedRef<AuthMethod[]> = computed(
        () => authStatus.value?.provider.methods.filter((m) => m.kind === 'password') ?? [],
    )
    const redirectMethods: ComputedRef<AuthMethod[]> = computed(
        () => authStatus.value?.provider.methods.filter((m) => m.kind === 'redirect') ?? [],
    )

    // 定时验证定时器引用
    let refreshTimer: number | null = null
    const REFRESH_INTERVAL = 30 * 60 * 1000 // 30分钟
    // 入口探测超时：移动端回前台/弱网下，半开连接可能一直挂到全局 60s
    const AUTH_PROBE_TIMEOUT_MS = 15 * 1000

    /** 服务端确认进入后的内存落地。账号密码、免密进入、外部登录回调共用 */
    function applyLogin(result: AuthResult): void {
        user.value = result.user
        authenticated.value = true
        if (typeof result.user?.passwordSet === 'boolean') {
            passwordSet.value = result.user.passwordSet
        }
        startAuthRefreshTimer()
    }

    /** 清掉本地登录态（不触碰服务端） */
    function clearLocalAuth(): void {
        user.value = null
        authenticated.value = false
        stopAuthRefreshTimer()
    }

    // Actions
    async function login(credentials: LoginRequest): Promise<boolean> {
        try {
            const result = await apiService.login(credentials)

            if (!result?.user) {
                throw new Error(t('common.auth.loginFailed'))
            }

            // rememberMe 由服务端译为持久/会话 Cookie；前端不保存任何东西
            applyLogin(result)
            return true
        } catch (error) {
            console.error("登录失败:", error)
            // 直接抛出原始错误，保留 statusCode 等信息
            throw error
        }
    }

    async function logout(): Promise<void> {
        // 先清本地标记：即使服务端不可达，界面也立即退出
        clearLocalAuth()
        sessionStorage.removeItem(PENDING_REDIRECT_KEY)
        try {
            await apiService.logout()
        } catch (error) {
            console.warn('登出请求失败（本地状态已清除）:', error)
        }
    }

    /**
     * 页面刷新时初始化认证状态：向服务端确认 Cookie 是否仍然有效。
     */
    async function initializeAuth(): Promise<boolean> {
        const isValid = await checkAuth()
        if (isValid) {
            startAuthRefreshTimer()
        }
        return isValid
    }

    /**
     * 用受保护接口探测当前浏览器会话，三态区分「有效 / 已失效 / 无法判断」。
     *
     * 关键：网络错误、超时、5xx、2xx 非 JSON 都只说明"这次没问出来"，不能当成
     * "已登录"——否则入口守卫会拿着一个未落地的 true 把用户弹回应用，和 401
     * 跳转形成死循环（移动端回前台时 401 与半开连接高发）。
     */
    async function probeSession(): Promise<SessionProbe> {
        try {
            const userData = await apiService.getProfile({ timeout: AUTH_PROBE_TIMEOUT_MS })
            // 契约：/user/profile 必须返回用户视图。拿不到就当作未登录，
            // 不能把 undefined 当成"验证通过"（否则守卫会误放行）。
            if (!userData || typeof userData !== 'object' || !userData.username) {
                clearLocalAuth()
                return 'invalid'
            }
            user.value = userData
            authenticated.value = true
            if (typeof userData?.passwordSet === 'boolean') {
                passwordSet.value = userData.passwordSet
            }
            return 'valid'
        } catch (error) {
            console.error('认证检查失败:', error)

            // 兼容 ApiService 拦截器转换后的 401 错误
            if (getApiErrorStatus(error) === 401 ||
                getErrorMessage(error).includes('Invalid session') ||
                getErrorMessage(error).includes('Missing authentication token') ||
                getErrorMessage(error).includes('Authentication required')) {
                clearLocalAuth()
                return 'invalid'
            }

            // 连接错误 / 超时 / 5xx / 2xx 非 JSON：无法判断，保留现状
            if (error instanceof NetworkError ||
                getErrorMessage(error).includes('无法连接到后端服务') ||
                getErrorMessage(error).includes('API服务初始化中')) {
                console.warn('后端服务未就绪，保留登录状态')
            }
            return 'unknown'
        }
    }

    /**
     * 布尔兼容层：invalid → false；valid/unknown → true。
     * unknown 保留 true 是既有语义——网络错误不主动登出，避免后端短暂不可达时误踢。
     */
    async function checkAuth(): Promise<boolean> {
        return (await probeSession()) !== 'invalid'
    }

    /**
     * 启动定时验证定时器，每30分钟向服务端确认一次会话是否仍有效
     */
    function startAuthRefreshTimer(): void {
        stopAuthRefreshTimer()
        refreshTimer = window.setInterval(() => {
            console.log('[AuthStore] 执行定时认证验证')
            checkAuth().then((isValid) => {
                if (!isValid) {
                    console.warn('[AuthStore] 定时验证失败，用户已登出')
                }
            })
        }, REFRESH_INTERVAL)
    }

    /**
     * 停止定时验证定时器
     */
    function stopAuthRefreshTimer(): void {
        if (refreshTimer !== null) {
            window.clearInterval(refreshTimer)
            refreshTimer = null
        }
    }

    /**
     * 查询认证状态：有哪些登录方式、是否需要登录。
     *
     * 失败重试后仍失败时返回 null（未知）——**不把"查询失败"误判为"需要登录"**，
     * 否则后端未就绪的瞬间会把免密用户踢到登录页。
     */
    async function fetchAuthStatus(): Promise<AuthStatus | null> {
        const MAX_ATTEMPTS = 3
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            try {
                const status = normalizeAuthStatus(
                    await apiService.getAuthStatus({ timeout: AUTH_PROBE_TIMEOUT_MS }),
                )
                authStatus.value = status
                passwordSet.value = status.passwordSet
                return status
            } catch (error) {
                console.error(`获取认证状态失败(第 ${attempt + 1}/${MAX_ATTEMPTS} 次):`, error)
                if (attempt < MAX_ATTEMPTS - 1) {
                    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
                }
            }
        }
        return null
    }

    /** 是否设了本地密码；查询失败（未知）时为 null */
    async function fetchPasswordSet(): Promise<boolean | null> {
        return (await fetchAuthStatus())?.passwordSet ?? null
    }

    /** 兼容旧调用：返回 passwordSet；查询失败（未知）时按"未设密码"返回 false */
    async function checkAuthStatus(): Promise<boolean> {
        return (await fetchPasswordSet()) === true
    }

    /** 后端已明确表示需要登录（例如 /auth/auto-login 回 400）时同步本地状态 */
    function markAuthRequired(): void {
        if (authStatus.value) {
            authStatus.value = { ...authStatus.value, authRequired: true }
            return
        }
        // 连登录方式都没取到：沿用「需要登录 = 设了密码」的旧语义
        passwordSet.value = true
    }

    /**
     * 尝试免密进入（由服务端裁决，不会绕过登录）：
     * - 不需要登录 → 服务端下发会话 Cookie → 'entered'
     * - 需要登录 → 后端返回 400 → 'password-required'
     * - 网络/后端不可用 → 'unavailable'
     */
    async function attemptAutoLogin(): Promise<'entered' | 'password-required' | 'unavailable'> {
        try {
            const result = await apiService.autoLogin()

            if (!result?.user) {
                console.warn('自动登录失败：未获取到用户信息')
                return 'unavailable'
            }

            applyLogin(result)

            console.log('自动登录成功')
            return 'entered'
        } catch (error) {
            if (getApiErrorStatus(error) === 400) {
                // 后端明确告知：需要登录，必须显式登录
                markAuthRequired()
                return 'password-required'
            }
            console.error("自动登录失败:", error)
            return 'unavailable'
        }
    }

    /** 兼容旧调用：免密进入成功返回 true */
    async function tryAutoLogin(): Promise<boolean> {
        return (await attemptAutoLogin()) === 'entered'
    }

    /**
     * 发起跳转式登录（如 OIDC）：拿到授权地址后整页跳转。
     * 跳走之前把 state 与要跳回的页面存进 sessionStorage，回来后在回调页核对。
     */
    async function loginWithRedirect(methodId: string, redirectAfter: string): Promise<void> {
        const { authorizeUrl, state } = await apiService.authorize(methodId)
        const pending: PendingRedirect = {
            methodId,
            state,
            redirectAfter: isSafeRedirectTarget(redirectAfter) ? redirectAfter : '/',
        }
        sessionStorage.setItem(PENDING_REDIRECT_KEY, JSON.stringify(pending))
        window.location.assign(authorizeUrl)
    }

    /**
     * 跳转式登录回调：核对 state（防伪造 / 防重放）后换取会话 Cookie。
     * @returns 登录后应跳回的站内路径
     */
    async function completeRedirectLogin(code: string, state: string): Promise<string> {
        const pending = readPendingRedirect()
        // state 一次性：无论成败都清掉
        sessionStorage.removeItem(PENDING_REDIRECT_KEY)
        if (!pending || !state || pending.state !== state) {
            throw new Error(t('ui.login.redirectStateMismatch'))
        }

        const result = await apiService.completeLogin(pending.methodId, code, state)
        if (!result?.user) {
            throw new Error(t('common.auth.loginFailed'))
        }
        applyLogin(result)
        return pending.redirectAfter
    }

    /**
     * 统一入口决策（路由守卫唯一入口）：
     * 1. 本页面上次已确认进入 → 再向服务端校验一次（Cookie 可能已过期）
     * 2. 查认证状态：
     *    - 需要登录 → 用受保护接口探测 Cookie；有效即进入，无效去登录页
     *    - 不需要登录 / 状态未知 → 由 /auth/auto-login 裁决
     *      （服务端权威：需要登录时返回 400，因此不会误放行）
     */
    async function ensureEntry(): Promise<'entered' | 'login' | 'unavailable'> {
        let probe: SessionProbe | null = null

        if (authenticated.value) {
            probe = await probeSession()
            if (probe === 'valid') {
                // 不阻塞进入：状态到了，读它的计算属性会自动更新
                if (!authStatus.value) void fetchAuthStatus()
                return 'entered'
            }
            // 探测无法判断：不能冒充 entered，否则登录守卫会把用户弹回应用，
            // 与 401 跳转形成死循环
            if (probe === 'unknown') return 'unavailable'
            // invalid：继续走状态查询，免密实例可能重新进入
        }

        const status = await fetchAuthStatus()
        if (status?.authRequired) {
            // 需要登录：刷新后 Cookie 可能仍然有效，探测一次决定进页面还是去登录页
            if (probe === 'invalid') return 'login'
            probe = await probeSession()
            if (probe === 'valid') return 'entered'
            if (probe === 'invalid') return 'login'
            return 'unavailable'
        }

        const result = await attemptAutoLogin()
        if (result === 'entered') return 'entered'
        if (result === 'password-required') return 'login'
        return 'unavailable'
    }

    return {
        // 状态
        user,
        authenticated,
        passwordSet,
        authStatus,
        isAuthenticated,
        authRequired,
        managesPassword,
        editableProfile,
        passwordMethods,
        redirectMethods,
        // Actions
        login,
        logout,
        initializeAuth,
        checkAuth,
        checkAuthStatus,
        tryAutoLogin,
        fetchPasswordSet,
        fetchAuthStatus,
        loginWithRedirect,
        completeRedirectLogin,
        ensureEntry
    }
})
