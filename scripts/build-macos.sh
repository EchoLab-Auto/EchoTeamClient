#!/usr/bin/env bash
# 构建 macOS 的 .app 与 .dmg。
#
# 只能在 macOS 上跑：苹果的链接器、系统 SDK、应用签名都只存在于 macOS。
# 没有可用的交叉编译路径（这是平台限制，不是本项目的选择）。
#
# 用法：
#   scripts/build-macos.sh                              # 用默认后端地址
#   scripts/build-macos.sh http://192.168.31.151:8788   # 指定后端地址
#
# 产物：
#   src-tauri/target/release/bundle/macos/EchoTeam.app
#   src-tauri/target/release/bundle/dmg/EchoTeam_0.1.0_<arch>.dmg
set -euo pipefail

API_BASE="${1:-http://192.168.31.151:8788}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() { echo "错误：$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "本脚本只能在 macOS 上运行（当前：$(uname -s)）"

# ── 前置检查：缺什么就说清楚怎么装，不要让人对着编译错误猜 ──────────────────
if ! xcode-select -p >/dev/null 2>&1; then
  fail "缺少 Xcode 命令行工具。执行：xcode-select --install"
fi

if ! command -v rustc >/dev/null 2>&1; then
  fail "缺少 Rust。执行：curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
fi

if ! command -v node >/dev/null 2>&1; then
  fail "缺少 Node（需要 20+）。建议：brew install node"
fi

# ui-frame 是 file: 依赖，必须和 EchoTeamClient 同级
[ -d "$(dirname "$REPO_ROOT")/ui-frame" ] \
  || fail "找不到 ui-frame。要求目录结构：<某个目录>/EchoTeamClient 与 <某个目录>/ui-frame 并列"

cd "$REPO_ROOT"

echo "目标后端：$API_BASE"
echo "架构：$(uname -m)"

# ui-frame 的 dist 是构建产物、不入库。缺了它，客户端编译会报"找不到
# @echolab-auto/ui-frame 的类型"，且报错指向某个具体组件，容易被误判。
UI_FRAME="$(dirname "$REPO_ROOT")/ui-frame"
if [ ! -f "$UI_FRAME/dist/index.d.ts" ]; then
  echo "ui-frame 缺少构建产物，先构建它（约 1 分钟）…"
  ( cd "$UI_FRAME" && npm install --no-audit --no-fund && npm run build )
fi

rm -rf node_modules
npm install --no-audit --no-fund

# 注意：这里不用 npm run build 的默认行为——Tauri 的 beforeBuildCommand 会
# 再跑一次前端构建，如果两次注入的环境变量不一致，第二次会覆盖第一次。
# 统一由环境变量注入，且交给 Tauri 自己触发一次构建。
export VITE_ECHOTEAM_API="$API_BASE"

npx tauri build --bundles app,dmg

echo
echo "产物："
ls -d "$REPO_ROOT/src-tauri/target/release/bundle/macos/EchoTeam.app" 2>/dev/null || true
ls "$REPO_ROOT/src-tauri/target/release/bundle/dmg/"*.dmg 2>/dev/null || true

cat <<'TIP'

提示：本地构建出的 .app 可以直接双击打开。
如果把它拷贝到另一台 Mac（会带上"来自互联网"的隔离标记），首次打开需要：
  右键 → 打开 → 再点"打开"
  或执行：xattr -dr com.apple.quarantine /Applications/EchoTeam.app
TIP
