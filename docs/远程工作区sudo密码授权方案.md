# 远程工作区 sudo 密码授权方案

> 状态：已实施（guada-agent 0.8.0 + 后端 + 前端）。
> 目标：AI 在远程工作区执行 `sudo` 时，由**本地界面**弹出授权卡输入密码；
> 密码不进入 AI 上下文、对话记录、日志或远端磁盘。

## 1. 背景与结论

远程工作目录（SSH / Docker / WSL）的命令由 `guada-agent` 在目标端以 `sh -c` 执行，
且三条链路都**不分配 PTY**（`ssh-stdio-transport.ts` 不请求 PTY、`docker exec -i`、
`wsl.exe --exec`）。`sudo` 在没有终端时既读不到密码，也没有 askpass 助手，只会报
`sudo: no tty present and no askpass program specified`；此前的绕法是"连接时直接用 root"。

`sudo` 官方支持 `SUDO_ASKPASS`：**没有终端**或使用 `-A` 时，sudo 会执行该环境变量
指定的助手程序读取密码。远端链路正好无 tty，因此机制成立；缺的只是"助手如何把
请求实时转回本地界面"，由 agent 的本地 Unix socket 补齐。

## 2. 总体链路

```
AI: run_command(workspace="prod", command="sudo systemctl restart nginx")
  │
  ▼
shell.plugin.runRemoteCommand → AgentWorkspaceProvider.execute(onAskpass)
  → RemoteAgent.executeRaw(reqId) → RPC execute
      │ agent 侧 cmd.Env（先剔除同名键）：
      │   PATH=<agentdir>/shims:$PATH
      │   SUDO_ASKPASS=<agentdir>/.askpass/askpass-<reqId>.sh
      │   GUADA_EXEC_ID=<reqId>
      ▼
  sh -c "sudo …" → <shims>/sudo → /usr/bin/sudo -A
      │ 无 tty → 执行 SUDO_ASKPASS
      ▼
  askpass 脚本 → guada-agent askpass --socket … --exec <reqId>
      │ Unix socket（目录 0700 / socket 0600）
      ▼
  agent push {event:"askpass", requestId, execId, prompt}
      ▼
  RemoteAgentManager 按 execId 找到本次 execute 的 onAskpass
      ▼
  shell.plugin → AskService.requestSudoPassword
      ▼
  ask_requested（WS）→ SessionCards：密码框 + 拒绝 + 本轮不再询问
      ▼
  POST /chat/respond → AskService → RPC askpassRespond {password}
      ▼
  agent socket 回包 → helper stdout → sudo 读取 → 命令继续
```

## 3. 密码生命周期

| 位置 | 形态 | 生命周期 |
|---|---|---|
| 前端密码框 | DOM/组件 ref | 提交成功后立即清空；不进 Pinia 持久化 |
| HTTP/WS 应答 | `answers[].custom` | 一次性请求 |
| AskService / InteractionWaitService | Promise 结果 | 请求结束即释放 |
| 审计 `ask/answered` | `custom: "********"` | 仅占位符，**不含明文** |
| RPC `askpassRespond` | 参数 | 请求结束即释放；不打印 |
| agent pending 表 | 内存 | 应答/取消/断开即删除 |
| helper / sudo | 进程内存 | 退出即释放 |
| 远端磁盘 / 环境变量 | **无** | `SUDO_ASKPASS` 只是脚本路径 |

## 4. agent 侧（0.8.0）

新增 `guada-agent/askpass.go`（POSIX；Windows 为桩）：

- **Unix socket 服务**：`<tmp>/guada-agent-<uid>/agent-<pid>.sock`，目录 0700、
  socket 0600；每个连接读一行 `{execId, prompt}`，生成不可预测的 `requestId`，
  push 后端，等待 `askpassRespond`，回写 `{ok, password}` / `{ok:false, error}`。
- **`askpass` 子命令**：helper 连接 socket、发请求、把密码写到 stdout（sudo 读取）；
  失败写 stderr 并 exit 1。`main.go` 在 `flag.Parse` 之前分流。
- **per-exec 助手脚本**：`<agentdir>/.askpass/askpass-<execId>.sh`（0700），
  内容只有 agent 路径、socket 路径与 exec id；放在 agent 目录（非 `/tmp`）避免 noexec。
- **`sudo` 垫片**：`<agentdir>/shims/sudo`（0700）→ `exec <real sudo> -A "$@"`。
  真实 sudo 路径在注入 PATH 前解析，避免自递归；绝对路径调用 `/usr/bin/sudo`
  时仍由 `SUDO_ASKPASS` + 无 tty 兜底。
- **env 注入**：`buildExecEnv` 先剔除旧 `PATH`/`SUDO_ASKPASS` 再追加，避免重复键。
- **清理**：前台完成/超时、后台 `finishProcess`、`cancel` 都清理脚本并拒绝 pending；
  启动时清理残留脚本；连接断开/进程退出拒绝全部待答。
