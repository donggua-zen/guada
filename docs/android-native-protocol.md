---
status: current
verified: 2026-12-25
covers: guada/android（原生模式）
---

# Android 原生客户端协议

> **维护要求（务必遵守）**：本文是 Android 原生客户端与桌面端后端之间的接口契约。**任何修改 REST 路径/参数/响应字段、Cookie 或鉴权语义、自定义请求头、WebSocket 地址/子协议/帧类型/事件名/序号语义、附件上传与 raw-file 规则、语音接口、官网更新接口的改动，都必须同步更新本文档，并检查 Android 仓库（与 `ai_chat` 同级的 `guada/android`）的对应实现。** 只改代码不改文档视为不完整变更。
>
> 本文只覆盖**原生模式**。H5 兼容模式是 WebView 直接加载桌面端前端，页面与接口随桌面端版本走，不在本文协议范围内。

## 1. 连接与寻址

Android 把每个桌面端当作一个 **origin**：`scheme://host[:port]`，不自行建立 SSH 隧道，也不使用路径前缀（H5 除外）。

| 场景 | baseUrl 示例 | 说明 |
|---|---|---|
| 局域网 | `http://192.168.1.10:3000` | 允许明文 http；端口以桌面端设置页展示为准 |
| relay | `https://relay.example.com` | 多客户端时每个桌面端额外带 `relayRoute` |
| 旧 SSH 隧道 | `http://127.0.0.1:<本地端口>` | 兼容旧配置 |

- 二维码/手动输入的地址允许带路径与 query，但 Android 只保留 `origin` 作为 baseUrl；relay 的 `__relay_client` 会单独解析为 `relayRoute`（校验 `^[a-z0-9][a-z0-9-]{0,39}$`），不得塞进 baseUrl path。
- 同一 origin + 不同 `relayRoute` 是不同桌面端，会并发保持各自的 REST/WS 连接。
- relay 路由优先级：请求头 `X-Guada-Relay-Client` → query `__relay_client` → 浏览器选择 Cookie → relay 默认客户端。REST/健康检查优先用头；WebSocket 用 query（RN WebSocket 不能可靠带自定义头）。
- relay 的 Cookie 隔离细节见 [Android relay 适配指导](mobile-access-android-adaptation.md)。

## 2. 公共 HTTP 约定

- 所有业务接口前缀 `/api/v1`，JSON 请求/响应（附件上传与音频除外）。
- **鉴权只认 Cookie `guada_session`**（HttpOnly）。Android 绝不发送 `Authorization`；系统 CookieJar 自动携带。
- 每个 REST 请求带 `X-Client-Id: <安装级稳定 UUID>`（AsyncStorage 持久化）。后端用它标识事件来源，客户端用它识别自己的回声。
- 不发送 `Origin` / `Sec-Fetch-Site`（非浏览器请求，后端 CSRF 中间件放行）。
- JSON body 显式 `Content-Type: application/json`；multipart 不手写 `Content-Type`（boundary 由运行时生成）。
- 默认超时 30s；附件上传 180s；语音转写 60s；语音合成 90s；健康探测 8s。
- 错误响应形如 `{ message?: string, code?: string }`；客户端抛 `ApiError(status, message, code)`。
- `401`：清登录态、标记 `auth-needed`，引导重新登录（登录/自动登录接口除外）。
- relay 失败码：`relay_route_required`、`relay_client_offline`（按离线处理，不要当成 401）。

