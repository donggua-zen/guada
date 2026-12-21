/**
 * 移动 App 壳（安卓 / iOS）注入的桥接对象：`window.guadaMobile`。
 *
 * 与 Electron 的 `electronAPI`（types/electron.d.ts）刻意保持同形的子集，
 * 这样通知 / 外链的调用点只需要换一个取值来源（见 utils/shellBridge.ts）。
 * 页面由服务器提供、App 只负责壳，所以这里的每个方法都对应壳里的一项原生能力。
 */
export interface GuadaMobileBridge {
  platform: 'android' | 'ios'
  appVersion: string
  /** 当前连接的服务器在 App 里的 id */
  serverId: string

  /** 发一条系统通知；返回是否真的展示了（未授权时为 false） */
  showNotification: (payload: {
    title: string
    body?: string
    sessionId?: string | null
    kind?: 'scheduler' | 'assistant'
    messageId?: string | null
  }) => Promise<boolean>
  /** 点击系统通知：回传通知携带的 payload；返回取消订阅函数 */
  onNotificationClick: (callback: (payload: {
    sessionId?: string | null
    kind?: 'scheduler' | 'assistant' | null
    messageId?: string | null
  }) => void) => () => void

  /** 交给系统应用打开（浏览器 / 邮件 / 拨号），与 electronAPI.openExternal 同形 */
  openExternal: (url: string) => Promise<{ success: boolean; error?: string }>

  /** 取走一条待处理的分享内容（一次性；没有时为 null） */
  takeShared: () => Promise<GuadaSharedPayload | null>
  /** App 在运行中收到新的分享 */
  onShared: (callback: (payload: GuadaSharedPayload) => void) => () => void
}

/** 用户在系统分享面板里选择了 GuaDa */
export interface GuadaSharedPayload {
  text?: string
  files?: GuadaSharedFile[]
}

export interface GuadaSharedFile {
  name: string
  mimeType: string
  /** 页面可直接 fetch 的地址（小文件为 data: URL） */
  url: string
  size: number
}

declare global {
  interface Window {
    guadaMobile?: GuadaMobileBridge
  }
}

export {}
