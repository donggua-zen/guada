import { session, systemPreferences, type WebContents } from "electron";

/**
 * 主窗口麦克风权限。
 *
 * 默认 Electron 会放行所有 permission request；语音输入只应拿到「音频」，
 * 且只应来自本应用页面（生产 guada-app://app / 开发 localhost:5173）。
 * 内置浏览器 webview 使用独立 partition 的权限策略（browser-permission-policy），
 * 不受这里影响。
 *
 * 策略：只允许主 frame 的 audio，拒绝摄像头与其他权限。
 */
export interface MicrophonePermissionOptions {
  /** 允许录音的页面源（前缀匹配） */
  appOrigins: string[];
  log?: (message: string) => void;
}

let macAccessPromise: Promise<boolean> | null = null;

/**
 * 归一化为「源」：http(s) 用 URL.origin；自定义协议（guada-app://app）在
 * Node 的 WHATWG URL 里 origin 为 "null"，改用 protocol + host。
 */
function normalizeOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    return `${url.protocol}//${url.host}`;
  } catch {
    return value.replace(/\/+$/, "");
  }
}

function ensureMacMicrophoneAccess(): Promise<boolean> {
  if (process.platform !== "darwin") return Promise.resolve(true);
  if (!macAccessPromise) {
    macAccessPromise = systemPreferences
      .askForMediaAccess("microphone")
      .catch(() => false);
  }
  return macAccessPromise;
}

export function installMicrophonePermissionHandler(
  options: MicrophonePermissionOptions,
): void {
  const targetSession = session.defaultSession;
  const allowedOrigins = new Set(
    options.appOrigins.filter(Boolean).map((origin) => normalizeOrigin(origin)),
  );

  const isAppOrigin = (url: string | undefined | null): boolean => {
    if (!url) return false;
    const normalized = normalizeOrigin(url);
    return allowedOrigins.has(normalized);
  };

  const isTrustedContents = (webContents: WebContents | null): boolean => {
    if (!webContents) return false;
    try {
      return isAppOrigin(webContents.getURL());
    } catch {
      return false;
    }
  };

  /** 只接受音频：mediaTypes 缺省时按仅音频处理（部分 Electron 版本不填） */
  const isAudioOnly = (mediaTypes: unknown): boolean => {
    if (!Array.isArray(mediaTypes) || mediaTypes.length === 0) return true;
    return mediaTypes.includes("audio") && !mediaTypes.includes("video");
  };

  targetSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (permission !== "media" || !isTrustedContents(webContents)) {
        options.log?.(`[microphone] denied ${permission}`);
        callback(false);
        return;
      }
      if (!isAudioOnly((details as { mediaTypes?: unknown })?.mediaTypes)) {
        options.log?.("[microphone] denied video capture");
        callback(false);
        return;
      }
      // macOS 需要系统级授权（Info.plist 中必须有 NSMicrophoneUsageDescription）
      void ensureMacMicrophoneAccess().then((granted) => callback(granted));
    },
  );

  targetSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (permission !== "media") return false;
      if (webContents && !isTrustedContents(webContents)) return false;
      if (!isAppOrigin(requestingOrigin)) return false;
      const mediaType = (details as { mediaType?: string })?.mediaType;
      if (mediaType === "video") return false;
      return true;
    },
  );
}
