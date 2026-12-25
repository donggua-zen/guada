# 工作段折叠（已工作 N 秒）

## 背景

一轮助手回复里，模型可能先出一段正文、再调工具、再出正文……最后才给出真正的回答。
过去的渲染把所有分组平铺：思考、工具、中间解说、最终回答都同等级可见。回复越长，
「结论在哪」越难找——用户要滚动穿过一屏过程才能读到最后一句话。

现在完成态把**最终回答之前的过程整体收进一个折叠区**，只留最终回答在外面：

```text
已工作 1 分 42 秒  ⌄        ← 收起态只有这一行
─────────────────────────
最终回答……
```

## 判定规则

集中在纯函数 `frontend/src/utils/workFold.ts` 的 `planWorkFold()`，组件只负责渲染与交互。

### 锚点（谁留在折叠区外）

只有两类分组可以当锚点：

| 锚点 | 判定 | 理由 |
| --- | --- | --- |
| 最终正文 | 最后一个分组 `type === 'content'` | 正文就是回答本身 |
| 计划卡 | 最后一个分组含 plan renderer 工具（`submit_plan` / `ExitPlanMode`） | 计划正文是待审阅的产物，折进去等于默认不可见 |

**只有「最后一个是计划」才豁免。** 用户批准计划后模型会继续输出最终正文，那时计划
就不是最后一个分组了，正常跟着前面的工作一起折叠。

### 不折叠的四种情形

宁可平铺展示，也不把内容藏起来：

| 情形 | reason | 说明 |
| --- | --- | --- |
| 以工具调用收尾 | `no-anchor` | 没有正文/计划锚点。折叠后整轮只剩一行「已工作」，什么都看不到 |
| 流式中 | `streaming` | 内容正在长，收起会让人看不到进度 |
| 异常终态 | `abnormal` | 中断/失败时保留的部分输出正是用户要看的上下文 |
| 锚点就是第一个分组 | `nothing-to-fold` | 没有可折叠的工作，不制造空入口 |

### 异常终态白名单

只有以下 `finishReason` 允许折叠（`isFoldableFinishReason`）：

```text
stop / tool_calls / tool-calls / plan_rejected
```

`plan_rejected` 列入白名单：用户驳回计划是一次**完整的业务结论**，不是半截输出。

其余全部视为异常，包括 `error`、`network_error`、`timeout`、`rate_limited`、
`user_cancel`、`interrupted`、`max_iterations`、`handoff`、`stream_recovery_discarded`、
`content_filtered`（上游内容安全终止：`content_filter` / `refusal` / `safety` 等归一）。
**未列入白名单的新原因同样按异常处理**——宁可平铺，也不藏上下文。

缺省（`undefined` / 空串）按正常处理：`turn/finish` 由后端每次收口必写，缺失只出现在
极旧的历史数据。

## 交互

- 入口文案：`已工作 {duration}`（`chat.turn.workedFor`）；无权威耗时时退化为
  `已处理`（`chat.turn.worked`）。
- 时长取 `turn.metadata.totalDurationMs`（服务端整轮耗时，刷新后仍在），经
  `utils/turnDuration.ts` 格式化——与操作栏的时长徽标共用同一实现，同一轮回复在
  两个位置必然同格式。
- 入口行与分组标题同一套规格：图标 ↔ 箭头 hover 互换、`aria-expanded`、`Enter`/`Space` 可切换。
- 默认收起；用户点开后写入 `disclosureState`（键 `<turnId>\0work-history`），回合被
  有界窗口回收再挂载仍保持展开，刷新后回到默认收起。
- 高度动画 150ms（`grid-template-rows: 0fr → 1fr`）；估算超过 60 行时瞬时切换，
  避免为逐帧重排大子树付费。
- 收起态不挂载子树（`shouldMountGroupBody`），动画期间保持挂载以免 0fr 当场塌掉。

## 结构

