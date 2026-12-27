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

### 谁留在折叠区外

**运行中和手动终止的回合保持平铺。** 用户点停止（`user_cancel`）后，已有思考、工具步骤、正文和卡片按原顺序保留，不生成「已工作」入口。下方内联显示「已手动终止，用时 {duration}」；缺少有效耗时时只显示「已手动终止」。

正常完成、意外中断和请求失败仍按下表折叠。回合级提示始终可见，无需展开才能看到错误原因。

| 结束时的内容 | 收起后的显示 |
| --- | --- |
| 末尾是正文 | 留下最后一段正文，即使只输出了一部分；之前的过程可展开 |
| 末尾是计划卡（`submit_plan` / `ExitPlanMode`） | 保留计划卡，之前的过程可展开。若批准后已有新的正文，计划卡随之前的工作收起 |
| 中断时停在思考或工具步骤 | 有独立终止提示时，所有工作都可以收进「已工作」，下方保留终止提示 |
| 异常结束时末尾是独立卡片或事件 | 保留末项，只收起之前的工作 |

`interrupted` 指客户端或后端进程异常中断后的自动收尾，与用户点停止的 `user_cancel` 不同。只有在没有末尾正文或计划卡时，才用独立异常提示作为折叠依据：`error`、`network_error`、`timeout`、`rate_limited`、`interrupted`、`content_filtered`。

### 不折叠的情形

| 情形 | reason | 说明 |
| --- | --- | --- |
| 流式中或恢复执行 | `streaming` | 全部平铺，旧的结束原因不影响进度展示 |
| 用户手动停止 | `user-cancel` | 保留全部分组，不显示工作记录折叠入口 |
| 没有正文或计划收尾，也没有终止提示 | `no-anchor` | 例如正常工具交接，避免整个回合只剩折叠入口 |
| 没有任何分组，或只有需要保留的末项 | `nothing-to-fold` | 不制造空入口；未输出任何内容就失败时只显示错误提示 |

## 交互

- 入口文案：`已工作 {duration}`（`chat.turn.workedFor`）；无权威耗时时退化为
  `已处理`（`chat.turn.worked`）。
- 时长取 `turn.metadata.totalDurationMs`（服务端整轮耗时，刷新后仍在），经
  `utils/turnDuration.ts` 格式化——与操作栏的时长徽标共用同一实现，同一轮回复在
  两个位置必然同格式。
- 入口行的箭头紧跟时长文案，支持点击或按 `Enter` / `Space` 切换，`aria-expanded` 标记当前状态。
- 默认收起；用户点开后写入 `disclosureState`（键 `<turnId>\0work-history`），回合被
  有界窗口回收再挂载仍保持展开，刷新后回到默认收起。
- 「已工作」下方的工作记录整体使用 200ms 高度动画（`grid-template-rows: 0fr → 1fr`）；内部过程组继续使用各自的展开策略。
- 收起态不挂载子树（`shouldMountGroupBody`），动画期间保持挂载以免 0fr 当场塌掉。

## 结构

```text
TurnItem.vue
├── .work-history              ← 仅在 fold.enabled 时挂载
│   ├── 入口行（已工作 N 秒 + 箭头）
│   └── .work-history__collapsible
│       └── ProcessGroupView × N   ← fold.historyGroups
├── ProcessGroupView × M       ← fold.tailGroups（仅有终止提示时可为空）
└── 回合级状态提示              ← 不依赖是否有助手消息或工作记录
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

- `utils/workFold.test.ts`：手动停止时全程平铺、异常结束时收起过程、部分正文及计划卡的保留、空回合、流式恢复和缺省结束原因。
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