## 3. 鉴权与会话

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/health` | 匿名健康探测，`{status:"ok"}` 即 GuaDa 服务 |
| GET | `/api/v1/auth/status` | `{passwordSet, authRequired, provider}` |
| POST | `/api/v1/auth/login` | `{username, password, rememberMe:true}` → `{user}`，落 `guada_session` |
| POST | `/api/v1/auth/auto-login` | 无密码实例自动登录并落 Cookie → `{user}` |
| POST | `/api/v1/auth/logout` | 清会话 |
| GET | `/api/v1/user/profile` | 当前用户；401 表示未登录 |

`AuthUserView`：`username/nickname/avatarUrl/wallpaperUrl/passwordSet/provider/hostname?/platform?`。`hostname` 用于自动命名服务器（不覆盖用户自定义名）。

Android 刷新流程：`auth/status` → `user/profile`（401 忽略）→ 若 `authRequired=true` 进登录页；否则 `auto-login`（失败不致命）→ 标记 online → 建事件 WS。登录固定 `rememberMe: true`（7 天持久 Cookie）。

WS 鉴权失败：服务端 close code **4401**，客户端标记 `auth-needed` 并停止重连，等用户重新登录。

## 4. REST 接口清单（原生客户端实际使用）

### 4.1 会话 / 分组 / 侧栏

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sessions/sidebar?groupBy=workspace&limit=30` | 目录分组侧栏：`{groupBy, groups, generalGroup, groupSessions}` |
| GET | `/sessions/sidebar?limit=30` | 手工分组侧栏：`{groups, groupSessions}`（未分组桶 `groupId=null`） |
| GET | `/sessions/pinned` | `{items: Session[]}` |
| GET | `/sessions?projectGroupId=&skip=&limit=&includeArchived=false` | 目录分组分页 `{items,total,skip,limit}` |
| GET | `/sessions?groupId=null\|<id>&skip=&limit=&includeArchived=false` | 手工分组分页；未分组必须发字符串 `"null"` |
| GET | `/sessions/search?keyword=&cursor=&limit=25` | `{items,hasMore,nextCursor,progress?}` |
| POST | `/sessions` | `{agentId,title?,modelId?,workspacePath?,groupId?,settings?}` |
| GET | `/sessions/:id` | 单会话（含 `subSessions`、`isStreaming`） |
| PUT | `/sessions/:id` | `{title?,agentId?,modelId?,groupId?,pinned?,settings?}`（settings 整体替换） |
| DELETE | `/sessions/:id` | 删除会话 |
| POST | `/sessions/:id/branch` | 从回合/消息分支会话 |
| DELETE | `/sessions/:id/turns/:turnId` | 删除单个回合 |
| GET | `/sessions/:id/context-budget?maxTokensLimit=` | 上下文预算 |
| GET | `/session-groups/:id/stats` | 分组统计 |
| POST | `/session-groups` | `{name,icon?}` |
| PUT | `/session-groups/:id` | `{name?,icon?}` |
| DELETE | `/session-groups/:id` | 删除分组 |
| POST | `/session-groups/reorder` | `{groupIds: string[]}`（完整集合） |
| POST | `/session-groups/:id/archive` | 归档分组及会话 |
| GET | `/project-groups` | 目录分组列表 |
| POST | `/project-groups/reorder` | `{groupIds: string[]}`（完整集合） |

`Session` 关键字段：`id,title,modelId,agentId,groupId,sessionType,parentId,rootId,workspacePath,archived,pinned,createdAt,updatedAt,lastActiveAt,isStreaming,subSessions?`。`POST /sessions/:id/branch` 请求体为 `{turnId,title?}`；创建会话时 `agentId` 必填。

