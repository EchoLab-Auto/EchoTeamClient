#!/usr/bin/env bash
# 构建 Linux 桌面版（.deb + .AppImage）。
#
# 必须走容器：Tauri 在 Linux 上编译需要六个系统开发包的头文件，安装要 root。
# 宿主机是共享工作站，不该为前端壳改它的系统包；容器把这份改动关在镜像里。
#
# 用法：
#   scripts/build-desktop.sh                              # 用默认后端地址
#   scripts/build-desktop.sh http://192.168.31.151:8788   # 指定后端地址
#   BUNDLES=deb,appimage scripts/build-desktop.sh ...     # 追加 AppImage（要能访问 GitHub）
#
# 产物：
#   src-tauri/target/release/bundle/deb/*.deb
#   src-tauri/target/release/bundle/appimage/*.AppImage
set -euo pipefail

API_BASE="${1:-http://192.168.31.151:8788}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="echoteam-desktop-builder"

if ! command -v docker >/dev/null 2>&1; then
  echo "需要 docker：Tauri 的 Linux 依赖必须装进容器（宿主无权装系统包）" >&2
  exit 1
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "首次构建：先造镜像（装 webkit2gtk/gtk3 等开发包，约 3-5 分钟）"
  docker build -f "$REPO_ROOT/scripts/docker/desktop.Dockerfile" -t "$IMAGE" "$REPO_ROOT"
fi

echo "构建目标后端：$API_BASE"

# 容器里是 root，写出来的 node_modules / target 会变成 root 所有，宿主用户
# 之后就改不动了。构建结束时无条件 chown 回来（成功失败都做）。
# 依赖缓存放在宿主：容器是 --rm 的，不挂出来的话每次构建都要重下
# 700+ MB 的 crate（实测耗时几分钟到十几分钟）。
CACHE_ROOT="$HOME/.cache/echoteam-build"
mkdir -p "$CACHE_ROOT/cargo-registry" "$CACHE_ROOT/gradle"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

# APPIMAGE_EXTRACT_AND_RUN=1：容器里没有 FUSE，而 linuxdeploy 本身是
# AppImage，不会挂载就会直接失败（报 "failed to run linuxdeploy"）。
# 这个变量让它自解压后执行，AppImage 才打得出来。
# 只挂载两个仓库，不挂整个 home：容器里的 root 能改写挂载目录的所有者。
docker run --rm \
  -v "$REPO_ROOT:/work/EchoTeamClient" \
  -v "$(dirname "$REPO_ROOT")/ui-frame:/work/ui-frame" \
  -w /work/EchoTeamClient \
  -e VITE_ECHOTEAM_API="$API_BASE" \
  -e BUNDLES="${BUNDLES:-deb}" \
  -e CARGO_TERM_COLOR=never \
  -e APPIMAGE_EXTRACT_AND_RUN=1 \
  -v "$CACHE_ROOT/cargo-registry:/root/.cargo/registry" \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  "$IMAGE" \
  bash -lc '
    restore_owner() {
      chown -R "$HOST_UID:$HOST_GID" \
        /work/EchoTeamClient/node_modules \
        /work/EchoTeamClient/dist \
        /work/EchoTeamClient/src-tauri/target \
        /work/EchoTeamClient/src-tauri/gen \
        /work/ui-frame/node_modules \
        /work/ui-frame/dist 2>/dev/null || true
    }
    trap restore_owner EXIT
    set -euo pipefail
    # node_modules 里可能混有宿主机装的二进制（esbuild 等），清掉重装最稳
    # ui-frame 的 dist 是构建产物、不入库（见它自己的 prepare.mjs 说明）。
    # 缺了它，EchoTeamClient 的类型检查和打包都会失败，而报错信息指向
    # 具体某个组件，很容易被误判成 EchoTeamClient 的问题。
    if [ ! -f /work/ui-frame/dist/index.d.ts ]; then
      echo "ui-frame 缺少构建产物，先构建它…"
      ( cd /work/ui-frame && npm install --no-audit --no-fund && npm run build )
    fi
    rm -rf node_modules
    npm install --no-audit --no-fund
    # 只打 deb：AppImage 的打包器 linuxdeploy 要从 GitHub Releases 下载，
    # 这台机器上那条链路 60s 无响应（代理也不通），打不出来。
    # 需要 AppImage 时加 BUNDLES=deb,appimage 并在能访问 GitHub 的网络下跑。
    npx tauri build --bundles ${BUNDLES:-deb}
  '
