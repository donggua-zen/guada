// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import type { Turn } from '@/types/message'
import ChatTurnList from './ChatTurnList.vue'
import { turnRange } from '@/composables/useTurnVirtualizer'

const speaking = ref<string | null>(null)
vi.mock('@/composables/useSpeechSynthesis', () => ({ useSpeechSynthesis: () => ({ speakingTurnId: speaking }) }))
vi.mock('@/utils/messageUtils', () => ({ isHiddenBlock: () => false }))

const turn = (n: number): Turn => ({
  id: `t${n}`, kind: 'turn', state: {}, visible: true, metadata: {},
  messages: [{ messageId: `m${n}`, role: 'user', metadata: {}, blocks: [] }],
})
const root = document.createElement('div')
const observed = new Map<Element, ResizeObserverCallback>()
let wrapper: VueWrapper
const following = ref(false)
const port = {
  getScrollElement: () => root,
  isFollowing: () => following.value,
  applyScrollTop: (value: number) => { root.scrollTop = value },
}

beforeEach(() => {
  document.body.append(root)
  Object.defineProperties(root, {
    clientHeight: { configurable: true, value: 500 },
    offsetHeight: { configurable: true, value: 500 },
    offsetWidth: { configurable: true, value: 700 },
    scrollHeight: { configurable: true, value: 500000 },
  })
  observed.clear()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(el: Element) { observed.set(el, this.callback) }
    unobserve(el: Element) { observed.delete(el) }
    disconnect() {
      for (const [el, callback] of observed) if (this.callback === callback) observed.delete(el)
    }
  })
  speaking.value = null
  following.value = false
  root.scrollTop = 0
})

afterEach(() => {
  wrapper?.unmount()
  root.replaceChildren()
  root.remove()
  vi.unstubAllGlobals()
})

async function open(turns = Array.from({ length: 600 }, (_, i) => turn(i))) {
  turns[turns.length - 1]!.state = { isWorking: true }
  wrapper = mount(ChatTurnList, {
    attachTo: root,
    props: { virtual: true, turns, targetId: null, container: port, estimate: () => 500, measured: vi.fn() },
    slots: { default: ({ turn, attrs }: { turn: Turn; attrs: Record<string, unknown> }) =>
      h('article', { 'data-turn-id': turn.id, ...attrs }, turn.id) },
  })
  await nextTick()
  await nextTick()
}

