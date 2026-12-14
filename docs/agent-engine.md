---
status: current
verified: 2026-12-03
verified-at: 04e14b33
covers: backend-ts/src/modules/chat/, backend-ts/src/modules/plugins/, backend-ts/src/common/types/
---

# Agent 引擎

Agent 引擎是 GuaDa 的核心：实现 ReAct（Reasoning + Acting）多轮自治循环，统一服务所有入口——Web / 桌面端对话、IM 机器人、定时任务、子 Agent、Workflow，全部收敛到同一个循环，不做分支实现。

> 本文只写「为什么这样分层」和「去哪看」。事件词表、DTO、钩子清单的**单一真相在代码**：
> `common/types/stream-chunk.types.ts`、`chat/types/event-chunk.types.ts`、
> `chat/types/hooks.contract.ts`。这些文件顶部注释即规范，改动时应以它们为准。

## 1. 分层与职责

```
入口：HTTP RPC / IM(bot-gateway) / 定时任务 / 子 Agent / Workflow
        │
ChatRunnerService          会话级串行队列、投递去重、回合调度、keep-awake 忙闲
        │
AgentEngine.run()          RequestContext 注入（abortSignal / sessionId / requestId）
        │
executeAgentLoop()         ReAct 循环（本文第 3 节）
        ├── ISessionContext     会话上下文端口（唯一实现：JsonlSessionContext）
        ├── PromptAssembler     系统提示词分段装配
        ├── ToolExecutor        工具批量执行（并发上限 10）
        └── BlockAssembler      StreamChunk → ContentBlock 组装
        │
publishStream()  ──→  SessionStreamManager  ──→  SessionEventsService  ──→  全局 SSE
```

| 组件 | 文件 | 关键职责 |
|---|---|---|
| 对话运行器 | `chat-runner.service.ts` | 每会话一条队列；非活动会话消息排队；`hasActiveWork()` 供 keep-awake |
| Agent 引擎 | `agent-engine.service.ts` | 回合生命周期、循环、流恢复、工具配对收口 |
| 会话上下文 | `session-context.ts` / `jsonl-session-context.ts` | 消息读写、回合开闭、事件落库、压缩后重读 |
| 提示词装配 | `plugins/prompt-assembler.service.ts` | 内置段 + 插件段 + 工具包段，按 order 串行 transform |
| 工具执行 | `tools/tool-executor.service.ts` | `toFlatToolDefs` 拍平内置/MCP/Skills 工具 |
| 流状态 | `chat/session-stream.manager.ts` | 活跃流登记、事件发布与补发 |

**没有「会话锁」。** 并发收敛靠 ChatRunnerService 的队列（`queues: Map<string, SessionQueueState>`），不是布尔锁；同一会话同一时刻只有一个回合在跑，由队列保证。

## 2. 一次回合的生命周期

```
run()
 ├─ overwrite 模式下若带 replaceTurnId：deleteTurn + 发布 turn_delete（先删后加载）
 └─ RequestContext.run({ abortSignal, sessionId, requestId })
      └─ executeAgentLoop()
           ├─ beginTurn()            → turn/start 落库 + 发布 turn_start
           ├─ addUserMessage()       → 落库 + 发布 user_message（与入库同位置）
           ├─ [ReAct 循环，见第 3 节]
           ├─ runTurnStoppingHook()  → 续跑决策（最多 3 次）
           └─ finalizeTurn()         → turn_end 发布（含 finishReason / usage / contextStats）
```

- **`turn_start` / `turn_end` 在同一个方法内成对闭合**，因此落盘异常也不会留下没有 `turn_end` 的孤儿回合。
- **`regenerationMode` 只剩 `overwrite`**。`resume` 分支在 v1.8 删除——审批等交互改为回合内原地阻塞，不再跨回合续传。
- 「重答」= `turn_delete` + 重新跑一轮，不存在「多版本回复」。`multi_version` 已无实现。

## 3. 循环体每一步

