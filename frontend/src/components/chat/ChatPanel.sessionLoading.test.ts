// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick, reactive, ref } from 'vue'
import type { Session } from '@/types/session'
import type { Turn } from '@/types/message'
import {
  SESSION_RESYNC_EVENT,
  clearSessionHistoryStale,
  isSessionHistoryStale,
  markSessionHistoryStale,
} from '@/utils/sessionResync'
import {
  loadChatSessionScrollMemory,
  resetChatSessionScrollMemory,
  saveChatSessionScrollMemory,
} from '@/composables/chatSessionScrollMemory'
import { cancelModal, finishModal, handleModalVisibility, modalStack, submitModal } from '@/components/ui/modalService'
import ChatPanel from './ChatPanel.vue'

const fixture = vi.hoisted(() => ({
  store: null as any,
  snapshot: vi.fn(),
  tail: vi.fn(),
  page: vi.fn(),
  watch: vi.fn(),
  unwatch: vi.fn(),
  notifyError: vi.fn(),
  chat: vi.fn(),
  flushSession: vi.fn(),
  scrollWrites: [] as Array<{ top: number; turnIds: string[]; skeletonVisible: boolean }>,
}))

// Keep the real panel, incremental catch-up, snapshot projector and scroll-memory
// implementation. No application services, editor, markdown, or SSE are started.
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>()
  return {
    ...vue,
    // Assert spinner state rather than jsdom's delayed CSS leave animation.
    Transition: vue.defineComponent({ setup: (_, { slots }) => () => slots.default?.() }),
  }
})
vi.mock('@/services/ApiService', () => ({ apiService: {
  chat: fixture.chat,
  requestSessionSnapshot: fixture.snapshot,
  fetchSessionEventsTail: fixture.tail,
  fetchSessionEvents: fixture.page,
  watchSession: fixture.watch,
  unwatchSession: fixture.unwatch,
  fetchSessionContextBudget: vi.fn().mockResolvedValue({}),
} }))
vi.mock('@/stores/session', () => ({ useSessionStore: () => fixture.store }))
vi.mock('@/stores/sessionGroup', () => ({ useSessionGroupStore: () => ({}) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: null }) }))
vi.mock('@/stores/layout', () => ({ useLayoutStore: () => ({}) }))
vi.mock('@/stores/capabilities', () => ({ useCapabilitiesStore: () => ({ normalize: () => 'default' }) }))
vi.mock('@/stores/imageViewer', () => ({ useImageViewerStore: () => ({ close: vi.fn() }) }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/locales', () => ({ t: (key: string) => key }))
vi.mock('@/components/ui/toastService', () => ({ toast: {}, notify: { error: fixture.notifyError } }))
vi.mock('@/utils/markdownImageLoader', () => ({ releaseSessionImageUrls: vi.fn() }))
vi.mock('@/utils/clipboard', () => ({ writeTextToClipboard: vi.fn() }))
vi.mock('@/services/modules/StreamEventHub', () => ({ streamEventHub: {
  hasPendingGap: () => false, cleanup: vi.fn(), clearStreamGap: vi.fn(),
} }))
vi.mock('@/composables/useSessionEvents', () => ({ useSessionEvents: () => ({ refreshQueue: vi.fn() }) }))
vi.mock('@/composables/useSessionChat', () => ({ useSessionChat: () => ({
  hasGeneratedTitle: ref(false), resetTitleFlag: vi.fn(), generateTitleIfNeeded: vi.fn(),
}) }))
vi.mock('@/composables/useTextQuoteSelection', () => ({ useTextQuoteSelection: () => ({
  visible: ref(false), position: ref(null), text: ref(''), dismiss: vi.fn(),
}) }))
vi.mock('@/composables/useMessageOperations', () => ({
  toPayloadFileRefs: () => [],
  useMessageOperations: () => ({
    inputMessage: ref({ content: '', files: [], quotes: [], knowledgeBaseIds: [], isWaiting: false }),
    editMode: ref(null), exitEditMode: vi.fn(), prepareNewMessage: vi.fn(),
    clearInputMessage: vi.fn(), enterEditMode: vi.fn(),
  }),
}))
vi.mock('@/composables/useSessionSettingsSync', () => ({ useSessionSettingsSync: () => ({
  scheduleSave: vi.fn(), flushSession: fixture.flushSession,
}) }))
vi.mock('@/composables/useSessionTokenStats', () => ({
  useSessionTokenStats: () => ({ tokenStats: ref(null) }),
  applyContextStatsFromEvents: vi.fn(), rebaseTokenStatsWindow: vi.fn(),
  clearTokenStats: vi.fn(), updateTokenStatsFromSSE: vi.fn(),
}))
vi.mock('@/composables/useSideChat', () => ({ useSideChat: () => ({ createSideChat: vi.fn() }) }))
vi.mock('@/services/theme-runtime', () => ({ themeOwnsBackground: { value: false } }))
vi.mock('@/composables/useSpeechSynthesis', () => ({ useSpeechSynthesis: () => ({ speakingTurnId: ref(null) }) }))
vi.mock('@/composables/useResizeActivity', () => ({ isResizeActivityActive: () => false }))
vi.mock('@/utils/disclosureState', () => ({ clearDisclosureForTurn: vi.fn() }))
vi.mock('@/utils/perf', () => ({
  perfStart: () => undefined, perfStartScoped: () => undefined, perfCount: vi.fn(),
  traceSessionOpen: vi.fn(), endSessionOpenTrace: vi.fn(),
}))
vi.mock('@/utils/messageUtils', () => ({
  isHiddenBlock: () => false, isProactiveSilentText: () => false,
  toUserMessageView: (value: unknown) => value, collectReferencedKbs: () => [],
  hasVisibleText: (value: unknown) => Boolean(value),
}))

vi.mock('@/components/ui', async () => {
  const { defineComponent, h, onMounted, ref } = await import('vue')
  const ScrollContainer = defineComponent({
    name: 'ScrollContainer',
    emits: ['scroll', 'near-top', 'following-change', 'content-resize', 'user-scroll'],
    setup(_, { slots, expose, emit }) {
      const root = ref<HTMLElement | null>(null)
      let following = true
      onMounted(() => {
        const el = root.value!
        let top = 0
        Object.defineProperties(el, {
          scrollTop: {
            configurable: true,
            get: () => top,
            set: (value: number) => {
              top = value
              fixture.scrollWrites.push({
                top: value,
                turnIds: Array.from(el.querySelectorAll<HTMLElement>('[data-turn-id]')).map(node => node.dataset.turnId!),
                skeletonVisible: el.querySelector('[data-testid="skeleton"]') !== null,
              })
            },
          },
          scrollHeight: { configurable: true, get: () => 4000 },
          clientHeight: { configurable: true, get: () => 400 },
          clientWidth: { configurable: true, get: () => 800 },
        })
        el.getBoundingClientRect = () => ({
          x: 0, y: 100, left: 0, right: 800, top: 100, bottom: 500, width: 800, height: 400,
          toJSON: () => ({}),
        })
      })
      const bottom = () => { root.value!.scrollTop = 3600 }
      expose({
        getScrollElement: () => root.value,
        getScrollMetrics: () => ({ scrollTop: root.value!.scrollTop, contentHeight: 4000, viewportHeight: 400 }),
        clearUserScrollIntent: vi.fn(), markLayoutScroll: vi.fn(),
        setFollowing: (value: boolean) => { following = value; emit('following-change', value) },
        isFollowing: () => following,
        applyScrollTop: (value: number) => { root.value!.scrollTop = value },
        scrollToBottomProgrammatic: bottom, immediateScrollToBottom: bottom, smoothScrollToBottom: bottom,
        refreshBottomAnchor: bottom,
      })
      return () => h('div', { ref: root, 'data-testid': 'scroll-root' }, slots.default?.())
    },
  })
  return {
    ScrollContainer,
    ChatInput: defineComponent({
      name: 'ChatInput',
      props: { syncLocked: { type: Boolean, default: false } },
      setup(props) {
        return () => h('div', {
          'data-testid': 'chat-input',
          'data-sync-locked': props.syncLocked ? 'true' : 'false',
        })
      },
    }),
    ScrollToBottomButton: (await import('@/components/ui/ScrollToBottomButton.vue')).default,
  }
})
vi.mock('./TurnItem.vue', async () => {
  const { defineComponent, h, onMounted, ref } = await import('vue')
  return { default: defineComponent({
    name: 'TurnItem', props: ['turn'],
    setup(props) {
      const root = ref<HTMLElement | null>(null)
      onMounted(() => {
        root.value!.getBoundingClientRect = () => {
          const scroll = root.value!.closest<HTMLElement>('[data-testid="scroll-root"]')!
          const index = Array.from(scroll.querySelectorAll('[data-turn-id]')).indexOf(root.value!)
          const top = 100 + 120 + index * 800 - scroll.scrollTop
          return { x: 0, y: top, left: 0, right: 600, top, bottom: top + 700, width: 600, height: 700, toJSON: () => ({}) }
        }
      })
      return () => h('article', { ref: root, class: 'turn-wrapper', 'data-turn-id': props.turn.id }, props.turn.id)
    },
  }) }
})
vi.mock('./MessageSkeleton.vue', () => ({ default: { template: '<div data-testid="skeleton" />' } }))
vi.mock('./EventCard.vue', () => ({ default: { render: () => null } }))
vi.mock('./SelectionQuoteButton.vue', () => ({ default: { render: () => null } }))
vi.mock('./ComposerStatusBar.vue', () => ({ default: { render: () => null } }))
vi.mock('./WelcomeScreen.vue', () => ({ default: { render: () => null } }))
vi.mock('./QueuedMessages.vue', () => ({ default: { render: () => null } }))
vi.mock('./SessionCards.vue', () => ({ default: { render: () => null } }))
vi.mock('./workspace/WorkingDirBar.vue', () => ({ default: { render: () => null } }))
vi.mock('./MemoPanel.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/ui/GdButton.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/ui/GdPopover.vue', () => ({ default: { render: () => null } }))
vi.mock('@vicons/fluent', () => ({ ArrowSync16Regular: { render: () => null } }))

interface SessionState {
  turns: Turn[]
  eventLog: any[]
  loaded: boolean
  pageCursor: number | null
  turnsHasMore: boolean
  appliedSeq?: number
  /** 压缩卡就地迁移代数（ChatPanel 据此在 patch 后显式补底） */
  compactionCardEpoch?: number
}

function makeStore() {
  const states = reactive<Record<string, SessionState>>({})
  const getSessionState = (id: string): SessionState => states[id] ??= {
    turns: [], eventLog: [], loaded: false, pageCursor: 17, turnsHasMore: true,
  }
  return {
    getSessionState,
    getTurns: (id: string) => getSessionState(id).turns,
    setTurns: (id: string, turns: Turn[]) => { getSessionState(id).turns = turns },
    getAppliedSeq: (id: string) => getSessionState(id).appliedSeq,
    setAppliedSeq: (id: string, seq: number) => { getSessionState(id).appliedSeq = seq },
    resetAppliedSeq: (id: string, seq?: number) => { getSessionState(id).appliedSeq = seq },
    sessionIsStreaming: () => false, sessionIsCompressing: () => false,
    setStreamStatus: vi.fn(), peekStreamStatus: vi.fn(),
    setSessionIsCompressing: vi.fn(), setSessionPlanEnabled: vi.fn(), sessionPlanEnabled: () => false,
    bumpCompactionCardEpoch: (id: string) => {
      const state = getSessionState(id)
      state.compactionCardEpoch = (state.compactionCardEpoch ?? 0) + 1
    },
    peekCompactionCardEpoch: (id: string | null | undefined) =>
      (id ? getSessionState(id).compactionCardEpoch : 0) ?? 0,
    sessionPendingAskQueue: () => [], getMessageQueue: () => [],
    queuePauseReason: () => null, queuePromotionId: () => null,
    clearSessionPendingAsks: vi.fn(), refreshPlans: vi.fn(),
    getSession: () => undefined,
  }
}

function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function turn(id: string): Turn {
  return {
    id, kind: 'turn', metadata: {}, state: { isWorking: false },
    messages: [{ messageId: `${id}-user`, role: 'user', blocks: [] }],
  } as unknown as Turn
}

function eventsFor(ids: string[], startSeq = 1) {
  return ids.flatMap((id, index) => [
    { type: 'turn/start', seq: startSeq + index * 3, data: { turnId: id } },
    { type: 'user/message', seq: startSeq + index * 3 + 1, data: {
      messageId: `${id}-user`, content: [{ type: 'text', text: id }], metadata: {},
    } },
    { type: 'turn/finish', seq: startSeq + index * 3 + 2, data: { turnId: id, finishReason: 'stop' } },
  ])
}

function snapshot(ids: string[], nextBeforeSeq: number | null = null, hasMore = false) {
  const events = eventsFor(ids)
  return {
    sessionId: 'A', requestId: 'test', bootId: 'test', events,
    endSeq: events[events.length - 1]?.seq ?? 0, tail: [], nextBeforeSeq, hasMore,
  }
}

function cache(id: string, turnId: string, loaded = false) {
  Object.assign(fixture.store.getSessionState(id), {
    turns: [turn(turnId)], loaded, appliedSeq: 3, pageCursor: 17, turnsHasMore: true,
  })
}

const session = (id: string) => ({ id, settings: {} }) as Session
let wrapper: VueWrapper<any> | undefined

function open(id: string) {
  wrapper = mount(ChatPanel, {
    props: { session: session(id), sessionId: id },
    attachTo: document.body,
    global: { directives: { tooltip: () => {} } },
  })
  return wrapper
}

async function switchTo(id: string) {
  await wrapper!.setProps({ session: id ? session(id) : null, sessionId: id })
  await settle()
}

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

function memory(id: string, anchorTurnId: string, anchorOffsetPx = 30) {
  const state = {
    scrollTop: 2222, scrollHeight: 4000, clientHeight: 400,
    wasPinnedToBottom: false, anchorTurnId, anchorOffsetPx, updatedAt: 1,
  }
  saveChatSessionScrollMemory(id, state)
  return state
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key), clear: () => storage.clear(),
  })
  localStorage.setItem('gd:lazy-turns', '0')
  localStorage.setItem('gd:mount-batch', '0')
  clearSessionHistoryStale('A')
  clearSessionHistoryStale('B')
  resetChatSessionScrollMemory()
  fixture.store = makeStore()
  fixture.scrollWrites.length = 0
  fixture.snapshot.mockReset()
  fixture.tail.mockReset().mockImplementation((_id, options) => Promise.resolve({
    events: [], endSeq: options.afterSeq, tailSeq: options.afterSeq, hasMoreAfter: false,
  }))
  fixture.page.mockReset()
  fixture.watch.mockReset()
  fixture.unwatch.mockReset().mockReturnValue(true)
  fixture.notifyError.mockClear()
  fixture.chat.mockReset().mockResolvedValue({})
  fixture.flushSession.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  wrapper?.unmount()
  for (const entry of [...modalStack]) finishModal(entry)
  wrapper = undefined
  await settle()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('ChatPanel 重新生成确认', () => {
  async function prepare() {
    cache('A', 'turn-1', true)
    const panel = open('A')
    await panel.setProps({ session: { ...session('A'), modelId: 'model-1' } })
    await settle()
    const item = panel.getComponent({ name: 'TurnItem' })
    const original = item.props('turn') as Turn
    // 此夹具的 toUserMessageView 直接返回传入的用户消息。
    Object.assign(original.messages[0]!, { content: '原来的问题' })
    fixture.scrollWrites.length = 0
    return () => item.vm.$emit('regenerate', original)
  }

  async function accept() {
    const entry = modalStack[0]!
    await submitModal(entry)
    finishModal(entry)
    await settle()
  }

  it.each(['cancel', 'close'])('%s：不滚动、不更改发送状态、不替换原回合', async action => {
    const click = await prepare()
    click()
    expect(modalStack).toHaveLength(1)
    const entry = modalStack[0]!
    expect(entry.options).toMatchObject({
      title: 'chat.panel.regenerateConfirmTitle', content: 'chat.panel.regenerateConfirmDesc',
      icon: 'warning', danger: true, confirmText: 'chat.messageActions.regenerate',
      showCancel: true, closeOnClickModal: false,
    })
    if (action === 'cancel') cancelModal(entry)
    else handleModalVisibility(entry, false)
    finishModal(entry)
    await settle()
    expect(fixture.scrollWrites).toHaveLength(0)
    expect(fixture.flushSession).not.toHaveBeenCalled()
    expect(fixture.store.setStreamStatus).not.toHaveBeenCalled()
    expect(fixture.chat).not.toHaveBeenCalled()
    expect(fixture.store.getTurns('A')).toMatchObject([{ id: 'turn-1' }])
  })

  it.each(['chat', 'bot'])('%s：重复点击只打开一个弹窗，确认后仅重发一次原提问', async route => {
    const click = await prepare()
    const sendHandler = vi.fn().mockResolvedValue({})
    if (route === 'bot') await wrapper!.setProps({ sendHandler })
    click()
    click()
    await settle()
    expect(modalStack).toHaveLength(1)
    expect(fixture.flushSession).not.toHaveBeenCalled()
    expect(sendHandler).not.toHaveBeenCalled()
    expect(fixture.chat).not.toHaveBeenCalled()
    await accept()
    const send = route === 'bot' ? sendHandler : fixture.chat
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'A', userMessage: expect.objectContaining({ content: '原来的问题', replaceTurnId: 'turn-1' }),
      settingsOverride: expect.objectContaining({ modelId: 'model-1' }),
    }))
    expect(fixture.flushSession).toHaveBeenCalledBefore(send)
    expect(route === 'bot' ? fixture.chat : sendHandler).not.toHaveBeenCalled()
  })

  it.each(['切换会话', '新回合到达', '卸载面板'])('弹窗期间%s，旧确认失效', async scenario => {
    const click = await prepare()
    click()
    if (scenario === '切换会话') {
      cache('B', 'turn-2', true)
      await switchTo('B')
      await switchTo('A')
    } else if (scenario === '新回合到达') {
      fixture.store.getTurns('A').push(turn('turn-2'))
    } else {
      wrapper!.unmount()
      wrapper = undefined
    }
    await accept()
    expect(fixture.chat).not.toHaveBeenCalled()
    expect(fixture.store.setStreamStatus).not.toHaveBeenCalled()
  })
})

