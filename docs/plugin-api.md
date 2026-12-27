---
status: current
verified: 2026-12-13
verified-at: 5938d26c
covers: backend-ts/src/modules/plugins/
---

# GuaDa 插件 API 参考（PluginApi v6，v5 兼容）

> **本文是三方插件开发的唯一权威入口。**
> 适用宿主：`PLUGIN_API_VERSION = 6`。v6 新增 `apply(ctx)` 服务容器；本文主体仍描述
> v5 `PluginApi`（v6 中作为 deprecated 兼容层保留），新插件请优先阅读
> [`plugin-runtime-v6.md`](./plugin-runtime-v6.md)。
>
> v5 → v6 主要映射：`registerSkill` → `ctx.skills.register`；`registerNls` → `ctx.nls.register`；
> `registerWorkSource` / `startWork` / `startJob` → `ctx.jobs.*`；`registerHook` → `ctx.hooks.register`；
> `registerLocalCommand` / `registerCommandProvider` → `ctx.commands.*`；`registerAgent` → `ctx.agents.register`；
> `registerTheme` → `ctx.themes.register`；`registerUiPage` → `ctx.ui.registerPage`；
> `registerAttachmentType` → `ctx.attachments.register`；`registerWorkspaceProvider` / `registerConnectionType` →
> `ctx.workspaces.*`；`registerSpeechEngine` → `ctx.speech.register`；
> `registerProviderType` / `registerProtocolAdapter` → `ctx.providers.*`；
> `registerTurnReminderProvider` → `ctx.turnReminders.register`；`getApiVersion` → `ctx.apiVersion`。
>
> 维护约定：本文声明的方法与字段**必须**与
> `backend-ts/src/modules/plugins/api/plugin-api.ts`、
> `backend-ts/src/modules/plugins/types/plugin.types.ts` 保持一致，
> 由 `backend-ts/src/modules/plugins/docs-api-contract.spec.ts` 自动校验（改实现忘了改文档会测试失败）。
> **这是全仓文档防漂移的样板**——契约测试跑在 CI/本地测试里，比人工核对可靠。

---

## 0. 三分钟上手

最小可运行插件（零 npm 依赖）：

```js
// manifest.json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "0.1.0",
  "description": "示例",
  "author": "you",
  "category": "user",
  "main": "index.js",
  "apiVersion": 4,
  "permissions": ["net"]
}
```

```js
// index.js —— 纯 CommonJS，无需继承 PluginBase
const { z } = require("zod"); // 宿主自带，无需自己装

class MyPlugin {
  manifest = { id: "my-plugin", name: "我的插件", version: "0.1.0", description: "示例" };

  async onLoad(api) {
    // 声明阶段：只注册，不做 I/O
    api.registerToolKit({
      id: "my_kit",
      loadMode: "eager",
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: "my_tool",
          description: "做一件具体的事",
          inputSchema: z.object({ q: z.string().describe("查询词") }),
          execute: async (args, ctx, signal) => `收到: ${args.q}`,
          readOnly: true,
        });
      },
    });
  }
}

module.exports = MyPlugin;
module.exports.default = MyPlugin;
```

**为什么推荐 `registerToolKit` 而不是 `api.registerTool`**：两者现在都能保留嵌套 schema
（限深 3 层），但工具包额外提供 `loadMode`（lazy/eager 门控）、`requiresAnyKits`、
随包显隐的技能，以及运行时 `handler` 决策——这些是"能力包"的治理能力。
只有单个扁平工具、且不需要门控时，用顶层 `registerTool` 更省事。

---

## 1. 生命周期

```js
class MyPlugin {
  manifest = { /* ... */ };
  constructor() {}
  async onLoad(api) {}   // 只调用一次：只做「声明」
  async onStart() {}     // 启用（含运行时再次启用）：这里做 I/O / 定时器 / 连接
  async onStop() {}      // 禁用：只释放 onStart 里创建的东西
  async onUnload() {}    // 卸载：最终清理（技能等）
}
module.exports = MyPlugin;
```

