import { describe, it, expect } from 'vitest'

import { parseSideChatCommand } from './sideChatCommand'

/**
 * `/side`、`/btw` 是 App 层命令：只有"整段输入就是一条命令"才命中。
 * 误判的代价是用户正常提问被吞掉（没发出去反而弹出一个辅助对话），
 * 因此边界（`/sidecar`、正文中的 `/side`）必须有测试钉住。
 */
describe('parseSideChatCommand', () => {
  it('裸命令：只新建空白辅助对话', () => {
    expect(parseSideChatCommand('/side')).toEqual({})
    expect(parseSideChatCommand('  /btw  ')).toEqual({})
  })

  it('带参数：参数作为子会话首条消息（保留内部空格与换行）', () => {
    expect(parseSideChatCommand('/side 你好')).toEqual({ text: '你好' })
    expect(parseSideChatCommand('/btw 解释一下\n第二行')).toEqual({
      text: '解释一下\n第二行',
    })
    expect(parseSideChatCommand(' /side   多  空格 ')).toEqual({
      text: '多  空格',
    })
  })

  it('大小写不敏感的命令名', () => {
    expect(parseSideChatCommand('/SIDE hi')).toEqual({ text: 'hi' })
  })

  it('非整段命令不命中', () => {
    expect(parseSideChatCommand('/sidecar')).toBeNull()
    expect(parseSideChatCommand('请用 /side 命令')).toBeNull()
    expect(parseSideChatCommand('//side')).toBeNull()
    expect(parseSideChatCommand('/sidex hi')).toBeNull()
  })

  it('空输入不命中', () => {
    expect(parseSideChatCommand('')).toBeNull()
    expect(parseSideChatCommand(undefined)).toBeNull()
    expect(parseSideChatCommand(null)).toBeNull()
  })
})
