---
status: current
verified: 2026-12-03
verified-at: 04e14b33
covers: backend-ts/src/modules/scheduler/
---

# 定时任务管理

Agent 按配置自动执行对话任务。两种调度类型：`cron`（周期性）与 `once`（一次性定点）。**没有固定间隔（interval）调度**——需要"每 N 小时"请用 cron 表达。

## 架构

```
scheduler.module.ts
├── scheduler.controller.ts     → REST API（CRUD / toggle / run / test / 日志）
├── scheduler.service.ts        → 业务逻辑 + 校验
├── task-storage.service.ts     → tasks.json / logs.json 文件存储（非数据库）
├── task-scheduler.service.ts   → node-cron 调度引擎 + 错过窗口对账
├── task-executor.service.ts    → 任务执行器（建会话 → 发消息 → 记日志）
├── types/scheduler.types.ts    → 类型定义
├── dto/                        → create / update DTO（class-validator）
└── plugins/scheduler.plugin.ts → Agent 工具（scheduler_* 5 个）
```

REST 端点：`GET tasks`、`GET cron-presets`、`POST tasks`、`GET/PUT/DELETE tasks/:id`、`POST tasks/:id/{toggle,run,test}`、`GET tasks/:id/logs`、`GET logs`。

### 执行流程

```
创建任务 → scheduler.service 校验 → task-storage 落盘 → task-scheduler 注册 node-cron
    ↓ 到达触发时间
task-executor.executeTask()
    ├─ 1. 按 targetMode 新建会话 / 复用既有会话（绑定智能体、继承配置）
    ├─ 2. 构建用户消息（任务 prompt + 附件）
    ├─ 3. 投递到 ChatRunnerService 的会话队列，启动 Agent 回合
    └─ 4. 记录执行日志（状态 / 输出摘要 / 错误 / token）
```

## 任务字段

`CreateTaskDto`（`dto/create-task.dto.ts`，字段以该文件为准）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` / `prompt` | string | 任务名、发给 Agent 的指令 |
| `scheduleType` | `'cron' \| 'once'` | 调度类型 |
| `cronExpression` | string? | cron 表达式（5 位或 6 位，node-cron 语法） |
| `executeAt` | string? | 一次性执行时刻（ISO），`once` 使用 |
| `targetMode` | `'new_session' \| 'existing_session'` | 每次执行落在新会话还是指定会话 |
| `outputMode` | `'independent' \| 'merged'`? | 输出归属独立会话或合并进一个会话 |
| `targetSessionId` | string? | `existing_session` 时的目标会话 |
| `agentId` | string? | 绑定智能体（**无 `characterId`**，角色已更名智能体） |
| `modelId` | string? | 指定模型；缺省走智能体模型 |
| `settings` | object? | 回合设置覆盖（工具/思考档位等） |
| `workspacePath` | string? | 工作目录 |
| `attachments` | object? | 预置附件（`工具名 → 文件路径[]`） |
| `enabled` | boolean? | 是否启用 |
| `expiresAt` | string? | 到期后自动停用 |
| `unattended` | boolean? | 无人值守模式（遇到交互不阻塞等待） |
| `maxRetries` / `retryInterval` | number? | 失败重试次数与间隔（分钟） |

落盘实体会额外维护 `lastRunAt`、`nextRunAt`、`executionCount`、`mergedSessionId`、`createdAt` / `updatedAt`。存储文件按白名单剔除历史字段，旧 `userId` 等残留读时丢弃。

## 持久化

```
<USERDATA_DIR|DATA_DIR|./data>/scheduler/
├── tasks.json    全部任务
└── logs.json     执行日志
```

**是 JSON 文件，不是数据库**。写入为整表重写 + 内存缓存。

## 核心能力

| 能力 | 说明 |
|---|---|
| Cron 调度 | node-cron，支持 5/6 段表达式 |
| 一次性执行 | `once` + `executeAt`，执行后进入终态并停用 |
| 智能体绑定 | 复用智能体的提示词、工具权限、模型参数 |
| 会话隔离 / 复用 | `targetMode` 决定新会话还是并入指定会话 |
| 执行记录 | 每次执行记录时间、状态、输出摘要、错误、token |
| 手动触发 / 试运行 | `run`（真实执行一次）与 `test`（试运行，不落正式日志） |
| 启用/停用 | 动态开关，无需删除 |
| Cron 预设 | `GET cron-presets` 返回常用表达式 |
| 失败重试 | `maxRetries` / `retryInterval` |

## 错过窗口（电脑休眠 / 应用未运行）

计划时刻到了任务却没跑，只可能是三种情况：进程没活着、事件循环被长时间阻塞、电脑睡了。三种都会留下可查的记录，且**一律不补跑**。

**策略**

- **宽限 5 分钟**：计划时刻迟到不超过 5 分钟照常补跑（短暂休眠唤醒、GC 卡顿都属此类）；超过即判为错过。判定交给 node-cron 的 `missedExecutionTolerance`，且补跑上限还会被槽位间隔进一步压住——「每分钟」任务最多晚 1 分钟补跑，不会漏几拍后连跑多次。
- **不补跑**：醒来后立刻执行一个几小时前该跑的任务通常已无意义，只留痕，是否补由用户手动「立即执行」决定。

**留痕的三条路径**（[`task-scheduler.service.ts`](../backend-ts/src/modules/scheduler/task-scheduler.service.ts)）

| 场景 | 触发点 | 记录 |
|------|--------|------|
| 运行期错过（休眠/挂起/阻塞） | node-cron `execution:missed` | 同一突发（2s 窗口）内的多个槽位合并为一条 `missed` 日志，含次数与首末时刻 |
| 应用没开（关机/退出/强退） | 启动时按 `nextRunAt` 对账 | 用 cron-parser 数出错过次数，记一条 `missed` |
| 一次性任务时刻已过 | 启动时 `delay <= 0` | 记一条 `missed` 并把任务停用（错过即终态） |

**不误报的前提**：`nextRunAt` 在**每次派发尝试后**都会推进（成功、失败、被重叠守卫挡下都算）。它表示「下一个待派发的槽位」，不是「上次成功时间」——否则执行失败过的任务会在下次启动时被当成错过。

**界面**：定时任务 → 执行历史中状态显示为「已错过」（琥珀色圆点），原因写在记录里，例如「错过 12 次计划执行（2026-10-15 08:00 ~ 09:00）：电脑休眠、应用被挂起或进程长时间阻塞」。任务本身保持启用，只是这些窗口没跑。

## 防休眠

桌面端可在 设置 → 通用 → 桌面行为 → 「保持电脑运行」里选择 `keepAwakeMode`：

- `off`：不干预；
- `busy`（默认）：仅在有对话或定时任务执行时阻止系统空闲休眠；
- `always`：应用运行期间一直阻止。

由 Electron 主进程持有 `powerSaveBlocker("prevent-app-suspension")` 实现（后端经 bridge 每 5s 上报忙碌状态）。只挡「空闲自动休眠」，**合盖与手动睡眠仍会中断任务**；Web 部署无此能力。设置值存在 system 分组（`<数据目录>/system.json`），主进程启动时直接读该文件，因此不依赖前端是否打开过设置页。
