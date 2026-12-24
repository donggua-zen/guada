---
status: current
verified: 2026-12-08
verified-at: 04e14b33
covers: backend-ts/src/modules/sub-agent/, backend-ts/src/modules/work/
---

# 子 Agent 系统

分层 Agent 体系：主 Agent 可把复杂任务拆给子 Agent 独立执行。子 Agent 有专属会话上下文、工具权限与模型配置，结果归集回主 Agent。

> 读这份之前先知道一件事：**子 Agent 的生命周期由「后台 Work」承载，不由 Agent 自己管理**。
> 继续交互、读取输出、取消，走的都是通用 `work_*` 工具，与本地 shell 进程、委派会话共用一套控制面。
> 控制面细节见 `backend-ts/src/modules/work/`。

## 架构

```
SubAgentManager (sub-agent.manager.ts)
├── spawn()                → 创建子 Agent + 启动执行
│   ├── foreground 模式    → 阻塞等待，直接返回结果
│   └── background 模式    → 立即返回 running + work 地址，结果经 work 通知交付
├── sendMessage()          → 向已存在的子 Agent 发送消息
├── deliver()              → 投递（含注入/续跑语义）
├── spawnForWorkflow()     → workflow 专用创建路径（跳过每父会话 10 个上限）
├── waitForComplete()      → 等待子 Agent 完成（可超时/中断）
└── 事件
    ├── eventBus: subagent.created / subagent.run_ended
    └── stream:   subagent_link / sub_agent_finish
```

Agent 侧工具：`subagent_spawn`（创建）。之后通过 `work_list` / `work_read` / `work_send` / `work_stop` 观测和续聊。

## 创建 `spawn()`

```
spawn({ parentContext, name, task, agentId?, toolCallId? }, mode = "foreground")
    │
    ├─ 1. 从父会话继承配置（sessionSettings ?? agentSettings 由 mergeSettings 处理）
    │      thinkingEffort / sandboxMode / planEnabled / attachments 一律继承
    ├─ 2. 数量检查（每父会话最多 10 个；workflow 路径显式跳过，并发由 workflow 槽位控制）
    ├─ 3. 智能体模式（agentId 存在且 ≠ "generic"）
    │      → 从 agents/<id>/AGENT.md 继承 systemPrompt / tools / modelId
    │      否则使用 SUB_AGENT_DEFAULT_PROMPT
    ├─ 4. 创建子会话（sessionType = "sub_agent"，parentId 指向父会话）
    ├─ 5. 广播 subagent.created
    └─ 6. 启动流 → foreground 返回结果 / background 返回 work 地址（子会话 id）
```

**权限继承**：子会话**不继承**计划模式（`spawn` 只继承 `thinkingEffort` / `sandboxMode` / `attachments`），计划态下子代理的只读性是**任务约定**（主代理写进任务描述），不是系统强制；沙箱档位继承父会话（Windows 上归一为 `workspace-write`）。理由与取舍见 `docs/计划模式实施方案.md` §8。父会话绑定的远程连接（如 ssh-connection）经 `attachments` 传给子会话复用。

## 生命周期

生命周期**只有一个概念：一次运行**。

- 运行结束即记录结束时间（前台 = 结果返回时；后台 = 结果被消费时），事件 `subagent.run_ended`。
- 之后再要让子 Agent 干活，用 `work_send` **直接开一个新回合**——模型面没有 "lifecycle / freeze / thaw"，也不需要先"确认结束"。
- `work_send` 是 accept-only：忙碌回 `queued`，空闲回 `started` 并立即返回；回复通过完成通知或 `work_read` 获取，不在发送调用里等待。
- 收尾窗口（首轮已结束、当前 run 仍在等待补充回合）内到达的消息会立即进入子会话队列，由**当前 work run** 覆盖其后续回合；settle 已封口后才到达的消息会在旧 run 结束后重新投递，并注册一个新的 work run。
- **没有 `closeSubAgent()`**。旧文档里的「关闭子 Agent 会话」语义已删除；会话删除走通用的会话删除接口（与普通会话一致，整目录回收）。
- `subagent.closed` 事件已废弃，不要再监听。

## 后台 Work 集成

| 项 | 说明 |
|---|---|
| 地址 | 子会话 id（session 类地址；仅后台/超时/续聊路径注册 run） |
| 通知 | 完成时由 `WorkNotifierService` 统一投递，带块级 source；执行器不再各自 `enqueueMessage` |
| 恢复 | work 记录被 TTL / 重启清掉后，`WorkRecoveryService` 按子会话 id 读子会话 JSONL 恢复「读取」与「续聊」 |
| 输出 | `work_read` 按轮次增量读取，`WORK_NOTICE_MAX_BYTES` 控制单次通知体积，超出丢弃最早段落并说明 |

## 等待 `waitForComplete()`

```
waitForComplete(parentSessionId, { timeout?, abortSignal? })
    ├─ 已完成队列里已有结果 → 立即返回
    ├─ 注册 completer（带超时定时器）
    └─ resolve / reject（超时 → "等待子Agent完成超时"）
```

注意：`completed` 取走后不会复活——这是 work 体系介入的原因（work 通知 + `work_read` 提供幂等读取面）。

## 状态管理

```ts
interface ParentSessionState {
  running: Set<string>;            // 正在运行的子会话 id（executeSubAgentStream 维护）
  completed: {                     // 已完成的子 Agent（带完整结果与 work 地址）
    subSessionId: string;
    name: string;
    result: SubAgentResult;
    jobId?: WorkAddress;
  }[];
  completers: SubAgentCompleter[]; // 等待中的 completer
}
```

运行状态**不靠内存 Map 单独维护**，同时实时查询 `SessionStreamManager` 的活跃流——这样用户直接打开子会话对话启动的流，父会话也能准确感知运行态。

## 继承与覆盖

| 配置 | 来源 | 可覆盖 |
|---|---|---|
| systemPrompt | `agents/<id>/AGENT.md` > `SUB_AGENT_DEFAULT_PROMPT` | ✅ `agentId` |
| tools / plugins | 父会话合并后的插件集（会话 > 智能体） | ✅ 创建时指定 |
| mcpServers | 父会话配置 | ✅ |
| modelId | 智能体模型 > 父会话模型 | ✅ `agentId` |
| thinkingEffort / sandboxMode | 父会话（Windows 归一为 `workspace-write`） | ❌ |
| workspacePath | 父会话 | ❌ |

## 关键特性

| 特性 | 说明 |
|---|---|
| 独立会话 | 专属上下文，与主 Agent 隔离（JSONL 独立目录，可单独回放） |
| 错误隔离 | 子 Agent 失败不影响主流程，失败信息由工具结果承载（不再发专用状态事件） |
| 结果归集 | 自动 Markdown 摘要注入主 Agent |
| 树形追踪 | `parentId` 建会话树，支持多层嵌套 |
| 数量限制 | 每父会话最多 10 个（workflow 路径不受限） |
| 可中断 | 父会话中止时子 Agent 走 `aborted` 结算，不遗留 running 态 |
