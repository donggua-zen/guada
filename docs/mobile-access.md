---
status: current
verified: 2026-12-03
verified-at: 5938d26c
covers: backend-ts/src/modules/mobile-access/
---

# 移动访问（局域网 / 公网 relay 代理 / 旧 SSH 隧道）

移动访问让手机、平板等设备通过浏览器远程控制本机 GuaDa（对话、文件、终端等）。
入口在 **设置 → 移动访问**，以及侧边栏用户中心旁的手机图标（远程控制弹窗）。

## 安全前提（强制）

- 开启局域网或公网访问前，**必须先设置访问密码**（设置 → 安全设置）。
- 未设密码时开启会被后端拒绝；已开启时**禁止取消密码**（需先关闭移动访问）。
- 应用启动时还会兜底检查：若配置文件为开启状态但账户无密码，会自动关闭全部入口并提示。
- 外部设备通过密码登录，登录后拥有与桌面端相同的权限（包括终端与文件操作），
  请仅在可信网络/服务器上开启。

### 密码强度策略

- **所有密码**：至少 8 位，且包含「字母 / 数字 / 符号」中的至少 2 类；常见弱密码
  （如 `password123`、`12345678`）与包含用户名的密码会被拒绝。
- **公网访问开启期间**：设置或修改密码还要求至少 12 位、字母/数字/符号三类齐全。
  该强度检查只在设置/修改密码时用明文校验一次。
- 密码校验大小写不敏感，因此大写字母不额外增加强度，策略按三类字符计算。
- 不保存强度快照，也不会在开启入口或启动时对存量密码做二次判断——避免状态陈旧
  导致「改了密码仍被拦截」。旧密码是否够强由用户自行判断，公网开启后的任何密码
  修改都必须满足高强度。

## 局域网访问

1. 设置 → 移动访问 → 打开「允许局域网设备访问」。
2. **重启应用**（设置页提供「立即重启应用」按钮）——监听地址在进程启动时决定。
3. 手机连接同一个 Wi-Fi，打开设置页展示的地址，例如 `http://192.168.1.10:3000/`。

说明：

- Linux/macOS 需放行防火墙对应端口；Windows 首次监听时可能弹出防火墙授权，请允许
  （仅专用/私有网络需要）。
- **开发模式（Vite）**：局域网与公网入口都直接指向 Vite dev server 的 `5173`，
  手机端享受热重载，无需先构建前端；设置页/弹窗展示的地址就是 `http://<IP>:5173/`。
  需要 `pnpm dev` 正在运行（Vite 已配置 `host: true` 与 `allowedHosts: true`）。
- **生产模式**：由后端 serve 编译产物，入口为后端当次端口（随机），请以设置页/
  弹窗展示的地址为准。
- 前端页面由后端直接 serve（生产）或 Vite（开发）；深链接刷新在生产模式下已通过
  注入 `<base href="/">` 处理。

## 弱网优化（默认开启，无需配置）

- **WebSocket 压缩**：实时事件通道启用 `permessage-deflate`（`ws-events.gateway.ts`，zlib level 4，
  上下文接管）。连续事件帧是高度重复的 JSON，压缩后单帧常降到几十字节。
- **HTTP 压缩**：后端对 JSON / JS / CSS / HTML / SVG 做 brotli（优先）或 gzip 流式压缩
  （`common/middleware/http-compression.middleware.ts`），15 轮历史页可从 ~1.7MB 降到 140~450KB。
  `text/event-stream` 显式不压，SSE 行为不变。
- 关闭方式（排障用，通常不需要）：环境变量 `HTTP_COMPRESSION=off`（只关 HTTP）、
  `WS_DEFLATE=off`（只关 WebSocket）、`WS_DEFLATE_LEVEL=0..9`（调档，默认 4）。

## 公网访问（relay 代理服务，推荐）

relay 是独立的公网代理服务（独立目录 `../guada/guada-relay`，Go 单二进制，约 10MB），
桌面端主动通过 WSS 连入，**无需 SSH 端口转发、GatewayPorts、Node 或 Docker**，也不占用
服务器端口资源；断线后在线状态立即释放，不再出现旧端口迟迟无法回收的问题。

### 服务器部署

在公网 Linux 服务器上执行一行命令（自动下载预编译二进制并安装，**无需编译**）：

