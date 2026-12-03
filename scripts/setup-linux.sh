#!/usr/bin/env bash
# ============================================================================
# GuaDa Linux 开发环境准备（Ubuntu 22.04 / 24.04 / Debian 12 为主要目标）
#
# 用法：
#   bash scripts/setup-linux.sh            # 装系统依赖 + pnpm install
#   bash scripts/setup-linux.sh --deps     # 只装系统依赖
#   bash scripts/setup-linux.sh --install  # 只跑 pnpm install
#
# 背景（每条都是实测踩过的）：
#   1. node-pty 的 npm 包**没有 linux-x64 预编译产物**（只有 darwin-*/win32-*），
#      必须本地编译 → 需要 gcc/g++/make + python3，否则 pnpm install 在
#      `gyp ERR! not found: make` 处失败，链路其余部分都不会执行。
#   2. cpu-features（ssh2 的可选依赖）同样要编译，报 "Unable to detect compiler type"。
#   3. Electron 二进制从 GitHub Releases 拉取，国内实测 2 分钟 0 字节；
#      走 npmmirror 10 秒完成 → 这里统一导出 ELECTRON_MIRROR。
#   4. Electron 运行时缺库会直接闪退（libxss1 / libatk-bridge2.0-0 / libcups2 /
#      libatspi2.0-0 / libnss3 / libgbm1）；AppImage 还需要 libfuse2；
#      托盘需要 libayatana-appindicator3-1；无桌面环境做 CI 验证需要 xvfb。
#   5. Ubuntu 23.10+ 默认 apparmor 限制非特权 userns，源码运行/AppImage 的
#      Chromium 沙箱会失败 —— main.ts 里已做 setuid 检测并回退 --no-sandbox，
#      deb 包由 electron-builder 正确设置 4755。
# ============================================================================
set -euo pipefail

DEPS_ONLY=0
INSTALL_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --deps) DEPS_ONLY=1 ;;
    --install) INSTALL_ONLY=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg"; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }

# ── 1. Node 版本 ────────────────────────────────────────────────────────────
if [ "$INSTALL_ONLY" -eq 0 ]; then
  say "检查 Node 版本（需要 ≥ 20.19，推荐 22 LTS）"
  if ! command -v node >/dev/null 2>&1; then
    warn "未检测到 node。建议用 nvm 安装 22 LTS："
    echo "    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
    echo "    nvm install 22 && nvm use 22"
    exit 1
  fi
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -lt 20 ]; then
    warn "Node 版本过低（$(node -v)），Vite 7 需要 ≥ 20.19"
    exit 1
  fi
  echo "node $(node -v)"
fi

# ── 2. 系统依赖 ─────────────────────────────────────────────────────────────
APT_PKGS="build-essential python3 pkg-config libxss1 libatk-bridge2.0-0 libcups2 \
libatspi2.0-0 libnss3 libgbm1 libgtk-3-0 libayatana-appindicator3-1 libfuse2 xvfb"

install_deps() {
  say "安装系统依赖（需要 sudo）"
  if ! command -v apt-get >/dev/null 2>&1; then
    warn "非 apt 发行版：请自行安装等价包：$APT_PKGS"
    return 0
  fi
  SUDO=""
  [ "$(id -u)" -ne 0 ] && SUDO="sudo"
  # apt 被占用时给出明确提示，而不是让 pnpm install 在 gyp 阶段莫名失败
  if command -v fuser >/dev/null 2>&1 && fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; then
    warn "apt/dpkg 正被其他进程占用（可能在装桌面环境），请等它结束再重试"
    exit 1
  fi
  $SUDO apt-get update -qq || warn "apt-get update 有报错，继续尝试安装"
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y $APT_PKGS
  echo "gcc=$(command -v gcc) make=$(command -v make)"
}

if [ "$INSTALL_ONLY" -eq 0 ]; then
  install_deps
fi
[ "$DEPS_ONLY" -eq 1 ] && { say "仅安装依赖，结束"; exit 0; }

# ── 3. 镜像环境（Electron 二进制走 npmmirror） ──────────────────────────────
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"

# ── 4. pnpm ────────────────────────────────────────────────────────────────
say "检查 pnpm"
if ! command -v pnpm >/dev/null 2>&1; then
  warn "未检测到 pnpm。项目要求 pnpm@11.7.0（package.json 的 packageManager）"
  echo "    corepack enable && corepack prepare pnpm@11.7.0 --activate"
  echo "    或 npm i -g pnpm@11.7.0"
  exit 1
fi
echo "pnpm $(pnpm -v)"

# ── 5. 安装依赖 ────────────────────────────────────────────────────────────
say "pnpm install（含 backend-ts / frontend 两个子项目，node-pty 会本地编译）"
pnpm install

say "完成。常用命令："
cat <<'EOF'
  pnpm run dev:backend      # 后端 dev（3000）
  pnpm run dev:web          # 前端 dev（5173）
  pnpm run dev:electron     # Electron dev（需图形环境）

  # 无桌面环境做冒烟验证（一次性）：
  ELECTRON=true pnpm --dir frontend run build
  pnpm run build:electron-ts
  USE_STATIC_FRONTEND=true xvfb-run -a ./node_modules/electron/dist/electron . --no-sandbox

  # 打包 deb / AppImage（Linux 上直接跑）
  pnpm run build:electron
EOF
