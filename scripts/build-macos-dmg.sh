#!/usr/bin/env bash
# 一条命令产出 macOS 的 .dmg（全程在 Linux 上，不需要 Mac）。
#
# 用法：
#   scripts/build-macos-dmg.sh                                  # 默认后端地址
#   scripts/build-macos-dmg.sh http://192.168.31.151:8788        # 指定后端地址
#
# 产物：dist-release/EchoTeam-<版本>-universal.dmg
#
# 分三步，每步各自用对应的镜像（见 scripts/docker/*.Dockerfile）：
#   1. build-macos-cross.sh    → 交叉编译出 arm64 的 .app（echoteam-macos-builder）
#   2. build-macos-universal.sh → 再编 x86_64 并 lipo 成通用二进制（同上）
#   3. make-dmg.sh             → 装进 HFS+ 卷并压成 UDZO（echoteam-dmg-builder）
#
# 为什么不合成一个镜像：造 app 要 Rust/SDK/clang，造 dmg 要 hfsprogs/libdmg，
# 两者的依赖几乎不重叠，合成一个镜像等于把两边都翻倍。
set -euo pipefail

API_BASE="${1:-http://192.168.31.151:8788}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_VERSION="${ECHOTEAM_VERSION:-$(grep -m1 '"version"' "$REPO_ROOT/package.json" \
  | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')}"
if [ -z "$APP_VERSION" ]; then
  echo "无法从 package.json 读出版本号" >&2
  exit 1
fi
OUT_DIR="$REPO_ROOT/dist-release"
CACHE_ROOT="$HOME/.cache/echoteam-build"
# 专用镜像已含 clang/lld/llvm、解包好的 macOS SDK 与 rcodesign
# （见 scripts/docker/macos.Dockerfile）。没有它时退回 android 镜像并现场装，
# 慢十来分钟但不会卡住。
MACOS_IMAGE=echoteam-macos-builder
if ! docker image inspect "$MACOS_IMAGE" > /dev/null 2>&1; then
  echo "未找到 $MACOS_IMAGE，退回 echoteam-android-builder（容器内现装工具链，约十分钟）" >&2
  echo "建议先执行：docker build -f scripts/docker/macos.Dockerfile -t echoteam-macos-builder ." >&2
  MACOS_IMAGE=echoteam-android-builder
fi
BUILDER="$MACOS_IMAGE"
DMG_BUILDER=echoteam-dmg-builder

for img in "$BUILDER" "$DMG_BUILDER"; do
  docker image inspect "$img" > /dev/null 2>&1 || {
    echo "缺少镜像 $img，先执行对应的构建脚本或手动 docker build" >&2
    exit 1
  }
done

mkdir -p "$OUT_DIR" "$CACHE_ROOT/cargo-registry"

echo "=== 1-2. 编译并合并成 universal（arm64 + x86_64）==="
# 容器以 root 跑：写出来的文件在宿主上是 nobody/600（实测 icon.icns 变
# nobody 600，宿主 tar 直接读不了），所以跑完要 chown 回宿主用户 —— 与
# build-android.sh / build-windows-cross.sh 的 trap 写法一致。
docker run --rm --privileged \
  -v "$REPO_ROOT:/work/EchoTeamClient" \
  -v "$(dirname "$REPO_ROOT")/ui-frame:/work/ui-frame" \
  -v "$CACHE_ROOT/macos-sdk:/sdk:ro" \
  -v "$OUT_DIR:/work/out" \
  -v "$CACHE_ROOT/cargo-registry:/root/.cargo/registry" \
  -e API_BASE="$API_BASE" \
  -e APP_VERSION="$APP_VERSION" \
  -e HOST_UID="$(id -u)" \
  -e HOST_GID="$(id -g)" \
  "$BUILDER" \
  bash -lc '
    set -euo pipefail
    trap "chown -R $HOST_UID:$HOST_GID /work/out /work/EchoTeamClient/dist /work/EchoTeamClient/node_modules /work/EchoTeamClient/src-tauri/target 2>/dev/null || true" EXIT
    # MACOS_UNIVERSAL=1：让 build-macos-cross.sh 用一次 cargo 调用把 arm64 与
    # x86_64 一起编出来（cargo 共用一把构建锁 + jobserver，两个目标是并行调度
    # 的）；随后 build-macos-universal.sh 只做 lipo/签名，不再第二次 cargo。
    # 两次 cargo（先 arm64 再 x86_64）在同一个 target 目录上只能串行 —— 实测 76s → 45s。
    export MACOS_UNIVERSAL=1
    bash /work/EchoTeamClient/scripts/docker/build-macos-cross.sh
    bash /work/EchoTeamClient/scripts/docker/build-macos-universal.sh

    # 自更新消费的是 .app.tar.gz（见 src-tauri/src/updater.rs）：在这里
    # 顺手打出来 —— 容器里是 root，读得到刚产出的全部文件；放回宿主再打
    # 会被 600 权限卡住（上一版就是这么失败的）。
    echo
    echo "=== 2b. 打自更新用的 .app.tar.gz ==="
    cd /work/out
    rm -f EchoTeam-${APP_VERSION}-macos-universal.app.tar.gz
    tar -czf "EchoTeam-${APP_VERSION}-macos-universal.app.tar.gz" EchoTeam-universal.app
    ls -lh "EchoTeam-${APP_VERSION}-macos-universal.app.tar.gz"
  '

echo
echo "=== 3. 打成 DMG ==="
docker run --rm --privileged \
  -v "$REPO_ROOT/scripts/docker/make-dmg.sh:/make-dmg.sh:ro" \
  -v "$OUT_DIR:/release" \
  -e HOST_UID="$(id -u)" \
  -e HOST_GID="$(id -g)" \
  "$DMG_BUILDER" \
  bash /make-dmg.sh /release/EchoTeam-universal.app /release/EchoTeam-${APP_VERSION}-universal.dmg

echo
echo "完成：$OUT_DIR/EchoTeam-${APP_VERSION}-universal.dmg"
echo "      $OUT_DIR/EchoTeam-${APP_VERSION}-macos-universal.app.tar.gz"