describe('ChatPanel 会话加载与滚动恢复', () => {
  it('本地流式预览不绑定真实会话、拉取消息、创建编辑器或改动滚动记忆', async () => {
    const saved = memory('A', 'real-turn')
    const item = turn('sample')
    item.state = { isWorking: true }
    wrapper = mount(ChatPanel, {
      props: { session: null, readonly: true, streamPreview: { turns: [item], virtual: false } },
      attachTo: document.body,
      slots: { 'preview-controls': '<button data-testid="playback">Pause</button>' },
      global: { directives: { tooltip: () => {} } },
    })
    await settle()
    expect(wrapper.get('[data-turn-id="sample"]').text()).toBe('sample')
    expect(wrapper.vm.isStreaming).toBe(true)
    expect(wrapper.find('[data-testid="chat-input"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="playback"]').exists()).toBe(true)
    wrapper.unmount()
    wrapper = undefined
    expect(fixture.watch).not.toHaveBeenCalled()
    expect(fixture.unwatch).not.toHaveBeenCalled()
    expect(fixture.snapshot).not.toHaveBeenCalled()
    expect(fixture.tail).not.toHaveBeenCalled()
    expect(fixture.page).not.toHaveBeenCalled()
    expect(loadChatSessionScrollMemory('A')).toEqual(saved)
  })
  it('严格等待超过 5s 后先展示缓存，但“正在同步数据”和操作锁定持续到补拉结束', async () => {
    cache('A', 'cached-A')
    memory('A', 'cached-A')
    const tail = deferred()
    fixture.tail.mockReturnValueOnce(tail.promise)
    const panel = open('A')
    await settle()

    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.find('.session-switch-skeleton__status').exists()).toBe(false)
    expect(panel.find('[data-testid="sync-indicator"]').exists()).toBe(false)
    expect(panel.find('[data-testid="chat-input"]').attributes('data-sync-locked')).toBe('true')
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()

    // 超时：内容先出现，但仍处于同步态
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('[data-testid="sync-indicator"]').exists()).toBe(true)
    expect(panel.find('[data-testid="chat-input"]').attributes('data-sync-locked')).toBe('true')
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)

    tail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(panel.find('[data-testid="sync-indicator"]').exists()).toBe(false)
    expect(panel.find('[data-testid="chat-input"]').attributes('data-sync-locked')).toBe('false')
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
  })

  it('有缓存且 tail 未完成时保持占位，完成后一次性呈现并恢复位置', async () => {
    cache('A', 'cached-A')
    memory('A', 'cached-A')
    const tail = deferred()
    fixture.tail.mockReturnValueOnce(tail.promise)
    const panel = open('A')
    await settle()

    expect(fixture.tail).toHaveBeenCalledTimes(1)
    expect(fixture.tail.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.find('[data-testid="scroll-root"]').classes()).toContain('chat-scroll-container--switching')
    expect(panel.find('[data-turn-id="cached-A"]').exists()).toBe(true)
    expect(panel.find('.invisible').exists()).toBe(true)
    expect(panel.vm.getScrollElement().scrollTop).toBe(0)
    expect(fixture.scrollWrites).toEqual([])
    expect(fixture.store.getSessionState('A').loaded).toBe(false)

    // 严格等待：tail 未返回前不能只等 200ms 就揭盖
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.vm.getScrollElement().scrollTop).toBe(0)

    tail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('[data-testid="scroll-root"]').classes()).not.toContain('chat-scroll-container--switching')
    expect(panel.find('.invisible').exists()).toBe(false)
    expect(panel.find('[data-testid="sync-indicator"]').exists()).toBe(false)
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
    expect(fixture.scrollWrites.length).toBeGreaterThan(0)
    expect(fixture.scrollWrites.every(write => write.skeletonVisible)).toBe(true)
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
    expect(fixture.snapshot).not.toHaveBeenCalled()
  })

  it('切回有缓存的会话：补拉期间撞上 watchdog，零新增也要恢复位置并撤掉骨架', async () => {
    cache('A', 'cached-A', true)
    cache('B', 'cached-B')
    memory('B', 'cached-B')
    const tail = deferred()
    fixture.tail.mockReturnValueOnce(tail.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)

    await switchTo('B')
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    markSessionHistoryStale(fixture.store, 'B', { source: 'watchdog' })
    expect(fixture.tail.mock.calls[0][1].signal.aborted).toBe(false)
    tail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(fixture.store.getSessionState('B').loaded).toBe(true)
    expect(isSessionHistoryStale('B')).toBe(false)
    // 仍遵守 200ms 最短展示时间，无需等 5s 超时或下一次切换。
    await vi.advanceTimersByTimeAsync(199)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)

    expect(fixture.tail).toHaveBeenCalledTimes(1)
    expect(fixture.snapshot).not.toHaveBeenCalled()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('.invisible').exists()).toBe(false)
    expect(panel.get('[data-turn-id="cached-B"]').text()).toBe('cached-B')
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
  })

  it('缓存命中后立刻失效：由排队的重同步接手，空补拉也须在骨架下恢复位置', async () => {
    cache('A', 'cached-A', true)
    memory('A', 'cached-A')
    const tail = deferred()
    fixture.tail.mockReturnValueOnce(tail.promise)
    const panel = open('A')
    // 缓存门禁已经通过、open 尚未收尾，此时的失效不能由缓存命中抵消。
    markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    expect(fixture.tail).toHaveBeenCalledTimes(1)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(fixture.scrollWrites).toEqual([])

    tail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
    expect(fixture.scrollWrites.every(write => write.skeletonVisible)).toBe(true)
    expect(fixture.tail).toHaveBeenCalledTimes(1)
  })

  it('切换到已打开会话立即显示固定占位，恢复位置的写入发生在揭开之前', async () => {
    cache('A', 'cached-A', true)
    cache('B', 'cached-B', true)
    memory('B', 'cached-B')
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)

    const writesBeforeSwitch = fixture.scrollWrites.length
    await switchTo('B')
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.find('[data-testid="scroll-root"]').classes()).toContain('chat-scroll-container--switching')
    expect(panel.find('.invisible').exists()).toBe(true)
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
    const restoreWrites = fixture.scrollWrites.slice(writesBeforeSwitch)
    expect(restoreWrites.length).toBeGreaterThan(0)
    expect(restoreWrites.every(write => write.skeletonVisible)).toBe(true)

    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('[data-testid="scroll-root"]').classes()).not.toContain('chat-scroll-container--switching')
    expect(panel.find('.invisible').exists()).toBe(false)
    expect(panel.find('[data-turn-id="cached-B"]').exists()).toBe(true)
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
  })

  it('快速切过历史阅读位置时不挂载回底按钮，停留到恢复完成后才显示并可点击', async () => {
    cache('A', 'cached-A', true)
    cache('B', 'cached-B', true)
    memory('B', 'cached-B')
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    expect(panel.find('.scroll-to-bottom-btn').exists()).toBe(false)

    // B 已恢复到历史位置，但仍在骨架下，不能提前启动按钮的淡入/淡出。
    await switchTo('B')
    expect(panel.vm.getScrollElement().scrollTop).toBe(90)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.findComponent({ name: 'ScrollToBottomButton' }).exists()).toBe(false)
    await switchTo('A')
    await vi.advanceTimersByTimeAsync(200)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('.scroll-to-bottom-btn').exists()).toBe(false)

    await switchTo('B')
    await vi.advanceTimersByTimeAsync(200)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    await panel.get('.scroll-to-bottom-btn').trigger('click')
    expect(panel.vm.getScrollElement().scrollTop).toBe(3600)
    expect(panel.find('.scroll-to-bottom-btn').exists()).toBe(false)
  })

  it('冷快照：打开即显示固定占位，加载和位置恢复都在占位下完成后再揭开', async () => {
    memory('A', 'a2')
    const pending = deferred()
    fixture.snapshot.mockReturnValueOnce(pending.promise)
    const panel = open('A')
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(panel.find('[data-testid="scroll-root"]').classes()).toContain('chat-scroll-container--switching')
    expect(fixture.scrollWrites).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(fixture.scrollWrites).toEqual([])

    pending.resolve(snapshot(['a1', 'a2', 'a3']))
    await settle()
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(panel.find('[data-testid="scroll-root"]').classes()).not.toContain('chat-scroll-container--switching')
    expect(panel.vm.visibleTurns.map((item: Turn) => item.id)).toEqual(['a1', 'a2', 'a3'])
    expect(panel.find('[data-turn-id="a2"]').exists()).toBe(true)
    expect(panel.vm.getScrollElement().scrollTop).toBe(890)
    expect(fixture.scrollWrites.length).toBeGreaterThan(0)
    expect(fixture.scrollWrites.every(write => write.skeletonVisible)).toBe(true)
    expect(fixture.scrollWrites[fixture.scrollWrites.length - 1]?.turnIds).toContain('a2')
  })

  /**
   * 压缩卡就地换状态后的显式补底。
   *
   * 卡片迁移是"布局替换"：贴底不能只押在内容 ResizeObserver 的下一帧回调上
   * （帧被推迟/合并时补底不发生，视图停在离底几十像素且胶囊不出现）。
   * 跟随态必须在代数自增后补一次；非跟随态一律不动作。
   */
  it('压缩卡代数自增：跟随态补一次底，非跟随态不抢阅读位置', async () => {
    cache('A', 'cached-A', true)
    open('A')
    await settle()
    fixture.scrollWrites.length = 0

    fixture.store.bumpCompactionCardEpoch('A')
    await settle()
    expect(fixture.scrollWrites).toHaveLength(1)
    expect(fixture.scrollWrites[0]?.top).toBe(3600)

    // 用户上滚（終止跟随）后再自增：不得把人拽回底部
    const scroll = wrapper!.findComponent({ name: 'ScrollContainer' })
    scroll.vm.setFollowing(false)
    await settle()
    fixture.scrollWrites.length = 0
    fixture.store.bumpCompactionCardEpoch('A')
    await settle()
    expect(fixture.scrollWrites).toEqual([])
  })

  it('A→B→A：旧 snapshot 即使忽略 abort 后迟到，也不能改 loaded、分页或重放滚动', async () => {
    cache('B', 'cached-B', true)
    const oldA = deferred()
    const currentA = deferred()
    fixture.snapshot.mockReturnValueOnce(oldA.promise).mockReturnValueOnce(currentA.promise)
    open('A')
    await settle()
    const oldSignal = fixture.snapshot.mock.calls[0][1].signal as AbortSignal
    await switchTo('B')
    await switchTo('A')
    expect(fixture.snapshot).toHaveBeenCalledTimes(2)
    expect(oldSignal.aborted).toBe(true)
    expect(fixture.snapshot.mock.calls[1][1].signal.aborted).toBe(false)
    const writes = fixture.scrollWrites.length

    oldA.resolve(snapshot(['obsolete-A'], 1, false))
    await settle()
    const state = fixture.store.getSessionState('A')
    expect(state.loaded).toBe(false)
    expect(state.pageCursor).toBe(17)
    expect(state.turnsHasMore).toBe(true)
    expect(state.turns).toEqual([])
    expect(fixture.scrollWrites).toHaveLength(writes)

    currentA.resolve(snapshot(['current-A'], 70, false))
    await settle()
    expect(state.loaded).toBe(true)
    expect(state.pageCursor).toBe(70)
    expect(state.turnsHasMore).toBe(false)
    expect(wrapper!.find('[data-turn-id="current-A"]').exists()).toBe(true)
    expect(wrapper!.find('[data-turn-id="obsolete-A"]').exists()).toBe(false)
  })

  it('A→B→A：旧 tail 迟到不应用事件、不推进水位或标 loaded，也不重放滚动', async () => {
    cache('A', 'cached-A')
    cache('B', 'cached-B', true)
    const oldA = deferred()
    const currentA = deferred()
    fixture.tail.mockReturnValueOnce(oldA.promise).mockReturnValueOnce(currentA.promise)
    open('A')
    await settle()
    const oldSignal = fixture.tail.mock.calls[0][1].signal as AbortSignal
    await switchTo('B')
    await switchTo('A')
    expect(fixture.tail).toHaveBeenCalledTimes(2)
    expect(oldSignal.aborted).toBe(true)
    const writes = fixture.scrollWrites.length

    oldA.resolve({ events: eventsFor(['obsolete-tail'], 4), endSeq: 6, tailSeq: 6, hasMoreAfter: false })
    await settle()
    const state = fixture.store.getSessionState('A')
    expect(state.loaded).toBe(false)
    expect(state.turns.map((item: Turn) => item.id)).toEqual(['cached-A'])
    expect(state.appliedSeq).toBe(3)
    expect(state.pageCursor).toBe(17)
    expect(state.turnsHasMore).toBe(true)
    expect(fixture.scrollWrites).toHaveLength(writes)

    currentA.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(state.loaded).toBe(true)
    // 当前 A 完成首次呈现时允许写回记忆位置；旧 tail 的迟到不能制造额外写入
    expect(fixture.scrollWrites.length).toBeGreaterThan(writes)
    expect(fixture.snapshot).not.toHaveBeenCalled()
  })

  it('A→B→A：被取消的旧重同步迟到，不能提前揭开新一轮 A 的骨架', async () => {
    cache('A', 'cached-A', true)
    cache('B', 'cached-B', true)
    const oldResync = deferred()
    const currentOpen = deferred()
    fixture.tail.mockReturnValueOnce(oldResync.promise).mockReturnValueOnce(currentOpen.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)

    markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
    await switchTo('B')
    await switchTo('A')
    expect(fixture.tail.mock.calls[0][1].signal.aborted).toBe(true)
    expect(fixture.tail).toHaveBeenCalledTimes(2)
    const writes = fixture.scrollWrites.length
    oldResync.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
    expect(fixture.scrollWrites).toHaveLength(writes)

    currentOpen.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
  })

  it('在 B 的骨架期离开，不用空白容器的 0 覆写 B 原有的滚动记忆', async () => {
    cache('A', 'cached-A', true)
    const saved = memory('B', 'remembered-B', 45)
    const pending = deferred()
    fixture.snapshot.mockReturnValueOnce(pending.promise)
    open('A')
    await settle()
    await switchTo('B')
    await vi.advanceTimersByTimeAsync(200)
    expect(wrapper!.find('[data-testid="skeleton"]').exists()).toBe(true)
    wrapper!.vm.getScrollElement().scrollTop = 0

    await switchTo('A')
    expect(loadChatSessionScrollMemory('B')).toEqual(saved)
    expect(fixture.snapshot.mock.calls[0][1].signal.aborted).toBe(true)
    pending.resolve(snapshot(['late-B']))
    await settle()
    expect(loadChatSessionScrollMemory('B')).toEqual(saved)
    expect(wrapper!.find('[data-turn-id="cached-A"]').exists()).toBe(true)
  })

  it('离屏 loadMessages(A) 直接返回，不取消当前 B 的在途请求', async () => {
    const pendingB = deferred()
    fixture.snapshot.mockReturnValueOnce(pendingB.promise)
    const panel = open('B')
    await settle()
    const signalB = fixture.snapshot.mock.calls[0][1].signal as AbortSignal

    expect(await panel.vm.loadMessages('A')).toBe(false)
    expect(await panel.vm.loadMessages('A', { isInitial: false, beforeSeq: 17 })).toBe(false)
    expect(signalB.aborted).toBe(false)
    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    expect(fixture.snapshot.mock.calls[0][0]).toBe('B')
    expect(fixture.page).not.toHaveBeenCalled()
    expect(fixture.tail).not.toHaveBeenCalled()

    pendingB.resolve({ ...snapshot(['current-B'], 70, false), sessionId: 'B' })
    await settle()
    const stateB = fixture.store.getSessionState('B')
    expect(stateB.loaded).toBe(true)
    expect(stateB.pageCursor).toBe(70)
    expect(panel.find('[data-turn-id="current-B"]').exists()).toBe(true)
    expect(fixture.notifyError).not.toHaveBeenCalled()
  })

  it('分页请求在途继续阅读：保留提交前最新的回合偏移，不用发请求时的 scrollTop', async () => {
    cache('A', 'reading', true)
    fixture.store.getSessionState('A').eventLog = eventsFor(['reading'], 18)
    const page = deferred()
    fixture.page.mockReturnValueOnce(page.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    const root = panel.get('[data-testid="scroll-root"]').element as HTMLElement
    panel.getComponent({ name: 'ScrollContainer' }).vm.$emit('following-change', false)
    root.scrollTop = 40
    const pending = panel.vm.loadMessages('A', { isInitial: false, beforeSeq: 17 })
    await settle()
    root.scrollTop = 540
    const before = panel.get('[data-turn-id="reading"]').element.getBoundingClientRect().top
    page.resolve({ events: eventsFor(['older']), endSeq: 3, nextBeforeSeq: null, hasMore: false })
    expect(await pending).toBe(true)
    await settle()
    expect(root.scrollTop).toBe(1340) // 当前 540 + 新增行的步进高 800，而非旧 40
    expect(panel.get('[data-turn-id="reading"]').element.getBoundingClientRect().top).toBe(before)
  })

  it('仅向上接近顶部时静默预取一页；触顶复用在途请求，不提前提交或影响流式缓存', async () => {
    cache('A', 'reading', true)
    const state = fixture.store.getSessionState('A')
    state.eventLog = eventsFor(['reading'], 18)
    const original = state.turns[0]
    const page = deferred()
    fixture.page.mockReturnValueOnce(page.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    const scroll = panel.getComponent({ name: 'ScrollContainer' }).vm
    const at = (top: number, movingUp: boolean) => scroll.$emit('user-scroll', {
      scrollTop: top, viewportHeight: 400, contentHeight: 4000,
    }, movingUp)
    at(950, true)
    at(600, false)
    expect(fixture.page).not.toHaveBeenCalled()
    at(650, true)
    at(450, true)
    await settle()
    expect(fixture.page).toHaveBeenCalledTimes(1)
    expect(fixture.page.mock.calls[0][1]).toMatchObject({ beforeSeq: 17, turns: 15 })
    expect(state.pageCursor).toBe(17)
    expect(state.turns).toHaveLength(1)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    scroll.$emit('near-top')
    scroll.$emit('near-top')
    await settle()
    expect(fixture.page).toHaveBeenCalledTimes(1)
    expect(fixture.page.mock.calls[0][1].signal.aborted).toBe(false)
    expect(panel.text()).toContain('chat.panel.loadingHistory')
    page.resolve({ events: eventsFor(['older']), endSeq: 3, nextBeforeSeq: 0, hasMore: true })
    await settle()
    expect(state.turns.map((t: Turn) => t.id)).toEqual(['older', 'reading'])
    expect(state.turns[1]).toBe(original)
    expect(state.pageCursor).toBe(0)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    expect(await panel.vm.loadMessages('A', { isInitial: false, beforeSeq: 17 })).toBe(false)
    expect(fixture.page).toHaveBeenCalledTimes(1)
  })

  it('预取已完成时直接使用，触顶不再发请求或显示 loading', async () => {
    cache('A', 'a', true)
    const state = fixture.store.getSessionState('A')
    state.eventLog = eventsFor(['a'], 18)
    fixture.page.mockResolvedValueOnce({ events: eventsFor(['earlier']), nextBeforeSeq: null, hasMore: false })
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    const scroll = panel.getComponent({ name: 'ScrollContainer' }).vm
    scroll.$emit('user-scroll', { scrollTop: 350, viewportHeight: 400 }, true)
    await settle()
    expect(state.turns).toHaveLength(1)
    scroll.$emit('near-top')
    await nextTick()
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    await settle()
    expect(fixture.page).toHaveBeenCalledOnce()
    expect(state.turns.map((t: Turn) => t.id)).toEqual(['earlier', 'a'])
  })

  it('已完成预取等待触顶，切换会话后 A→B→A 不消费旧缓存', async () => {
    cache('A', 'a', true)
    cache('B', 'b', true)
    const state = fixture.store.getSessionState('A')
    state.eventLog = eventsFor(['a'], 18)
    fixture.page.mockResolvedValueOnce({ events: eventsFor(['obsolete']), nextBeforeSeq: null, hasMore: false })
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    panel.getComponent({ name: 'ScrollContainer' }).vm.$emit('user-scroll', { scrollTop: 550, viewportHeight: 400 }, true)
    await settle()
    expect(fixture.page).toHaveBeenCalledOnce()
    expect(state.turns.map((t: Turn) => t.id)).toEqual(['a'])
    await switchTo('B')
    await switchTo('A')
    await vi.advanceTimersByTimeAsync(250)
    fixture.page.mockResolvedValueOnce({ events: eventsFor(['fresh']), nextBeforeSeq: null, hasMore: false })
    panel.getComponent({ name: 'ScrollContainer' }).vm.$emit('near-top')
    await settle()
    expect(fixture.page).toHaveBeenCalledTimes(2)
    expect(state.turns.map((t: Turn) => t.id)).toEqual(['fresh', 'a'])
  })

  it('预取失败不弹错误，触顶重新请求；同游标下快照已换也不能写回旧页', async () => {
    cache('A', 'a', true)
    const state = fixture.store.getSessionState('A')
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    const retry = deferred()
    fixture.page.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(retry.promise)
    const scroll = panel.getComponent({ name: 'ScrollContainer' }).vm
    scroll.$emit('user-scroll', { scrollTop: 500, viewportHeight: 400 }, true)
    await settle()
    expect(fixture.page).toHaveBeenCalledOnce()
    expect(fixture.notifyError).not.toHaveBeenCalled()
    scroll.$emit('near-top')
    await settle()
    expect(fixture.page).toHaveBeenCalledTimes(2)
    state.eventLog = eventsFor(['replacement'], 18)
    state.turns = [turn('replacement')]
    retry.resolve({ events: eventsFor(['late']), nextBeforeSeq: null, hasMore: false })
    await settle()
    expect(state.turns.map((t: Turn) => t.id)).toEqual(['replacement'])
    expect(state.pageCursor).toBe(17)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
  })

  it('分页被 resync 接管时立即隐藏 spinner；增量成功及迟到旧页都不复活 spinner 或改分页', async () => {
    cache('A', 'cached-A', true)
    const pendingPage = deferred()
    const pendingTail = deferred()
    fixture.page.mockReturnValueOnce(pendingPage.promise)
    fixture.tail.mockReturnValueOnce(pendingTail.promise)
    const panel = open('A')
    await settle()
    const loadingPage = panel.vm.loadMessages('A', { isInitial: false, beforeSeq: 17 })
    await settle()
    expect(fixture.page).toHaveBeenCalledTimes(1)
    expect(panel.text()).toContain('chat.panel.loadingHistory')
    const pageSignal = fixture.page.mock.calls[0][1].signal as AbortSignal
    const state = fixture.store.getSessionState('A')
    state.loaded = false

    window.dispatchEvent(new CustomEvent(SESSION_RESYNC_EVENT, { detail: { sessionId: 'A' } }))
    await settle()
    expect(pageSignal.aborted).toBe(true)
    expect(fixture.tail).toHaveBeenCalledTimes(1)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    expect(panel.find('[data-turn-id="cached-A"]').exists()).toBe(true)

    pendingTail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(state.loaded).toBe(true)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    const writes = fixture.scrollWrites.length
    pendingPage.resolve({
      events: eventsFor(['obsolete-page']), endSeq: 3, nextBeforeSeq: 1, hasMore: false,
    })
    expect(await loadingPage).toBe(false)
    await settle()
    expect(state.turns.map((item: Turn) => item.id)).toEqual(['cached-A'])
    expect(state.pageCursor).toBe(17)
    expect(state.turnsHasMore).toBe(true)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')
    expect(fixture.scrollWrites).toHaveLength(writes)
    expect(fixture.snapshot).not.toHaveBeenCalled()
    expect(fixture.notifyError).not.toHaveBeenCalled()
  })

  it('resync 在途时 load-more 直接跳过，不取消补拉、不留下分页 loading', async () => {
    cache('A', 'cached-A', true)
    const pendingTail = deferred()
    fixture.tail.mockReturnValueOnce(pendingTail.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()

    markSessionHistoryStale(fixture.store, 'A')
    await settle()
    expect(fixture.tail).toHaveBeenCalledTimes(1)
    const resyncSignal = fixture.tail.mock.calls[0][1].signal as AbortSignal

    const loadingMore = panel.vm.loadMessages('A', { isInitial: false, beforeSeq: 17 })
    expect(await loadingMore).toBe(false)
    expect(fixture.page).not.toHaveBeenCalled()
    expect(resyncSignal.aborted).toBe(false)
    expect(panel.text()).not.toContain('chat.panel.loadingHistory')

    pendingTail.resolve({ events: [], endSeq: 3, tailSeq: 3, hasMoreAfter: false })
    await settle()
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
    expect(isSessionHistoryStale('A')).toBe(false)
  })

  it('resync 在途再次收到失效通知：不打断当前快照，成功后不再空转补跑', async () => {
    cache('A', 'cached-A', true)
    const first = deferred()
    fixture.snapshot.mockReturnValueOnce(first.promise)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    // 清空 turns 强制走整页快照
    fixture.store.getSessionState('A').turns = []
    fixture.tail.mockClear()

    markSessionHistoryStale(fixture.store, 'A')
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    const firstSignal = fixture.snapshot.mock.calls[0][1].signal as AbortSignal

    markSessionHistoryStale(fixture.store, 'A')
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    expect(firstSignal.aborted).toBe(false)

    first.resolve(snapshot(['resynced-first'], 70, false))
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    // 等占位最短展示结束；本轮已成功清掉 stale，不应仅因期间收到重复通知再补跑一轮
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(fixture.tail).not.toHaveBeenCalled()
    expect(isSessionHistoryStale('A')).toBe(false)
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
    expect(panel.find('[data-turn-id="resynced-first"]').exists()).toBe(true)
  })

  it('resync 全部重试失败后保留 loaded=false/stale；下一次触发可自动恢复', async () => {
    cache('A', 'cached-A', true)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    const state = fixture.store.getSessionState('A')
    state.turns = []
    fixture.snapshot.mockRejectedValue(new Error('offline'))

    markSessionHistoryStale(fixture.store, 'A')
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(3)
    expect(state.loaded).toBe(false)
    expect(isSessionHistoryStale('A')).toBe(true)

    fixture.snapshot.mockResolvedValueOnce(snapshot(['recovered-A'], 70, false))
    markSessionHistoryStale(fixture.store, 'A')
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(state.loaded).toBe(true)
    expect(isSessionHistoryStale('A')).toBe(false)
    expect(panel.find('[data-turn-id="recovered-A"]').exists()).toBe(true)
  })

  it('回前台增量补拉：先静默拉取，确认新数据后才盖占位并在完成后揭开', async () => {
    cache('A', 'cached-A', true)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const tail = deferred()
      fixture.tail.mockReturnValueOnce(tail.promise)
      const panel = open('A')
      await settle()
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
      // 超过首屏揭盖宽限，验证普通回前台补拉仍会遮住真正的重建
      await vi.advanceTimersByTimeAsync(1600)
      info.mockClear()

      markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
      await settle()
      // 拉取期间保持旧内容，不提前闪骨架
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
      expect(fixture.tail).toHaveBeenCalledTimes(1)

      tail.resolve({
        events: eventsFor(['added-1', 'added-2'], 4),
        endSeq: 9,
        tailSeq: 9,
        hasMoreAfter: false,
      })
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
      expect(fixture.store.getSessionState('A').turns.map((item: Turn) => item.id))
        .toEqual(['cached-A', 'added-1', 'added-2'])

      const lines = info.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.startsWith('[ChatResync]'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('mode=incremental')
      expect(lines[0]).toContain('skeleton=deferred')
      expect(lines[0]).toContain('events=6')
      expect(lines[0]).toContain('total=')
    } finally {
      info.mockRestore()
    }
  })

  it('首屏刚揭盖时的自动增量不盖第二段骨架（宽限期静默呈现）', async () => {
    cache('A', 'cached-A', true)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const tail = deferred()
      fixture.tail.mockReturnValueOnce(tail.promise)
      const panel = open('A')
      await settle()
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      info.mockClear()

      // open 刚揭盖，后台 tail 晚到且带新事件：这是首屏二次闪烁的典型窗口
      markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)

      tail.resolve({
        events: eventsFor(['added-early'], 4),
        endSeq: 9,
        tailSeq: 9,
        hasMoreAfter: false,
      })
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
      expect(fixture.store.getSessionState('A').turns.map((item: Turn) => item.id))
        .toEqual(['cached-A', 'added-early'])

      const lines = info.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.startsWith('[ChatResync]'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('mode=incremental')
      expect(lines[0]).toContain('skeleton=suppressed')
    } finally {
      info.mockRestore()
    }
  })

  it('visibility 校验零变化：不盖骨架、不等待最短展示', async () => {
    cache('A', 'cached-A', true)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const panel = open('A')
      await settle()
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      info.mockClear()

      markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
      await settle()
      expect(fixture.tail).toHaveBeenCalledTimes(1)
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)

      const lines = info.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.startsWith('[ChatResync]'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('mode=noop')
      expect(lines[0]).toContain('skeleton=none')
    } finally {
      info.mockRestore()
    }
  })

  it('回退整页补拉保留已加载回合深度，单行日志记录 fallback/events/total', async () => {
    cache('A', 'cached-A', true)
    const state = fixture.store.getSessionState('A')
    state.turns = Array.from({ length: 20 }, (_, index) => turn(`old-${index + 1}`))
    state.loaded = true
    fixture.tail.mockRejectedValueOnce(new Error('network'))
    const pending = deferred()
    fixture.snapshot.mockReturnValueOnce(pending.promise)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const panel = open('A')
      await settle()
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      info.mockClear()
      await vi.advanceTimersByTimeAsync(1600)

      markSessionHistoryStale(fixture.store, 'A', { source: 'visible' })
      await settle()
      expect(fixture.tail).toHaveBeenCalledTimes(1)
      expect(fixture.snapshot).toHaveBeenCalledTimes(1)
      expect((fixture.snapshot.mock.calls[0][1] as any).turns).toBe(20)
      // fetch/回退判断期间不闪；拿到快照、真正应用前才盖
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)

      pending.resolve(snapshot(state.turns.map((item: Turn) => item.id), 70, false))
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(true)
      await vi.advanceTimersByTimeAsync(200)
      await settle()
      expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
      expect(state.turns).toHaveLength(20)

      const lines = info.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.startsWith('[ChatResync]'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('mode=snapshot')
      expect(lines[0]).toContain('fallback=fetch-failed')
      expect(lines[0]).toContain('events=60')
      expect(lines[0]).toContain('total=')
    } finally {
      info.mockRestore()
    }
  })

  it('watchdog 静默补拉且无新数据时不闪加载占位', async () => {
    cache('A', 'cached-A', true)
    const panel = open('A')
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)

    markSessionHistoryStale(fixture.store, 'A', { source: 'watchdog' })
    await settle()
    expect(fixture.tail).toHaveBeenCalledTimes(1)
    expect(panel.find('[data-testid="skeleton"]').exists()).toBe(false)
    expect(isSessionHistoryStale('A')).toBe(false)
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
  })

  it('open 期间的自动校验只排队：不 abort 首屏快照，成功后不重开第二轮', async () => {
    const oldOpen = deferred()
    fixture.snapshot.mockReturnValueOnce(oldOpen.promise)
    const panel = open('A')
    await settle()
    const oldSignal = fixture.snapshot.mock.calls[0][1].signal as AbortSignal

    // 首连/online/visible 一类的自动校验不应抢占仍在进行的首屏快照
    window.dispatchEvent(new CustomEvent(SESSION_RESYNC_EVENT, {
      detail: { sessionId: 'A', source: 'visible' },
    }))
    window.dispatchEvent(new CustomEvent(SESSION_RESYNC_EVENT, {
      detail: { sessionId: 'A', source: 'online' },
    }))
    expect(oldSignal.aborted).toBe(false)

    oldOpen.resolve(snapshot(['opened-A'], 70, false))
    await settle()
    await vi.advanceTimersByTimeAsync(200)
    await settle()

    expect(fixture.snapshot).toHaveBeenCalledTimes(1)
    expect(panel.find('[data-turn-id="opened-A"]').exists()).toBe(true)
    expect(fixture.store.getSessionState('A').loaded).toBe(true)
    expect(fixture.store.getSessionState('A').pageCursor).toBe(70)
    expect(fixture.notifyError).not.toHaveBeenCalled()
  })

  it('open 期间收到 session-cleared 结构性失效：abort 旧快照并重开一轮', async () => {
    const oldOpen = deferred()
    const resync = deferred()
    fixture.snapshot.mockImplementationOnce((_id, options) => {
      options.signal.addEventListener('abort', () => {
        oldOpen.reject(new DOMException('Cancelled', 'AbortError'))
      }, { once: true })
      return oldOpen.promise
    }).mockReturnValueOnce(resync.promise)
    const panel = open('A')
    await settle()
    const oldSignal = fixture.snapshot.mock.calls[0][1].signal as AbortSignal

    window.dispatchEvent(new CustomEvent(SESSION_RESYNC_EVENT, {
      detail: { sessionId: 'A', source: 'session-cleared' },
    }))
    expect(oldSignal.aborted).toBe(true)
    await settle()
    expect(fixture.snapshot).toHaveBeenCalledTimes(2)
    expect(fixture.snapshot.mock.calls[1][1].signal).not.toBe(oldSignal)

    resync.resolve(snapshot(['resynced-A'], 70, false))
    await settle()
    expect(panel.find('[data-turn-id="resynced-A"]').exists()).toBe(true)
    expect(fixture.notifyError).not.toHaveBeenCalled()
  })

  it.each(['empty-id', 'unmount'])('%s 会取消在途 snapshot，迟到完成不再应用或滚动', async (action) => {
    const pending = deferred()
    fixture.snapshot.mockReturnValueOnce(pending.promise)
    open('A')
    await settle()
    const signal = fixture.snapshot.mock.calls[0][1].signal as AbortSignal
    if (action === 'empty-id') {
      await switchTo('')
    } else {
      wrapper!.unmount()
      wrapper = undefined
    }
    expect(signal.aborted).toBe(true)
    const writes = fixture.scrollWrites.length

    pending.resolve(snapshot(['late-A'], 1, false))
    await settle()
    const state = fixture.store.getSessionState('A')
    expect(state.loaded).toBe(false)
    expect(state.pageCursor).toBe(17)
    expect(state.turnsHasMore).toBe(true)
    expect(state.turns).toEqual([])
    expect(fixture.scrollWrites).toHaveLength(writes)
    expect(fixture.notifyError).not.toHaveBeenCalled()
  })
})
