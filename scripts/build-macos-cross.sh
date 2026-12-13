#!/usr/bin/env bash
# 在 Linux 上交叉编译 EchoTeam 的 macOS .app（不需要任何 Mac）。
#
# 用法：
#   scripts/build-macos-cross.sh                                  # 默认后端地址
#   scripts/build-macos-cross.sh http://192.168.31.151:8788       # 指定后端地址
#
# 产物：dist-release/EchoTeam-macos-arm64.zip
#
# ── 这条路径成立的四个前提（缺一个都不行）─────────────────────────────────
# 1. Rust 能直接编译到 aarch64-apple-darwin —— rustup 提供 std，不需要完整
#    osxcross 工具链；
# 2. clang + lld 能做 Mach-O 链接。lld 的 ld64 模式认 `-syslibroot` 与
#    `-platform_version`，这两者决定了产物的平台标记与最低系统版本；
# 3. macOS SDK 里的 libSystem.B.tbd 等是**文本符号存根**，链接只需要符号名，
#    不需要真正的 dylib 二进制 —— 这是"能在 Linux 上链接 macOS 程序"的
#    根本原因，也是很多人以为不可能的原因；
# 4. .app 只是一个目录（Info.plist + 二进制 + 图标），Apple Silicon 又只要求
#    二进制带 ad-hoc 签名，而 rcodesign 是纯 Rust 实现、Linux 可用。
#
# ── 这条路径做不到什么 ────────────────────────────────────────────────────
# 公证（notarization）与真证书分发签名。那两步要 Apple 开发者账号、要苹果的
# timestamp 服务，只能在真 Mac 上做。所以这里产出的是 ad-hoc 签名的包：
# 拷到别的 Mac 上首次打开需要"右键 → 打开"绕过 Gatekeeper。
#
# ── 关于 SDK 的来源与许可（必须知情）───────────────────────────────────────
# 脚本从 GitHub 上的社区镜像下载 MacOSX15.4.sdk.tar.xz。这个 SDK 的版权归
# 苹果，其许可协议把"在非苹果硬件上使用 SDK"排除在授权范围之外。技术上能做
# 不等于许可允许 —— 内部试验用与对外分发是两个不同的法律处境，请自行判断。
set -euo pipefail

API_BASE="${1:-http://192.168.31.151:8788}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 专用镜像已含 clang/lld/llvm、解包好的 macOS SDK 与 rcodesign
# （见 scripts/docker/macos.Dockerfile）。没有它时退回 android 镜像并现场装，
# 慢十来分钟但不会卡住。
MACOS_IMAGE=echoteam-macos-builder
if ! docker image inspect "$MACOS_IMAGE" > /dev/null 2>&1; then
  echo "未找到 $MACOS_IMAGE，退回 echoteam-android-builder（容器内现装工具链，约十分钟）" >&2
  echo "建议先执行：docker build -f scripts/docker/macos.Dockerfile -t echoteam-macos-builder ." >&2
  MACOS_IMAGE=echoteam-android-builder
fi
IMAGE="$MACOS_IMAGE"
SDK_DIR="$HOME/.cache/echoteam-build/macos-sdk"
SDK_FILE="MacOSX15.4.sdk.tar.xz"
SDK_URL="https://github.com/joseluisq/macosx-sdks/releases/download/15.4/$SDK_FILE"
OUT_DIR="$REPO_ROOT/dist-release"

if ! command -v docker >/dev/null 2>&1; then
  echo "需要 docker（编译工具链全部在容器里）" >&2
  exit 1
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "缺少构建镜像 $IMAGE，请先执行过一次 scripts/build-android.sh" >&2
  exit 1
fi

# SDK 只下一次（80 MB），之后复用
mkdir -p "$SDK_DIR"
if [ ! -f "$SDK_DIR/$SDK_FILE" ]; then
  echo "下载 macOS SDK（约 80 MB）…"
  curl -L --fail -o "$SDK_DIR/$SDK_FILE" "$SDK_URL"
fi
echo "SDK: $(ls -lh "$SDK_DIR/$SDK_FILE" | awk '{print $5}')"

mkdir -p "$OUT_DIR"
echo "目标后端：$API_BASE"

HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
CACHE_ROOT="$HOME/.cache/echoteam-build"
mkdir -p "$CACHE_ROOT/cargo-registry"

docker run --rm \
  -v "$REPO_ROOT:/work/EchoTeamClient" \
  -v "$(dirname "$REPO_ROOT")/ui-frame:/work/ui-frame" \
  -v "$SDK_DIR:/sdk:ro" \
  -v "$OUT_DIR:/work/out" \
  -v "$CACHE_ROOT/cargo-registry:/root/.cargo/registry" \
  -e API_BASE="$API_BASE" \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  "$IMAGE" \
  bash -lc '
    set -euo pipefail
    trap "chown -R $HOST_UID:$HOST_GID /work/out /work/EchoTeamClient/src-tauri/target /work/EchoTeamClient/node_modules /work/EchoTeamClient/dist /work/ui-frame/node_modules /work/ui-frame/dist 2>/dev/null || true" EXIT
    bash /work/EchoTeamClient/scripts/docker/build-macos-cross.sh
  '

echo
echo "产物：$OUT_DIR/EchoTeam-macos-arm64.zip"
ls -lh "$OUT_DIR/EchoTeam-macos-arm64.zip" 2>/dev/null || true