```
do {
  1. 发射 HOOKS.PRE_STEP（serial 副作用管线：压缩/微压缩在此原地改写会话存储）
     → 钩子返回后重新 getMessages()，请求消息从存储派生
  2. 组 LLM 请求（会话设置 + 智能体设置 → session-llm-request.builder）
  3. 流式推理 → StreamChunk 序列（第 4 节）
  4. BlockAssembler 组装块 → assistant 消息落库 → 发布 block_end / usage / finish
  5. 有 tool-call：
       executeToolsAndBuildParts()（并发 10）
       → appendMessages(toolParts)
       → 发布 tool_calls_response
       → 补发 context_stats（工具耗时期间圆环不停留在旧值）
  6. closeToolPairing()：已落库的每个 tool-call 必须有结果，缺失的补桩
  7. needToContinue = 本迭代执行过工具 && 没有 followUpUserInput
} while (needToContinue)
```

几个不变量：

- **工具配对完整性**是硬约束：中止、流异常、无可用工具、批内中断都会走 `closeToolPairing()` 补桩，否则历史会在之后每次请求都被上游拒绝。
- **`STEP_HANDOFF` 是 inject 投递的唯一合法时机**（工具批次跑完、该发下一次请求的边界），与 `PRE_STEP` 分开是为了不让交接决策抢掉压缩订阅者的放行语义。
- **`followUpUserInput`**：工具把用户的话转交回来（如计划审批被拒并留言）时，回合终止，文字随 `run()` 返回值交回 ChatRunner，作为**真实用户消息**开新回合——不是注入伪造消息。
- 迭代**没有轮次上限**（2026-10-05 移除），只能由用户中止或模型不再调工具退出。

## 4. 流式事件：两层词表

### 第一层：模型输出（`common/types/stream-chunk.types.ts`）

块生命周期三段式 + 终态事件，adapter → 循环 → SSE → 前端 reducer 全程零语义转换：

| 事件 | 含义 |
|---|---|
| `block_start` | 开块（text / reasoning / tool-call） |
| `text_delta` / `reasoning_delta` / `tool_call_delta` | 增量；`index` 为一次 LLM 调用内的块序号 |
| `block_end` | 闭块，携带组装完成的**权威** `ContentBlock` |
| `usage` | 用量，固定先于 `finish` |
| `finish` | 终端事件，之后不得再有 chunk |

失败不用 `finish` 伪装，而是抛类型化错误（`UpstreamStreamTruncatedError` / `UpstreamResponseFailedError`），由 Core Stream Recovery 决定丢弃/结算/终止。

### 第二层：会话流事件（`chat/types/event-chunk.types.ts`）

- **回合级**（只带回合外壳，绝不携带 Message 字段）：`turn_start`、`turn_end`、`turn_delete`、`context_stats`
- **消息级**：`user_message`、`tool_calls_response`、`block_state`、`subagent_link`，以及第一层 StreamChunk 直通
- **过程级**：`retry`、`compression_start/error/end`、`compaction_summary`、`context_window_changed`、`tool_image_prune`、`workflow_event`、`plan_mode_changed`
- **交互级**：`ask_requested` / `ask_resolved`（见第 5 节）

传输信封为 `WireStreamEvent = SessionStreamEvent & { sessionId?, baseSeq?, chunkSeq?, streamBootId? }`。`/chat/stream` 已降级为 RPC，**不再持有 SSE 长连接**，所有事件走一条全局 SSE 扇出。

## 5. 交互：统一 Ask（取代旧审批体系）

旧 approval v1.9（`classifyToolsByApproval` / `approval_required` / `metadata.approvalContext`）**已整体删除**。现行机制：

- 工具调用 `AskService` 发起 `ask`（多问题、单选/多选/自定义回复）或 `requestApproval`（预置同意/拒绝的便捷封装）
- 后端发布 `ask_requested` 帧（携带临时凭证 `requestId`），前端回传答案批
- **无超时**：只有三种终结——用户应答、用户停止（abort）、进程重启丢表（应答端点返回 404，不做兜底）
- 审批是 ask 的特例：`kind: 'approval' | 'ask'`，卡片类型 `cardKind` 区分 command-approval / sensitive-path / write-approval / plan-approval / generic-approval / question

> 设计细节见 [交互层统一Ask方案.md](交互层统一Ask方案.md)；等待原语在 `common/services/interaction-wait.service.ts`。

## 6. 流故障恢复（Core Stream Recovery）

区分两类续写，计数互相独立：