### 4.2 工作区

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/settings/workspace-base-dir` | `{workspaceBaseDir}` |
| GET | `/sessions/:id/workspace/tree` | 工作区树 |
| GET | `/sessions/:id/workspace/children?path=` | 目录子项（POSIX 相对路径） |
| GET | `/sessions/:id/workspace/file?path=&sniff=1` | 文件内容/预览元信息；`sniff=1` 允许嗅探类型 |
| GET | `/sessions/:id/workspace/raw-file?path=` | 原文件（图片/媒体预览，需 Cookie） |
| GET | `/sessions/:id/attachments/raw-file?path=` | 会话附件原文件（需 Cookie） |

### 4.3 模型 / 智能体 / 能力

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/models` | 展示用供应商 + 文本模型；**响应中不得使用 apiKey** |
| GET | `/models/all` | 管理页完整目录（含 apiKey/停用项；仅本机展示，不落日志） |
| GET | `/providers/templates` | 供应商模板 |
| GET | `/providers/protocols` | 协议列表 |
| GET | `/models/presets` | 模型预设 |
| GET | `/models/thinking-patch-templates` | 思考补丁模板 |
| GET | `/models/thinking-format-suggestion?apiUrl=` | 思考格式建议 |
| POST | `/providers` | 新建供应商 |
| PUT | `/providers/:id` | 更新供应商 |
| DELETE | `/providers/:id` | 删除供应商 |
| PUT | `/providers/:id/enabled` | `{enabled}` |
| POST | `/providers/test-connection` | 测试连接 |
| GET | `/providers/:id/remote_models` | 远端模型 `{items}` |
| GET | `/providers/load-errors` | 加载错误 `{items}` |
| POST | `/models` | 新建模型 |
| PUT | `/models/:id` | 更新模型 |
| DELETE | `/models/:id` | 删除模型 |
| PUT | `/models/:id/favorite` | 收藏切换 |
| PUT | `/models/:id/toggle-active` | 启用/停用 |
| GET | `/settings/models` | 默认模型设置 |
| PUT | `/settings/models` | 保存默认模型设置 |
| GET | `/agents?limit=100` | 智能体列表 `{items,total}` |
| GET | `/capabilities` | 服务端能力 |
| GET | `/plugins/tool-displays?lang=` | 插件工具展示文案/图标（公开） |

模型选择约束：`GET /models` 只取 `modelType ?? 'text' === 'text'` 且 `isActive !== false` 的模型；`thinkingEfforts`、`config.inputCapabilities` 等字段用于思考档位/视觉标记。

### 4.4 任务状态

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sessions/:id/goal` | 会话目标 |
| POST | `/sessions/:id/goal/pause` | `{expectedRevision, reason?}` |
| POST | `/sessions/:id/goal/resume` | `{expectedRevision}` |
| GET | `/sessions/:id/todo` | 待办快照 |
| GET | `/sessions/:id/work` | 后台任务快照 |
| POST | `/sessions/:id/work/:target/stop` | 停止后台任务 |
| GET | `/sessions/:id/work/:target/output?offset=&maxBytes=` | 任务输出增量 |

## 5. 对话流与历史

### 5.1 发起/停止回合

```
POST /api/v1/chat/stream
{
  "sessionId": "...",
  "userMessage": { "content": "...", "files": [FileRef], "replaceTurnId"?: "..." },
  "settingsOverride": { "modelId"?, "thinkingEffort"?, "maxTokensLimit"?, "sandboxMode"?, "planEnabled"? },
  "delivery": "queue" | "inject" | "interrupt"
}
```

响应是以下之一：

```json
{"ok":true,"started":true}
{"ok":true,"queued":true,"itemId":"...","delivery":"queue","revision":1,"epoch":"..."}
{"ok":true,"localCommand":{"name":"...","started":true}}
```

- `POST /chat/stream/:sessionId/stop` → `{success,message?}`
- `GET /chat/stream/:sessionId/status` → `{isRunning,subscriberCount?,bufferedEventCount?}`

真实内容不通过 HTTP 流返回，而是通过事件 WebSocket 的流式事件推送；HTTP 响应只表示“已启动/已入队/本地命令”。

### 5.2 历史

- **首屏/刷新**：WS `open` → `snapshot`（见 §6），一次拿到历史事件 + 在飞尾部。
- **上翻旧页**：`GET /sessions/:id/events?beforeSeq=<seq>&turns=30` → `{events: DomainEvent[], endSeq, nextBeforeSeq, hasMore}`。
- `DomainEvent`：`{type, seq, time, data}`；`seq` 单调，`nextBeforeSeq` 为 `null` 表示没有更早数据。
- 客户端渲染时把事件折叠成回合/消息/块；不能把 HTTP 历史与 WS 尾部按到达顺序直接混排，必须用 seq/去重规则。

### 5.3 消息队列

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sessions/:id/queue` | `UserQueueSnapshot` |
| DELETE | `/sessions/:id/queue/:itemId` | 移除排队项 |
| POST | `/sessions/:id/queue/:itemId/send-now` | 立即发送 |
| POST | `/sessions/:id/queue/:itemId/delivery` | `{mode: queue\|inject\|interrupt}` |
| POST | `/sessions/:id/queue/reorder` | `{itemId, direction: -1\|1}` |
| POST | `/sessions/:id/queue/pause` | 暂停 |
| POST | `/sessions/:id/queue/resume` | 恢复 |