| 钩子 | 时机 | 硬性约定 |
| --- | --- | --- |
| `onLoad(api)` | 加载时**仅一次** | 只注册；不读盘、不连云、不起定时器 |
| `onStart()` | 每次启用 | 建立连接、启动轮询 |
| `onStop()` | 每次禁用 | 释放 `onStart` 创建的资源 |
| `onUnload()` | 卸载 | 清理技能等长期资源 |

**关键**：禁用 → 启用**不会重跑 `onLoad`**，只会 `onStop`/`onStart`。
所以"注册类"的工作放 `onLoad`，"运行时状态"放 `onStart`。

`onLoad` 抛错时：普通插件只记日志并继续（可能留下半注册状态）；供应商包则整包失败并回滚。

---

## 2. manifest.json 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | ✅ | 正则 `^[A-Za-z0-9][A-Za-z0-9._-]*$`，**禁止路径分隔符**；安装目录名=id |
| `name` | ✅ | 显示名，支持 `%key%` NLS 引用 |
| `version` | ✅ | 语义化版本 |
| `description` | ✅ | 一句话说明 |
| `apiVersion` | — | 缺省 1；**大于宿主值拒绝加载**；声明你实际用到的最低版本 |
| `category` | — | `system` \| `core` \| `extended` \| `user`；决定默认启停（system/core 默认开，extended/user 默认关） |
| `essential` | — | 不可禁用；外部插件不应自封 |
| `main` | — | 入口文件，缺省 `index.js` |
| `icon` | — | 相对插件目录，如 `assets/icon.svg` |
| `permissions` | — | **仅用于安装确认/审计展示，运行时不强制** |
| `configSchema` | — | `{ fields: [...] }` 或 JSON Schema 子集；写配置时按此白名单过滤 |
| `dependencies` | — | 依赖的其他插件 id，缺失则拒绝加载 |
| `providerApi` / `provides` | — | 供应商包专用，普通插件不要写 |

`permissions` 可用值：`prompt` `fs` `net` `shell` `policy` `session` `http` `llm`。

### 2.1 configSchema 字段

`fields[]` 支持 `text` `password` `number` `select` `textarea` `boolean`，以及两种联动字段：

- `segmented`：胶囊分段切换，需提供 `options`，适合 2-3 个短选项（如凭据来源）；
- `provider`：复用「模型供应商」实例。宿主只把「启用且 `apiUrl + apiKey` 完整」的实例注入为
  `options`，可用 `providerTypes` / `providerProtocols` / `excludeProviderTypes` 进一步筛选；
  配置里只保存供应商 id，运行时用 `api.getProviderCredentials(id)` 取凭据。

字段可用 `showIf: { field, equals }` 控制显隐，例如仅在「手动 Key」时显示地址与 Key。

---

## 3. 能力矩阵（PluginApi v4 完整方法）

按用途分组。**「生效方式」一列说明它如何影响运行时**，这是最容易踩坑的地方。

### 3.1 工具与能力包

| 方法 | 版本 | 生效方式 |
| --- | --- | --- |
| `registerToolKit(def)` | v4 | 返回 `ToolKitHandle`；flush 时写入 `PluginRegistry` |
| `registerTool(def)` | v1 | 顶层工具；嵌套 schema 同样限深保留，但无 `loadMode` 门控 |
| `registerRawTool(def)` | v1 | 直接提交 `ToolHandlerDef`，无 schema 生成 |

### 3.2 提示词

| 方法 | 版本 | 生效方式 |
| --- | --- | --- |
| `registerPrompt(def)` | v1 | 语法糖，折算为提示词段 |
| `registerPromptSection(def)` | v2 | 具名段 + `order` + `scope`；同名同作用域冲突**注册期报错** |
| `registerPromptTransform(def)` | v2 | 装配后流水线变换；默认禁止删除 `builtin.*` 段 |

工具包内的 `toolkit.registerPrompt` 会折算成段，且**只有该包本轮为 `eager` 时才注入**。

### 3.3 命令

| 方法 | 版本 | 生效方式 |
| --- | --- | --- |
| `registerCommandProvider(def)` | v1 | 文本型：插入 `[/name:...]` 标签随用户消息落库 |
| `registerLocalCommand(def)` | v2 | 动作型：后端直接执行，不写消息、不建流、**不进 LLM** |

