# ![GuaDa AI — 把你的电脑变成 AI 工作站。电脑上开工，手机上接着做。](./images/guada-handoff.png)

<p align="center">
  <strong>GuaDa AI · 本地优先的开源 AI 工作站</strong><br>
  用自己的模型查资料、写代码、跑测试。出门后，在手机上看进度、审批操作。
</p>

<p align="center">
  <a href="https://github.com/donggua-zen/guada/releases"><img src="https://img.shields.io/github/v/release/donggua-zen/guada?display_name=tag&amp;color=fe3f77" height="18" alt="最新发行版"></a>
  <a href="https://github.com/donggua-zen/guada/stargazers"><img src="https://img.shields.io/github/stars/donggua-zen/guada?style=flat&amp;label=GitHub&amp;logo=github&amp;color=5865c5" height="18" alt="GitHub Stars"></a>
  <a href="https://gitee.com/zhendongdong/guada_ai/stargazers"><img src="https://gitee.com/zhendongdong/guada_ai/badge/star.svg?theme=dark" height="18" alt="Gitee Stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-138567" height="18" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://ai.dingd.cn/download"><strong>下载</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://ai.dingd.cn/#showcase">演示</a> ·
  <a href="https://ai.dingd.cn/wiki/">文档</a> ·
  <a href="https://afdian.com/a/guada">赞助</a> ·
  <a href="README.en.md">English</a>
</p>

## <img src="./images/headings/workspace.svg" align="center" alt="">工作台一览

GuaDa 把对话、文件、浏览器和终端放进同一个工作区。你可以在桌面端直接处理本地项目，也可以把 Web 版部署到自己的服务器或 NAS。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./images/screenshots/03-chat-task.png"><img src="./images/screenshots/03-chat-task.png" width="100%" alt="桌面端制作倒计时页面，查看浏览器验证结果和文件改动"></a><br>
      <strong>开发与验证</strong><br>
      生成网页，在浏览器里验证并检查文件改动。
    </td>
    <td width="50%" valign="top">
      <a href="./images/screenshots/bots-conversation.png"><img src="./images/screenshots/bots-conversation.png" width="100%" alt="多平台机器人会话与客服答复示例"></a><br>
      <strong>机器人会话</strong><br>
      给机器人绑定产品手册，集中处理私聊和群消息。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./images/screenshots/17-image-template-market.png"><img src="./images/screenshots/17-image-template-market.png" width="100%" alt="图片创作工作台中的海报模板"></a><br>
      <strong>图片创作</strong><br>
      选用海报模板，一次生成多版配图供挑选。
    </td>
    <td width="50%" valign="top">
      <a href="./images/screenshots/10-plugin-market.png"><img src="./images/screenshots/10-plugin-market.png" width="100%" alt="插件市场中的图片创作、语音和建模插件"></a><br>
      <strong>插件市场</strong><br>
      按需添加图片创作、语音、建模等工具。
    </td>
  </tr>
</table>

<p align="center">
  <sub>macOS 桌面端实拍，点击查看原图 · <a href="./images/screenshots/">全部截图</a> · <a href="https://ai.dingd.cn/changelog">更新日志</a></sub>
</p>

## <img src="./images/headings/features.svg" align="center" alt="">核心能力

![GuaDa 核心能力：豆豆个人助理、知识库、聊天机器人、网页访问、AI 生图与语音插件、Android 原生客户端。](./images/guada-ecosystem.png)

