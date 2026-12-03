---
status: current
verified: 2026-12-03
verified-at: 04e14b33
covers: backend-ts/src/modules/llm-core/, backend-ts/bundled-providers/
---

# 多模型管理（llm-core）

核心原则：**供应商即数据**。供应商实例、模型目录、思考档位的权威来源是 `providers/*.yaml` 文件，不是数据库表，也不是代码里的 provider 类。代码层只保留「wire 协议适配器」这一件事。

> 字段级 schema 以 [`backend-ts/bundled-providers/README.md`](../backend-ts/bundled-providers/README.md) 为准——
> 那里是唯一完整说明，本文只讲结构。供应商包（插件化接入）见 [provider-packs.md](provider-packs.md)。

## 1. 架构

```
llm-core/
├── provider-file.store.ts              → providers/*.yaml 读写、chokidar 热加载、原子写
├── bundled-catalog.service.ts          → bundled 类型卡 + 插件类型卡合并
├── provider-contribution.coordinator.ts→ 插件贡献的原子提交与启停联动
├── adapter-registry.service.ts         → wire 协议注册表（单例）
├── adapters/                           → openai / openai-response / anthropic / gemini / mock
├── llm.service.ts                      → 唯一运行时 seam（流式 + usage 采集 + 超时）
├── model-capability.service.ts         → 能力判定（上下文窗口 / 工具 / 思考）
├── model-preset-library.ts             → 按模型名的内置目录（预设回退）
├── thinking/                           → 思考档位拼装（含 CEL 表达式求值）
├── media-budget.ts / tool-image-expansion.ts / tool-pairing.guard.ts
└── types/                              → LLMCompletionParams / StreamChunk
```

`providers/` 目录解析：`PROVIDERS_DIR` → Electron 注入的 `~/.guada/providers`；启动时从 `bundled-providers/` **补种**（已存在不覆盖），并做一次性 DB→文件迁移。

## 2. 供应商实例（YAML）

每个文件 = 一个供应商**实例**，文件名（去 `.yaml`）即实例 id，同时是模型 id 前缀：`{实例id}:{模型名}`，例如 `openai:gpt-4o`。

```yaml
id: openai
type: openai            # 类型键，决定协议默认值与展示信息
name: OpenAI
enabled: true
protocol: openai        # wire 协议
apiUrl: https://api.openai.com/v1/
apiKey: sk-xxx          # 明文存储
thinking:
  style: thinking-toggle
models:
  - modelName: deepseek-v4-pro
    modelType: text     # text | embedding | image
    config:
      contextWindow: 1000000
      maxOutputTokens: 384000
      features: [tools]
    thinkingEfforts: [none, high, max]
```

- **同一 `type` 可建多个实例**（不同 key / 不同网关）。
- **id 一旦被会话、智能体、知识库引用就不可改名**：改名 = 删旧建新，旧引用失效。
- `enabled: false` 的实例不进入模型选择器，调用直接报错。
- 内置类型卡见 `backend-ts/bundled-providers/`（openai / anthropic / azure-openai / deepseek / google / groq / minimax / 阿里百炼 / 百度千帆 / custom …）。

## 3. 协议适配器

`AdapterRegistry` 是**动态注册表**，不是硬编码分支：

| 内置协议 | 说明 |
|---|---|
| `openai` | chat completions 风格 |
| `openai-response` | OpenAI Responses API 风格（信封不同，报文语义同源） |
| `anthropic` | Messages API，含 extended thinking signature 回传 |
| `gemini` | generateContent |
| `mock` | 测试用 |

- 「协议名 + 内置 type」是保留位，插件覆盖会被拒绝。
- 插件可通过 `PluginApi.registerProtocolAdapter()` 贡献新 wire 协议（如 Ollama 原生协议），由 `ProviderContributionCoordinator` 做原子提交与启停联动。
- **`thinking.style` 只表达供应商方言，报文信封由 `protocol` 决定**：声明 `thinking-toggle` 的实例在 `openai-response` 协议下自动升级为 `reasoning.effort` + `thinking:{type}` 拼法。

## 4. 思考档位

一个模型能不能思考，**由它声明的档位唯一表达**——空菜单/未声明即不能思考（不发参数、不回传推理内容、UI 不显示控件）。这是为了避免「任意模型白得档位」导致的上游 400。

档位声明链（后者回退）：

```
模型条目 thinkingEfforts  >  实例 provider 级 thinking.defaultEfforts  >  preset 目录（按模型名）
```

`catalog-lint.spec.ts` 会拦截漏声明的条目。档位词表是中立的（`none / low / medium / high / max` 等），由适配器翻译成各家方言（`reasoning_effort` / `thinking.budget_tokens` / `thinkingConfig` …），思考档位差异不再侵入业务层。

## 5. 模型解析与配置层级

| 层级 | 优先级 | 说明 |
|---|---|---|
| 会话级 | 高 | 创建会话时固定写入 `session.modelId` |
| 智能体级 | 中 | 会话未绑定时兜底；新建会话按此继承 |
| 全局默认 | **无** | 已移除。两者都没有则返回 `MODEL_REQUIRED` |

两者都不可用时 **fail-loud**：抛 `MODEL_NOT_RESOLVED`，不静默换模型。历史未绑定模型的主会话在启动时回填（智能体模型优先，其次第一个可用文本模型）。

## 6. Token 与上下文窗口

- **真值锚点是 provider 返回的 usage**（`promptTokens` / `completionTokens` / `cachedTokens.read|written|missed`），本地计数只做估算、投影与兜底。
- 本地 tokenizer 统一 **tiktoken**（`o200k_base`；gpt 家族用 `cl100k_base`），失败回退 `chars/4`。中文会被多算，因此压缩门控偏保守——这是有意为之。
- 不存在 `@huggingface/tokenizers` 依赖，那是旧实现。
- 上下文预算见 `media-budget.ts`（图片/媒体负载单独计量，有字节预算）。

## 7. 超时与错误

| 情况 | 处理 |
|---|---|
| 流内空闲 | 默认 120s 空闲超时（`SK_SYS_LLM_IDLE_TIMEOUT_MS` 可配） |
| 请求总时长 | 默认 600s 硬截止（`SK_SYS_LLM_REQUEST_TIMEOUT_MS` 可配） |
| 上游断流 / 响应失败 | 抛类型化错误（`UpstreamStreamTruncatedError` / `UpstreamResponseFailedError`），交由 Core Stream Recovery 决定重试或终止 |
| 超时 | `UpstreamTimeoutError` |
| 上下文过长 | 触发压缩后重试（压缩订阅 `agent.pre_step`） |
| 未支持的协议 / 已禁用实例 | `UnsupportedProtocolError` / `ProtocolDisabledError` |

## 8. 历史：已退役的旧架构

2026-09 之前的结构（`ProviderHubService` 注册中心 + 17 个 `LLMProvider` 子类 + `OpenAIAdapter`/`AzureOpenAIAdapter`/`GoogleAdapter`/`OllamaAdapter`）**已整体删除**。若在旧文档或旧 PR 里看到这些名字，按本节理解即可，不要照其描述改代码。