### 3.4 前端

| 方法 | 版本 | 生效方式 |
| --- | --- | --- |
| `registerSlot(reg)` | v1 | `GET /plugins/slots` 消费；产物固定放 `frontend/dist` |
| `registerUiPage(reg)` | v1 | 独立 UI 页面 |
| `registerTheme(reg)` | v1 | 主题 |
| `registerSkin(reg)` | v3 | 富主题（`registerSkin` 是 `registerTheme` 的别名） |
| `registerAttachmentType(reg)` | v1 | 自定义附件类型 |

已消费的 slot 名：`settings`、`main`、`conversation.side.panel`、`overlay`、`shell.titlebar`。

前端公共组件由宿主 `registerUiPrimitives` 全局注册，插件模板可按组件名解析；公共组件的统一出口为 `frontend/src/components/ui/index.ts`。优先复用公共组件及 `--gd-*` token，不复制组件样式。视图切换控件的区别：

- **`GdViewSwitch`**：侧栏「分组 / 目录」同款灰底、表面色滑动选中块。`v-model: string`，`items: { value: string; label: string; icon?: Component }[]`，`size: 'small' | 'medium'`（默认 `medium`）。只发 `update:modelValue`；支持左右方向键循环与焦点转移。选项高度分别为 24px / 26px，容器额外有上下各 2px 内距。适合紧凑的互斥视图、模式切换。
- **`GdTabs`**：带下划线的导航标签。`v-model: string`、`tabs: { name; label; icon? }[]`；标签高 44px。
- **`GdSegmented`**：带单选圆点的选项组，不等同于以上滑动视图切换。

旧 `PluginViewSwitch` 作为兼容包装转发给 `GdViewSwitch`；新代码直接使用公共组件。不要从插件业务目录导入公共原语。

`overlay` 是 **v4 起接线的全局浮层**（`shell.overlay` 为历史别名）：

- 容器固定在视口上、`pointer-events:none`，跨路由常驻；插件根节点必须自己声明
  `pointer-events:auto`，否则可见但不可点。
- 层级走 `--gd-z-plugin-overlay`（默认 120：高于 webview/悬浮聊天，低于命令面板/弹窗/Toast）。
- 注入 props：`{ pluginId, sessionId, host }`；`registerSlot({ props })` 的静态值先合并，
  注入项覆盖同名键。
- `loadMode: "immediate"` 在清单下发后预载脚本，适合常驻浮层；仍建议首次播放等
  重副作用等用户手势。
- Electron 下若浮层可能覆盖标题栏，根节点加 `-webkit-app-region: no-drag`。
- 插件禁用/卸载时宿主卸载组件并移除其 `<Component>.css`；插件仍需自行停止音频、
  清定时器、移除自注入的 `<style>`。
- 跳转到本插件在设置页的 tab 用注入的 `host.openSettings(pluginId)`：tab 路径
  `plugin:<pluginId>:<component>` 由设置页内部维护，插件不要自己拼 `$router`。
  插件需注册 `settings` slot（`meta.label` 必填，否则不进侧栏）；没有注册时只打开设置页首页。

`shell.titlebar` 是 **v6 起接线的标题栏插件图标**：

- 宿主只在标题栏渲染图标按钮，不把入口组件塞进标题栏；`meta.label` 用于 tooltip
  和溢出菜单，图标优先取插件 manifest 的 `icon`。
- 图标放不下时宿主自动折叠为“更多”下拉（图标 + 名称），并始终为窗口拖拽保留空白。
- 点击动作由插件 overlay 通过宿主注入的 `host.registerTitlebarAction(pluginId, handler)`
  注册；overlay 卸载时需要调用返回的注销函数。宿主负责在图标 / 下拉项点击时调用 handler。
- 插件注册示例：
  ```js
  api.registerSlot({
    name: 'shell.titlebar',
    component: 'MyOverlay', // 当前宿主只消费 meta，沿用已有产物即可
    mode: 'single',
    order: 140,
    loadMode: 'lazy',
    meta: { label: '我的插件' },
  })
  ```

### 3.5 前后端通道

