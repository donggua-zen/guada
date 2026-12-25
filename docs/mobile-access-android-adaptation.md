# Android 客户端适配指导：relay 多客户端路由

> 本文只描述 Android 客户端（`../guada/android`）后续接入 relay 多客户端所需的改造，不包含本次已实施的代码修改。
> 通用原生接口契约（REST / 事件 WS / 鉴权 / 附件 / 语音 / 官网更新）见 [Android 原生客户端协议](android-native-protocol.md)。
> 当前 relay 已支持：同一端口多个桌面端在线、浏览器通过选择页/Cookie 切换、原生客户端通过 Header/Query 指定路由、后端 Cookie 按客户端隔离。

## 背景

Android 客户端是原生 Expo/React Native 应用，不自行建立 SSH 隧道；它把每个桌面端当作一个 origin 访问：

- `lib/serverProfile.ts` 的 `normalizeBaseUrl()` 当前只保留 `scheme://host[:port]`，会丢弃 pathname/query；
- 所有 REST 请求由 `lib/api/client.ts` 拼 `${baseUrl}${path}`；
- 事件 WebSocket 在 `lib/ws/eventsSocket.ts` 只用 host 拼 `/api/v1/events/ws`；
- 健康探测在 `lib/health.ts` 请求 `${baseUrl}/api/v1/health`；
- 同源服务器只靠本地 `serverId` 区分，所有已保存服务器会并发保持连接；
- Cookie 只依赖系统 CookieJar，没有手工读写 Cookie 的逻辑。

relay 多客户端模式不改变桌面端 URL 路径，而是用 **route key** 区分桌面端：

- 浏览器：HTML 选择页/二维码写入 selector Cookie（`guada_relay_client_<relayInstanceShort>`），同一浏览器同一时间选中一个客户端，切换需整页刷新。
- 原生客户端：每个桌面端 profile 保存一个 `route`，所有请求带路由；relay 按路由选会话，并把该客户端后端的 Cookie 自动加前缀隔离。

## relay 对外约定

### 1. route 的来源

桌面端连上 relay 后，`welcome` 会返回：

```json
{
  "type": "welcome",
  "route": "abc123...",
  "publicUrl": "https://relay.example.com/?__relay_client=abc123..."
}
```

桌面端设置页/二维码使用这个 `publicUrl`。Android 从二维码或手动输入的 URL 中解析 `__relay_client`，保存为 profile 的 `relayRoute`；不要依赖客户端自己生成。

### 2. 请求路由优先级

relay 对 HTTP 和 WebSocket 使用同一优先级：

1. 请求头 `X-Guada-Relay-Client: <route>`
2. query 参数 `__relay_client=<route>`
3. 浏览器 selector Cookie
4. relay 的 `--default-client`（兼容旧客户端）
5. 仅一个客户端在线时自动使用
6. 否则返回选择页/route_required/离线页

WebSocket 握手不能可靠携带自定义 Header（取决于 React Native/Expo 版本），因此 **WebSocket 用 query 参数**最稳；REST/健康检查优先用 Header。

### 3. Cookie 隔离

relay 会把某个桌面端后端设置的 Cookie 统一改名：

```
Set-Cookie: guada_session=...  ->  __guada_rc_<route>__guada_session=...
```

请求到达 relay 时，relay 按当前 route 把该前缀的 Cookie 还原成原名发给对应桌面端，其他 route 的 Cookie 丢弃。因此：

- Android 不需要自己管理 Cookie 名；
- 同一 relay 的多个 profile 可以共用系统 CookieJar，不会互相覆盖登录态；
- 所有请求（包括图片/附件/H5）必须能确定 route，否则 Cookie 无法还原。

## Android 改造清单

### 1. profile 模型保存 route

文件：`src/lib/serverProfile.ts`、`src/lib/serverStore.tsx`

- `ServerProfile` 增加 `relayRoute?: string`（非 relay/无路由的旧服务器为空）。
- 添加服务器时从 URL query `__relay_client` 解析 route（URL decode、校验 `[a-z0-9-]{1,40}`），然后仍用 origin 作为 `baseUrl`；不要把它塞进 baseUrl path。
- 同一 origin 的去重键改为 `origin + relayRoute`：同一 relay 可以保存多个桌面端 profile（`/c` 不存在，不改 base URL）。
- QR payload 仍可直接是 relay 下发的 `publicUrl`；`src/app/add.tsx` 解析后保存 profile 时保留 route。
- 旧的 LAN/SSH profile 没有 route，行为不变。

### 2. REST 请求带路由头

文件：`src/lib/api/client.ts`（以及任何直接使用 fetch/axios 的位置）

- `ApiClient` 保存所属 profile 的 relayRoute；每个请求加：
  ```http
  X-Guada-Relay-Client: <relayRoute>
  ```
- 没有 route 的旧服务器不要加该头。
- `src/lib/health.ts` 的 `/api/v1/health` 探测也必须带同一个头，否则多客户端 relay 不知道探测发给谁。
- 登录/自动登录/退出、上传、附件、插件资源等全部经过同一个 ApiClient/URL 构建器，避免漏头。

### 3. WebSocket 带路由 query

文件：`src/lib/ws/eventsSocket.ts`、`src/lib/chat/protocol.ts`（如终端 WS 也在此类）