```bash
# 无域名：明文 8787（云安全组/防火墙放行该端口）
curl -fsSL https://ai.dingd.cn/plugins/guada-relay/install.sh | sudo bash -s -- --addr :8787

# 有域名：内置 ACME 自动 HTTPS（域名解析到服务器且 80/443 可用）
curl -fsSL https://ai.dingd.cn/plugins/guada-relay/install.sh | sudo bash -s -- --domain relay.example.com --acme-email you@example.com
```

执行结束会打印桌面端要填的 relay 服务地址与接入令牌。桌面端「配置服务器」弹窗里也会显示同一行部署命令并可一键复制，并可直接打开官网参数文档：<https://ai.dingd.cn/plugins/guada-relay/guide.html>。

安装脚本默认开启**自动更新**：relay 每天检查 Gitee Release，等到空闲窗口（没有进行中的请求、WebSocket 静默一段时间）才下载、校验并替换二进制，systemd 自动拉起新版本；持续繁忙会延后。可用 `--no-auto-update` 关闭，或手动执行 `guada-relay update`。
安装脚本会查询 Gitee Release 检测最新版本并从 Gitee 下载预编译二进制（`zhendongdong/guada-relay`）；备用脚本地址：`https://gitee.com/zhendongdong/guada-relay/raw/main/scripts/install-relay.sh`。

手动部署（在 `../guada/guada-relay` 目录从源码构建，仅开发者使用）：

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/guada-relay-linux-amd64 ./cmd/guada-relay
./scripts/install-relay.sh --binary ./dist/guada-relay-linux-amd64 --addr :8787
```

安装脚本会把二进制与数据放到独立目录（root 为 `/opt/guada-relay`，普通用户为
`~/.guada-relay`），注册独立的 `guada-relay.service`，不改动宿主已有服务，并自动创建
首个客户端、打印桌面端需要填写的 relay 地址与接入令牌。卸载：`/opt/guada-relay/bin/guada-relay` 对应目录的 `install-relay.sh --uninstall` 或 `curl -fsSL https://ai.dingd.cn/plugins/guada-relay/install.sh | sudo bash -s -- --uninstall`。

令牌管理（在服务器上）：

```bash
/opt/guada-relay/bin/guada-relay client add --id desktop [--name "我的电脑"] --data-dir /opt/guada-relay/data
/opt/guada-relay/bin/guada-relay client list --data-dir /opt/guada-relay/data
/opt/guada-relay/bin/guada-relay client rotate --id desktop --data-dir /opt/guada-relay/data   # 旧令牌立即失效
/opt/guada-relay/bin/guada-relay client remove --id desktop --data-dir /opt/guada-relay/data
```