| 方法 | 版本 | 生效方式 |
| --- | --- | --- |
| `registerRpc(methods)` | v1 | `POST /plugins/:id/rpc/:method`；方法名 `^[a-z][a-zA-Z0-9_]*$` |
| `registerRoute(def)` | v3 | `/api/v1/plugins/:id/http/<path>`；控制器级 `AuthGuard` |

### 3.6 模型

| 方法 | 版本 | 说明 |
| --- | --- | --- |
| `complete(options)` | v3 | 非流式补全，复用宿主已配置模型 + 用量统计 |
| `completeStream(options)` | v3 | 流式；chunk 已归一化为 `text`/`reasoning`/`finish` |
| `listModels()` | v3 | 可用模型清单 |

### 3.7 智能体与技能

| 方法 | 版本 | 说明 |
| --- | --- | --- |
| `registerAgent(def)` | v4 | 插件专属智能体；普通插件 id 归一化为 `plugin-<pluginId>-<id>`，受信内置系统插件直接使用 `def.id` |
| `registerSkill(def)` | v4.1 | 插件级技能（`provider = plugin:<id>`） |

### 3.8 数据与路径

| 方法 | 版本 | 说明 |
| --- | --- | --- |
| `getPluginDir()` | v2 | 插件安装目录（只读），可能为 `undefined` |
| `getDataDir()` | v2 | 数据目录 `$USERDATA_DIR/plugins-data/<id>`（自动创建、防穿越） |
| `getData()` | v1 | 读取本插件全部配置 |
| `getValue(key, defaultValue?)` | v1 | 读单键（可带默认值） |
| `setValue(key, value)` | v1 | 写单键 |
| `deleteValue(key)` | v1 | 删单键 |
| `getProviderCredentials(providerId)` | v5 | 取启用中的模型供应商凭据（`id/name/type/protocol/apiUrl/apiKey/headers`）；不存在或不可用返回 `null` |
| `getApiVersion()` | v2 | 返回宿主版本（当前 6） |

> **存储位置说明**：`getData()` / `setValue()` 的持久化由宿主固定为
> `$SETTINGS_DIR/plugin:<id>.json`（`SETTINGS_DIR` 即数据根，生产为 `~/.guada`）。
> Windows 上 `:` 不能做文件名，实际会变成 NTFS 备用数据流：
> `<SETTINGS_DIR>/plugin` 文件的 `:<id>.json` 流。不要按普通文件路径写死，
> 也不要只备份那个 0 字节的 `plugin` 文件。
> 需要可写文件时用 `getDataDir()`；凭据只应写入 `getDataDir()`（0600）或通过
> `setValue()` 保存，不要写安装目录、仓库或日志。

### 3.9 进阶

| 方法 | 版本 | 说明 |
| --- | --- | --- |
| `registerHook(def)` | v2 | 白名单 4 事件：`agent.pre_step` `agent.request_error` `turn.stopping` `session.created` |
| `registerWorkSource(def)` | v2.1 | 声明插件 work source；宿主强制 `plugin:<pluginId>:` 命名空间，v1 仅 byte-log/snapshot |
| `startWork(def, sessionId?)` | v2.1 | 登记后台 work，返回 `job-<uuid>` 地址；模型用 `work_read`/`work_list`/`work_stop` 交互 |
| `startJob(def, sessionId?)` | v2.1 | 兼容入口，等价 `startWork({...def, source: "job"})`；不再冒充内置 shell |
| `registerNls(locale, messages)` | v2 | 插件隔离字典，`%key%` 解析 |
| `registerTurnReminderProvider(provider)` | v2 | 每轮提醒注入 |
| `registerWorkspaceProvider(factory)` | v2 | 自定义工作区协议 |
| `registerConnectionType(factory)` | v2 | 远程连接类型 |
| `registerProviderType(card)` | v3 | 供应商类型卡（供应商包用） |
| `registerProtocolAdapter(def)` | v3 | 协议适配器（供应商包用） |
| `registerSpeechEngine(engine)` | v5 | 注册 TTS/ASR 语音引擎；随插件启停联动，密钥由宿主经 runtime 传入 |

