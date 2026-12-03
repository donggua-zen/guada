---
status: current
verified: 2026-12-03
verified-at: 5938d26c
covers: backend-ts/src/modules/bot-gateway/
---

# Bot 网关

把 AI 对话能力扩展到即时通讯平台。所有平台共用一套适配接口与一条编排链路，新增平台只需实现适配器。

## 架构

```
bot-gateway.module.ts
├── interfaces/bot-platform.interface.ts   → IBotPlatform 统一接口
├── adapters/
│   ├── base-bot.adapter.ts                → 基类（Subject 管理、状态跟踪、配置持有）
│   ├── qq-bot.adapter.ts + qq/            → QQ 开放平台（自研 SDK）
│   ├── wecom-aibot.adapter.ts             → 企微 AI Bot（SDK 内部管重连）
│   ├── lark-bot.adapter.ts                → 飞书（SDK 内部管重连）
│   ├── discord-bot.adapter.ts             → Discord
│   ├── wechat-personal-bot.adapter.ts     → 微信个人号（iLink HTTP API + wechat-personal-sdk/，扫码登录）
│   └── mock-bot.adapter.ts                → 测试
├── services/
│   ├── bot-orchestrator.service.ts        → 消息聚合、会话准备、回合调度、回复投递
│   ├── bot-instance-manager.service.ts    → 实例生命周期 + 重连监督
│   ├── bot-adapter.factory.ts             → 适配器工厂
│   ├── session-mapper.service.ts          → 外部会话 → 内部 Session 映射
│   ├── platform-utils.service.ts          → 平台工具函数
│   └── bot-admin.service.ts               → 管理后台服务
├── bot-file.store.ts                      → `<BOT_DATA_DIR>/<botId>.yaml` 实例持久化
├── constants/
│   ├── platform-metadata.ts               → 平台元数据 + 配置字段 schema（前端据此渲染表单）
│   └── safe-mode-policy.ts                → 非管理员安全模式的工具白名单
├── controllers/bot-admin.controller.ts    → 管理 API
├── plugins/
│   ├── session-management.plugin.ts       → 会话管理工具
│   └── bot-file-sender.plugin.ts          → 文件发送工具
└── utils/                                 → external-id 组装、用户昵称判定、流式回复合并
```

## IBotPlatform

策略模式。必需方法 + 一组按平台能力可选实现的方法（扫码登录、附件下载、流式回复）：

```typescript
interface IBotPlatform {
  getPlatform(): string;
  getCapabilities(): PlatformCapabilities;   // 含 handlesReconnectInternally
  connect(config: BotConfig): Promise<void>;
  sendMessage(response: BotResponse): Promise<void>;
  onMessage(): Observable<BotMessage>;
  onConnect(): Observable<void>;             // 业务层真正连通后才触发
  onDisconnect(): Observable<BotDisconnectEvent>;
  getStatus(): BotStatus;
  reconnect(): Promise<void>;
  shutdown(): Promise<void>;

  // 可选能力
  sendStreamReply?(response, options?): Promise<boolean>;
  getQrCodeUrl?(): string | null;
  getVerificationState?(): 'none' | 'pair_code';
  submitVerificationCode?(code: string): void;
  logout?(): Promise<void>;
  downloadAttachment?(message, saveDir: string): Promise<string[]>;
}
```

`BaseBotAdapter` 提供 Subject 管理、状态跟踪与配置持有，子类只写平台特有的连接与收发。

## 支持平台

平台清单与配置表单字段由 `constants/platform-metadata.ts` 驱动——**那是单一真相**，前端不硬编码：

| 平台 | key | 说明 |
|---|---|---|
| QQ 机器人 | `qq` | App ID / App Secret + 沙箱开关 |
| 企业微信 AI Bot | `wecom` | SDK 内部维护重连 |
| 飞书 | `lark` | SDK 内部维护重连 |
| Discord | `discord` | — |
| 微信个人号 | `wechat-personal` | 基于 iLink Bot HTTP API，扫码登录（含配对码流程） |