健康检查：`GET /__relay/health`。更多部署方式和参数说明见 [GuaDa Relay 部署与参数文档](https://ai.dingd.cn/plugins/guada-relay/guide.html)。

### 桌面端配置

设置 → 移动访问 → 公网访问 → 公网接入方式选择「代理服务」：

| 字段 | 说明 |
| --- | --- |
| relay 服务地址 | `https://relay.example.com`（或 `http://<ip>:8787`、`wss://...`）；桌面端自动连接 `/__relay/tunnel` |
| 接入令牌 | 服务器 `guada-relay client add` 输出的 `<clientId>.<secret>`，只显示一次；AES-256-GCM 加密落盘、只写不读 |
| 自定义公网地址 | 可选；留空使用 relay 连接成功后下发的公网地址 |

- **已连接**：隧道建立，可扫码访问；**连接中/失败**：自动指数退避重连（1s → 30s），错误原因显示在设置页。
- 桌面端断开/休眠/断网后，relay 立即将路由标记离线，访问返回 503 离线提示页；同一 `clientId` 重连会立即顶掉旧连接。
- **多客户端共用同一个 relay**：不同桌面端同时在线时，打开 relay 根地址会显示客户端选择页；二维码/地址里带 `?__relay_client=<route>`，首次打开会写入选择 Cookie。浏览器同一时间选中一个客户端，切换请刷新页面。原生客户端可给每个服务器保存 route，并给 REST/健康请求带 `X-Guada-Relay-Client`、WebSocket 追加 `__relay_client` query；具体见 [Android 适配指导](mobile-access-android-adaptation.md)，通用接口契约见 [Android 原生客户端协议](android-native-protocol.md)。
- **route 稳定性**：route 由桌面端本地随机 installationId + 数据目录 key + relay 实例共同派生；同一设备同数据目录重连/重启/升级后保持不变；删除本地 `relay-identity.json`、迁移数据目录、relay 数据目录丢失会得到新 route。
- **Cookie 隔离**：relay 把每个客户端的后端 Cookie 按 route 前缀化，切换客户端不需要重新登录；但同一浏览器内 localStorage（主题/布局等 UI 偏好）仍共享。
- relay 侧可做访问日志、离线页、请求体上限、IP 白名单、按 IP 限流等基础后处理；现有手机端登录仍由 GuaDa 访问密码 + HttpOnly Cookie 保护。
- 转发保留原始 `Host` 并传递 `X-Forwarded-Proto` 等头；桌面端后端在 relay 模式下以 `TRUST_PROXY=loopback` 启动，仅信任本机隧道客户端。

## SSH 反向隧道（已弃用，保留兼容）

> 旧版公网方式，保留用于已有配置；新用户请使用上方 **relay 代理服务**。

本机主动连接你自己的公网服务器，建立 `ssh -R` 反向隧道，无需公网 IP、路由器端口
转发或 DDNS。服务器只需运行 sshd。

### 服务器准备

1. 确认 sshd 允许 TCP 转发（默认 `AllowTcpForwarding yes`）。
2. 若「远端监听地址」选择 `0.0.0.0`（公网直接访问端口），sshd 需配置
   `GatewayPorts yes`（或 `clientspecified`），并在服务器防火墙/安全组放行该端口。
   若选择 `127.0.0.1`（推荐，配合服务器反代），则无需改 GatewayPorts，请在该服务器上
   用 nginx 等反向代理到 `127.0.0.1:<远端端口>`，由代理负责 HTTPS/域名。
3. 为 GuaDa 准备一个 SSH 账户，使用私钥或密码认证。

#### 为什么多数服务器默认不能公网转发？

OpenSSH 上游默认 `GatewayPorts no`，主流发行版（Debian/Ubuntu/CentOS/RHEL 等）出厂配置
也只保留注释行，所以生效值就是 `no`：`ssh -R 0.0.0.0:8787:...` 会被 sshd 拒绝或
静默退化为只绑 `127.0.0.1`。这是安全默认值，避免任意 SSH 用户把内网服务暴露到公网。

#### 快速启用（推荐 `clientspecified`）

`clientspecified` 允许客户端自己决定绑 `127.0.0.1` 还是 `0.0.0.0`，比无条件 `yes`
更可控。SSH 登录服务器后用 root（或 sudo）：

```bash
# 方式 A：直接追加到主配置（适用大多数发行版）
echo 'GatewayPorts clientspecified' >> /etc/ssh/sshd_config

# 方式 B：用 drop-in（Debian/Ubuntu、RHEL/CentOS 8+ 自带 Include，优先级更高）
printf 'GatewayPorts clientspecified\n' > /etc/ssh/sshd_config.d/10-gatewayports.conf

# 校验并重启（Ubuntu/Debian 服务名可能是 ssh）
sshd -t && systemctl restart sshd   # 或: service ssh restart
```

> sshd_config 是「首个有效值生效」：追加在文件末尾即可，注释行（`#GatewayPorts no`）
> 不参与匹配。已有 SSH 会话不会因重启 sshd 断开。

验证生效：

```bash
sshd -T | grep -i gatewayports          # 期望: gatewayports clientspecified
# 客户端重连后（应用里选 0.0.0.0）：
ss -lntp | grep 8787                    # 期望: 0.0.0.0:8787（而不是 127.0.0.1:8787）
```

同时确认：`AllowTcpForwarding` 未被改成 `no`（`sshd -T | grep -i allowtcpforwarding`），
云厂商安全组与服务器本机防火墙（firewalld/ufw/iptables）都已放行该端口。

#### 不想改 sshd 的方案

保持应用里「远端监听地址 = 127.0.0.1」，在服务器上装一个本机反代把公网端口转到
回环端口即可，例如 socat：

```bash
# 把公网 8787 转到隧道监听的 127.0.0.1:8787
socat TCP-LISTEN:8787,fork,reuseaddr TCP:127.0.0.1:8787
# 长期运行可写 systemd unit；nginx 则用 stream 模块做四层转发
```

socat 需要自行安装（`apt install socat` / `yum install socat`），并同样放行安全组。

#### 安全建议

- 优先用 `clientspecified` 而不是 `yes`（后者强制所有远端转发都绑所有网卡）。
- 为隧道单独建低权限 SSH 用户，配合 `PermitOpen 127.0.0.1:*` 限制可转发目标。
- `0.0.0.0` 意味着端口对公网开放，务必使用高强度访问密码（见上文密码策略）。


### 客户端配置

设置 → 移动访问 → 公网访问：

| 字段 | 说明 |
| --- | --- |
| 服务器地址 | 公网 IP 或域名 |
| SSH 端口 | 默认 22 |
| 用户名 | 服务器 SSH 账户 |
| 认证方式 | 私钥文件（推荐）或密码（AES-256-GCM 加密落盘） |
| 远端监听地址 | `127.0.0.1`（配合服务器反代）或 `0.0.0.0`（需 GatewayPorts） |
| 远端端口 | 服务器上映射的端口，默认 8787 |
| 自定义公网地址 | 可选；如 `https://guada.example.com`，留空则按「服务器地址:远端端口」推导 |

保存后隧道即时启停/重连，无需重启应用。设置页与弹窗会显示连接状态和最近错误：

> 隧道转发目标：生产模式为后端端口（编译产物），开发模式下为 Vite dev server
> 的 `127.0.0.1:5173`（热重载）。

- **已连接**：隧道建立成功，可扫码访问。
- **连接中**：正在握手/重连（断线自动指数退避重连，1s → 30s）。
- **连接失败**：常见原因包括服务器拒绝转发（`administratively prohibited`，检查
  GatewayPorts/AllowTcpForwarding）、私钥不可读、密码错误、端口被占用。

### 主机指纹（TOFU）

首次连接会记录服务器主机指纹，此后指纹变化将**拒绝连接**（防止中间人或服务器被
替换）。确认服务器确实重装/换机后，可在设置页「清除指纹」后重新连接。

## 移动端息屏/断网恢复

手机锁屏、切后台或网络切换后，SSE 长连接可能被系统半开（没有 FIN），浏览器不会
立刻报错。前端已内置连接监督，无需手动刷新：

- 页面恢复可见超过 15 秒、网络恢复（online）、bfcache 恢复（pageshow）时主动重建连接；
- 30 秒巡检：连接已关闭或超过 150 秒没有任何消息（后端每 90 秒心跳）时重建；
- token 过期导致握手 401（polyfill 放弃重试）时按退避重连，并触发一次鉴权校验：
  仍无效会回到登录页；
- 若息屏期间当前回合已经结束（服务端不再补发活跃流），重连后会核对会话状态，
  自动重新拉取当前会话历史，界面不会卡在“流式中”。

排查建议：解锁后若仍不更新，先在浏览器 Network 面板确认是否新建了
`/api/v1/events/sessions` 请求；若持续 401，重新登录即可。

## 侧栏同步

多端（PC / 手机 / 多窗口）的侧栏会话列表按以下层次同步：

- **事件驱动**：`session_created/updated/deleted`、`stream_status_changed` 经 WebSocket
  全量广播；web 会话的续聊事件自带侧栏会话投影，接收端本地缺会话时直接插入；
  投影缺失（旧后端/维护流）时再按 id 补拉一次（`useSessionEvents.ts`）。
- **修订号对账**：分组/目录分组的排序、改名、图标、归档、删除，以及自动标题，走
  `sidebar.state_changed` 修订号；服务端 300ms 合并广播，客户端 400ms 防抖后重拉
  `/sessions/sidebar` + `/sessions/pinned`，端到端约 0.7–1s。
- **重连强制对账**：断线重连后即使修订号没变也重拉一次，兜住离线期间错过的会话增删改。
- **焦点/可见性兜底**：窗口重新聚焦或页面恢复可见时，距上次对账超过阈值
  （focus 10s / visible 5s）会强制对账一次。
- **低频周期兜底**：页面可见时每 60s 最多对账一次，只兜「事件完全没收到」；
  页面隐藏时不拉。

> 侧栏没有 5s 级轮询。5s 仅是「对账失败重试退避」和「当前会话历史强制重拉的最小间隔」。

## 已知限制

- 同一浏览器同一时间只能选中一个 relay 客户端（通过选择页/Cookie 切换，需整页刷新）；不同客户端共享 localStorage 的 UI 偏好，登录 Cookie 已隔离。
- 同源 Cookie 路由不是浏览器安全边界；各桌面端仍依赖自己的访问密码。需要更强隔离时后续可改用子域名（有域名场景）。
- 应用仍是**根路径部署**（Vite base、Router、API/WS 路径、SPA base href、Cookie Path 均固定为 `/`），本方案不引入 URL 路径前缀。
- 尚未实现登录限速/防爆破；公网暴露时建议在 relay 侧开启 `--rate-limit-rpm` / `--allowed-ips`，或在反向代理侧加限流。
- 多网卡（含虚拟网卡）会展示多个局域网地址，请选择手机实际可达的那个。