<table width="100%">
  <thead>
    <tr><th width="27%">功能</th><th width="960">可以做什么</th></tr>
  </thead>
  <tbody>
    <tr><td align="center"><a href="#让豆豆跟进你的工作">豆豆助理</a></td><td>长期记住项目约定，跨会话分派和跟进任务，支持微信、飞书私聊与主动提醒。</td></tr>
    <tr><td align="center"><a href="docs/knowledge-base.md">知识库</a></td><td>按关键词和语义检索文档，支持 OCR 识别和原文核对。</td></tr>
    <tr><td align="center"><a href="docs/agent-engine.md">智能体</a></td><td>拆解任务，读写文件、执行命令，按测试结果修正代码。</td></tr>
    <tr><td align="center"><a href="docs/workflow-subagent-plan.md">多智能体</a></td><td>用 <code>/workflow</code> 编排多个子代理，并行处理任务后汇总结果。</td></tr>
    <tr><td align="center"><a href="docs/browser-script.md">网页访问</a></td><td>在内嵌浏览器里查资料、填写表单、验证网页效果。</td></tr>
    <tr><td align="center"><a href="docs/COMPUTER_USE.md">桌面操作</a></td><td>在 Windows x64 和 Apple Silicon Mac 上截屏、点击、输入，默认关闭。</td></tr>
    <tr><td align="center"><a href="https://ai.dingd.cn/plugins">插件生态</a></td><td>从插件市场安装 AI 生图、语音和建模工具，或开发自己的插件。</td></tr>
    <tr><td align="center"><a href="https://ai.dingd.cn/skills">技能扩展</a></td><td>用 Skills 复用写作、排版等步骤，通过 MCP 接入外部工具。</td></tr>
    <tr><td align="center"><a href="docs/bot-gateway.md">机器人</a></td><td>接入微信、企业微信、飞书、QQ 或 Discord，结合知识库回答问题。</td></tr>
    <tr><td align="center"><a href="docs/scheduler.md">定时任务</a></td><td>按时执行一次或定期生成周报，保留每次执行记录。</td></tr>
    <tr><td align="center"><a href="#在手机上继续">移动端</a></td><td>通过 Android 原生客户端或手机浏览器继续对话、查看进度和审批操作。</td></tr>
    <tr><td align="center"><a href="https://ai.dingd.cn/wiki/#remote">远程开发</a></td><td>同一会话可连接本机、SSH 主机、Docker 容器和 WSL。</td></tr>
    <tr><td align="center"><a href="https://ai.dingd.cn/wiki/#models">模型接入</a></td><td>自选本地或在线模型，支持 OpenAI、Anthropic 和 Gemini 等协议。</td></tr>
    <tr><td align="center"><a href="https://ai.dingd.cn/wiki/#permissions">权限审批</a></td><td>限制文件写入范围，按策略审批命令，或先审阅执行计划。</td></tr>
    <tr><td align="center"><a href="#快速开始">部署方式</a></td><td>安装桌面端，或用 Docker 在服务器、NAS 上部署 Web 版。</td></tr>
  </tbody>
</table>

### 让豆豆跟进你的工作

**豆豆是 GuaDa 内置的个人助理**，可以按时间、标题和消息内容查找会话，按你的要求在原会话中继续处理任务。另开的任务会出现在侧栏里，你可以查看进度、补充要求或叫停。

- **独立的长期记忆**　试着说「记住，周报先写风险，再写进展，模板用我工作区里的 `周报模板.md`」。新对话也能沿用这条约定，你可以随时查看、更正或让豆豆忘记。
- **定时跟进与主动提醒**　让豆豆每周五汇总项目会话，按约定的格式起草周报。定时任务或后台工作结束后，它会判断是否值得提醒你，没有新进展就不打扰。
- **管理智能体和工具**　用对话创建或复制智能体，指定可用的工具和技能，检查 MCP 配置或测试连接。
- **微信、飞书私聊**　在「通道」中绑定账号，出门后也能直接问豆豆「刚才的测试跑完了吗？」。在「豆豆设置 → 主动消息」里可以单独选择桌面通知、微信或飞书推送。

**如何开启：** 在「设置 → 实验功能」中开启「豆豆」，从侧栏进入并选择模型。定时任务和远程私聊需要电脑保持唤醒，且 GuaDa 持续运行。

### 在本机改代码，到远端编译

做嵌入式开发时，可以在本机编辑源码，在 Linux 虚拟机里编译，再以只读方式接入开发板的日志目录。试着在同一个会话里问：

> 对照本地源码和开发板上最近一次启动日志，找出初始化失败的位置。列出需要改动的文件，先不要写入，也不要重启设备。

[SSH 主机](docs/统一工作目录操作接口-合并远程工作目录方案.md) · [Docker 容器](docs/docker容器工作区方案.md) · [WSL](docs/wsl工作区方案.md)

## <img src="./images/headings/start.svg" align="center" alt="">快速开始

### 桌面端

