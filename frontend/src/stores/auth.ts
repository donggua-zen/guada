// stores/auth.ts
import { defineStore } from 'pinia'
import { ref, computed, type Ref, type ComputedRef } from 'vue'
import { apiService } from '@/services/ApiService'
import { t } from '@/locales'
import { NetworkError } from '@/utils/errors'
import { getApiErrorStatus, getErrorMessage } from '@/utils/errorMessage'
import type { AuthMethod, AuthStatus, LoginRequest, User } from '@/types/service'

/**
 * 跳转登录期间暂存在 sessionStorage 的信息：回来后核对 state，并跳回原来的页面。
 * sessionStorage 绑定发起登录的那个标签页，整页跳到外部登录页再回来仍然读得到。
 */
const PENDING_REDIRECT_KEY = 'auth.redirect'

interface PendingRedirect {
    methodId: string
    state: string
    redirectAfter: string
}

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
 */
export const useAuthStore = defineStore('auth', () => {
    // Token 存储：优先从 localStorage 读取（记住我），否则使用 sessionStorage
    const getStoredToken = (): string | null => {
        return localStorage.getItem('token') || sessionStorage.getItem('token')
    }

    const getStoredUser = (): User | null => {
        const storedUser = localStorage.getItem('user') || sessionStorage.getItem('user')
        if (storedUser) {
            try {
                return JSON.parse(storedUser)
            } catch {
                return null
            }
        }
        return null
    }

    // 状态：store 创建时立即从 storage 恢复，确保刷新后数据不丢失
    const user: Ref<User | null> = ref(getStoredUser())
    const token: Ref<string | null> = ref(getStoredToken())

    // 是否已设本地密码（安全页的「访问密码」开关；取代原 autoLoginEnabled 开关）
    const passwordSet: Ref<boolean> = ref(false)

    // 当前部署的登录方式描述；null = 尚未取到（后端未就绪，或查询失败）
    const authStatus: Ref<AuthStatus | null> = ref(null)

    // 计算属性
    const isAuthenticated: ComputedRef<boolean> = computed(() => !!token.value)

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

    /** 把登录凭据落到 storage 与状态。账号密码、免密进入、外部登录回调共用 */
    function applyLogin(credentials: { accessToken: string; user: User }, remember: boolean): void {
        // 根据 remember 决定存储位置，并清除另一位置的旧数据避免残留
        if (remember) {
            localStorage.setItem('token', credentials.accessToken)
            localStorage.setItem('user', JSON.stringify(credentials.user))
            sessionStorage.removeItem('token')
            sessionStorage.removeItem('user')
        } else {
            sessionStorage.setItem('token', credentials.accessToken)
            sessionStorage.setItem('user', JSON.stringify(credentials.user))
            localStorage.removeItem('token')
            localStorage.removeItem('user')
        }

        token.value = credentials.accessToken
        user.value = credentials.user
        if (typeof credentials.user?.passwordSet === 'boolean') {
            passwordSet.value = credentials.user.passwordSet
        }

        // 启动定时验证
        startAuthRefreshTimer()
    }

    // Actions
    async function login(credentials: LoginRequest & { rememberMe?: boolean }): Promise<boolean> {
        try {
            const result = await apiService.login(credentials)

            if (!result.accessToken) {
                throw new Error(t('common.auth.loginFailed'))
            }

            applyLogin(result, credentials.rememberMe === true)

            return true
        } catch (error) {
            console.error("登录失败:", error)
            // 直接抛出原始错误，保留 statusCode 等信息
            throw error
        }
    }

    function logout(): void {
        // 清除所有存储中的认证信息
        localStorage.removeItem('token')
        localStorage.removeItem('user')
        sessionStorage.removeItem('token')
        sessionStorage.removeItem('user')
        sessionStorage.removeItem(PENDING_REDIRECT_KEY)

        token.value = null
        user.value = null

        // 停止定时验证
        stopAuthRefreshTimer()
    }

    /**
     * 页面刷新时初始化认证状态
     * 优先从 storage 恢复 token，然后异步验证 token 有效性并刷新用户信息
     */
    async function initializeAuth(): Promise<boolean> {
        const storedToken = getStoredToken()
        if (!storedToken) {
            return false
        }

        // 先恢复 token，让 isAuthenticated 立即为 true，避免路由守卫拦截
        token.value = storedToken

        // 尝试从 storage 恢复用户信息（作为临时展示，后续会被验证结果覆盖）
        const storedUser = localStorage.getItem('user') || sessionStorage.getItem('user')
        if (storedUser) {
            try {
                user.value = JSON.parse(storedUser)
            } catch {
                user.value = null
            }
        }

        // 同步验证 token 并刷新用户信息
        const isValid = await checkAuth()
        if (isValid) {
            startAuthRefreshTimer()
        }
        return isValid
    }

    async function checkAuth(): Promise<boolean> {
        const storedToken = getStoredToken()
        if (!storedToken) return false

        try {
            const userData = await apiService.getProfile()
            user.value = userData
            token.value = storedToken
            if (typeof userData?.passwordSet === 'boolean') {
                passwordSet.value = userData.passwordSet
            }

            // 同步用户信息到存储，保持与 token 相同的位置
            const tokenInLocalStorage = !!localStorage.getItem('token')
            if (tokenInLocalStorage) {
                localStorage.setItem('user', JSON.stringify(userData))
            } else {
                sessionStorage.setItem('user', JSON.stringify(userData))
            }

            return true
        } catch (error) {
            console.error('认证检查失败:', error)

            // 如果是连接错误，不要清除token，保留登录状态
            if (error instanceof NetworkError ||
                getErrorMessage(error).includes('无法连接到后端服务') ||
                getErrorMessage(error).includes('API服务初始化中')) {
                console.warn('后端服务未就绪，保留登录状态')
                // 保留token和用户信息，等待后端就绪
                return true
            }

            // 兼容 ApiService 拦截器转换后的 401 错误
            if (getApiErrorStatus(error) === 401 ||
                getErrorMessage(error).includes('Invalid token') ||
                getErrorMessage(error).includes('Authentication required')) {
                logout()
                return false
            }

            // 其他错误也保留登录状态
            return true
        }
    }

    /**
     * 启动定时验证定时器，每30分钟验证一次token有效性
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
                const status = normalizeAuthStatus(await apiService.getAuthStatus())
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
     * - 不需要登录 → 签发凭据，写入 sessionStorage
     * - 需要登录 → 后端返回 400 → 'login-required'
     * - 网络/后端不可用 → 'unavailable'
     */
    async function attemptAutoLogin(): Promise<'entered' | 'password-required' | 'unavailable'> {
        try {
            const result = await apiService.autoLogin()

            if (!result || !result.accessToken) {
                console.warn('自动登录失败：未获取到 token')
                return 'unavailable'
            }

            // 自动登录使用 sessionStorage，不记住
            applyLogin(result, false)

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
     * 跳转式登录回调：核对 state（防伪造 / 防重放）后换取凭据。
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
        if (!result?.accessToken) {
            throw new Error(t('common.auth.loginFailed'))
        }
        applyLogin(result, false)
        return pending.redirectAfter
    }

    /**
     * 统一入口决策（路由守卫唯一入口）：
     * 1. 已有 token → 服务端校验；通过即进入（401 会 logout 后继续走第 2 步）。
     *    此时顺带补查一次登录方式（设置页据此刻画能否改密码 / 资料）——
     *    刷新后 store 是新的，不查的话这些开关会一直停在缺省值
     * 2. 无 token（或刚失效）→ 查认证状态：
     *    - 需要登录 → 'login'（登录页按登录方式渲染表单或跳转按钮）
     *    - 不需要登录 / 状态未知 → 由 /auth/auto-login 裁决
     *      （服务端权威：需要登录时返回 400，因此不会误放行）
     */
    async function ensureEntry(): Promise<'entered' | 'login' | 'unavailable'> {
        if (token.value) {
            const ok = await checkAuth()
            if (ok) {
                // 不阻塞进入：状态到了，读它的计算属性会自动更新
                if (!authStatus.value) void fetchAuthStatus()
                return 'entered'
            }
        }

        const status = await fetchAuthStatus()
        if (status?.authRequired) return 'login'

        const result = await attemptAutoLogin()
        if (result === 'entered') return 'entered'
        if (result === 'password-required') return 'login'
        return 'unavailable'
    }

    return {
        // 状态
        user,
        token,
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
