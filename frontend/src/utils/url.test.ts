import { afterEach, describe, expect, it } from 'vitest'

import { backendWsUrl, toResourceUrl } from './url'

/**
 * 资源与 WS 地址：一律同源相对路径 / 页面源，URL 里不再出现任何凭据。
 *
 * - Web：前端由 nginx 或后端同源 serve；
 * - 桌面：页面 `guada-app://app/`，主进程协议代理到后端并注入会话 Cookie；
 *   WS 需要真实端口（协议只代理 HTTP），从主进程同步 IPC 取。
 */

function mockElectron(port: number) {
  ;(globalThis as any).window = {
    electronAPI: {
      getBackendStatusSync: () => ({ port }),
    },
  }
  return { port }
}

function mockWeb(location: { protocol: string; host: string } = { protocol: 'http:', host: 'chat.example.com' }) {
  delete (globalThis as any).window
  ;(globalThis as any).window = { location }
}

afterEach(() => {
  delete (globalThis as any).window
  delete (globalThis as any).sessionStorage
  delete (globalThis as any).localStorage
})

describe('session 形态（sessions/<id>/...）', () => {
  it('Web：同源鉴权端点，URL 里没有 token', () => {
    mockWeb()
    const url = toResourceUrl('sessions/s1/images/20260915/a.jpg')
    expect(url).toBe('/api/v1/sessions/s1/attachments/raw-file?path=images%2F20260915%2Fa.jpg')
    expect(url).not.toContain('token')
  })

  it('桌面：仍是相对路径（主进程协议会代理并注入 Cookie），不拼端口', () => {
    mockElectron(4321)
    const url = toResourceUrl('sessions/s1/previews/20260915/a.jpg')
    expect(url).toBe('/api/v1/sessions/s1/attachments/raw-file?path=previews%2F20260915%2Fa.jpg')
  })

  it('sessionId 与路径各自编码（不把分隔符吃进别的段）', () => {
    mockWeb()
    const url = toResourceUrl('sessions/s-1/images/20260915/报告 1.jpg')
    expect(url).toContain('/sessions/s-1/attachments/raw-file')
    expect(url).toContain('path=images%2F20260915%2F%E6%8A%A5%E5%91%8A%201.jpg')
  })

  it('空引用 / 非 session 形态不受影响', () => {
    mockWeb()
    expect(toResourceUrl('')).toBe('')
    expect(toResourceUrl(undefined)).toBe('')
  })
})

describe('uploads 形态回归', () => {
  it('Web / 桌面：原样同源相对路径', () => {
    mockWeb()
    expect(toResourceUrl('uploads/images/20260915/a.jpg')).toBe('/uploads/images/20260915/a.jpg')
    mockElectron(9999)
    expect(toResourceUrl('uploads/previews/x.jpg')).toBe('/uploads/previews/x.jpg')
  })

  it('已带 / 前缀与绝对 URL 原样透传', () => {
    mockWeb()
    expect(toResourceUrl('/uploads/a.jpg')).toBe('/uploads/a.jpg')
    expect(toResourceUrl('https://cdn.example.com/a.jpg')).toBe('https://cdn.example.com/a.jpg')
    expect(toResourceUrl('data:image/png;base64,QUJD')).toBe('data:image/png;base64,QUJD')
    expect(toResourceUrl('blob:http://x/abc')).toBe('blob:http://x/abc')
  })
})

describe('backendWsUrl', () => {
  it('Web：用页面源（开发时由 Vite 代理，同源 Cookie 天然携带）', () => {
    mockWeb({ protocol: 'https:', host: 'chat.example.com' })
    expect(backendWsUrl('/events/ws')).toBe('wss://chat.example.com/api/v1/events/ws')
  })

  it('桌面打包：页面源是 guada-app://app，改用主进程同步 IPC 的后端端口', () => {
    ;(globalThis as any).window = {
      location: { protocol: 'guada-app:', host: 'app' },
      electronAPI: { getBackendStatusSync: () => ({ port: 4321 }) },
    }
    expect(backendWsUrl('/terminal/ws')).toBe('ws://127.0.0.1:4321/api/v1/terminal/ws')
  })

  it('桌面端口尚未就绪：不静默拼出空端口，退回页面源让重连兜底', () => {
    ;(globalThis as any).window = {
      location: { protocol: 'guada-app:', host: 'app' },
      electronAPI: { getBackendStatusSync: () => ({ port: null }) },
    }
    expect(backendWsUrl('/events/ws')).toBe('ws://app/api/v1/events/ws')
  })
})