供应商类型卡字段与 `bundled-providers/*.yaml` 一致（详见 `docs/provider-packs.md`）。其中
`multiInstance: false` 表示该类型只允许一个实例：已有实例时模板卡显示「已添加」，再次创建会被 409 拒绝；
缺省 `true`。固定 endpoint、凭据由插件自持的供应商包应声明 `false`。

### 3.1 语音引擎（`registerSpeechEngine`）

插件可注册语音引擎，进入 speech 模块的 app 级注册表。宿主**不内置任何后端语音引擎**
（浏览器 TTS 由前端以保留 id `browser` 处理）。引擎只负责「归一化请求 → 上游 → 归一化响应」，
**不得自行读取设置或持久化 API Key**；供应商密钥由宿主根据 `configFields` 解析后通过
`runtime.providers` 传入；手动 Key 可通过 `type: "password"` 字段由宿主保存与脱敏。

```ts
api.registerSpeechEngine({
  id: "my-tts",
  name: "我的 TTS",
  capabilities: {
    tts: {
      voices: [{ id: "v1", name: "音色一" }],
      supportsSpeed: false,
      requiredConfig: [], // 可选；字段级 required 已生效
    },
  },
  configFields: [
    {
      key: "credentialMode",
      type: "select",
      required: true,
      default: "provider",
      options: [
        { label: "使用供应商", value: "provider" },
        { label: "手动 Key", value: "manual" },
      ],
    },
    {
      key: "providerId",
      type: "provider",
      required: true,
      providerTypes: ["deepseek"],
      showWhen: { key: "credentialMode", equals: ["provider"] },
    },
    {
      key: "apiKey",
      type: "password",
      required: true,
      showWhen: { key: "credentialMode", equals: ["manual"] },
    },
  ],
  async synthesize({ text, voice, runtime }) {
    // runtime.providers.providerId = { id, name, type, apiUrl, apiKey, headers }
    // runtime.config.apiKey = 手动 Key（仅手动模式，宿主内存中）
    // return { audio: Buffer, contentType: "audio/mpeg" }
  },
});
```

字段语义：

- `required` 与 `capability.requiredConfig` 取并集，且**只在字段可见时校验**；
- `requiredWhen` 在条件成立时把该字段变为必填（字段本身仍需可见），用于联动必填，
  例如「手动填写 API Key」时必须填写 API 地址；
- `appliesTo` 不匹配或 `showWhen` 不成立时，前端不渲染、后端不校验、不解析 provider；
- `showWhen.key` 必须引用同一引擎 `configFields` 中存在的字段；
- `type: "segmented"` 渲染为胶囊分段切换（适合凭据来源这类 2-3 个短选项），必须提供 `options`；
  选项较多时改用 `type: "select"`；
- 文本字段可声明 `placeholderFrom: "providerBaseUrl"`：设置页会把占位提示替换为按所选供应商
  推导的基地址（`openai` / `openai-response` 用其 `apiUrl`，其它协议只取 origin）；
- `type: "provider"` 字段可用 `providerTypes`（按供应商 type）、`providerProtocols`（按 wire 协议，如
  `openai` / `openai-response`）、`excludeProviderTypes`（排除 type）声明筛选条件；
  **三项都不声明时接受所有已启用且配置了 `apiUrl + apiKey` 的供应商**；
- `type: "password"` 的值在 `/speech/catalog` 中以 `__SPEECH_SECRET_KEEP__` 哨兵下发，
  前端原样回传表示保留旧值。

错误契约：引擎可抛 `Error` 并附加 `code: string` 与 `httpStatus: number`，
宿主按鸭子类型保留具体错误码与状态；无该形状的错误统一 502。

规则：`id` 全局唯一（`browser` 为前端保留 id）；声明 `asr` 必须实现 `transcribe()`，
声明 `tts` 必须实现 `synthesize()`；插件停用后引擎立即从 `/speech/catalog` 消失并拒绝请求。

---

## 4. 工具定义详解

### 4.1 `toolkit.registerTool(def)`