`UserQueueSnapshot`：`{sessionId, epoch, revision, paused, promotionId, isProcessing, items}`；队列变化同时通过 `queue_updated`/`queues_snapshot` 事件广播。

### 5.4 审批 / 提问

- WS `ask_requested` payload → `PendingAsk`：`{sessionId, requestId, kind:'approval'|'ask', title?, toolCallId?, toolName?, questions[]}`。
- `GET /chat/pending-asks?sessionId=` → `{pending: PendingAsk[]}`（重连/打开会话时补齐）。
- `POST /chat/respond`：

```json
{"sessionId":"...","requestId":"...","answers":[{"id":"q1","selected":["..."],"custom":"...","remember":true}]}
```

- `ask_resolved` 只按 `requestId` 移除待答；不要用其它字段猜测。

## 6. 事件 WebSocket

### 6.1 连接

```
wss://<host>/api/v1/events/ws?clientId=<安装 UUID>[&__relay_client=<route>]
Sec-WebSocket-Protocol: guada.events.v1
```

- relay 下 `__relay_client` 必带（除非只有一个客户端）。
- 连接建立后必须收到 `kind:"ready"` 才算可用；TCP open 不算 ready。
- 连接超时 15s；服务端约 30s ping，两次无 pong 断开。
- 客户端每 60s 发 `{kind:"state/ping"}`；150s 无任何有效消息自判死并重连。
- 重连退避：2s → 5s → 10s → 20s → 30s。
- close `4401` = 登录失效，停止重连并进登录页。
- 非 JSON / 缺少 `kind` 的帧视为非法帧，不计入存活，也不崩连接。

### 6.2 客户端 → 服务端帧

```json
{"kind":"open","requestId":"open_xxx","sessionId":"...","turns":30}
{"kind":"state/ping"}
{"kind":"workspace/watch","sessionId":"...","scopes":["file"],"enabled":true}
```

- `open` 拉取历史快照并隐式订阅该会话；`requestId` 由客户端生成，snapshot/ack 必须回带同一个 id。
- 重连后客户端会重放 `workspace/watch`。

### 6.3 服务端 → 客户端帧

统一为 `{kind: ...}`：

| kind | 形状 | 说明 |
|---|---|---|
| `ready` | `{connectionId, protocol, state:{scope:'sidebar',bootId,revision,updatedAt}}` | 握手完成；`state` 为侧栏修订号 |
| `state` | `{scope:'sidebar',bootId,revision,updatedAt}` | 侧栏修订号变化；客户端防抖后重拉 sidebar/pinned |
| `event` | `{data: IncomingEventData}` | 业务事件（见 §7） |
| `workspace` | `{data: unknown}` | 工作区变化信号（预留） |
| `snapshot` | `{requestId, payload: SnapshotPayload}` | 应答 `open` |
| `ack` | `{requestId, ok, reason?}` | `open` 失败原因；成功 ack 不含历史，仍等 snapshot |
| `pong` | `{ts?}` | 心跳应答 |

`SnapshotPayload`：

