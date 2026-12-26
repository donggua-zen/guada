import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { createIsolatedStreamProjection } from '@/services/modules/streamProjector'
import type { WireStreamEvent } from '@/types/stream'

// 固定样本可重复对比。只有标识随回放变化，展开状态和行高缓存不会串到下一次。
let sequence = 0
const topics = ['消息列表', '代码预览', '搜索结果', '任务面板', '文件树', '阅读进度']
const notes = [
  '先记录当前的可见项，再修改列表。这样即使顶部插入了新数据，原来正在看的内容也不会被推走。',
  '把首屏加载、连续滚动和异步变化分开测试。\n\n- 首屏只显示当前需要的内容\n- 迟到的结果需要校验版本\n- 保留键盘焦点和用户选择',
  '可以按稳定的业务标识建立索引。\n\n```ts\nconst byId = new Map(rows.map(row => [row.id, row]))\nconst selected = byId.get(activeId)\n```',
  '| 操作 | 预期行为 |\n| --- | --- |\n| 向上阅读 | 停止跟随 |\n| 加载更多 | 原位置不动 |\n| 返回最新 | 恢复跟随 |',
  '建议先用小样本验证，再逐步增加数据量。重点观察**当前阅读位置**，不要只看滚动条。\n\n> 同一行内容的屏幕坐标，比容器的总高度更能说明阅读位置是否稳定。',
]

function* begin(turnId: string, text: string, createdAt: number): Generator<WireStreamEvent> {
  yield { type: 'turn_start', turnId, modelName: 'Local Mock' }
  const id = `${turnId}-user`
  yield { type: 'user_message', turnId, messageId: id, userMessage: {
    id, role: 'user', kind: 'user', metadata: {}, createdAt, content: [{ type: 'text', text }],
  } }
}

function* history(prefix: string, count: number, now: number): Generator<WireStreamEvent> {
  for (let i = 0; i < count; i++) {
    const turnId = `${prefix}-${i}`
    const topic = topics[i % topics.length]
    yield* begin(turnId, `第 ${i + 1} 轮 · 如何改进${topic}的体验？`, now - (count - i) * 60000)
    const text = `**${topic}**\n\n${notes[i % notes.length]}` +
      (i % 7 === 0 ? `\n\n${notes[1]}\n\n${notes[2]}\n\n${notes[3]}` : '')
    yield { type: 'block_end', turnId, messageId: `${turnId}-reply`, index: 0, block: { type: 'text', text } }
    yield { type: 'turn_end', turnId, finishReason: 'stop', totalDurationMs: 2800 + i * 15 }
  }
}

// 一次完整回答，覆盖半截代码围栏、表格、公式、段落换行和结算时的工作段折叠。
const answer = [
  '# 长会话的阅读体验测试',
  '这段回答会持续增长。可以现在**向上滚动**，在任意一轮停留几秒，再点“回到底部”。输出会继续，不会因为离开最后一轮而暂停。',
  '## 1. 观察自动跟随',
  '首先保持在底部，观察新的一行出现时，最后一行是否仍在视口里。然后试着向上滚动，看看新增文字是否会打断阅读。',
  '| 场景 | 动作 | 检查项 |\n| --- | --- | --- |\n| 生成中 | 连续向上滚动 | 没有回弹 |\n| 阅读历史 | 等待几秒 | 文字位置不变 |\n| 切换列表 | 来回切两次 | 仍在同一段 |\n| 跳转 | 点击左侧刻度 | 近处平滑，远处直达 |',
  '## 2. 等待代码块逐行生成',
  '下面是一个纯展示的滚动采样示例。代码不会执行；可以观察跨过折叠阈值时的高度变化。',
  ['```typescript', 'type Sample = { time: number; top: number }', '', 'function collect(node: HTMLElement) {', '  const samples: Sample[] = []', '  const record = () => {', '    const rect = node.getBoundingClientRect()', '    samples.push({', '      time: performance.now(),', '      top: rect.top,', '    })', '  }', '', '  const summarize = () => {', '    const first = samples[0]?.top ?? 0', '    const drift = samples.map(row => Math.abs(row.top - first))', '    return {', '      count: drift.length,', '      maximum: Math.max(0, ...drift),', '    }', '  }', '', '  return { record, summarize }', '}', '```'].join('\n'),
  '## 3. 在不同高度的内容间切换',
  '下面各段会交替出现列表、引用、表格和代码。左侧大纲可跳到历史提问；生成中的最后一轮会一直保留。',
  ...topics.map((topic, i) => `### ${i + 1} · ${topic}\n\n${notes[i % notes.length]}\n\n可以在这里暂停输出，切换列表模式并比较两次的落点。然后继续播放，检查当前行是否仍在原处。`),
  '## 4. 最后的检查',
  '当上方内容增加高度时，可以用 $\\Delta y = y_{new} - y_{old}$ 表示同一行的位移。测量时请扣除主动滚动造成的位移。',
  '> 这些内容全部来自本地预设样本，不是实际的模型输出或性能测量结果。',
  '现在本轮即将完成。请观察工作过程收起时的滚动位置，完成后还可以展开工作段，或者重播同一个样本。',
].join('\n\n')