- 保留现有 query（`clientId`、`sessionId`、`terminalId` 等），追加：
  ```
  __relay_client=<relayRoute>
  ```
- 事件 WS 仍使用原有 path `/api/v1/events/ws` 和 subprotocol `guada.events.v1`；relay 会去掉 `__relay_client` 再转发，桌面端后端看不到该参数。
- 如果使用的 RN/Expo WebSocket 实现支持自定义 headers，可优先 `X-Guada-Relay-Client`；否则必须用 query。
- 重连逻辑沿用现有退避；路由缺失时 relay 返回 503/route_required，不要当成 401 登录失效处理（保持 `connections.ts` 现有 401/4401 语义）。

### 4. 图片、附件、插件资源等无 Header 请求

文件：`src/lib/api/endpoints.ts`、`src/lib/markdownImages.ts`、工作区/附件 URL 构建处

这里指的不是主 REST 请求，而是后端返回、由 `Image`/WebView/插件加载器直接拉取的资源 URL，例如：

- 会话附件：`/api/v1/sessions/<id>/attachments/raw-file?path=...`
- 工作区文件/预览：`/api/v1/sessions/<id>/workspace/raw-file?...`
- 上传图片/静态资源：`/uploads/...`、`/static/...`
- 插件/主题资源：`/api/v1/plugins/<id>/assets/...`
- Markdown 图片：`![](/uploads/xxx.png)` 生成的图片地址

这些请求不会自动经过带 route 头的 ApiClient；多客户端同一个 relay origin 时 relay 无法判断属于哪个桌面端，轻则图片/附件失败，重则 Cookie 无法还原（看起来像登录态丢失）。

- 能带 header 的请求（fetch/Image headers）优先带 `X-Guada-Relay-Client`；
- 无法带 header 的 URL，追加 `__relay_client=<route>` query（已有 query 用 `&` 追加，保留原参数并 URL-encode）：
  ```text
  /api/v1/sessions/abc/attachments/raw-file?path=...&__relay_client=<route>
  /uploads/xxx.png?__relay_client=<route>
  ```
- 浏览器端不需要手工加：selector Cookie 会自动跟随图片/附件/脚本请求。
- 只有一个客户端在线或配置了 `--default-client` 时 relay 会自动兜底，但多客户端并发时不加 route 会失败。
- 不要假设桌面端返回的 URL 已经带路由：relay 只重写 Cookie，不改响应体 URL。

### 5. H5 兼容模式

文件：`src/app/h5.tsx`、`src/lib/navigationPolicy.ts`

- H5 页面的初始 URL 使用 profile 的 relay `publicUrl`（带 `?__relay_client=<route>`）；WebView 首次导航后的 selector Cookie 行为取决于 WebView CookieJar 是否与原生 fetch 共用。
- H5 内 API/WS 仍由 relay 的 Cookie 路由；请确保 WebView 的 cookie 策略允许第一方 Cookie，且不要在 WebView 与原生请求之间混用不同 profile 的 Cookie。
- `isSameOrigin`/导航策略目前只判断 origin；同 relay 下不同 route 的页面属于同 origin，建议至少按 `relayRoute` 绑定 WebView 实例，不允许多个 route 共用一个 WebView，避免 Cookie/JS 状态串用。
- 若短期无法保证 WebView 的 route 隔离，可限制“relay 多客户端 + H5”组合只支持单客户端；原生 API 模式不受此限制。

### 6. 并发与状态

文件：`src/app/_layout.tsx`、`src/lib/connections.ts`、`src/lib/sessionsStore.tsx`

- 保留现有“所有已保存服务器并发连接”的行为；每个 profile 的 `ApiClient`/`EventsSocket` 各自携带自己的 route。
- `serverStore` 的 `lastServerId`/当前服务器切换逻辑不变；relay 侧不需要“切换”操作。
- 旧的无 route profile 继续走 LAN/SSH/默认单客户端，不需要迁移。

## 验收用例

1. 同一 relay 保存两个 profile（同一 origin、不同 `relayRoute`），同时在线：
   - 各自的 REST `/api/v1/auth/status`、登录、会话列表、流式聊天均命中自己的桌面端；
   - 两边登录态独立，A 退出不影响 B；
   - 两个事件 WebSocket 同时连接，消息不串。
2. 图片/附件/工作区 raw-file/插件资源在带 route query 后能正常加载。
3. 健康探测带 route 头，切换/重连后 profile 状态正确。
4. 旧 LAN/SSH profile（无 route）行为与现在一致；relay 单客户端/`--default-client` 兼容旧 URL。
5. 关闭其中一个桌面端，仅该 profile 变 offline；另一个继续工作。
6. （H5）每个 relay profile 使用独立 WebView 或独立 Cookie 作用域；不能两个 profile 共用同一个 WebView。

## 不建议的做法

- 不要用全局 Cookie 记录“当前桌面端”（Android 同时保持多连接，会互相干扰）；
- 不要复用已有的 `X-Client-Id` / `?clientId` 作为 relay route（它们表示安装/页面实例，不是桌面端）；
- 不要把 route 塞进 baseUrl 的 path（当前 relay 不是路径路由，桌面端后端也不支持子路径）。