旧的 `wecom-app-bot` / `wechat-bot` 两个适配器已随实现删除，不再存在。

## 消息分发流程

```
IM 平台消息
    ↓ WebSocket / HTTP / 轮询
Adapter.onMessage() → Observable<BotMessage>
    ↓ BotInstanceManager 转发
BotOrchestrator.enqueueMessage()
    ├─ 按会话缓冲，3 秒合并窗口内的多条消息合并为一条
    │  （窗口内最多缓冲 10 条，超出按批处理）
    ├─ 同一会话串行：processingSessions 集合保证不并发跑回合
    ├─ SessionMapper 解析/创建内部会话
    └─ ChatRunnerService（会话队列）→ Agent Engine
            ↓ 回合产生流式事件
        StreamReplyCoalescer 合并增量 → update / final 两段回复
            ↓
        BotResponse → Adapter.sendMessage() / sendStreamReply()
```

- 每个机器人最多 50 条待发送回复，超出丢弃。
- 会话准备失败时向用户回一句可读原因，而不是静默吞掉。
- 回复兜底文案为固定一句「抱歉，我暂时无法回复。」

## 会话映射

外部标识 `externalId = "{platform}:{type}:{nativeId}"`（`type` 为 `private` / `group`，由 `utils/external-id.ts` 组装）。

映射**不是单独的表**：`SessionMapperService` 通过 `SessionStoreFacade.findByBotAndExternalId` 在会话元信息（`sessions/_meta.db`）里按 `botId + externalId` 查找，找不到就创建。因此映射随会话生命周期存在，删会话即断映射。

会话模型解析顺序：用户显式选择 → Bot 默认 → 智能体默认（`BotModelSource`）。

## 实例持久化

权威来源是 `<BOT_DATA_DIR>/<botId>.yaml`（与 `providers/*.yaml` 同一范式）：对齐 providers 的写法，文件名即 id，原子写 + 内存缓存。

- `status` / `lastStartedAt` / `lastError` 会落盘；
- 运行中的真实状态（CONNECTING / CONNECTED / 重连计数）只在内存；
- 外部手改文件需重启生效，UI 走 API 修改即时更新缓存；
- 单文件解析失败只记日志，不崩服务、不挤占缓存。

## 重连

重连由 `BotInstanceManager` 统一监督，**只对 `handlesReconnectInternally: false` 的适配器生效**（QQ / Discord / 微信个人号 / Mock）；飞书与企微 SDK 自带重连循环，不重复接管。

| 参数 | 默认 | 说明 |
|---|---|---|
| `reconnectEnabled` | 按实例配置 | 关闭后断线即停 |
| `maxRetries` | 5 | 超过后实例置为禁用并写入 `lastError` |
| `retryInterval` | 5000ms | **固定间隔**，不是指数退避 |

首次重连**立即执行**（delay 0），之后每次间隔 `retryInterval`。单次重连有 `RECONNECT_TIMEOUT_MS` 超时保护；超时的 Promise 仍会继续监控，若稍后成功则立即关闭，避免残留连接。

## 安全模式（非管理员）

Bot 用户默认是非管理员，回合工具被 `buildSafeModeToolPolicy()` 收窄为白名单：

- 网络搜索：`web_search`、`web_parser`
- 知识库只读：`kb_search`、`kb_list_files`、`kb_get_chunks`
- 无副作用：`get_current_time`、`tool_use`、`skill_learn`
- MCP：按 `mcp__` 前缀放行（实际可见 server 仍由智能体绑定与全局配置决定）

按**工具名**而非工具包放行，避免整包放行时带出写工具（例如知识库包里的 `kb_add_document`）。

## 附件

消息中的图片/文件由适配器 `downloadAttachment()` 下载到会话临时目录，随回合作为 `FileRef` 进入上下文；发送侧由 `bot-file-sender.plugin.ts` 提供文件发送工具。

> 收尾提示：各平台的协议细节与字段坑优先看适配器同目录的 `*.spec.ts` 与各 SDK 封装（`qq/`、`wechat-personal-sdk/`），那里是随代码演进的事实源。
