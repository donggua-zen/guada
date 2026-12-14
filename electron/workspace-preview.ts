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
export async function serveWorkspacePreview(request: Request, backendPort: number | null): Promise<Response> {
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
