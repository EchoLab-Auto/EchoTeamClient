#!/usr/bin/env bash
# 在 Linux 上交叉编译 Windows 客户端（x64），产出 .exe 安装包与免安装 zip。
#
# 用法：
#   scripts/build-windows-cross.sh                              # 默认后端地址
#   scripts/build-windows-cross.sh http://192.168.31.151:8788    # 指定后端地址
#
# 产物：dist-release/
#   EchoTeam-<版本>-windows-x64-setup.exe    NSIS 安装包
#   EchoTeam-<版本>-windows-x64.zip          免安装（exe + WebView2Loader.dll）
#
# ## 为什么这条路能成（与 macOS 那条同源，但坑不同）
#
# Rust 的 `x86_64-pc-windows-gnu` 目标配 MinGW-w64 就能产出真正的 PE32+ 可执行
# 文件；Tauri 的 Windows 依赖（tao / wry / webview2-com / windows-rs）在 gnu
# 工具链下都能编译。NSIS 安装包由 Tauri 的 bundler 调 makensis 生成，Linux 上
# 有 makensis 这个包，不需要 Windows。
#
# ## 两个必须处理的前提
#
# 1. **WebView2Loader.dll 要跟着走**。webview2-com-sys 的 build.rs 里写着：
#    `target_env = "msvc"` 时静态链接 WebView2LoaderStatic.lib，否则动态链接
#    `WebView2Loader.dll`。我们用 gnu 工具链 → 必须有这个 DLL 在旁边。
#    Tauri 的 NSIS bundler 会自动把它打进安装包（installer.nsi 里有
#    `File /oname=WebView2Loader.dll`），但**免安装 zip 必须自己带上**。
# 2. **前端要在注入后端地址之后再编译 Rust**。前端产物是 `generate_context!`
#    在编译期嵌进二进制的（还是压缩存储，所以事后 strings 查不到）。不 touch
#    源码的话 cargo 会复用旧 rlib，改了前端也打不进新包。
#
# ## 做不到什么
#
# 代码签名。Windows 的 Authenticode 要买证书、要用 signtool；没有签名的 exe
# 首次运行会被 SmartScreen 拦（"更多信息 → 仍要运行"）。这与 macOS 的
# 公证是同一种缺失：能生成，不能"让系统信任"。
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
# 专用镜像已含 mingw + NSIS（见 scripts/docker/windows.Dockerfile）。
# 没有它时退回 android 镜像并现场装工具链——慢，但至少不会卡住。
IMAGE=echoteam-windows-builder
if ! docker image inspect "$IMAGE" > /dev/null 2>&1; then
  echo "未找到 $IMAGE，退回 echoteam-android-builder（会在容器里现装 mingw/NSIS，约十分钟）" >&2
  echo "建议先执行：docker build -f scripts/docker/windows.Dockerfile -t echoteam-windows-builder ." >&2
  IMAGE=echoteam-android-builder
fi

# tauri 自己也会下载东西：NSIS 插件（nsis_tauri_utils.zip）等辅助工具落在
# 容器的 /root/.cache/tauri。不挂出来的话每次构建都重新下载 GitHub 上的资源，
# 而这条链路在这台机器上会偶发 TLS 断连（实测：`peer closed connection
# without sending TLS close_notify`），表现是"编译全过、打成安装包时失败"。
# 挂出来只下载一次。
mkdir -p "$OUT_DIR" "$CACHE_ROOT/cargo-registry" "$CACHE_ROOT/tauri"