```js
toolkit.registerTool({
  name: "search_thing",              // 全局唯一！跨插件重名无仲裁，先注册者胜
  description: "给模型看的说明，写清何时用",
  inputSchema: z.object({ ... }),    // 推荐：Zod，自动转 JSON Schema + 运行时校验

  execute: async (args, ctx, signal) => {
    // ctx.session：会话上下文（工作区路径等）
    // signal：AbortSignal，长任务要检查
    return "纯字符串最省事";
    // 或结构化：
    // return { content: "...", imageRefs: [...], meta: {...}, isError: false };
  },

  // ── 声明式能力位（如实填写，影响宿主闸门）──
  readOnly: true,                    // 计划模式权限门的唯一依据；缺省 false
  allowedInPlanMode: false,          // 非只读工具在计划模式的逃生舱
  requiresUserInteraction: false,    // 会阻塞等待人类应答（审批/提问）
  exemptFromLargeResult: false,      // 自行管理返回长度，不让宿主裁剪

  display: {
    argsKey: "q",                    // 从参数里取摘要展示
    icon: "search",                  // file/read/write/search/edit/browser/vision/todo/...
    text: { executing: "搜索中", completed: "搜索完成" },
  },
});
```

**返回值三种形态**：

| 形态 | 说明 |
| --- | --- |
| `string` | 最简，直接作为结果文本 |
| `{ content, ... }` | `ToolResultObject`，支持 `images` / `imageRefs` / `meta` / `isError` / `followUpUserInput` |
| 其他对象 | 会被 `JSON.stringify` |

**返回图片**优先用 `imageRefs`（字节已在磁盘）而不是 `images`（base64）：

```js
return {
  content: "已生成 3 张图",
  imageRefs: [{ url: "/abs/path/a.jpg", refType: "local", media_type: "image/jpeg", bytes: 1234, name: "a.jpg" }],
};
```

引擎会把 `imageRefs` 物化进会话图片目录并统一转码（工具图按 150KB 预算），
持久化只落路径指针——**不要在插件里 base64 内联**。

### 4.2 工具包定义 `ToolKitDef`

| 字段 | 说明 |
| --- | --- |
| `id` | 插件内唯一 |
| `name` / `description` | 显示用，支持 `%key%` |
| `loadMode` | `eager`（默认，工具进模型 function list）/ `lazy`（需先 `skill_learn`）/ `none` |
| `enabled` | 默认 `true` |
| `activator` | 告诉模型何时加载本包 |
| `handler(ctx)` | 运行时决定 `loadMode`（如子代理会话返回 `none`） |
| `onLoad(toolkit)` | 在这里注册工具/提示词/技能 |
| `requiresAnyKits` | `["pluginId:kitId"]`，OR 语义；全不可用则整包消失 |
| `visibleTo` | `["self"]` = 仅本插件注册的智能体可见 |
| `governance` | `"self"` 自治理；**外部插件声明会被静默剥离** |

### 4.3 `ToolKitHandle`

`registerTool` / `registerRawTool` / `registerPrompt` / `registerSkill`，
以及只读属性 `id`、`name`。

---

## 5. 提示词段

```js
api.registerPromptSection({
  name: "my-plugin.usage",   // 不得以 builtin. 开头
  order: 1000,               // 越小越靠前；内置段在 0 附近，插件建议 1000+
  scope: "global",           // global | agent | session
  text: "…",                 // 也支持 (ctx) => string（v6 同理）
  visibleTo: ["self"],       // 可选：仅本插件智能体可见
});
```

---

## 6. HTTP 路由

```js
api.registerRoute({
  method: "GET",              // GET|POST|PUT|DELETE|PATCH|ALL
  path: "hello/:name",        // 相对命名空间，支持 :param 与末尾 *
  handler: async (req, res, ctx) => {
    // ctx: { pluginId, params, query, body, dataDir, method, url, headers }
    res.json({ hi: ctx.params.name });
  },
});
```

- 对外 URL：`/api/v1/plugins/<id>/http/<path>`
- **全局 `AuthGuard`**：需要登录态。`<img>`/`<iframe>` 等标签的请求由浏览器自动携带
  HttpOnly 会话 Cookie（同源），**不要**再往 URL 里拼 `?token=`（已不支持）
- 插件禁用后立即 404；卸载清空

---

