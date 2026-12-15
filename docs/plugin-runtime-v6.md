---
status: current
verified: 2026-12-13
covers: backend-ts/src/modules/plugins/runtime, backend-ts/src/modules/plugins/llm/llm-service.ts
---

# GuaDa 插件运行时 v6

> 本文描述新的 `apply(ctx)` 服务容器。v5 `PluginApi` 仍可用，但已标记 deprecated；
> 新插件请优先使用 v6。v5 方法参考 [`plugin-api.md`](./plugin-api.md)。

## 1. 入口

```ts
export const inject = ["llm"]

export function apply(ctx: PluginContext) {
  ctx.tools.register({
    name: "my_tool",
    description: "做一件具体的事",
    execute: async (args, call) => "ok",
  })
}
```

也支持对象和类：

```ts
export default {
  inject: ["llm"],
  apply(ctx) {},
}

export class MyPlugin {
  static inject = ["llm"]
  async apply(ctx: PluginContext) {}
}
```

manifest 声明 `apiVersion: 6`。外部 CommonJS 入口可以是 `module.exports = { apply, inject }`。

## 2. PluginContext

`ctx` 是 per-plugin、长生命周期的，不等于会话。

```ts
interface PluginContext {
  plugin: { id; manifest; dir?; dataDir }
  config; storage; logger; events
  tools; prompts; slots; routes; rpc
  jobs
  llm
  providerHttp

  get<T>(name): T | undefined
  inject(deps, callback): Disposer
  effect(fn, label?): Disposer
  provide(name, value, dispose?): Disposer
}
```

- `ctx.get("llm")`：可选探测，不存在返回 `undefined`；
- `ctx.inject(["llm"], cb)`：依赖就绪后执行一次；服务消失后由运行时回收并用新 context 重新 apply；
- `ctx.effect(fn)`：登记资源回收，插件卸载时逆序执行；
- 每个 `register*` 返回 disposer，内部自动挂到 effect scope。

### 2.1 注册

```ts
const offTool = ctx.tools.register(toolDef)
const offPrompt = ctx.prompts.registerSection({
  name: "my-plugin.usage",
  order: 1000,
  scope: "global",
  text: "…",
})
const offSlot = ctx.slots.register({
  name: "main",
  component: "MyPage",
  meta: { label: "我的页面" },
})
const offRoute = ctx.routes.register({
  method: "GET",
  path: "media/:id",
  handler: async (req, res) => res.end("…"),
})
const offRpc = ctx.rpc.register({
  ping: async () => "pong",
})
```

### 2.2 生命周期

- `apply(ctx)`：声明 + 注册；只在首次激活/依赖恢复时执行；
- `onStart(ctx)`：插件启用时执行；
- `onStop(ctx)`：插件禁用时执行；
- `onUnload(ctx)`：卸载时执行；
- effect disposer 在卸载时执行；禁用不会销毁注册。

## 3. ctx.llm

`ctx.llm` 是宿主级服务，**与会话无关**。模型必须显式指定：

```ts
const models = await ctx.llm.listModels()
const result = await ctx.llm.complete({
  modelId: models[0].id,
  messages: [{ role: "user", content: "你好" }],
  purpose: "plugin:my-plugin:hello",
})
```

### 3.1 没有全局默认模型

GuaDa 已移除全局默认对话模型。`modelId` 缺失会抛 `MODEL_REQUIRED`；
不会静默取第一个模型。v6 插件需在 manifest 声明 `permissions: ["llm"]`；
声明了 permissions 数组但缺少 `llm` 时，`ctx.llm` 调用会抛 `LLM_PERMISSION_REQUIRED`。
（未声明 permissions 的插件按 legacy 放行。）

会话插件如需当前会话模型，自己从 `ToolCallContext` 取：

```ts
const modelId = call.session?.getModelConfig().id
await ctx.llm.complete({ modelId, messages, sessionId: call.session?.id })
```

或者显式使用 `ctx.llm.forSession(sessionId)`。`forSession` 依赖宿主注入的
session-model resolver；当前推荐聊天工具直接使用
`ToolCallContext.session.getModelConfig().id`，避免依赖可选的 resolver。

### 3.2 API

```ts
listProviders()
listModels(providerId?)
resolveModelInfo(modelId)
prepareCall({ modelId, temperature?, maxTokens? })
stream({ modelId, messages, system?, tools?, temperature?, maxTokens?, signal?, sessionId?, purpose? })
complete(request)
forSession(sessionId)
```

`prepareCall()` 绑定当前 provider 配置快照，返回一次性 `PreparedLlmCall`。
流式 chunk 为 kebab-case：`block-start`、`text-delta`、`reasoning-delta`、
`tool-call-delta`、`block-end`、`usage`、`finish`；最后一个 chunk 一定是 `finish`。

### 3.3 工具调用