- **无超时**：与审批语义一致（等待用户应答），仅 30 分钟防御性超时。

## 5. 后端

- **RPC 路由**：`RemoteAgentManager` 在每条连接上注册一次 `rpc.onPush("askpass")`，
  按 `execId` 查 `CachedAgent.askpassHandlers` 路由到发起该次 execute 的工具回调；
  未命中/回调抛错/返回 null → `askpassRespond {denied:true}`（fail-closed）。
- **`executeRaw`**：新增 `onAskpass`，发送 execute 前登记回调、`finally` 注销；
  后台命令保留回调 30 分钟（响应之后仍可能触发 sudo）。
  `reqId` 改为 `exec-<ts>-<uuid12>`，避免并发碰撞。
- **版本门禁**：`MIN_SUDO_ASKPASS_AGENT_VERSION = "0.8.0"`；旧 agent 不登记回调，
  保持原行为（sudo 失败）。
- **AskService.requestSudoPassword**：构造 `cardKind:"sudo-password"` + `secret:true`
  的密码卡；密码**不 trim**；`remember` 写入 `sudoPasswordMemory`；
  拒绝/空答案 → `AskDeniedError`。
- **审计脱敏**：`AskRequest.secret` 为真时，`ask/answered` 的 `custom` 落库为 `********`。
- **本轮记忆**：`sudo-password-memory.ts`，key = `sessionId::connectionName`；
  只在内存、TTL 30 分钟、`beginTurn` 清空；同一连接 10 秒内二次请求视为密码错误，
  清缓存并重新弹卡。
- **工具层**：`shell.plugin.handleRemoteAskpass` 先查 `hasAnswerSurface()`；
  bot / 子代理 / 前端未连接 → 直接返回 null（不挂起）。拒绝不中断 execute RPC，
  让 sudo 失败并把原因写进命令输出。

## 6. 前端

复用现有内联审批卡（`SessionCards.vue`），新增：

- `AskQuestion.inputType === "password"` → `<input type="password" autocomplete="new-password">`；
  密码输入**不 trim**。
- `rememberLabel` → 「本轮内后续 sudo 不再询问」复选框，答案带 `remember: true`。
- 提交成功后清空本地 `answers` / `customText`，密码不在组件状态里滞留。

卡片的 kind 仍是 `approval`（徽章"需要审批"），标题由后端下发"需要 sudo 密码"。

## 7. 安全边界与已知限制

- 密码不进命令字符串、环境变量、远端磁盘、日志、JSONL 审计、AI 上下文。
- socket 目录 0700 / socket 0600 / per-exec 脚本 0700；仅当前系统用户可访问。
- 无人可应答（bot / 子代理 / 前端断开）→ fail-closed，命令立即失败。
- 「本轮内不再询问」是**内存态**：进程重启失效、下一轮清除；同一连接 10 秒内
  二次请求按密码错误处理。
- 密码走与登录密码相同的 UI 通道（Electron localhost HTTP/WS）；
  远程 Web 访问应启用 HTTPS（现状约束）。
- 该提示不受命令策略 / `danger-full-access` 影响：它是凭据请求，不是策略审批。
- **不做**：`su` / `doas` / `pkexec`；密码持久化（磁盘/钥匙串）；机器人/移动端审批
  sudo；Windows 远端（agent 侧 POSIX-only）。
- `sudo -S` 不特殊处理：垫片追加 `-A` 后 sudo 会报参数互斥，去掉 `-S` 重试即可。

## 8. 发布与回滚

- agent 版本 `0.8.0`：`cd guada-agent && make all && ./release.sh v0.8.0`，
  更新 latest 元数据；后端门禁 `>= 0.8.0`。
- 未升级的远端：不安装 shim、不注册 askpass，行为与升级前完全一致。
- 回滚：本特性是纯增量——agent 不启动 askpass 服务即恢复旧行为；
  后端/前端新增字段对旧帧均为可选，不影响既有审批卡。

## 9. 测试

- `guada-agent`：`go test ./...`（socket 往返、拒绝、断开、env/脚本清理、shim 内容）。
- 后端：`ask.service.spec.ts`（密码卡/脱敏/拒绝/记忆）、`sudo-password-memory.spec.ts`、
  `agent-version.spec.ts`、`remote-workspace-agent-manager.spec.ts`（execId 路由、
  未命中拒绝、回调注销/后台保留）、`agent-workspace-provider.spec.ts`（版本门禁）。
- 手工 E2E：SSH Linux 非 root 工作区执行 `sudo id`（正确/错误密码、拒绝、停止、
  多 sudo、后台、Docker/WSL、子代理 fail-closed）；检查 JSONL 中仅有 `********`。
