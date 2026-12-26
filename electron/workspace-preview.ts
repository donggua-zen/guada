import type { CustomScheme } from "electron";

/** 沙箱中的模块、字体和 fetch 需要支持 CORS，但不能为持有会话的 guada-app 开启。 */
export const WORKSPACE_PREVIEW_SCHEME: CustomScheme = {
  scheme: "guada-preview",
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
};

const PREVIEW_PATH = /^\/api\/v1\/sessions\/[^/]+\/workspace\/html-preview\/[\w.-]+\/.+/;

/** 仅转发带票据的文件读取。协议回调不一定有 Sec-Fetch-Site，不能据此推断请求来自主页面。 */
export async function serveWorkspacePreview(
  request: Request, backendPort: number | null, desktopRoot?: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.host !== "app" || url.username || url.password || !PREVIEW_PATH.test(url.pathname)) {
    return new Response("Not Found", { status: 404 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  if (!backendPort) return new Response("Backend not ready", { status: 503 });

  // 与主页面代理分离：不访问会话 Cookie 罐，不透传来源、凭据或重定向。
  const headers = new Headers({ origin: "null", "accept-encoding": "identity" });
  // 仅专用预览分区的内部代理传入。不能从网页的请求头或查询参数选择模式。
  if (desktopRoot !== undefined) headers.set("x-guada-preview-root", encodeURIComponent(desktopRoot));
  for (const name of ["range", "if-range", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    const upstream = await fetch(`http://127.0.0.1:${backendPort}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      redirect: "error",
      signal: request.signal,
    });
    const responseHeaders = new Headers(upstream.headers);
    if (desktopRoot !== undefined) {
      // 后端错误页可能回显含票据的请求路径。guest 不接触底层 URL 或错误详情。
      if (upstream.status >= 400) {
        await upstream.body?.cancel();
        return new Response(null, { status: upstream.status });
      }
      // 只在与应用隔离的 guest 中为自身目录恢复原生 origin。保留其它 sandbox 限制，
      // 不移除作者的 CSP，也不影响默认分区中的 Markdown iframe 和 Web HTTP 响应。
      if (responseHeaders.get("content-security-policy") === "sandbox allow-scripts") {
        // 只允许进入受管的弹窗处理器；真正的原生窗口始终由主进程拒绝。
        responseHeaders.set("content-security-policy", "sandbox allow-scripts allow-same-origin allow-popups");
      }
    }
    for (const name of [
      "set-cookie", "access-control-allow-credentials", "content-encoding", "content-length",
      "transfer-encoding", "connection", "keep-alive",
    ]) {
      responseHeaders.delete(name);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    // 不记录含票据的 URL。
    return new Response("Bad Gateway", { status: 502 });
  }
}
