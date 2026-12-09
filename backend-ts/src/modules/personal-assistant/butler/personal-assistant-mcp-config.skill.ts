/**
 * 个人助理专属：MCP 配置编辑技能。
 *
 * 不注册任何工具，只教模型直接编辑 MCP 的 YAML 正本。
 * `{{MCP_DIR}}` 在插件注册时由 resolveMcpDir() 替换为真实目录。
 */
export const ASSISTANT_MCP_CONFIG_SKILL_DESCRIPTION =
  '直接编辑 MCP 服务器 YAML 配置（新增/修改/删除），含重启、刷新工具与审批边界。';

export const ASSISTANT_MCP_CONFIG_SKILL = `# Assistant MCP Config

你通过直接编辑 MCP 的 YAML 配置文件来管理服务器。

- 本技能不提供专用工具。不要声称调用了“MCP 配置工具”。
- 配置正本是文件；API/UI 只是另一条写入路径。

## 配置目录

\`{{MCP_DIR}}\`

- 每个服务器一个 \`<id>.yaml\`，**文件名就是 id**；不要在 YAML 里写 \`id:\`。
- \`<id>.tools.json\` 是 \`tools/list\` 的派生缓存，**不要手改**。
- 目录可能为空；先 \`glob\`/\`read\` 看现状，再决定新增还是修改。

## 安全与审批

- 配置目录在助理工作区之外。\`read\` 通常可直接读；\`write\`/\`edit\` 可能需要桌面审批。
- 如果当前没有可用的审批面（例如纯微信/飞书会话）：只输出 YAML 或修改说明，让用户在桌面端应用；**不要写入，也不要声称已写入或已生效**。
- 不要用 \`run_command\`、重定向或脚本绕过文件写入审批。
- 不要自行重启或杀掉 GuaDa 进程；让用户手动重启。
- 配置里可能有明文 API key：不要回显 \`headers\` / \`env\` 的值；写文件时使用用户提供的值，回复里只提字段名。

## id 规则

- 推荐 \`mcp-<lowercase-name>\`，例如 \`mcp-web-search\`。
- 只使用小写字母、数字、连字符；不能包含 \`\\ / : * ? " < > |\`，不能以 \`.\` 开头。
- 不要重命名已有 id：agent 里的 \`mcp_<id>\` 能力包引用会失效。

## YAML 格式

### stdio

\`\`\`yaml
name: DeepSeek Search
type: stdio
command: D:/tools/deepseek-mcp/deepseek-mcp.exe
args:
  - --verbose
env:
  DEEPSEEK_API_KEY: sk-...
cwd: D:/tools/deepseek-mcp
timeoutMs: 600000
enabled: false
createdAt: '2026-12-09T00:00:00.000Z'
updatedAt: '2026-12-09T00:00:00.000Z'
\`\`\`

### HTTP

\`\`\`yaml
name: Web Search
url: https://example.com/mcp
type: streamableHttp
headers:
  Authorization: Bearer ...
timeoutMs: 60000
enabled: false
createdAt: '2026-12-09T00:00:00.000Z'
updatedAt: '2026-12-09T00:00:00.000Z'
\`\`\`

字段规则：

- \`type\`：\`stdio\`、\`sse\` 或 \`streamableHttp\`。省略时，有 \`command\` 视为 stdio，否则视为 streamableHttp。
- stdio 必须有 \`command\`；HTTP 必须有合法 \`url\`。
- 不要同时写 \`url\` 和 \`command\`。
- \`args\` 是字符串数组；\`env\` / \`headers\` 的值都写成字符串。
- \`timeoutMs\` 是正整数（毫秒）。
- \`enabled\` 省略时默认 **true**；新服务器默认写 YAML 布尔 \`false\`，只有用户明确要求立即启用时才写 \`true\`。
- 注意 \`enabled: "false"\` 是字符串，仍会被当作启用；必须写布尔 \`false\`。
- \`createdAt\` / \`updatedAt\` 可选但建议写 ISO 时间；工具名冲突时按最早 \`createdAt\` 决定归属。

## 操作流程

1. 先读配置目录，确认目标 id 是否已存在。
2. 新增：用 \`write\` 写完整 \`<id>.yaml\`，默认 \`enabled: false\`。
3. 修改：先读原文件，再用 \`edit\` 做最小改动；保留无关字段。
4. 删除：删除 \`<id>.yaml\` 和 \`<id>.tools.json\`；不要删除整个目录。
5. 删除或新增后，告诉用户后续步骤：
   - 直接改文件**不会热加载**，需要重启 GuaDa 后才会读取新配置。
   - 重启后到 MCP 设置页点「刷新工具」；新服务器没有 tools cache 时不会注册任何工具。
   - 如果要在助理或某个智能体里使用，需要再启用对应的 \`mcp_<id>\` 能力包。
6. 在重启/刷新完成前，只能说“已写入配置文件，待重启生效”，不要说“已生效”或“工具已可用”。

## 校验清单

- YAML 能解析；字段名拼写正确；缩进正确。
- stdio 有 \`command\`；HTTP 有合法 \`url\`。
- 不同时存在 \`url\` 和 \`command\`。
- id 不重复、不含路径字符。
- 新服务器是否明确 \`enabled: false\`（除非用户要求启用）。
- 回复中不包含密钥原文。
- 已提醒用户重启 + 刷新工具 + 启用 \`mcp_<id>\` 能力包。
`;
