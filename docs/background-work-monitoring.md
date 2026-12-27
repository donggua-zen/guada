# 后台任务监控提示词中英对照

模型可以按需多次检查同一个任务。检查前先判断，下一次读到的数据会影响哪一步操作，或者能回答用户的什么问题。只需要最终结果时，优先使用完成通知。

## 通用规则

英文摘自 [Work 提示词](../backend-ts/src/modules/work/work.prompt.ts) 和 [Work 工具说明](../backend-ts/src/modules/work/work.plugin.ts)。运行时只注入英文，中文供维护时核对。

| 场景 | 中文 | English |
| --- | --- | --- |
| 启动和运行中回执 | 用户需要进度，或及时干预可能有帮助时，主动检查。避免高频轮询。 | Check progress for user updates or when intervention may help. Avoid rapid polling. |
| 还有其他工作 | 继续处理互不依赖的工作。优先通过完成通知获取最终结果。 | Continue independent work. Prefer completion notices for final results. |
| 可以主动监控的情况 | 用返回的任务或会话 ID 调用 `work_read`，了解进度、服务是否就绪、是否需要输入或是否可能停滞。即使有自动通知，用户要求监控或及时干预有价值时，仍应主动检查。 | Use work_read with the returned job or session id for progress updates, readiness checks, pending input or suspected stalls. Even with notifications, monitor proactively when requested or when early intervention matters. |
| 检查间隔 | 根据预计耗时、进度和风险选择间隔。需要等结果才能继续时，用 `wait_ms` 安排下一次检查。进展稳定时拉长间隔，异常变慢时提早检查。 | Choose intervals based on expected duration, progress and risk. When blocked, use wait_ms between checks. Lengthen intervals as progress stabilizes and check sooner if it slows unexpectedly. |
| 避免空转 | 避免高频轮询、反复短等待和用 Shell 循环休眠。 | Avoid rapid polling, repeated short waits and shell sleep loops. |
| 主会话结束本轮 | 只剩明确会自动通知的结果，且无需继续监控时，简述待完成事项并结束本轮。收到通知后会话会恢复。 | When only a promised completion notice is pending and no monitoring is needed, briefly state what remains and end this turn. The notice will resume the session. |
| 子代理的本地进程 | 结束本轮会停止子代理的本地后台进程。优先前台执行。对必须完成的本地任务，保持当前回合，用有时限的 `work_read` 等待，直到完成或需要干预。 | Ending your turn stops your local background processes. Prefer foreground execution. For required local jobs, stay in this turn and use bounded work_read waits until they finish or need intervention. |
| 读取输出 | Shell 日志增量返回，首次读取尾部。传输任务每次返回最新快照。子代理和委派会话在结束前可能只返回部分进展。 | Shell logs are incremental (first read returns the tail). Transfers return a fresh progress snapshot. Sub-agent and delegated session reads can contain partial updates until the turn ends. |
| 等待超时 | 活跃任务完成或达到等待时限后，读取当前输出。等待超时后任务仍会运行。 | For active jobs, wait_ms waits for completion or the chosen interval, then reads the current output. A timeout leaves the job running. |
| 没有可靠通知 | 如果不能保证收到通知，根据需要再次查询结果。 | If no notice is guaranteed, check back as needed for the result. |
| 恢复的会话 | `wait_ms` 可能立即返回。需要多次检查时应留出间隔。不能保证自动通知。 | Recovered session. wait_ms may return immediately. Space out any necessary checks. Automatic notification is not guaranteed. |
| 核实结果 | 直接使用完成通知中的结果或日志。按提示补取缺失的输出，验证后再报告成功。 | Use the result or log in a completion notice directly. Recover missing output as directed and verify the result before claiming success. |

## 下载、命令与委派

| 场景 | 中文 | English |
| --- | --- | --- |
| [远程传输](../backend-ts/src/modules/remote-workspace/remote-workspace.plugin.ts) | 传输通常在 5 分钟后转入后台。若长任务从一开始就需要监控，设置 `background=true`。 | Transfers normally switch to background after 5 minutes. Set background=true for long transfers that need monitoring from the start. |
| [传输回执](../backend-ts/src/modules/remote-workspace/remote-transfer.service.ts) | 按需用 `work_read` 查看已传字节、速度和预计剩余时间。检查之间留出间隔，避免重复发起正在运行的传输。 | Use work_read for bytes transferred, speed and ETA when needed. Space out checks and do not re-issue an active transfer. |
| 下载测速 | 长传输应尽早检查，比较不同时间的已传字节数。有速度和预计剩余时间时一并参考。若有“没有进展”警告，优先采信该警告，避免被先前的速度误导。 | For long transfers, check early and compare bytes transferred over time. Check speed and ETA when available, but prioritize a "no progress" warning over an earlier rate. |
| 疑似停滞 | 单次超时或日志安静都不足以判定卡死。若进度停滞超出预期，先排查报错、连接和待输入状态，再决定是否重试或停止。 | A timeout or quiet log alone does not prove a stall. If progress stays flat longer than expected, investigate errors, connectivity or pending input before retrying or stopping. |
| [Shell](../backend-ts/src/modules/shell/shell.plugin.ts) | 对受管任务，用 `work_read` 查看就绪信号、输入提示或疑似停滞。命令没有输出时也可能正在正常执行。 | For managed jobs, use work_read to check readiness, input prompts or suspected stalls. A quiet command may still be making progress. |
| [子代理](../backend-ts/src/modules/sub-agent/sub-agent.plugin.ts) | 将中间消息视为阶段性进展。只需要最终回复时，由通知恢复会话。 | Treat interim updates as provisional. If only the final reply is needed, let the notice resume the session. |
| [个人助理](../backend-ts/src/modules/personal-assistant/personal-assistant.prompt.ts) | 优先通过完成通知获取结果。用户询问或延迟可能需要处理时检查进度。 | Prefer completion notices for results. Check progress when the user asks or a delay may need attention. |
| [委派未注册或服务重启](../backend-ts/src/modules/personal-assistant/butler/butler.skill.ts) | 重启后或收到 `work=-` 时，按需用 `inspect_session` 或 `read_transcript` 查看原会话。再次委派前先确认原任务状态。 | After a restart or if `work=-`, check the existing session with `inspect_session` or `read_transcript` as needed. Verify its status before delegating again. |

## 下载示例

以下时间和数据仅用于演示。检查间隔由模型按任务情况选择，后端没有新增定时器。

| 观察 | 下一步 |
| --- | --- |
| 启动时返回任务地址，已传 0 MB | 记录地址。需要尽早确认启动时，可用同一地址调用 `work_read`，例如设 `wait_ms=15000`。 |
| 15 秒后已传 120 MB，45 秒后已传 360 MB | 这 30 秒内平均速度约为 8 MB/s。若速度稳定，拉长检查间隔或继续其他工作。 |
| 之后已传字节不再增长，出现 `no progress for` | 即使上次采样的速度仍大于零，也要核查连接、错误和是否等待输入。保留原任务，避免重复传输。 |
| 读到终态，或收到完成通知 | 查看最终状态与输出，按任务要求验证文件。直接读到终态后，无需再等相同通知。 |

`wait_ms` 省略或设为 0 时立即读取，单次最长 600000 毫秒。它在任务结束或等待到期时返回，新日志不会提前唤醒它。[传输进度采样器](../backend-ts/src/modules/remote-workspace/transfer-progress.ts) 的停滞提示来自已有的进度数据，具体检查时机不由该阈值决定。
