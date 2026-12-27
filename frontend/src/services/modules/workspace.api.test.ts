import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiContext } from './api-context'
import { workspaceApi } from './workspace.api'

afterEach(() => { vi.unstubAllGlobals() })

it('文件搜索传递原始关键词和取消信号，由请求层编码查询参数', async () => {
  const request = vi.fn().mockResolvedValue({ paths: ['src/文件 #1&2.ts'], truncated: false })
  const ctx = { _request: request } as unknown as ApiContext
  const { signal } = new AbortController()
  const result = await workspaceApi.searchWorkspaceFiles.call(ctx, 's1', '文件 #1&2', signal)
  expect(request).toHaveBeenCalledWith('/sessions/s1/workspace/search', { params: { q: '文件 #1&2' }, signal })
  expect(result.paths).toEqual(['src/文件 #1&2.ts'])
})

describe('工作区 HTML 预览地址', () => {
  it.each([
    ['http:', ''],
    ['https:', ''],
    ['guada-app:', 'guada-preview://app'],
  ])('%s 使用正确的预览源，保留票据、目录和特殊字符', async (protocol, origin) => {
    vi.stubGlobal('window', { location: { protocol } })
    const request = vi.fn().mockResolvedValue({ ticket: 'v1.test.example' })
    const ctx = { baseURL: '/api/v1/', _request: request } as unknown as ApiContext
    const prefix = `${origin}/api/v1/sessions/s1/workspace/html-preview/v1.test.example/`
    const dir = `${encodeURIComponent('城邦 #1')}/pages/`
    const url = await workspaceApi.getWorkspaceHtmlPreviewUrl.call(ctx, 's1', '城邦 #1/pages/index.html')
    expect(request).toHaveBeenCalledWith('/sessions/s1/workspace/preview-ticket', { method: 'POST' })
    expect(url).toBe(`${prefix}${dir}index.html`)
    const page = new URL(`${url}?_v=1`, 'https://example.test')
    expect(new URL('./town.css', page).href).toBe(new URL(`${prefix}${dir}town.css`, page).href)
    expect(workspaceApi.getWorkspaceRawFileUrl.call(ctx, 's1', 'town.css')).toBe(
      '/api/v1/sessions/s1/workspace/raw-file?path=town.css',
    )
  })

  it.each(['desktop', 'web'] as const)('浏览器模式 %s 只用工作区路径申请目录票据', async mode => {
    const request = vi.fn().mockResolvedValue({ ticket: 'v1.test.example' })
    const ctx = { baseURL: '/api/v1', _request: request } as unknown as ApiContext
    const url = await workspaceApi.getWorkspaceHtmlPreviewUrl.call(ctx, 's1', 'demo\\a #1.html', mode)
    expect(request).toHaveBeenCalledWith('/sessions/s1/workspace/preview-ticket', {
      method: 'POST', data: { mode, path: 'demo/a #1.html' },
    })
    expect(url).toBe('/api/v1/sessions/s1/workspace/html-preview/v1.test.example/demo/a%20%231.html')
  })

  it('Windows 路径不把目录分隔符编码到文件名里', async () => {
    const ctx = { baseURL: '/api/v1', _request: vi.fn().mockResolvedValue({ ticket: 't' }) } as unknown as ApiContext
    expect(await workspaceApi.getWorkspaceHtmlPreviewUrl.call(ctx, 's1', 'site\\demo\\index.html'))
      .toBe('/api/v1/sessions/s1/workspace/html-preview/t/site/demo/index.html')
  })
})
