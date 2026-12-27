import { afterEach, describe, expect, it, vi } from 'vitest'

import { IS_WINDOWS_PATH_STYLE } from './localPath'
import {
  openExternalBrowserTarget,
  resolveExternalBrowserTarget,
  resolveWorkspaceAddress,
} from './browserUtils'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('工作区搜索地址识别', () => {
  it.each([
    [' https://example.com/app?id=3#top ', 'https://example.com/app?id=3#top'],
    ['HTTP://localhost:8080', 'http://localhost:8080/'],
    ['localhost:5173/src', 'http://localhost:5173/src'],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000/'],
    ['[::1]:8080/', 'http://[::1]:8080/'],
    ['example.com:443/path', 'https://example.com/path'],
    ['www.example.co.uk', 'https://www.example.co.uk/'],
  ])('%s 可作为网址访问', (input, value) => {
    expect(resolveWorkspaceAddress(input)).toEqual({ kind: 'url', value })
  })

  it.each([
    '', 'file', 'src/index.ts', 'README.md', 'app.vue', 'package.json', 'test.spec.ts', '.env.local',
    '目录/子文件.html', 'D:\\app\\index.html', './example.com', 'user@example.org',
    'https://', 'https://foo:99999', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com',
  ])('%s 不作为网址访问', value => {
    expect(resolveWorkspaceAddress(value)).toBeNull()
  })

  it('file URL 还原到文件路径，不交给浏览器', () => {
    expect(resolveWorkspaceAddress('file:///folder/index%20app.ts')).toEqual({
      kind: 'file', value: '/folder/index app.ts',
    })
  })
})

describe('resolveExternalBrowserTarget', () => {
  it('把 http/https 地址识别为外部 URL', () => {
    expect(resolveExternalBrowserTarget('https://example.com/a?b=1#top')).toEqual({
      kind: 'url',
      value: 'https://example.com/a?b=1#top',
    })
    expect(resolveExternalBrowserTarget('  http://localhost:5173/  ')).toEqual({
      kind: 'url',
      value: 'http://localhost:5173/',
    })
  })

  it('把本地路径与 file URL 识别为本地文件', () => {
    if (IS_WINDOWS_PATH_STYLE) {
      expect(
        resolveExternalBrowserTarget('D:/AI/ai_chat/frontend/previews/logo-companions/android/index.html'),
      ).toEqual({
        kind: 'file',
        value: 'D:/AI/ai_chat/frontend/previews/logo-companions/android/index.html',
      })
      expect(
        resolveExternalBrowserTarget('file:///D:/AI/my%20page.html#top'),
      ).toEqual({
        kind: 'file',
        value: 'D:/AI/my page.html',
      })
    } else {
      expect(resolveExternalBrowserTarget('/home/user/preview/index.html')).toEqual({
        kind: 'file',
        value: '/home/user/preview/index.html',
      })
      expect(
        resolveExternalBrowserTarget('file:///home/user/my%20page.html#top'),
      ).toEqual({
        kind: 'file',
        value: '/home/user/my page.html',
      })
    }
  })

  it.each([
    '',
    '   ',
    'about:blank',
    'about:newtab',
    'mailto:a@b.com',
    'javascript:alert(1)',
  ])('不把 %s 当作可外部打开的目标', (raw) => {
    expect(resolveExternalBrowserTarget(raw)).toBeNull()
  })
})

describe('openExternalBrowserTarget', () => {
  it('URL 目标调用 openExternal', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true })
    const openPath = vi.fn().mockResolvedValue({ success: true })
    vi.stubGlobal('window', { electronAPI: { openExternal, openPath } })

    const result = await openExternalBrowserTarget({
      kind: 'url',
      value: 'https://example.com',
    })

    expect(result).toEqual({ success: true })
    expect(openExternal).toHaveBeenCalledWith('https://example.com')
    expect(openPath).not.toHaveBeenCalled()
  })

  it('本地文件目标调用 openPath', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true })
    const openPath = vi.fn().mockResolvedValue({ success: true })
    vi.stubGlobal('window', { electronAPI: { openExternal, openPath } })

    const result = await openExternalBrowserTarget({
      kind: 'file',
      value: 'D:/AI/ai_chat/frontend/previews/logo-companions/android/index.html',
    })

    expect(result).toEqual({ success: true })
    expect(openPath).toHaveBeenCalledWith(
      'D:/AI/ai_chat/frontend/previews/logo-companions/android/index.html',
    )
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('透传 IPC 失败结果与异常', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const openExternal = vi.fn().mockResolvedValue({
      success: false,
      error: '仅允许 http/https 协议',
    })
    const openPath = vi.fn().mockRejectedValue(new Error('open failed'))
    vi.stubGlobal('window', { electronAPI: { openExternal, openPath } })

    await expect(
      openExternalBrowserTarget({ kind: 'url', value: 'https://example.com' }),
    ).resolves.toEqual({ success: false, error: '仅允许 http/https 协议' })
    await expect(
      openExternalBrowserTarget({ kind: 'file', value: 'D:/a.html' }),
    ).resolves.toEqual({ success: false, error: 'open failed' })
  })

  it('没有桌面壳时本地文件返回失败', async () => {
    vi.stubGlobal('window', {})

    await expect(
      openExternalBrowserTarget({ kind: 'file', value: 'D:/a.html' }),
    ).resolves.toEqual({ success: false })
  })
})