1. 从[官网下载](https://ai.dingd.cn/download)适用于 Windows、macOS 或 Linux 的安装包。也可以查看 [GitHub Releases](https://github.com/donggua-zen/guada/releases) 和 [Gitee 发行说明](https://gitee.com/zhendongdong/guada_ai/releases)。
2. 在「设置 → 模型供应商」添加自己的模型服务，按提示配置凭据。要读写文件或调用工具，请选支持工具调用的模型。支持 OpenAI、Anthropic 和 Gemini 等协议。
3. 点击「新建任务」，选择一个空文件夹作为工作目录。试试把下面的会议记录整理成待办表：

```text
只列出没完成的事项，整理成「事项、负责人、截止时间」三列。
没说由谁负责的写“待确认”。先给我看表格，不要创建文件。

小林周三之前校对帮助页。
首页配色已经改完。
周五之前发出测试邀请，负责人还没定。
```

核对表格里只有两行待办后，接着说「把表格保存到当前目录的 `actions.md`」。打开文件，就能看到这次任务的结果。

> **数据与权限**　桌面端默认在本机保存会话。使用在线模型、OCR 等外部服务时，相关内容可能发送给服务商。工作区内的写入不一定逐次询问；需要先审核方案时，请开启[计划模式](https://ai.dingd.cn/wiki/#planning)。

### 在手机上继续

电脑上打开「设置 → 安全设置」并设置访问密码，再到「移动访问」开启局域网访问并重启应用。手机连上同一 Wi-Fi，扫码连接这台电脑。

- **[Android 原生客户端](https://ai.dingd.cn/download-mobile)**　按项目查看多台电脑上的会话，支持语音输入、查看进度和审批。打开刚才的会话，说「测试邀请由小周负责，更新待办表」，就能继续修改同一份文件。
- **手机或平板浏览器**　扫码打开完整的 Web 工作台，可以使用终端、查看和编辑文件。Android 客户端也可切换到兼容模式。

远程接续需要电脑在线。跨网络访问请参考[自建 relay 代理](docs/mobile-access.md)。云端助手使用独立的工作区，和连接自己的桌面端是两种使用方式。

### Docker 自部署

在服务器或 NAS 上通过浏览器使用 GuaDa，可以部署 Web 版。内嵌浏览器、桌面操作和移动访问需要桌面端。

```bash
git clone https://gitee.com/zhendongdong/guada_ai.git
cd guada_ai
cp backend-ts/.env.example backend-ts/.env
```

将 `backend-ts/.env` 中的 `JWT_SECRET` 改为随机生成的强密钥，再启动服务：

```bash
docker compose --env-file backend-ts/.env up -d --build
```

在部署机器上打开 <http://localhost:8787>。默认端口会监听所有网络接口，请限制访问来源并设置访问密码。对外开放前请阅读[生产部署指南](docs/PRODUCTION_DEPLOYMENT.md)。

[Docker 快速开始](DOCKER_QUICKSTART.md) · [端口与持久化配置](docs/DOCKER_DEPLOYMENT.md) · [故障排查](docs/TROUBLESHOOTING.md)

## <img src="./images/headings/engine.svg" align="center" alt="">工作原理

桌面端、Web、Android 和聊天机器人把任务交给同一套 Agent 引擎。引擎按会话调度请求，调用你配置的模型，再根据工作区权限执行工具、收集结果，直到完成任务或需要你确认。

![任务入口、Agent 引擎、模型服务、工具与工作区之间的调用关系。会话事件以 JSONL 保存，知识库使用 SQLite。](./images/guada-runtime.svg)

| 从哪里读代码 | 关键模块 |
| --- | --- |
| 界面与多端接入 | [Vue 前端](frontend/src/) · [Electron 桌面端](electron/) · [Android 协议](docs/android-native-protocol.md) · [Bot 网关](backend-ts/src/modules/bot-gateway/) |
| 任务执行 | [会话调度](backend-ts/src/modules/chat/chat-runner.service.ts) · [Agent 引擎](docs/agent-engine.md) · [工具执行](backend-ts/src/modules/tools/tool-executor.service.ts) · [子代理](docs/sub-agent.md) · [工作流](docs/workflow-subagent-plan.md) |
| 模型与扩展 | [模型接入](docs/models.md) · [插件 API](docs/plugin-api.md) · [Skills](docs/skills.md) · [MCP](backend-ts/src/modules/mcp-servers/) |
| 数据与权限 | [会话持久化](backend-ts/src/common/persistence/) · [知识库](backend-ts/src/modules/knowledge-base/) · [命令审批](docs/windows-command-policy.md) |

## <img src="./images/headings/faq.svg" align="center" alt="">常见问题

**需要自己提供模型吗？**

需要连接可用的模型服务。在线 API 可能收费，配置步骤见[模型配置指南](https://ai.dingd.cn/wiki/#models)。如果想用本地模型，可以参考 [Ollama 供应商插件](plugins/provider-ollama/)。

**macOS 首次打开时提示无法验证开发者，怎么办？**

先确认安装包来源，再按 [macOS 安装说明](docs/ELECTRON_DEPLOYMENT.md#41-安装步骤用户侧)操作。

**手机扫码后连不上电脑怎么办？**

确认手机和电脑在同一局域网，开启移动访问后已重启桌面端，并检查防火墙是否允许连接。手机登录后可以访问文件和终端，请妥善保管访问密码。

**手机上能看到电脑屏幕吗？**

移动访问打开的是 GuaDa 工作台，不提供实时投屏。要让 AI 操作桌面应用，可在 Windows x64 或 Apple Silicon Mac 上启用 [Computer Use](docs/COMPUTER_USE.md)，该功能默认关闭。

**Docker 的 8787 端口被占用怎么办？**

在 [Compose 配置](docker-compose.yml)中，把前端的 IPv4 和 IPv6 映射改为同一个空闲端口，保留容器端口 `80`，再用原命令启动。

## <img src="./images/headings/develop.svg" align="center" alt="">参与开发

按[开发环境说明](CONTRIBUTING.md#环境准备)准备好 Node.js 和 pnpm，克隆仓库后启动桌面开发版：

```bash
git clone https://github.com/donggua-zen/guada.git
cd guada
pnpm install
pnpm run dev:electron
```

开发版使用独立的数据目录。开发 Web 版或构建桌面安装包，请参考[本地开发指南](QUICK_START.md)和 [Electron 构建指南](docs/ELECTRON_DEPLOYMENT.md)。

- **写插件**　从 [Hello Plugin](plugins/hello-plugin/) 开始，参考[插件 API](docs/plugin-api.md)添加工具或工作台页面。
- **改进内核**　从 [NestJS 模块](backend-ts/src/modules/)找到对应实现，提交 Pull Request 前请阅读[贡献指南](CONTRIBUTING.md)。
- **反馈问题**　在 [GitHub Issues](https://github.com/donggua-zen/guada/issues) 或 [Gitee Issues](https://gitee.com/zhendongdong/guada_ai/issues) 附上系统、版本和复现步骤。请先隐去密钥和个人信息。

## <img src="./images/headings/community.svg" align="center" alt="">社区交流

<table width="100%">
  <tr>
    <td align="center" width="33.33%">
      <a href="./images/community/qq.png"><img src="./images/community/qq.png" width="230" alt="QQ 交流群 1047993501：技术讨论与问题反馈"></a>
    </td>
    <td align="center" width="33.33%">
      <a href="https://wxhm.dingd.cn/q/ifa4qwg7df"><img src="./images/community/wechat-group.png" width="230" alt="微信交流群：使用答疑与经验分享"></a>
    </td>
    <td align="center" width="33.33%">
      <a href="./images/wx_public_qrcode.png"><img src="./images/community/wechat-official.png" width="230" alt="微信公众号「冬瓜编程实验室」：版本动态与实用教程"></a>
    </td>
  </tr>
  <!-- GitHub 按内容收缩表格，用等宽的说明行让三列铺满正文。 -->
  <tr>
    <td align="center" width="480"><sub><a href="./images/qq_qrcode.png">QQ 群 104<wbr>7993501</a></sub></td>
    <td align="center" width="480"><sub><a href="https://wxhm.dingd.cn/q/ifa4qwg7df">加入微信群</a></sub></td>
    <td align="center" width="480"><sub><a href="./images/wx_public_qrcode.png">关注公众号</a></sub></td>
  </tr>
</table>

<p align="center">
  如果 GuaDa 帮你完成了手头的工作，欢迎在 <a href="https://github.com/donggua-zen/guada">GitHub</a> 或 <a href="https://gitee.com/zhendongdong/guada_ai">Gitee</a> 点一颗 Star ⭐
</p>

<p align="center">
  💗 <a href="https://afdian.com/a/guada"><strong>在爱发电支持 GuaDa</strong></a><br>
  你的赞助能帮助我们适配新模型、测试不同系统上的安装与升级、完善使用文档。
</p>

---

<p align="center">
  <a href="https://ai.dingd.cn/">官网</a> ·
  <a href="https://github.com/donggua-zen/guada">GitHub</a> ·
  <a href="https://gitee.com/zhendongdong/guada_ai">Gitee</a> ·
  <a href="https://gitcode.com/donggua_sherlock/GuaDaAI">GitCode</a> ·
  <a href="LICENSE">MIT License</a>
</p>