| 机制 | 触发 | 上限 | 复位条件 |
|---|---|---|---|
| 流恢复重试 | 上游断流 / 响应失败（类型化错误） | 每回合 10 次（`incompleteOutputAction=retry`）；设为 `error` 则 0 次 | 流正常完成 |
| 输出长度续写 | 模型因 max_tokens 截断 | 按配置 | 正常完成 / 工具边界 |
| 断流续写 | 正文已超阈值后连续断流 | 连续失败累计 | 流恢复正常 |

重试前会丢弃未提交的块（`persistDiscarded`）并发布 `retry` 帧，前端据此展示重试进度而不是把半截内容当结果。实现：`agent-engine.service.ts` 的 `recoverFromStreamFailure()` + `stream-recovery.ts` + `output-token-continuation.ts`。

## 7. 钩子（扩展点）

全部登记在 `chat/types/hooks.contract.ts`，统一用 `@OnEvent` 订阅、`EventBusService` 发射：

| 钩子 | 调度 | 语义 |
|---|---|---|
| `agent.pre_step` | serial | 副作用管线（压缩、微压缩），返回 undefined 放行 |
| `agent.step_handoff` | parallel | 工具边界投递决策，返回 `{kind:'handoff'}` 结束本回合 |
| `agent.request_error` | serial | 返回 `{kind:'retry'}` 让循环重试 |
| `turn.stopping` | parallel | 回合自然关闭前最后一次续跑机会（≤3 次） |
| `compaction.before` | parallel | 确认要二级压缩后、摘要完成前（记忆同步触发点） |
| `memory.pre_compact` / `memory.compacted` | emit | 通知，不可阻断 |
| `todo.updated` / `goal.updated` / `session.created` | emit | 领域事件，同时向插件开放 |

## 8. 上下文预算与压缩

- **Token 真值来自 provider 返回的 usage**（`promptTokens` / `cachedTokens`），本地 tiktoken 只做估算、投影与兜底——不要用本地计数当计费或上下文判断的唯一依据。
- 压缩订阅 `agent.pre_step`：`compaction-coordinator.service.ts` 决定是否触发，`microcompact.service.ts` 做无 LLM 的本地裁剪，`compression-engine.ts` 做二级压缩（摘要 / 丢弃），`tool-image-prune.service.ts` 回收图片负载。
- 微压缩的思考剥离按轮次保留：最新真实用户轮次 + 向前连续异常结束的轮次；分界写成一条 `thinking/prune` 事件（`throughMessageId`），不再逐消息写 `message/prune`。
- 压缩完成后**必须重新读取会话存储**，请求消息由存储派生（钩子契约的副作用语义）。

## 9. 配置继承

| 配置 | 解析顺序 | 说明 |
|---|---|---|
| `systemPrompt` | 会话/智能体自带 basePrompt → `PromptAssembler` 追加插件段、工具包段 | 段顺序由 `order` 决定（内置段 0，工具包段 5000+）；插件默认不能删改内置段 |
| `modelId` | 会话模型 → 智能体模型 → `MODEL_NOT_RESOLVED` | **fail-loud**，不静默换模型；历史未绑定的主会话启动时回填 |
| `tools` | 插件解析结果 ∩ 会话/智能体允许集 | 拍平为 `tool_use(tool_name, arguments)` 单一目录 |
| `thinkingEffort` | 仅会话设置 | 供应商差异由 `thinkingStyle` 枚举 + 中立档位词表收敛 |
| `mcpServers` | 会话 → 智能体 | 连接由 MCP 连接池复用（按空闲回收） |

「角色（character）」已更名为**智能体（agent）**，定义在 `agents/<id>/AGENT.md`（frontmatter + Markdown 正文，目录名即 id）。

## 10. 阅读顺序建议

1. `common/types/stream-chunk.types.ts`（60 行）—— 流式协议全貌
2. `chat/types/event-chunk.types.ts` —— 会话事件全貌
3. `chat/types/hooks.contract.ts` —— 扩展点全貌
4. `chat-runner.service.ts` → `agent-engine.service.ts:822`（`run`）→ `:925`（`executeAgentLoop`）
5. `jsonl-session-context.ts` —— 事件溯源式存储，压缩/重放/断点都在这里