## 7. 已知陷阱（务必先读）

这些是行为反直觉、或历史上文档与实现不一致的地方。

### 7.1 已修复（v4 起行为已变，旧经验不再适用）

| # | 曾经的陷阱 | 现在的行为 |
| --- | --- | --- |
| 1 | `entries` 字段无效 | ✅ **已支持**：`entries.backend` 优先于 `main`；`entries.frontend` 作为前端产物目录（缺省 `frontend/dist`），由 `/plugins/slots` 的 `assetDir` 下发给前端 |
| 2 | 顶层 `registerTool` 丢嵌套 schema | ✅ **已修复**：复用工具包的限深展平器（3 层），数组元素与子对象形状保留，与 `toolkit.registerTool` 结果一致 |
| 3 | 本地命令不跟随启停 | ✅ **已修复**：插件禁用后命令不再列出、不可执行；内置命令（无 `pluginId`）不受影响 |

### 7.2 仍然存在

| # | 陷阱 | 实际行为 |
| --- | --- | --- |
| 4 | `governance: "self"` 对外部插件被剥离 | 只有内建插件能自封；外部插件声明无效（静默） |
| 5 | **工具重名无仲裁** | 跨插件同名工具，先注册者胜、后者不可达。命名请带插件前缀 |
| 6 | 插件无沙箱 | 与后端同进程、同权限；`permissions` 不构成隔离 |
| 7 | `category:"system"` 可被伪造 | 普通外部插件不会被拦（供应商包会被降级）；市场侧会拒收 |
| 8 | 旧式 `parameters` 字段**默认全必填** | 用 `parameters` 手写 schema 时，可选字段必须显式 `required: false` |
| 9 | Zod `.default()` 会进 `required` | Zod v4 的 `z.toJSONSchema` 把带默认值的字段列为必填。用 `.optional()` + 代码兜底，**不要指望宿主修正** |
| 10 | 大结果会被裁剪 | >20000 tokens 且未声明 `exemptFromLargeResult` 时落盘并只回预览 |
| 11 | `dangerLevel` 无消费方 | 不拦截、不分级，别指望它做安全控制 |
| 12 | 技能卸载清理放 `onUnload` | 放 `onStop` 会导致禁用后永久消失 |
| 13 | `registerAgent.toolkits` 在 flush 时定格 | 之后新增的工具包不会追溯纳入该智能体 |
| 14 | RPC 有 `AuthGuard` | 启用态下任何登录用户都能调用；敏感逻辑仍需在 handler 内自查 |

---

## 8. 测试与验收

宿主仓库内：

```bash
cd backend-ts
pnpm test                                    # 全部
npx jest src/modules/plugins --silent        # 插件内核
```

插件仓库内（自带 node:test，无需依赖宿主）：

```bash
node --test test/*.test.js
```

**上线前必查**：

- [ ] `manifest.id` 合法且与目录名一致
- [ ] `apiVersion` ≤ 宿主（当前 6）
- [ ] 工具名不与内置工具（`web_search`、`read`、`write`…）冲突
- [ ] `readOnly` / `allowedInPlanMode` 如实声明
- [ ] `onLoad` 无 I/O；`onStart` 才建连接
- [ ] 数据只写 `getDataDir()`，不写安装目录；凭据只走 `getDataDir()`（0600）或 `setValue()`
- [ ] 单测覆盖：参数校验失败、空结果、外部依赖失败降级

---

## 9. 相关文档

| 文档 | 内容 |
| --- | --- |
| 本文 | 唯一权威入口 |
| [`plugin-agents.md`](./plugin-agents.md) | 插件专属智能体（v4）设计细节 |
| [`plugin-capability-packs.md`](./plugin-capability-packs.md) | 能力包/技能门控（v4.1） |
| [`plugin-market/registry-guide.md`](./plugin-market/registry-guide.md) | 上架官网市场的流程与要求 |
| [`technical-debt.md`](./technical-debt.md) | 已知设计缺口 |

> `plugin-market/third-party-plugin-api.md`（v2）与 `plugin-market/plugin-api-v3.md`（v3）
> 是历史文档，**版本已过时**，仅作演进参考；冲突时以本文为准。
