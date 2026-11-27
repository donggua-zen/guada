# 分组图标 · 双色方案（临时预览）

一次性预览工程，**不参与构建**。用于比较「现网 @vicons/fluent 单色细线图标」与「深描边 + 浅填充双色图标」的观感。

## 打开方式

任选其一：

- 直接双击 `index.html`（纯静态，无模块依赖，`file://` 可用）；
- 或用本地服务器：`node scripts/serve.cjs 7788` → http://127.0.0.1:7788/

页面里可切换：浅色 / 深色主题、6 套配色、侧栏图标尺寸（12–28px）。
包含五块：侧栏实景、图标选择器（与 `GroupIconPicker.vue` 同为 8 列 × 32px）、新旧对比、尺寸实测、设计说明。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.html` | 预览页（样式 + 交互都在内） |
| `icons.js` | 24 个双色图标数据（key 与 `utils/groupIcon.ts` 的 23 个 key + default 一一对应） |
| `old-icons.js` | 现网 Fluent 图标路径，由脚本从 `node_modules` 提取，仅供对比 |
| `scripts/gen-old-icons.cjs` | 重新生成 `old-icons.js` |
| `scripts/serve.cjs` | 本地静态服务器（可选） |

## 造型规则

统一 24×24 viewBox，两类笔画：

| class | 用途 | 样式 |
| --- | --- | --- |
| `.f` | 主体色面 | 浅填充 `--ic-fill` + 深描边 `--ic-stroke`，1.7/24 |
| `.f2` | 次级色面 | 略深的同色相填充 `--ic-fill2` + 同深色描边 |
| `.l` | 结构细节线 | 仅描边，1.5/24 |
| `.lw` | 需要更重的细节线 | 仅描边，1.8/24 |
| `.s` | 实心小点 | 填 `--ic-stroke` |

颜色全部走 CSS 变量，浅/深色各自一套，故主题切换不需要换图标：

```css
.light { --ic-stroke:#c92e60; --ic-fill:#ffdfe9; --ic-fill2:#ffc2d5; }
.dark  { --ic-stroke:#ff9ab6; --ic-fill:#4a2733; --ic-fill2:#6a3a4b; }
```

## 若要落地到项目（待确认后执行）

1. 把 `.f/.f2/.l/.lw/.s` 规则与两组变量写进 `frontend/src/style.css` 的 `:root` / `html.dark`（命名可加 `--gd-icon-` 前缀避免污染）；
2. 把 `icons.js` 里的字符串转成 23 个无状态组件（如 `frontend/src/components/icons/group/CodeIcon.vue`），`utils/groupIcon.ts` 的 `GROUP_ICON_MAP` 改指向它们；
3. `resolveGroupIcon` / `GROUP_ICON_OPTIONS` / 数据库里的语义 key / 选择器逻辑都不用改；
4. 可先给 `GroupIcon.vue` 加 `mono` 开关做灰度对比，再全量切换。
