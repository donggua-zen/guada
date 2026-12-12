// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { computed, h, nextTick, ref, type Ref } from 'vue'
import type { TodoItem } from '@/composables/useTodoStatus'
import type { GoalStateResponse, SessionGoalPhase } from '@/types/session'
import type { UiJobInfo } from '@/services/ApiService'
import ComposerStatusBar from './ComposerStatusBar.vue'

// No REST, SSE, browser store, or device detection should run in these DOM tests.
const mocks = vi.hoisted(() => ({
  goal: vi.fn(),
  todo: vi.fn(),
  jobs: vi.fn(),
  browsers: vi.fn(),
  refreshGoal: vi.fn(),
  killJob: vi.fn(),
  openProcessLog: vi.fn(),
  activateBrowser: vi.fn(),
  pauseSessionGoal: vi.fn(),
  resumeSessionGoal: vi.fn(),
  clearSessionGoal: vi.fn(),
  toastError: vi.fn(),
}))
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>()
  return {
    ...vue,
    // Explicitly replace the compiler's built-in Transition, so leave animations
    // never keep a closed panel in jsdom while a CSS frame is pending.
    Transition: vue.defineComponent({
      setup: (_, { slots }) => () => slots.default?.(),
    }),
  }
})
vi.mock('@/composables/useGoalStatus', () => ({ useGoalStatus: mocks.goal }))
vi.mock('@/composables/useTodoStatus', () => ({ useTodoStatus: mocks.todo }))
vi.mock('@/composables/useBackgroundJobs', () => ({ useBackgroundJobs: mocks.jobs }))
vi.mock('@/composables/useBrowserWindows', () => ({ useBrowserWindows: mocks.browsers }))
vi.mock('@/composables/useDevice', () => ({ isMobileDevice: true }))
vi.mock('@/services/ApiService', () => ({
  apiService: {
    pauseSessionGoal: mocks.pauseSessionGoal,
    resumeSessionGoal: mocks.resumeSessionGoal,
    clearSessionGoal: mocks.clearSessionGoal,
  },
}))
vi.mock('@/components/ui/toastService', () => ({ toast: { error: mocks.toastError } }))
vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: { n?: number }) => {
      const labels: Record<string, string> = {
        'chat.todo.inProgress': '进行中',
        'chat.todo.pending': '待办',
        'chat.todo.allDone': '已完成',
        'chat.goal.status.active': '目标进行中',
        'chat.goal.status.paused': '目标已暂停',
        'chat.goal.status.complete': '目标已完成',
      }
      return key === 'chat.goal.iteration' ? `第 ${params?.n} 轮` : (labels[key] ?? key)
    },
  }),
}))
vi.mock('@vicons/fluent', () => Object.fromEntries([
  'ArrowRight16Regular', 'Bot20Regular', 'Checkmark16Regular', 'Dismiss16Regular',
  'Globe16Regular', 'Pause16Regular', 'Play16Regular', 'RecordStop12Regular', 'Target20Regular',
].map(name => [name, { name, render: () => h('svg') }])))
vi.mock('@/components/icons/toolIcons', () => ({
  ToolTerminalIcon: { render: () => h('svg') },
}))

let wrapper: VueWrapper | undefined
let goalState: Ref<GoalStateResponse | null>
let todoItems: Ref<TodoItem[]>
let processJobs: Ref<UiJobInfo[]>
let subagentJobs: Ref<UiJobInfo[]>
let browserWindows: Ref<Array<{ windowId: string; title: string; url: string }>>

function mountBar() {
  wrapper = mount(ComposerStatusBar, {
    props: { sessionId: 'session-status-test' },
    global: {
      // Exercise markup and events, not icon styling, transitions, or tooltip internals.
      stubs: { transition: true, SubAgentFace: true },
      directives: { tooltip: () => {} },
    },
  })
  return wrapper
}

function setGoal(phase: SessionGoalPhase) {
  goalState.value = {
    goal: {
      goalId: 'goal-1', revision: 1,
      objective: '完成状态胶囊的移动端适配，并保留桌面端完整目标详情',
      phase, iteration: 3, maxRounds: 10,
      tokensUsed: 120, tokenBudget: 1000, createdAt: 0, updatedAt: 0,
    },
    lastSeq: 1, armed: true, failure: null,
  }
}

function job(id: string, kind: UiJobInfo['kind'], status: UiJobInfo['status'] = 'running'): UiJobInfo {
  return { id, kind, status, label: `后台任务 ${id}`, sessionId: 'session-status-test', startedAt: 1000 }
}