```json
{
  "requestId": "open_xxx",
  "sessionId": "...",
  "events": [{"type":"...","seq":1,"time":0,"data":{}}],
  "endSeq": 123,
  "nextBeforeSeq": 100,
  "hasMore": true,
  "tail": [{"method":"stream/text_delta","payload":{}}],
  "bootId": "...",
  "resyncRequired": false
}
```

- `tail` 是请求时刻仍在飞的原始事件；`endSeq` 是历史页末序号。客户端只接收 `logSeq >= endSeq` 的尾部帧（无 `logSeq` 时用 `baseSeq`），并按位置去重；tail 只折叠 `stream` 事件，`ask_requested/ask_resolved` 由单独的 pending-asks 刷新兜底，会话级事件依赖实时 WS / HTTP 对账。
- `payload.error` / `ack.ok=false` / 超时都会导致本次首屏失败；客户端会降级重试（1 回合 / 换新 socket）。
- `resyncRequired=true` 表示快照与实时流不连续，客户端应立即重新 `open`。

### 6.4 事件形状与归一化

服务端可能发三种形状，客户端统一归一到 `{kind:'stream'|'session', name, payload, source?}`：

1. **Unified**：`{method:"stream/text_delta", payload:{...}, sessionId, source, timestamp, id}`
2. **Compact**：`{method:"stream/text_delta", payload:{...}}`
3. **裸事件**：`{type:"text_delta", sessionId, ...业务字段}`

规则：

- `method` 前缀 `stream/` → 流事件；`session/` → 会话事件；去掉前缀得到 `name`。
- 裸事件的业务字段在根上；统一事件的业务字段在 `payload` 内，根上只保留控制字段（`method/type/payload/timestamp/id/source/sessionId`），缺失字段回填。
- 流事件的传输位置字段：`streamBootId`、`baseSeq`、`chunkSeq`、`logSeq`。排序/去重键为 `(streamBootId, baseSeq, chunkSeq)`；`streamBootId` 变化表示后端重启，重置游标；缺位置字段的帧直接接受。
- 事件名一旦发布即为协议的一部分，不得改名/改前缀；新增事件必须同步本文档与 Android 的 `STREAM_EVENT_NAMES` / `SESSION_EVENT_NAMES`。

## 7. 事件类型

### 7.1 流事件（`stream/*` 或裸 `type`）

| 事件 | 关键字段 | 用途 |
|---|---|---|
| `turn_start` | `turnId, modelName?` | 回合开始 |
| `turn_end` | `turnId, finishReason?, error?, totalDurationMs?` | 回合结束 |
| `turn_delete` | `turnId` | 回合删除 |
| `user_message` | `turnId, userMessage{id,content,source,metadata}` | 用户消息落库/同步 |
| `retry` | `turnId, retryReason, retryAttempt, retryMaxAttempts, message?, retrySource?` | 重试状态 |
| `block_start` | `turnId,messageId,index,blockType(text\|reasoning\|tool-call\|tool)` | 块开始 |
| `text_delta` | `turnId,messageId,index,text` | 正文增量 |
| `reasoning_delta` | `turnId,messageId,index,text` | 思考增量 |
| `tool_call_delta` | `turnId,messageId,index,toolCallId?,toolName?,arguments?` | 工具调用参数增量 |
| `block_end` | `turnId,messageId,index,block{...}` | 块完成（最终内容） |
| `block_state` | `turnId,messageId,index,blockType,completed?,toolCallId?,...` | 块状态补全/恢复 |
| `tool_calls_response` | `turnId, toolCallsResponse[]` | 工具结果批量补全 |
| `tool_call_result` | `turnId,toolCallId,name,content?,outcome?,images?,meta?` | 单个工具结果 |
| `usage` | `turnId,messageId,usage{promptTokens,completionTokens,totalTokens,...}` | token 用量 |
| `finish` | `turnId,messageId,finishReason` | 流结束；`stream_recovery_discarded` 表示丢弃 |
| `context_stats` | `turnId,messageId,stats` | 上下文统计 |
| `ask_requested` | `sessionId,requestId,kind,questions[]` | 审批/提问 |
| `ask_resolved` | `sessionId,requestId` | 审批/提问结束 |
| `plan_mode_changed` | `sessionId, planMode` | 计划模式 |
| `compression_start/end/error` | `sessionId,...` | 上下文压缩 |
| `compaction_summary` | `sessionId, summary` | 压缩摘要 |
| `context_window_changed` | `sessionId, ...` | 上下文窗口变化 |
| `workflow_event` | `sessionId, workflow{...}` | 工作流状态 |
| `subagent_link` | `toolCallId, subSessionId, name` | 子代理关联 |
| `tool_image_prune` | `sessionId,...` | 工具图片裁剪 |