# APP_VERSION 必须显式传进容器：下面的容器脚本由单引号包裹，
# 宿主变量在里面不会展开，漏传就会产出文件名里版本为空的包。
docker run --rm \
  -v "$REPO_ROOT:/work/EchoTeamClient" \
  -v "$(dirname "$REPO_ROOT")/ui-frame:/work/ui-frame" \
  -v "$OUT_DIR:/work/out" \
  -v "$CACHE_ROOT/cargo-registry:/root/.cargo/registry" \
  -v "$CACHE_ROOT/tauri:/root/.cache/tauri" \
  -e API_BASE="$API_BASE" \
  -e VITE_ECHOTEAM_API="$API_BASE" \
  -e APP_VERSION="$APP_VERSION" \
  -e HOST_UID="$(id -u)" \
  -e HOST_GID="$(id -g)" \
  "$IMAGE" \
  bash -lc '
    set -euo pipefail
    trap "chown -R $HOST_UID:$HOST_GID /work/out /work/EchoTeamClient/dist /work/EchoTeamClient/node_modules /work/EchoTeamClient/src-tauri/target 2>/dev/null || true" EXIT

    echo "=== 1. 工具链 ==="
    if ! command -v x86_64-w64-mingw32-gcc > /dev/null || ! command -v makensis > /dev/null; then
      echo "安装 mingw-w64 与 nsis（约 200 MB，第一次慢）…"
      apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
        mingw-w64 nsis zip > /dev/null
    fi
    rustup target add x86_64-pc-windows-gnu > /dev/null 2>&1
    echo "gcc: $(x86_64-w64-mingw32-gcc --version | head -1)"

    echo
    echo "=== 2. 前端（注入后端地址）==="
    cd /work/EchoTeamClient
    if [ ! -f /work/ui-frame/dist/index.d.ts ]; then
      ( cd /work/ui-frame && npm install --no-audit --no-fund && npm run build )
    fi
    # node_modules 只在缺失、或依赖清单比它新时才装。
    # 无条件 `npm install` 在这台机器上也要 13s（容器里 npm reify 就是慢），
    # 而依赖几乎从不变。判据用 npm 自己写的 node_modules/.package-lock.json
    # 的 mtime：npm install 成功后会更新它，所以「package.json 比它新」=
    # 依赖变了 = 需要重装。
    if [ ! -d node_modules ] \
       || [ package.json -nt node_modules/.package-lock.json ] \
       || [ package-lock.json -nt node_modules/.package-lock.json ]; then
      npm install --no-audit --no-fund > /dev/null 2>&1
    fi

    # 前端不由这里显式构建：交给下面 tauri build 的 beforeBuildCommand
    # （npm run build）。这里原来先跑过一遍 `VITE_ECHOTEAM_API=... npm run
    # build`，但 beforeBuildCommand 会**再跑一遍并把 dist 覆盖掉** —— 那一次
    # 没有 VITE_ECHOTEAM_API（行内赋值只对当时那条命令生效），于是注入被抹
    # 干净，Windows 包里 API 基点成了空串（只能靠登录页手填地址）。
    # 现在改成用 docker -e 把 VITE_ECHOTEAM_API 传进容器环境，两遍构建
    # 都能看到它；同时前端也只构建一遍（省 ~4.6s）。
    echo
    echo "=== 3. 交叉编译 + 打 NSIS 安装包 ==="
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
    # touch 强制重编：前端是编译期嵌入的，不碰源码会复用旧 rlib
    touch src-tauri/src/lib.rs
    npx tauri build --target x86_64-pc-windows-gnu --bundles nsis 2>&1 | tail -12

    echo
    echo "=== 4. 收集产物 ==="
    RELEASE=/work/EchoTeamClient/src-tauri/target/x86_64-pc-windows-gnu/release
    cd /work/out
    cp "$RELEASE/bundle/nsis/EchoTeam_${APP_VERSION}_x64-setup.exe" "EchoTeam-${APP_VERSION}-windows-x64-setup.exe"
    # 免安装版：exe 与 DLL 必须放一起（见文件头注释第 1 条）
    cp "$RELEASE/echoteam-client.exe" EchoTeam.exe
    cp "$RELEASE/WebView2Loader.dll" WebView2Loader.dll
    zip -q -9 "EchoTeam-${APP_VERSION}-windows-x64.zip" EchoTeam.exe WebView2Loader.dll
    rm -f EchoTeam.exe WebView2Loader.dll
    ls -lh "EchoTeam-${APP_VERSION}-windows-x64-setup.exe" "EchoTeam-${APP_VERSION}-windows-x64.zip"
  '

echo
echo "产物在 $OUT_DIR/"
ls -lh "$OUT_DIR"/*windows* 2>/dev/null || true
