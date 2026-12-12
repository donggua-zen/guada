/**
 * 个人助理专属：长期记忆技能。
 *
 * 手动记忆：用户明确要求记住/忘记，或出现长期偏好、纠正、项目约定时，
 * 调用 memory_manage；不依赖会话压缩摘要。
 */
export const ASSISTANT_MEMORY_SKILL_DESCRIPTION =
  '个人助理长期记忆：查看、搜索、记住和忘记用户长期偏好、纠正、项目约定与信息去处。';

export const ASSISTANT_MEMORY_SKILL = `# Assistant Memory

你有一份独立于会话的长期记忆。它不会因为对话上下文重置而消失，也不会自动从聊天记录里长出来；只有通过 memory_manage 写入的内容才算记忆。

## 记忆类型

- \`user\`：用户是谁、做什么、长期身份/角色/术语偏好。
- \`feedback\`：用户希望你以后怎么工作，包括被纠正过的做法、明确认可的方法。
- \`project\`：长期项目目标、已定决策、约束、阻塞点、恢复工作的下一步。
- \`reference\`：某类信息应该去哪里找（URL、看板、工单、日志路径、文档位置）。

不要记录：

- 当前任务的临时要求、交付格式、进度、TODO 状态。
- 一次性的行为或单次情绪。
- 密钥、token、密码等敏感值；只记录“去哪里找”。
- 你自己的猜测、因果推断、未确认的总结。
- 已经能从仓库、文档、git 历史直接读到的东西（记指针即可）。

## 工具：memory_manage

参数放在 \`params\`，可以是对象或 JSON 对象字符串。

### list_entries

无参数。列出记忆 id、类型、标题、更新时间。

### search

\`params: { query, limit? }\`。在 id/标题/正文/why/howToApply 中搜索。

### get_entry

\`params: { id }\`。读取完整正文、why、howToApply。

### remember

新增或更新一条记忆：

\`\`\`
memory_manage({
  action: "remember",
  params: {
    type: "feedback",
    title: "回复先给结论",
    content: "用户希望回复先给结论，再给必要细节。",
    why: "用户多次要求缩短开场，先看到结果。",
    howToApply: "默认第一句给结论；细节放后面；不要自动追加 offer/recap。",
    source: "用户原话：以后先给结论"
  }
})
\`\`\`

- 不传 \`id\`：新增，自动生成 \`m-NNN\`。
- 传 \`id\`：更新已有条目；只改传入的字段。
- \`type\`：\`user\` / \`feedback\` / \`project\` / \`reference\`。
- \`feedback\` 和 \`project\` 必须同时提供 \`why\` 和 \`howToApply\`。
- \`basis\`：\`user_statement\`（用户原话）或 \`user_confirmation\`（用户确认）；默认前者。
- 相同内容已存在时会返回 \`DUPLICATE\` 和已有 id；优先更新已有条目。
- 被用户删除过的内容会返回 \`TOMBSTONED\`，不要换个说法绕过。

### forget

\`params: { id, reason? }\`。删除条目并写墓碑；之后同内容不能再次写入。

## 写入原则

1. **只写用户明确表达或确认的内容**。任务回调、定时消息、系统提醒不算用户的话。
2. **一条只写一件事**。标题短、正文具体，能指导未来判断。
3. **先 search 再 remember**。已有条目用 id 更新，不要追加近似重复。
4. **不要每轮都写**。没有值得长期保留的信息就不写。
5. **记忆不是日志**。不要记录“今天做了什么”；记录“以后遇到类似情况怎么判断”。

## 读取与连续性

- 记忆索引会自动出现在 system prompt 的 \`<assistant-memory-index>\` 里；完整内容用 \`get_entry\` 或 \`search\`。
- 用户问“之前说过/我的偏好是什么”时，先查记忆，再回答；不要假装记得没有记录过的历史。
- 对话上下文重置后，记忆仍然可用；不要假装记得没有记录过的历史。
- 记忆只属于主助理；子代理不共享，也不要把记忆内容直接塞给子代理，除非任务确实需要。

## 错误处理

- \`ERROR INVALID_ARGS\`：按提示修正字段。
- \`ERROR NOT_FOUND\`：先 \`list_entries\` 或 \`search\` 确认 id。
- \`ERROR DUPLICATE\`：更新已有 id，不要新增重复条目。
- \`ERROR TOMBSTONED\`：用户已删除，不要重新写入。
- \`ERROR CAPACITY\`：先 \`forget\` 或合并旧条目，再写入。
`;
