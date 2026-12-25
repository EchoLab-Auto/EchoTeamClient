#!/usr/bin/env bash
# 在 Linux 上交叉编译 EchoTeamClient 的 macOS .app。
#
# 这条路为什么成立（探针已验证）：
#   - Rust 能直接编译到 aarch64-apple-darwin（rustup 提供 std）
#   - clang + lld 能做 Mach-O 链接，不需要整套 osxcross/cctools
#   - macOS SDK 里的 libSystem.B.tbd 等是文本符号存根，链接只需要符号、
#     不需要真正的 dylib —— 这是"能在 Linux 上链接"的根本原因
#   - .app 只是个目录结构（Info.plist + 二进制 + 图标）
#   - Apple Silicon 要求二进制至少带 ad-hoc 签名，rcodesign 能在 Linux 上做
#
# 不成立的部分：**公证与分发签名**。用真证书签名需要 Apple 开发者账号和
# 苹果的 timestamp 服务，这一步只能在真 Mac 上（或 CI 的 Mac）做。
# 本脚本产出的是未签名/自签名包，首次打开需右键→打开。
set -euo pipefail

SDK=/opt/MacOSX.sdk
TARGET=aarch64-apple-darwin
PROJ=/work/EchoTeamClient
OUT=/work/out

export SDKROOT="$SDK"

# cc-rs（objc2 等 crate 用它编 .m 文件）会调系统 `cc`，而 Linux 上的 gcc
# 不认 `-arch arm64`、`-mmacosx-version-min` 这些 darwin 专有参数，直接报错。
# 解决方式是给一个包装脚本：强制 clang 以 darwin 为目标、指向 SDK，
# 再把原有参数原样传下去。osxcross 的 o64-clang 本质上是同一件事。
mkdir -p /usr/local/bin
# 包装脚本的名字带架构后缀：arm64 与 x86_64 各一份，互不覆盖
# （以前两个架构共用 cc-macos 这个名字，先跑的会被后跑的覆盖掉）。
cat > /usr/local/bin/cc-macos-arm64 <<'WRAP'
#!/bin/sh
exec clang --target=aarch64-apple-darwin -isysroot "$SDKROOT" "$@"
WRAP
cat > /usr/local/bin/cxx-macos-arm64 <<'WRAP'
#!/bin/sh
exec clang++ --target=aarch64-apple-darwin -isysroot "$SDKROOT" "$@"
WRAP
chmod +x /usr/local/bin/cc-macos-arm64 /usr/local/bin/cxx-macos-arm64

export CC_aarch64_apple_darwin=cc-macos-arm64
export CXX_aarch64_apple_darwin=cxx-macos-arm64
export AR_aarch64_apple_darwin=llvm-ar
export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER=clang
export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS="\
  -Clink-arg=--target=aarch64-apple-darwin \
  -Clink-arg=-fuse-ld=lld \
  -Clink-arg=-Wl,-syslibroot,$SDK \
  -Clink-arg=-Wl,-platform_version,macos,11.0,15.4"

echo "=== 1. 准备工作 ==="

# 装 rust 标准库 target。镜像里默认的 rsproxy 镜像会偶发 504（实测 2026-12-24：
# rust-std 下载直接 504，`set -e` 下脚本在「准备工作」后静默退出，看不出原因）。
# 失败时打一行告警并改用官方源重试一次 —— 不让一个镜像抖动挡住整条构建。
add_rust_target() {
  local target="$1"
  # 镜像里已经预装了两个 darwin target（见 macos.Dockerfile 第 5 节）：这里
  # 先判是否已装，装了就直接返回——不判的话每次都要先撞一次 rsproxy 的 504
  # （实测要等 40 秒才 rollback）再回落官方源。
  if rustup target list --installed | grep -qx "$target"; then
    return 0
  fi
  if ! rustup target add "$target" > /tmp/rustup-target.log 2>&1; then
    echo "rustup target add $target 失败（镜像不可用？），改用 static.rust-lang.org 重试" >&2
    RUSTUP_DIST_SERVER=https://static.rust-lang.org RUSTUP_UPDATE_ROOT=https://static.rust-lang.org/rustup \
      rustup target add "$target" > /dev/null 2>&1 || { cat /tmp/rustup-target.log >&2; return 1; }
  fi
}

