# TurnItem 末尾图标临时预览

该目录保留设计对比稿。确认后的九枚图标已接入 `src/components/icons/TurnActionIcon.vue`，由 `MessageActions.vue` 使用；页面 BEFORE 仍展示原图标，AFTER 展示确认稿。

## 查看

```bash
node frontend/previews/turn-actions/serve.cjs
```

打开 http://127.0.0.1:7796/ 。可传第二个参数指定端口。

## 内容

- 新旧对比：旧版从本地已安装的 `@vicons/fluent` 包 SSR 渲染，保持 MessageActions 当前图标及尺寸；新版是独立 SVG 重绘。
- 九枚图标：复制、重新生成、分支、更多、用量、时长、朗读、编辑、删除。
- 原生 16×16 viewBox、1.25px 线宽、圆角端点与连接；更多的圆点采用填充。
- 实际尺寸、四倍放大、深浅主题、禁用状态、更多菜单与朗读波形演示。
- 所有交互只用于演示，不写剪贴板、不发模型请求、不更改真实对话。

## 文件

- `icons.js`：新图标 SVG 路径与输出函数
- `preview.js` / `preview.css` / `index.html`：独立展示页
- `serve.cjs`：仅绑定 127.0.0.1 的静态服务与原图标读取

## 已验证

浏览器验证九枚图标均以 16px 渲染，几何均未越出 viewBox；深浅切换、更多菜单、朗读演示、分支禁用正常；390px 窄屏页面无横向溢出。