```text
TurnItem.vue
├── .work-history              ← 折叠区（fold.enabled 时才挂载）
│   ├── 入口行（图标 + 已工作 N 秒 + 箭头）
│   └── .work-history__collapsible
│       └── ProcessGroupView × N   ← fold.historyGroups
└── ProcessGroupView × M       ← fold.tailGroups（锚点及其后）
```

单组渲染抽在 `components/chat/ProcessGroupView.vue`：折叠区内与区外要用同一份结构，
模板不能复制粘贴。它同时持有分组的展开状态、延迟挂载与标题文案。

## 工具行的三层语义

`utils/toolDisplay.ts` 刻意把「分段 / 画法 / 默认展开」拆成互不相同的判定，避免一个函数
被塞进互相矛盾的期望（曾经就因为混用而踩过 bug）：

| 谓词 | 语义 | 成员 |
| --- | --- | --- |
| `isStandaloneTool` | 切断过程分组、单独成组、不可折叠 | `todo`、`ask_user`、`subagent_spawn`、`workflow_run`、plan 系（`submit_plan` / `ExitPlanMode`） |
| `isPlainToolRow` | 整行只有卡面（不套通用行头、不吃 22px 缩进） | `todo`、`subagent_spawn`、`workflow_run`、plan 系 |
| `isDefaultExpandedRow` | 行内容默认展开 | 同 `isPlainToolRow` |

分段集合比画法集合多一个 `ask_user`：询问是**交互的落点**，折进"已执行 N 个步骤"
后默认不可见，所以必须独立成段；但它沿用通用行外观（图标 + 文案 + 「3 个问题」+ 箭头，
默认收起，点开看参数与答案原文），所以不进画法集合。

`messageUtils.doGrouping` 的分段用前者，`MessageToolCalls.vue` 的行级外观用后两者。

> 注意区分：`ask_user` 的工具**调用行**走这里；用户看到的提问弹窗是另一条通道
> （`ask_requested` 事件 → `SessionCards.vue`），与分组算法无关。

## 活动组判定（流式期间哪一组默认展开）

集中在 `components/chat/groupExpansion.ts` 的 `resolveActiveGroupIndex()`：**只有流末尾
那一组本身可折叠时，它才是进行中的组**；否则返回 -1（所有组都收起）。

这条规则踩过一个坑。旧实现从尾部向前找"第一个可折叠组"，把**不可折叠的卡片**一起跳过了：

```text
[过程组: 已执行1个步骤] [独立卡: 待办]
                          ↑ isCollapsible=false → 被跳过
   ↑ 被当成「最后一个可折叠组」→ 永远保持展开   ← bug
```

独立工具卡是**真实进度**，它一出现就说明前面那组已收尾。事件卡（压缩摘要 / 上下文
提示 / 作业完成通知）不是 AI 调用的产物，暂时按同一规则一并终结前一组——语义统一、
好解释；代价是"通知卡插入时正在跑的组会先收起"，后续看实际效果再定是否特殊处理。


## 测试

- `utils/workFold.test.ts`：锚点两类、中间正文进折叠区、以工具收尾不折叠、
  流式中/异常不折叠、只有锚点不折叠、白名单与缺省语义。
- `utils/turnDuration.test.ts`：0.1s 舍入、59.96s 走分秒分支、分秒档、无值与负数。
- `utils/messageUtils.test.ts`：独立渲染工具（计划卡 / 待办 / 询问 / 子代理）切断过程组、
  同块并行整项独立不拆行。
- `utils/toolDisplay.test.ts`：`isStandaloneTool` / `isPlainToolRow` 两个语义的分工
  （含 `ask_user` 只命中前者）。
- `components/chat/groupExpansion.test.ts`：`resolveActiveGroupIndex` —— 独立卡/事件卡
  在流尾时前一组不收尾为活动组，卡片之后起了新过程组则回到新组。

## 不改变的东西

折叠状态不落库（纯 UI 本地）；不修改 conversation 消息结构、SSE 投影、
复制/编辑/重新生成的锚点（仍是最后一条带文本的块）。
