---
status: plan
---

# 划词引用（选中 AI 回复作为下一轮参考）

## 背景

用户经常需要对助手回复中的某一点追问。过去只能手动复制/重打，或者在文件预览里用
snip 选区（`[/snip:quote ...]`）——后者是文件行号语义，不适合聊天消息。

本功能：在助手正文上划词 → 浮出「引用」按钮 → 点击后作为原子 chip 进入输入框 →
发送时序列化为普通 Markdown 引用块（每行 `> ` 前缀）。模型看到的就是普通引用文本，
后端零协议改动。

参考同类 composer 的引用设计，分工如下：

| 场景 | 参考做法 | 说明 |
|---|---|---|
| 输入框草稿 | `DraftSnapshot { text, quotes: {offset,length,text}[] }`，解析时校验 span 与正文一致，恢复时按 span 重建 chip | 切会话/编辑回填后引用仍是原子节点 |
| 队列 | 只存序列化文本；队列行预览把 `> ` 行重新渲染成 chip；编辑是内联 raw text | 队列数据不需要额外 span |
| 输入框复制 | 引用节点的纯文本序列化返回完整 Markdown 引用 | 复制到纯文本得到完整 `> ` 引用 |
| 引用内 reference/tag | 只序列化 quote 之外的 reference span | 引用内容按字面处理 |

## 数据形态

- 输入框：Tiptap 原子节点 `quote`（`frontend/src/components/chat/chat-input/quoteNode.ts`），
  chip 由 `QuoteNodeView.vue` 渲染。
- 序列化：节点的 `renderText` 返回 `\n> line1\n> line2\n`；`editor.getText()` 与 Tiptap
  core 的 `ClipboardTextSerializer` 都会走它，因此发送和纯文本复制都是完整引用。
- 草稿：`InputMessageState.quotes?: ComposerQuoteSpan[]`（`frontend/src/types/session.ts`），
  与正文 offset/length 一起保存；切会话/编辑回填时由
  `frontend/src/utils/composerQuote.ts` 的 `restoreComposerHtml` 精确重建 chip。
- 队列：队列数据仍只有文本（后端快照不带 span）；队列抽屉用
  `renderUserTextHtml` 把 `> ` 行显示成 chip，编辑回填时用 `deriveQuoteSpans` 派生 span。

## 交互与选区

- `ProcessGroupView.vue` 只给 `group.type === 'content'` 的 `MarkdownContent` 加
  `data-quote-source="assistant-body"`；思考/工具/事件卡和用户消息不标记。
- `frontend/src/utils/selectionQuote.ts`：选区必须完整落在同一个正文容器内，剔除
  按钮、代码头、KaTeX MathML 等 UI 装饰后投影成可见文本。
- `frontend/src/composables/useTextQuoteSelection.ts`：左键 `pointerup` / 选择类
  `keyup` 求值；滚动、resize、Esc、点外部、选区折叠都会收起。
- `SelectionQuoteButton.vue`：Teleport 到 body 的 fixed 胶囊按钮，`pointerdown.prevent`
  保持选区；点击调用 `ChatInput.insertQuote`。

## 后端

`TagParserPipeline.extractTags` 跳过行首为 `> ` 的标签：划词引用进来的助手原文里
如果出现 `[/skill:...]` 字面示例，不会触发命令注入。非引用行行为不变。

## 已知限制

- `inputMessage` 是内存态；应用重启后草稿本就丢失，span 随之丢失。若以后持久化草稿，
  把 `quotes` 一并写入即可。
- 只有真正的 chip 节点会写入 `quotes`；用户手打的 `> ` blockquote 不会被记录，
  切会话恢复时仍是纯文本。队列回填/编辑已发送消息按 `> ` 行派生 span，这两种路径
  下手打的 blockquote 也会显示成 chip。
- `projectQuoteSpans` 按文档顺序从游标匹配引用文本；极端重复文本导致错位时，
  `validateQuoteSpans` 校验失败会退回纯文本。
- 纯 Markdown 形态不记录「引用自哪条消息」，因此没有点击跳回原消息。
- 富文本 HTML 复制仍是 chip DOM；纯文本复制才是完整引用。

## 验证

- `cd frontend && pnpm test`（含 `chatQuote` / `composerQuote` / `selectionQuote` 单测）
- `cd frontend && pnpm typecheck`
- `cd backend-ts && npx tsc --noEmit && npx jest tag-parser-pipeline`
- 手工：选中正文 → 引用 → 输入 chip + 追问 → 发送 → 气泡 chip；切会话/队列回填/
  编辑已发送消息后 chip 仍在；引用内 tag 不注入，引用外 tag 正常注入。