`tools` 使用宿主统一的扁平 JSON Schema；`tool-call-delta` 累积参数，
`block-end` 携带最终 `tool-call` 块。插件执行工具后，把 assistant 块和
`role: "tool"` 结果追加到消息数组，再次调用即可：

```ts
const messages = [{ role: "user", content: "画一只猫" }]
const tools = [{
  name: "generate_image",
  description: "Generate an image",
  parameters: {
    type: "object",
    properties: { prompt: { type: "string" } },
    required: ["prompt"],
  },
}]

const result = await ctx.llm.complete({
  modelId,
  messages,
  tools,
  purpose: "plugin:my-plugin:agent",
})

if (result.toolCalls?.length) {
  messages.push({
    role: "assistant",
    blocks: result.blocks,
    state: result.state, // 原样回传，保留思考签名/推理回放
  })
  for (const call of result.toolCalls) {
    messages.push({
      role: "tool",
      toolCallId: call.toolCallId,
      name: call.name,
      content: JSON.stringify({ ok: true }),
    })
  }
  // 继续下一轮 complete/stream
}
```

协议状态（Gemini `thoughtSignature`、Anthropic `signature/redactedData`、
OpenAI Responses `reasoningItems` 等）放在 `state` / 工具块里；插件不要解析，
下一轮原样回传。工具参数 `argumentsComplete === false` 时不要执行。

### 3.4 图片输入

`user` 消息的 `content` 可以是字符串，也可以是 text/image part 数组：

```ts
await ctx.llm.complete({
  modelId,
  messages: [{
    role: "user",
    content: [
      { type: "text", text: "把这张图改成海边" },
      { type: "image", url: "data:image/jpeg;base64,..." },
    ],
  }],
})
```

- `image.url` 支持 `data:image/...;base64,...` 或 `http(s)` URL；
- data URL 会由宿主在 adapter 边界解析为 base64，插件不需要自己拆协议；
- 模型需要具备图片输入能力（`resolveModelInfo().inputCapabilities` 包含 `image`）；
- 图片块会映射为宿主 `ImageBlock`，OpenAI / Responses / Anthropic / Gemini 各自转换。

### 3.5 ctx.providerHttp

`ctx.providerHttp` 让插件调用宿主已配置的供应商接口，但**不暴露 apiKey**。
插件需要声明 `permissions: ["net"]`；未声明时调用会抛权限错误。

```ts
const providers = ctx.providerHttp.listProviders()
// [{ id, name, type, protocol, apiUrl, baseUrl, hasCredentials }]

const provider = ctx.providerHttp.describe("p1")
// { id, name, type, protocol, apiUrl, baseUrl, hasCredentials }

const res = await ctx.providerHttp.request("p1", {
  method: "POST",
  path: "/images/generations",
  body: Buffer.from(JSON.stringify({ model, prompt })),
  contentType: "application/json",
  timeoutMs: 120_000,
})
// res: { statusCode, headers, body: Buffer }
```

宿主负责：

- 列出/解析启用中的 provider（`listProviders()` 不含 apiKey）；
- 合并 provider headers 与 `Authorization: Bearer ...`；
- 拼接 base URL（缺 `/v1` 时补上）；
- 超时、取消、64MB 响应上限；
- 路径必须是相对路径，禁止绝对 URL 与 `..`。

插件仍然可以自己持有 manual Key（用户手动填写），但 provider 模式不再需要
`api.getProviderCredentials()`。图片创作工作台 v6 已使用这条链路。

### 3.6 凭据

v6 `ctx.llm` 与 `ctx.providerHttp` 都不暴露 provider 的 `apiKey`。凭据只在宿主内部解析。
v5 `api.getProviderCredentials()` 仍保留，供旧插件兼容，但新插件不要使用。

## 4. 与 v5 的差异

| 能力 | v5 | v6 |
|---|---|---|
| 入口 | `onLoad(api)` | `apply(ctx)` |
| 依赖 | 无声明 | `inject: [...]` |
| 清理 | 手写 `onStop/onUnload` | `ctx.effect` 自动逆序 |
| 模型 | 无 modelId 取第一个 | `modelId` 必填 |
| 会话 | 无直接支持 | 可选 `ToolCallContext` |
| 流 | text/reasoning/finish | 完整 chunk + usage |
| 凭据 | `getProviderCredentials` 明文 | adapter 内部解析 |

## 5. 测试

- `backend-ts/src/modules/plugins/runtime/*.spec.ts`
- `backend-ts/src/modules/plugins/plugin.manager.v6.spec.ts`
- `backend-ts/src/modules/plugins/llm/llm-service.spec.ts`
- v5 兼容：`plugin.manager.resolver.spec.ts`、`external-plugin-load.spec.ts`

```bash
cd backend-ts
pnpm test --runInBand src/modules/plugins/runtime src/modules/plugins/plugin.manager.v6.spec.ts src/modules/plugins/llm/llm-service.spec.ts
```