export type PreviewPhase = 'thinking' | 'tool' | 'answer' | 'done'
const TICK = 50

function createTape(turnId: string) {
  const frames: { at: number; phase: PreviewPhase; event: WireStreamEvent }[] = []
  let at = 0
  let phase: PreviewPhase = 'thinking'
  function add(event: WireStreamEvent, delay = 0) {
    at += delay
    frames.push({ at, phase, event })
  }
  const messageId = `${turnId}-work`
  const work = { turnId, messageId, index: 0 }
  const summary = '本地演示：先准备不同长度的历史消息，再模拟一次工具返回。接下来输出包含段落、列表、表格和多行代码的回答，最后检查生成结束时的折叠效果。'
  add({ ...work, type: 'block_start', blockType: 'reasoning' })
  for (let i = 0; i < summary.length; i += 2) add({ ...work, type: 'reasoning_delta', text: summary.slice(i, i + 2) }, 100)
  add({ ...work, type: 'block_end', block: { type: 'reasoning', summary } }, 300)
  phase = 'tool'
  const tool = { ...work, index: 1 }
  const call = { toolCallId: `${turnId}-sample`, name: 'preview_stats' }
  const args = JSON.stringify({ source: 'local sample', formats: ['markdown', 'table', 'code'] })
  add({ ...tool, type: 'block_start', blockType: 'tool-call' })
  add({ ...tool, type: 'tool_call_delta', ...call, argumentsDelta: args })
  add({ ...tool, type: 'block_end', block: { type: 'tool-call', ...call, arguments: args } }, 350)
  add({ type: 'finish', turnId, messageId, finishReason: 'tool_calls' })
  // 只投影工具回包，不调用任何执行器。
  add({ type: 'tool_calls_response', turnId, toolCallsResponse: [
    { ...call, outcome: 'success', content: '本地示例数据准备完成：段落、列表、表格、代码和公式。' },
  ] }, 1500)
  phase = 'answer'
  const body = { turnId, messageId: `${turnId}-answer`, index: 0 }
  add({ ...body, type: 'block_start', blockType: 'text' }, 400)
  for (let i = 0; i < answer.length; i += 2) add({ ...body, type: 'text_delta', text: answer.slice(i, i + 2) }, TICK)
  add({ ...body, type: 'block_end', block: { type: 'text', text: answer } }, 250)
  add({ type: 'finish', turnId, messageId: body.messageId, finishReason: 'stop' })
  phase = 'done'
  add({ type: 'turn_end', turnId, finishReason: 'stop', totalDurationMs: at })
  return { frames, duration: at }
}

function createRun(count: number) {
  const id = `stream-preview-${++sequence}`
  const turnId = `${id}-live`
  const now = Date.now()
  const projection = createIsolatedStreamProjection(history(id, count, now))
  for (const event of begin(turnId, '请生成一份长会话滚动测试说明，包含代码、表格和列表。', now)) projection.push(event)
  return { ...projection, ...createTape(turnId), id, cursor: 0 }
}

/** 每个窗口独立时钟。暂停、重播和关闭均清理旧定时器，不改应用的模型或聊天设置。 */
export function useStreamPreview() {
  const historySize = ref('150')
  const speed = ref('1')
  const run = shallowRef(createRun(Number(historySize.value)))
  const elapsed = ref(0)
  const phase = ref<PreviewPhase>('thinking')
  const playing = ref(false)
  const progress = computed(() => Math.floor(100 * elapsed.value / run.value.duration))
  let timer: ReturnType<typeof setInterval> | undefined

  function pause() {
    clearInterval(timer)
    timer = undefined
    playing.value = false
  }
  function advance(ms: number) {
    const current = run.value
    elapsed.value = Math.min(current.duration, elapsed.value + ms)
    while (current.cursor < current.frames.length) {
      const frame = current.frames[current.cursor]!
      if (frame.at > elapsed.value) break
      phase.value = frame.phase
      current.push(frame.event)
      current.cursor++
    }
    if (current.cursor === current.frames.length) pause()
  }
  function play() {
    if (playing.value || phase.value === 'done') return
    playing.value = true
    advance(0)
    timer = setInterval(() => advance(TICK * Number(speed.value)), TICK)
  }
  function restart(size = historySize.value) {
    pause()
    historySize.value = size
    run.value = createRun(Number(size))
    elapsed.value = 0
    phase.value = 'thinking'
    play()
  }
  onScopeDispose(pause)
  play()
  return { run, historySize, speed, progress, phase, playing, play, pause, restart }
}