beforeEach(() => {
  vi.clearAllMocks()
  goalState = ref(null)
  todoItems = ref([])
  processJobs = ref([])
  subagentJobs = ref([])
  browserWindows = ref([])
  mocks.goal.mockReturnValue({ state: goalState, refresh: mocks.refreshGoal })
  mocks.todo.mockReturnValue({
    items: todoItems,
    doneCount: computed(() => todoItems.value.filter(item => item.status === 'completed').length),
    currentItem: computed(() => todoItems.value.find(item => item.status === 'in_progress')
      ?? todoItems.value.find(item => item.status === 'pending') ?? todoItems.value[0] ?? null),
  })
  mocks.jobs.mockReturnValue({
    processJobs, subagentJobs,
    elapsedParts: () => ({ hours: 0, minutes: 1, seconds: 2 }),
    killJob: mocks.killJob, openProcessLog: mocks.openProcessLog,
  })
  mocks.browsers.mockReturnValue({ windows: browserWindows, activate: mocks.activateBrowser })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('ComposerStatusBar compact summaries', () => {
  it.each([
    { status: 'in_progress', label: '进行中', count: '1/2' },
    { status: 'pending', label: '待办', count: '1/2' },
    { status: 'unknown_status', label: '待办', count: '0/1' },
  ])('shows the $status short status and count without removing the full desktop detail', ({ status, label, count }) => {
    const content = '核对每个状态胶囊的完整任务正文，确保较长内容不会被短状态替代或从 DOM 删除'
    const current = { content, status }
    // Put a completed task first to ensure the summary follows currentTodo, not list[0].
    todoItems.value = status === 'unknown_status'
      ? [current]
      : [{ content: '已完成的准备工作', status: 'completed' }, current]
    const bar = mountBar()
    const segment = bar.get('.csb-capsule .csb-seg')

    expect(segment.get('.csb-text--compact').text()).toBe(label)
    expect(segment.get('.csb-text--detail').text()).toBe(content)
    expect(segment.get('.csb-count').text()).toBe(count)
    expect(bar.find('.csb-panel').exists()).toBe(false)
    // CSS chooses the applicable text at each breakpoint; jsdom only checks both exist.
  })

  it('reactively updates the short status, detail, and count as the current task changes', async () => {
    todoItems.value = [
      { content: '第一项完整正文', status: 'in_progress' },
      { content: '第二项完整正文', status: 'pending' },
    ]
    const bar = mountBar()
    expect(bar.get('.csb-text--compact').text()).toBe('进行中')
    expect(bar.get('.csb-count').text()).toBe('0/2')

    todoItems.value[0]!.status = 'completed'
    await nextTick()
    expect(bar.get('.csb-text--compact').text()).toBe('待办')
    expect(bar.get('.csb-text--detail').text()).toBe('第二项完整正文')
    expect(bar.get('.csb-count').text()).toBe('1/2')

    todoItems.value[1]!.status = 'completed'
    await nextTick()
    expect(bar.find('.composer-status-bar').exists()).toBe(false)
    expect(bar.find('.csb-panel').exists()).toBe(false)
  })

  it('hides already-completed todos on mount but keeps other runtime segments', async () => {
    todoItems.value = [{ content: '全部完成的待办', status: 'completed' }]
    const bar = mountBar()
    expect(bar.find('.composer-status-bar').exists()).toBe(false)

    subagentJobs.value = [job('s1', 'subagent')]
    await nextTick()
    expect(bar.findAll('.csb-capsule .csb-seg')).toHaveLength(1)
    expect(bar.find('.csb-seg--subagent').exists()).toBe(true)
    expect(bar.find('.csb-text--compact').exists()).toBe(false)
    await bar.get('.csb-capsule').trigger('click')
    expect(bar.findAll('.csb-panel .csb-section')).toHaveLength(1)
    expect(bar.get('.csb-panel .csb-sec-title').text()).toBe('chat.workspace.backgroundJobs')
  })

  it('removes the todo segment and details when the last todo finishes while the panel is open', async () => {
    todoItems.value = [{ content: '最后一项', status: 'in_progress' }]
    subagentJobs.value = [job('s1', 'subagent')]
    const bar = mountBar()
    await bar.get('.csb-capsule').trigger('click')
    expect(bar.findAll('.csb-panel .csb-section')).toHaveLength(2)

    todoItems.value[0]!.status = 'completed'
    await nextTick()
    expect(bar.findAll('.csb-capsule .csb-seg')).toHaveLength(1)
    expect(bar.findAll('.csb-panel .csb-section')).toHaveLength(1)
    expect(bar.get('.csb-panel .csb-sec-title').text()).toBe('chat.workspace.backgroundJobs')

    subagentJobs.value = []
    await nextTick()
    expect(bar.find('.composer-status-bar').exists()).toBe(false)
  })

  it.each([
    { phase: 'active' as const, label: '目标进行中', count: '第 3 轮' },
    { phase: 'paused' as const, label: '目标已暂停', count: '第 3 轮' },
    { phase: 'complete' as const, label: '目标已完成', count: '目标已完成' },
  ])('keeps the full goal objective and uses its phase for the $phase compact text', ({ phase, label, count }) => {
    setGoal(phase)
    const bar = mountBar()
    const segment = bar.get('.csb-capsule .csb-seg')

    expect(segment.get('.csb-text--detail').text()).toBe(goalState.value!.goal!.objective)
    expect(segment.get('.csb-text--compact').text()).toBe(label)
    expect(segment.get('.csb-count').text()).toBe(count)
  })

  it('opens full todo and goal details on a mobile tap and closes on a second tap', async () => {
    setGoal('active')
    todoItems.value = [
      { content: '第一项已完成任务的全部正文，包含桌面胶囊不一定能容纳的补充内容', status: 'completed' },
      { content: '第二项进行中任务的全部正文，移动端必须能点开查看而不是只剩状态', status: 'in_progress' },
      { content: '第三项待办任务的全部正文', status: 'pending' },
    ]
    const bar = mountBar()
    expect(bar.classes()).toContain('is-mobile')
    expect(bar.find('.csb-panel').exists()).toBe(false)

    await bar.get('.csb-capsule').trigger('click')
    const panel = bar.get('.csb-panel')
    const todoSection = panel.findAll('.csb-section').find(section =>
      section.get('.csb-sec-title').text() === 'chat.workspace.todoList')!
    expect(todoSection.get('.csb-sec-count').text()).toBe('1/3')
    expect(todoSection.findAll('.csb-row-text').map(row => row.text())).toEqual(
      todoItems.value.map(item => item.content),
    )
    expect(panel.get('.csb-goal-objective').text()).toBe(goalState.value!.goal!.objective)

    // Clicks inside the panel must not bubble into the capsule's mobile toggle.
    await panel.trigger('click')
    expect(bar.find('.csb-panel').exists()).toBe(true)
    await bar.get('.csb-capsule').trigger('click')
    expect(bar.find('.csb-panel').exists()).toBe(false)
    expect(mocks.pauseSessionGoal).not.toHaveBeenCalled()
    expect(mocks.resumeSessionGoal).not.toHaveBeenCalled()
    expect(mocks.clearSessionGoal).not.toHaveBeenCalled()
  })

  it('does not render the capsule when every data source is empty', () => {
    const bar = mountBar()
    expect(bar.find('.composer-status-bar').exists()).toBe(false)
    expect(bar.find('.csb-capsule').exists()).toBe(false)
    expect(bar.find('.csb-panel').exists()).toBe(false)
  })

  it.each(['process', 'subagent'] as const)('keeps process, subagent, and browser counts independent when %s jobs are stopping', async (stoppingKind) => {
    processJobs.value = [job('p1', 'shell'), job('p2', 'remote-shell')]
    subagentJobs.value = [job('s1', 'subagent'), job('s2', 'subagent'), job('s3', 'subagent')]
    const stopping = stoppingKind === 'process' ? processJobs : subagentJobs
    stopping.value.forEach(item => { item.status = 'stopping' })
    browserWindows.value = Array.from({ length: 4 }, (_, index) => ({
      windowId: `browser-${index}`, title: `浏览器 ${index}`, url: `https://example.test/${index}`,
    }))
    const bar = mountBar()
    const segments = bar.findAll('.csb-capsule .csb-seg')

    expect(segments).toHaveLength(3)
    expect(segments.map(segment => segment.get('.csb-count').text())).toEqual(['2', '3', '4'])
    expect(segments[0]!.get('.csb-count').classes().includes('csb-count--live')).toBe(stoppingKind !== 'process')
    expect(segments[1]!.get('.csb-count').classes().includes('csb-count--live')).toBe(stoppingKind !== 'subagent')
    expect(segments[1]!.classes()).toContain('csb-seg--subagent')
    expect(bar.find('.csb-text--detail').exists()).toBe(false)
    expect(bar.find('.csb-text--compact').exists()).toBe(false)

    await bar.get('.csb-capsule').trigger('click')
    const sections = bar.findAll('.csb-panel .csb-section')
    expect(sections.map(section => section.get('.csb-sec-count').text())).toEqual(['5', '4'])
    expect(sections[0]!.findAll('.csb-task')).toHaveLength(5)
    expect(sections[1]!.findAll('.csb-row')).toHaveLength(4)
  })
})