### 7.2 会话事件（`session/*` 或裸 `type`）

| 事件 | 关键字段 | 用途 |
|---|---|---|
| `stream_status_changed` | `sessionId, status: running\|stopped\|error\|...` | 会话流状态；驱动侧栏状态与本地通知 |
| `sub_agent_create` / `sub_agent_ended` | `sessionId, ...` | 子代理生命周期 |
| `session_created` | `sessionId, session?` | 新建会话 |
| `session_updated` | `sessionId, session?` | 会话更新（标题/置顶/分组等） |
| `session_deleted` / `session_cleared` / `session_renamed` | `sessionId,...` | 删除/清空/重命名 |
| `user_message_created` | `sessionId, ...` | 用户消息投影 |
| `queue_updated` | `sessionId, items[]` | 队列变化 |
| `queues_snapshot` | `counts: {sessionId: number}` | 全量队列计数 |
| `todo_updated` | `sessionId, todo` | 待办变化 |
| `goal_updated` | `sessionId, goal` | 目标变化 |
| `work_snapshot` | `sessionId, work` | 后台任务快照 |
| `connected` | — | 连接就绪（兼容事件） |

侧栏修订号（`ready`/`state` 的 `{bootId, revision}`）变化或 `session_*` 事件到达时，Android 会防抖重拉 `/sessions/sidebar` 与 `/sessions/pinned`；断线重连后即使 revision 未变也强制对账一次。

## 8. 附件、工作区与语音

### 8.1 附件上传

```
POST /api/v1/sessions/:sessionId/files
Content-Type: multipart/form-data
字段: file
```

响应 `FileRef`：`{mediaType, bytes, name?, url?, previewUrl?, fileExtension?, width?, height?, refType: 'store'|'workspace'|'session'|'local'}`。

- 上传超时 180s；文件部件必须由 expo-file-system 的 `File.bytes()` 构造（Expo 58 的 fetch 不接受 RN 旧式 `{uri,name,type}`）。
- 展示 URL 规则：
  - `refType='session'`：`/api/v1/sessions/:id/attachments/raw-file?path=<相对 sessions/<id>/ 的路径>`
  - `refType='workspace'`：`/api/v1/sessions/:id/workspace/raw-file?path=<工作区相对路径>`
  - 其它（`store`）：`<baseUrl>/<url>`
  - 绝对 http(s) 外链原样使用
- 图片/附件请求由 RN fetch 自动带 Cookie；relay 下无 header 的 URL 追加 `__relay_client=<route>`。
- 原图优先 `file.url`，缩略图优先 `file.previewUrl`。