const find = (index: number) => wrapper.find(`[data-turn-id="t${index}"]`)
const measure = async (i: number, height: number) => {
  const target = find(i).element
  const callback = observed.get(target)
  expect(callback).toBeDefined()
  callback!([{ target, borderBoxSize: [{ blockSize: height }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await nextTick()
}

async function userScroll(top: number) {
  root.scrollTop = top
  const list = wrapper.vm as InstanceType<typeof ChatTurnList>
  list.markUserScroll()
  root.dispatchEvent(new Event('scroll'))
  await nextTick()
}

function screenY(index: number) {
  return Number.parseFloat((find(index).element as HTMLElement).style.top) - root.scrollTop
}

describe('ChatTurnList 实际虚拟窗口', () => {
  it('保护行稀疏、去重且按逻辑顺序排列；远跳直接开目标窗口', () => {
    const range = { startIndex: 0, endIndex: 2, count: 600, overscan: 2 }
    expect(turnRange(range, 300, [599, 300, -1, 2, 600])).toEqual([2, 298, 299, 300, 301, 302, 599])
  })

  it('600 轮只挂邻域；滚动后仍保护工作行和朗读行，停止朗读即可回收', async () => {
    await open()
    expect(find(0).exists()).toBe(true)
    speaking.value = 't1'
    await nextTick()
    root.scrollTop = 300 * 525 + 20
    root.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(find(0).exists()).toBe(false)
    expect(find(1).exists()).toBe(true)
    expect(find(300).exists()).toBe(true)
    expect(find(599).exists()).toBe(true)
    expect(wrapper.findAll('article').length).toBeLessThan(10)
    speaking.value = null
    await nextTick()
    expect(find(1).exists()).toBe(false)
  })

  it('贴底首屏在 RO 回调前就由真实内容撑开相邻行，迟到的测量不再改写尾行坐标', async () => {
    following.value = true
    await open([turn(0), turn(1), turn(2)])
    const host = (wrapper.element as HTMLElement).style
    const first = find(0).element as HTMLElement
    const middle = find(1).element as HTMLElement
    const tail = find(2).element as HTMLElement
    expect(host.height).toBe('')
    expect(host.paddingTop).toBe('20px')
    expect(first.style.marginTop).toBe('0px')
    for (const node of [middle, tail]) {
      expect(node.style.position).toBe('relative')
      expect(node.style.marginTop).toBe('25px')
      expect(node.style.top).toBe('')
    }
    await measure(1, 1472)
    expect(host.paddingTop).toBe('20px')
    expect(find(2).element).toBe(tail)
    following.value = false
    await nextTick()
    expect(middle.style.position).toBe('absolute')
    expect(tail.style.marginTop).toBe('0px')
    expect(host.paddingTop).toBe(`${20 + 500 + 25 + 1472 + 25}px`)
    expect(find(2).element).toBe(tail)
  })

  it('贴底只合并连续尾窗，不把稀疏保护行挤到最后一行上方', async () => {
    following.value = true
    speaking.value = 't4'
    await open()
    await wrapper.setProps({ targetId: 't599' })
    expect(wrapper.findAll('article').map(r => r.text())).toEqual(['t4', 't597', 't598', 't599'])
    expect((find(4).element as HTMLElement).style.position).toBe('absolute')
    expect((find(597).element as HTMLElement).style.marginTop).toBe('0px')
    expect((wrapper.element as HTMLElement).style.paddingTop).toBe(`${20 + 597 * 525}px`)
  })

  it('骨架下的布局滚动尚无 scrollend 时，揭盖校准可同步修复过期的行高', async () => {
    await open()
    root.scrollTop = 400
    root.dispatchEvent(new Event('scroll'))
    await wrapper.setProps({ targetId: 't300' })
    const row = find(299).element as HTMLElement
    const rect = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 700, 1472))
    const prev = screenY(300)
    const list = wrapper.vm as InstanceType<typeof ChatTurnList>
    list.measureForReveal()
    await nextTick()
    expect(rect).toHaveBeenCalledOnce()
    expect(screenY(300)).toBe(prev + 1472 - 500)
    expect(root.scrollTop).toBe(400)
    rect.mockRestore()
  })

  it('离底阅读仅尾行撑高容器，流式增高和结束折叠不改前缀高度', async () => {
    await open([turn(0), turn(1)])
    const host = (wrapper.element as HTMLElement).style
    const tail = find(1).element as HTMLElement
    expect(host.height).toBe('')
    expect(host.paddingTop).toBe('545px') // 第一行上距 20 + 高 500 + 间距 25
    expect(host.paddingBottom).toBe('25px')
    expect((find(0).element as HTMLElement).style.position).toBe('absolute')
    expect(tail.style.position).toBe('relative')
    expect(tail.style.display).toBe('flow-root')
    expect(tail.style.top).toBe('')
    await measure(1, 960)
    await wrapper.setProps({ turns: [turn(0), turn(1)] })
    await measure(1, 250)
    expect(find(1).element).toBe(tail)
    expect(tail.style.position).toBe('relative')
    expect(host.paddingTop).toBe('545px')
    expect(host.height).toBe('')
  })

  it('追加事件卡后原末项原地转为历史行，新末项沿用统一尾距', async () => {
    await open([turn(0)])
    const first = find(0).element as HTMLElement
    await measure(0, 720)
    await wrapper.setProps({ turns: [turn(0), { ...turn(1), kind: 'event' as const }] })
    const host = (wrapper.element as HTMLElement).style
    expect(find(0).element).toBe(first)
    expect(first.style.position).toBe('absolute')
    expect(first.style.display).toBe('')
    expect(first.style.top).toBe('20px')
    expect((find(1).element as HTMLElement).style.position).toBe('relative')
    expect(host.paddingTop).toBe('765px')
    expect(host.paddingBottom).toBe('25px')
    await wrapper.setProps({ virtual: false })
    expect(host.paddingTop).toBe('')
    expect(host.paddingBottom).toBe('')
    expect((find(1).element as HTMLElement).style.position).toBe('')
  })

  it('离屏工作行结束并回收后恢复完整虚拟高度，不把窗口末行误当成尾行', async () => {
    await open()
    const host = (wrapper.element as HTMLElement).style
    expect(host.paddingTop).toBe(`${20 + 599 * 525}px`)
    await measure(599, 850)
    await wrapper.setProps({ turns: Array.from({ length: 600 }, (_, i) => turn(i)) })
    expect(find(599).exists()).toBe(false)
    expect(host.height).toBe(`${20 + 600 * 525 + 350}px`)
    expect(host.paddingTop).toBe('')
    expect(host.paddingBottom).toBe('')
    expect(wrapper.findAll('article').every(row => row.element.style.position === 'absolute')).toBe(true)
  })

  it('上滚新挂载的超长回合在首帧就避开阅读行，不等待 RO 或写回滚动位置', async () => {
    await open()
    // 第 300 行原本在视口上方；再上滚少许使第 298 行第一次进入预渲染窗口。
    const start = 20 + 300 * 525
    await userScroll(start + 560)
    expect(find(298).exists()).toBe(false)
    const writes = vi.spyOn(port, 'applyScrollTop')
    const firstMeasure = vi.fn(() => new DOMRect(0, 0, 700, 11839))
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.turnId === 't298' ? firstMeasure() : new DOMRect(0, 0, 700, 500)
    })
    try {
      await userScroll(start + 70)
      // 此时没有派发 ResizeObserver，也没有等下一次 rAF。估值 500px 绝不能用于这次绘制。
      expect(firstMeasure).toHaveBeenCalledOnce()
      expect(screenY(298) + 11839 + 25).toBe(screenY(299))
      expect(screenY(300)).toBe(-70)
      expect(writes).not.toHaveBeenCalled()
      await userScroll(start + 20)
      expect(screenY(300)).toBe(-20)
      await measure(298, 11839)
      expect(screenY(300)).toBe(-20)
      expect(firstMeasure).toHaveBeenCalledOnce()
      expect(writes).not.toHaveBeenCalled()
      root.dispatchEvent(new Event('scrollend'))
      await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1))
      expect(root.scrollTop).toBe(start + 20 + 11839 - 500)
      expect(screenY(300)).toBe(-20)
    } finally {
      rect.mockRestore()
      writes.mockRestore()
    }
  })

  it('多屏高度差在接近顶部的下一次上滚输入交接，保持原生滚速且不重复写入', async () => {
    await open()
    const writes = vi.spyOn(port, 'applyScrollTop')
    const wheel = async (deltaY: number, ctrlKey = false) => {
      const event = new WheelEvent('wheel', { deltaY, ctrlKey, cancelable: true })
      root.dispatchEvent(event)
      await nextTick()
      expect(event.defaultPrevented).toBe(false)
    }
    try {
      await userScroll(4 * 525 + 120)
      await measure(2, 11839)
      await wheel(-120)
      await userScroll(970)
      const top = screenY(2)
      await wheel(120)
      await wheel(-120, true)
      // 嵌套滚动框还可以往上滚时，输入属于它，不应结算外层位移。
      const nested = document.createElement('div')
      nested.style.overflowY = 'auto'
      Object.defineProperties(nested, { scrollHeight: { value: 800 }, clientHeight: { value: 200 } })
      nested.scrollTop = 150
      find(2).element.appendChild(nested)
      nested.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      // 即使走完预定的两帧，反向输入、缩放和内层滚动都不该触发外层写回。
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      expect(writes).not.toHaveBeenCalled()
      await wheel(-120)
      expect(writes).not.toHaveBeenCalled()
      await userScroll(920)
      await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce())
      expect(screenY(2)).toBe(top + 50)
      expect(root.scrollTop).toBe(920 + 11839 - 500)
      await userScroll(root.scrollTop - 120)
      expect(screenY(2)).toBe(top + 170)
      root.dispatchEvent(new Event('scrollend'))
      await nextTick()
      expect(writes).toHaveBeenCalledOnce()
    } finally {
      writes.mockRestore()
    }
  })

  it('长回复补偿后接近原滚动上限：归还真实滚动范围时不回跳，scrollend 不重复补偿', async () => {
    await open()
    const start = 4 * 525 + 20 + 70
    await userScroll(start)
    const writes = vi.spyOn(port, 'applyScrollTop')
    try {
      await measure(2, 11839)
      expect(writes).not.toHaveBeenCalled()
      await userScroll(530)
      const top = screenY(2)
      expect(writes).not.toHaveBeenCalled()
      await userScroll(480)
      expect(screenY(2)).toBe(top + 50)
      expect(root.scrollTop).toBe(480 + 11839 - 500)
      expect(writes).toHaveBeenCalledOnce()
      root.dispatchEvent(new Event('scrollend'))
      await nextTick()
      expect(screenY(2)).toBe(top + 50)
      expect(writes).toHaveBeenCalledOnce()
    } finally {
      writes.mockRestore()
    }
  })

  it('上方行异步变高只补上方的高度，阅读行自身向下增长不移动视口', async () => {
    await open()
    const start = 300 * 525 + 20 + 120
    root.scrollTop = start
    root.dispatchEvent(new Event('scroll'))
    await nextTick()
    await measure(299, 850)
    expect(root.scrollTop).toBe(start + 350)
    await measure(300, 780)
    expect(root.scrollTop).toBe(start + 350)
  })

  it.each([850, 180])('滚轮连续帧中上方行变为 %ipx：不写 scrollTop，停稳后只结算一次', async height => {
    await open()
    const start = 300 * 525 + 20 + 120
    const writes = vi.spyOn(port, 'applyScrollTop')
    await userScroll(start)
    const initial = screenY(300)
    // 此样本的第 600 轮仍在生成，容器靠虚拟前缀而非固定 height 撑开。
    const size = () => (wrapper.element as HTMLElement).style.paddingTop
    const initialSize = size()
    expect(initialSize).toBe(`${20 + 599 * 525}px`)
    await measure(299, height)
    expect(screenY(300)).toBe(initial)
    expect(size()).toBe(initialSize)
    await userScroll(start - 65)
    await measure(298, 350)
    expect(screenY(300)).toBe(initial + 65)
    await userScroll(start - 110)
    expect(screenY(300)).toBe(initial + 110)
    expect(root.scrollTop).toBe(start - 110)
    expect(writes).not.toHaveBeenCalled()
    root.dispatchEvent(new Event('scrollend'))
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1))
    expect(root.scrollTop).toBe(start - 110 + (height - 500) - 150)
    expect(screenY(300)).toBe(initial + 110)
    writes.mockRestore()
  })

  it('滚动尚未停稳就发起大纲跳转，不再回写旧手势的位移', async () => {
    await open()
    const start = 300 * 525 + 120
    await userScroll(start)
    await measure(299, 210)
    await wrapper.setProps({ targetId: 't125' })
    root.scrollTop = 125 * 525 + 20
    root.dispatchEvent(new Event('scrollend'))
    await nextTick()
    expect(screenY(125)).toBe(0)
  })

  it('大纲近跳平滑经过中间位置；超两屏、未挂载或远处保护行直接交由宿主定位', async () => {
    await open()
    const list = wrapper.vm as InstanceType<typeof ChatTurnList>
    expect(list.animateNearby('t2')).toBeNull() // 1070px > 两屏
    expect(list.animateNearby('t120')).toBeNull()
    expect(list.animateNearby('t599')).toBeNull() // 工作中，虽在 DOM 中但很远
    const motion = list.animateNearby('t1')
    expect(motion).not.toBeNull()
    expect(root.scrollTop).toBe(0)
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    await vi.waitFor(() => expect(root.scrollTop).toBeGreaterThan(0))
    expect(root.scrollTop).toBeLessThan(545)
    expect(await motion).toBe(true)
    expect(screenY(1)).toBe(0)
  })

  it('后一次大纲点击替代前一次，滚轮接管后不再追赶旧目标', async () => {
    await open()
    const list = wrapper.vm as InstanceType<typeof ChatTurnList>
    const first = list.animateNearby('t1')
    const second = list.animateNearby('t0')
    expect(await first).toBe(false)
    root.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
    expect(await second).toBe(false)
    await userScroll(130)
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    expect(root.scrollTop).toBe(130)
  })

  it('在同一个列表上切换模式不重建交集中的行，退出时去掉虚拟定位', async () => {
    await open()
    const first = find(0).element
    await wrapper.setProps({ virtual: false })
    expect(wrapper.findAll('article')).toHaveLength(600)
    expect(find(0).element).toBe(first)
    expect(find(0).attributes('data-index')).toBeUndefined()
    expect((first as HTMLElement).style.position).toBe('')
    await wrapper.setProps({ virtual: true })
    expect(find(0).element).toBe(first)
    expect(wrapper.findAll('article').length).toBeLessThan(10)
  })

  it('目标开窗不挂中间行，等长换序后 key 和逻辑下标一起更新', async () => {
    await open()
    await wrapper.setProps({ targetId: 't320' })
    expect(find(320).attributes('data-index')).toBe('320')
    expect(find(100).exists()).toBe(false)
    const swapped = Array.from({ length: 600 }, (_, i) => turn(599 - i))
    await wrapper.setProps({ turns: swapped })
    expect(find(320).attributes('data-index')).toBe('279')
    expect(find(321).attributes('data-index')).toBe('278')
  })
})