# 工具链已经在镜像里了（echoteam-macos-builder 是 BuildKit 构建时装的）。
# 每次构建都 apt-get update 是历史遗留：既慢（十秒级）又会在镜像源抖动时
# 把整个构建卡死（实测：apt 的 http 方法挂了 8 分钟不动，CPU 0.06%）。
# 只在缺工具时才装 —— 与 build-windows-cross.sh 的写法一致。
if ! command -v clang >/dev/null || ! command -v lld >/dev/null \
   || ! command -v llvm-ar >/dev/null || ! command -v zip >/dev/null; then
  apt-get update -qq && apt-get install -y -qq --no-install-recommends clang lld llvm zip > /dev/null
fi
mkdir -p "$SDK"
[ -f "$SDK/SDKSettings.json" ] || tar -xf /sdk/MacOSX15.4.sdk.tar.xz -C "$SDK" --strip-components=1
add_rust_target "$TARGET"
echo "clang: $(clang --version | head -1)"
echo "SDK:   $(grep -o '"Version":"[^"]*"' "$SDK/SDKSettings.json" | head -1)"
echo
echo "=== 2. 编译前端（注入后端地址）==="
cd "$PROJ"
# node_modules 只在缺失、或依赖清单比它新时才装（npm install 即使命中缓存
# 也要 13s 左右，而依赖几乎从不变）。判据是 npm 自己写的
# node_modules/.package-lock.json 的 mtime。
if [ ! -d node_modules ] \
   || [ package.json -nt node_modules/.package-lock.json ] \
   || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm install --no-audit --no-fund > /dev/null 2>&1
fi
VITE_ECHOTEAM_API="${API_BASE}" npm run build 2>&1 | tail -3
echo
echo "=== 3. 交叉编译 Rust 二进制 ==="
cd "$PROJ/src-tauri"
# 前端产物是用 generate_context! 在**编译期**嵌进二进制的：不碰源码的话
# cargo 认为 crate 没变、直接复用旧 rlib，改了前端也打不进新的包。
# touch 一下强制重编这个 crate（约 30 秒），换来的确定性更重要。
touch src/lib.rs

# MACOS_UNIVERSAL=1 时顺带把 x86_64 也编了（build-macos-dmg.sh 会设）。
# 用一次 cargo 调用传两个 --target：cargo 共用一把构建锁与一个 jobserver，
# 两个目标的编译单元由它并行调度。若改成两次 cargo 调用（先 arm64 再
# x86_64），同一个 target 目录是独占锁 —— 只能串行（实测 76s vs 45s）。
if [ "${MACOS_UNIVERSAL:-0}" = 1 ]; then
  cat > /usr/local/bin/cc-macos-x86_64 <<'WRAP'
#!/bin/sh
exec clang --target=x86_64-apple-darwin -isysroot "$SDKROOT" "$@"
WRAP
  cat > /usr/local/bin/cxx-macos-x86_64 <<'WRAP'
#!/bin/sh
exec clang++ --target=x86_64-apple-darwin -isysroot "$SDKROOT" "$@"
WRAP
  chmod +x /usr/local/bin/cc-macos-x86_64 /usr/local/bin/cxx-macos-x86_64
  export CC_x86_64_apple_darwin=cc-macos-x86_64
  export CXX_x86_64_apple_darwin=cxx-macos-x86_64
  export AR_x86_64_apple_darwin=llvm-ar
  export CARGO_TARGET_X86_64_APPLE_DARWIN_LINKER=clang
  export CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS="\
    -Clink-arg=--target=x86_64-apple-darwin \
    -Clink-arg=-fuse-ld=lld \
    -Clink-arg=-Wl,-syslibroot,$SDK \
    -Clink-arg=-Wl,-platform_version,macos,11.0,15.4"
  add_rust_target x86_64-apple-darwin
  cargo build --release --target "$TARGET" --target x86_64-apple-darwin \
    --features tauri/custom-protocol 2>&1 | tail -20
else
  # custom-protocol: 把 frontendDist 的产物编进二进制（GUI 模式下必须）
  cargo build --release --target "$TARGET" --features tauri/custom-protocol 2>&1 | tail -20
fi

BIN="$PROJ/src-tauri/target/$TARGET/release/echoteam-client"
[ -f "$BIN" ] || { echo "没有产出二进制"; exit 1; }
echo "二进制: $(ls -lh "$BIN" | awk '{print $5}')"
file "$BIN"

echo
echo "=== 4. 组装 .app 目录结构 ==="
APP="$OUT/EchoTeam.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/EchoTeam"
cp "$PROJ/src-tauri/icons/icon.icns" "$APP/Contents/Resources/icon.icns"
chmod +x "$APP/Contents/MacOS/EchoTeam"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>EchoTeam</string>
  <key>CFBundleDisplayName</key><string>EchoTeam</string>
  <key>CFBundleIdentifier</key><string>com.echolab.echoteam</string>
  <key>CFBundleVersion</key><string>__APP_VERSION__</string>
  <key>CFBundleShortVersionString</key><string>__APP_VERSION__</string>
  <key>CFBundleExecutable</key><string>EchoTeam</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.social-networking</string>

  <!--
    App Transport Security：默认策略禁止明文 HTTP。桌面壳要连的是内网
    http://host:8788，不放行的话 WKWebView 的 fetch 直接失败，而它只会
    报一句 "Load failed"，看起来像"服务端没起"。
    NSAllowsLocalNetworking 允许本地网段，NSAllowsArbitraryLoads 兜住
    其它内网地址（本项目没有公网 https 部署，先全放开；将来上真证书
    应当只留 LocalNetworking）。
  -->
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key><true/>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>

  <!-- macOS 15 起访问局域网需要用户授权；没有这句说明，系统弹出的
       "允许访问本地网络"对话框里没有可展示的用途说明（也可能直接不问）。 -->
  <key>NSLocalNetworkUsageDescription</key>
  <string>EchoTeam 需要访问局域网内的消息服务器。</string>

  <!-- 语音输入（输入区的麦克风按钮，Web Speech API 的 webkitSpeechRecognition）。
       这两句缺一不可：没有 NSMicrophoneUsageDescription，macOS 直接拒掉
       麦克风（TCC 无说明可展示就不弹框）；没有
       NSSpeechRecognitionUsageDescription，音声识别服务同样是 not-allowed。
       症状就是点麦克风后 toast「麦克风或语音识别的权限被拒绝了」。 -->
  <key>NSMicrophoneUsageDescription</key>
  <string>EchoTeam 需要使用麦克风，把你说的话转成文字填进输入框。</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>EchoTeam 需要语音识别，把你说的话转成文字填进输入框。</string>
</dict>
</plist>
PLIST

# Info.plist 里的版本必须与二进制里的版本一致：plist 是安装包版本，
# 二进制里的 package_info().version 来自 Cargo.toml，自更新比的是后者。
# 两者不一致的典型症状是"更新完重启还提示有新版"。
APP_VERSION="$(grep -m1 '"version"' "$PROJ/package.json" \
  | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')"
[ -n "$APP_VERSION" ] || { echo "读不出 package.json 的版本号"; exit 1; }
sed -i "s|__APP_VERSION__|$APP_VERSION|g" "$APP/Contents/Info.plist"
echo "Info.plist 版本：$APP_VERSION"

echo "结构:"
find "$APP" -type f | sed "s|$OUT/||"

echo
echo "=== 5. ad-hoc 签名（Apple Silicon 强制要求）==="
if ! command -v rcodesign > /dev/null; then
  echo "安装 rcodesign（纯 Rust 实现的 codesign，Linux 可用）…"
  cargo install apple-codesign --locked 2>&1 | tail -3
fi
# apple-codesign 0.29 里 ad-hoc 是默认行为，没有 --ad-hoc 这个开关：
# 只有指定了证书来源才会做"真"签名。不传 --pem-source 就是 ad-hoc。
rcodesign sign "$APP" 2>&1 | tail -5 || rcodesign sign "$APP/Contents/MacOS/EchoTeam"
echo "签名完成"

echo
echo "=== 6. 打包 zip ==="
cd "$OUT"
rm -f EchoTeam-macos-arm64.zip
zip -qry EchoTeam-macos-arm64.zip EchoTeam.app
ls -lh EchoTeam-macos-arm64.zip
echo "SHA256: $(sha256sum EchoTeam-macos-arm64.zip | cut -d' ' -f1)"