### 8.2 语音

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/speech/catalog` | `{asr:{ready,engines[]}, tts?, settings?, limits?}` |
| POST | `/speech/transcribe` | multipart：`file`（16k 单声道 WAV）、`engineId?`、`language?` → `{text,engineId?,model?,durationMs?,elapsedMs?}` |
| POST | `/speech/synthesize` | JSON `{text,engineId?,voice?,speed?}` → 二进制音频（`audio/mpeg`/`audio/wav`…） |

- ASR 未就绪（`asr.ready=false`）时 Android 隐藏麦克风/提示去桌面端启用；目录 TTL 10 分钟，可 force 重查。
- TTS `engineId='browser'` 由客户端本地处理，不发给后端。

## 9. 官网更新接口（外部契约）

Android 应用内更新复用桌面端官网接口，`platform=android` 走独立版本线：

```
GET https://ai.dingd.cn/api/check_update?version=<versionName>&platform=android&versionCode=<versionCode>&_t=<ts>
```

响应（官网 `config.json` 的 `android` 记录）：

```json
{
  "hasUpdate": true,
  "version": "0.1.1",
  "versionCode": 3,
  "clientVersion": "0.1.0",
  "platform": "android",
  "description": "...",
  "publishDate": "2026-12-24",
  "mandatory": false,
  "downloadUrl": "https://ai.dingd.cn/download",
  "releaseNotes": "https://ai.dingd.cn/changelog",
  "downloads": {
    "android": {
      "url": "https://gitcode.com/.../GuaDa-0.1.1.apk",
      "fileName": "GuaDa-0.1.1.apk",
      "sha512": "...",
      "size": 126675958
    }
  }
}
```

规则：

- 只认 `downloads.android`；缺失时一律视为无更新，不能回退成桌面版版本号。
- `hasUpdate` 优先按 `versionCode` 比较（必须单调递增）；缺 `versionCode` 时回退 semver。
- 下载/详情地址只允许 `https://ai.dingd.cn`、`https://gitcode.com`、`*.gitcode.com`（开发构建额外允许本地 http）。
- 检查频率：启动、每 1 小时定时、回前台补查；设置页可手动检查。
- 官网接口或配置格式变更时，必须同步更新本文档和独立 Android 工程的更新说明（`guada/android/docs/app-update.md`）。

## 10. 客户端本地契约（非后端接口，但会随协议变化）

- 本地通知 `data`：`{sessionId, serverId, mode: 'native' | 'h5'}`；点击后按 `mode` 跳原生会话或 H5 会话（`h5` 仅用于通知跳转，不代表 H5 兼容模式的接口契约）。
- 通知触发：`stream_status_changed` 终态（完成/失败）与 `ask_requested`（应用在后台且 H5 页面未激活）。
- 服务器资料：`relayRoute`、`nameCustom`、`lastServerId` 存在于本地；`AuthUserView.hostname` 只用于自动命名，不覆盖用户自定义名称。

## 11. 变更规则（协议维护清单）

修改以下任一项时，**必须同步更新本文档，并在 Android 端验证**：

1. REST：路径、方法、query/body 字段、响应字段、错误码/状态码。
2. 鉴权：Cookie 名/属性、登录/自动登录/退出语义、`rememberMe` 生命周期。
3. 请求头：`X-Client-Id`、`X-Guada-Relay-Client`；禁止恢复 `Authorization` 或要求浏览器专属头。
4. WebSocket：地址、子协议 `guada.events.v1`、帧 `kind`、`open/snapshot/ack` 语义、心跳/超时/重连、close code（尤其 4401）。
5. 事件：事件名/前缀、payload 关键字段、Unified/Compact/裸事件形状、`streamBootId/baseSeq/chunkSeq/logSeq` 语义。
6. 附件/工作区：multipart 字段、`FileRef.refType/url` 规则、raw-file 路径、relay query 追加规则。
7. 语音：catalog 结构、转写/合成请求与响应、`asr.ready`/`tts.ready` 语义。
8. 官网更新：`check_update` 参数/响应、`android` 记录字段、`versionCode` 比较规则、下载地址白名单。
9. 本地通知：`data` 字段与点击路由语义。
10. 任何让 Android 需要同步改代码的变更，都应在本文件记录“变更点 + 影响版本”，并检查 H5 兼容模式是否也受影响（H5 随桌面端版本走，但原生模式必须单独确认）。

> 本文档对应 Android 仓库（与 `ai_chat` 同级的 `guada/android`）。Android 侧的接口封装在 `src/lib/api/*`，WS 在 `src/lib/ws/*` 与 `src/lib/chat/protocol.ts`。
