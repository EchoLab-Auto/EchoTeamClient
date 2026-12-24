#!/usr/bin/env bash
# 把已构建的 arm64 二进制与现场编译的 x86_64 二进制合并成 universal，重打 DMG。
#
# 为什么值得做：aarch64 单架构的包在 Intel Mac 上根本打不开，而用户未必知道
# 自己是什么芯片。通用包一份搞定两者，代价只是体积翻倍（这里只有 4 MB）。
set -euo pipefail

SDK=/opt/MacOSX.sdk
PROJ=/work/EchoTeamClient
OUT=/work/out
export SDKROOT="$SDK"

# 装 rust 标准库 target。镜像里默认的 rsproxy 镜像会偶发 504（实测 2026-12-24：
# rust-std 下载直接 504，`set -e` 下脚本在「准备工作」后静默退出，看不出原因）。
# 失败时打一行告警并改用官方源重试一次 —— 不让一个镜像抖动挡住整条构建。
add_rust_target() {
  local target="$1"
  if ! rustup target add "$target" > /tmp/rustup-target.log 2>&1; then
    echo "rustup target add $target 失败（镜像不可用？），改用 static.rust-lang.org 重试" >&2
    RUSTUP_DIST_SERVER=https://static.rust-lang.org RUSTUP_UPDATE_ROOT=https://static.rust-lang.org/rustup \
      rustup target add "$target" > /dev/null 2>&1 || { cat /tmp/rustup-target.log >&2; return 1; }
  fi
}


# 容器基镜像是 Android 的，里面没有 clang/lld。包装脚本本身可以写成 shell，
# 但它 exec 的 clang 必须真的存在 —— 缺了会以 127 退出，而 cc-rs 只报
# "command did not execute successfully (status code 127)"，看不出根因。
# SDK 只在首次解包：容器是 --rm 的，每次新容器里 /opt 都是空的。
# 这一步漏掉的症状是 "library not found for -lSystem"，看不出是 SDK 没解包。
if [ ! -f "$SDK/SDKSettings.json" ]; then
  echo "解包 macOS SDK 到 $SDK …"
  mkdir -p "$SDK"
  tar -xf /sdk/MacOSX15.4.sdk.tar.xz -C "$SDK" --strip-components=1
fi

if ! command -v clang > /dev/null; then
  echo "安装 clang / lld / llvm …"
  apt-get update -qq && apt-get install -y -qq --no-install-recommends clang lld llvm > /dev/null
fi

mkdir -p /usr/local/bin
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

echo "=== 1. 编译 x86_64 ==="
cd "$PROJ/src-tauri"
if [ "${MACOS_UNIVERSAL:-0}" = 1 ]; then
  # build-macos-dmg.sh 走的就是这条路：build-macos-cross.sh 已经在同一次
  # cargo 调用里把两个 target 都编了（cargo 会并行调度），这里不重编。
  echo "跳过：build-macos-cross.sh 已顺带编出 x86_64（MACOS_UNIVERSAL=1）"
else
  add_rust_target x86_64-apple-darwin
  cargo build --release --target x86_64-apple-darwin --features tauri/custom-protocol 2>&1 | tail -6
fi

ARM="$PROJ/src-tauri/target/aarch64-apple-darwin/release/echoteam-client"
X86="$PROJ/src-tauri/target/x86_64-apple-darwin/release/echoteam-client"
[ -f "$ARM" ] && [ -f "$X86" ] || { echo "缺一个架构的产物"; exit 1; }

echo
echo "=== 2. 合并成 universal ==="
APP="$OUT/EchoTeam-universal.app"
# arm64 的 .app 由 build-macos-cross 产出，落在 cross/ 子目录里；
# 直接写死 $OUT/EchoTeam.app 会在同一次运行里找不到（它还没被生成过）。
# 只认 build-macos-cross.sh 的默认输出位置。这里踩过一次坑：曾经优先找
# `$OUT/cross/EchoTeam.app`（早期脚本的临时目录），结果那个目录里躺着一份
# 几天前的旧 .app，于是"新的二进制 + 旧的 Info.plist"被打进同一个包里——
# ATS 放行没生效，症状还是 "Load failed"，而产物看着一切正常。
ARM_APP="$OUT/EchoTeam.app"
[ -d "$ARM_APP" ] || { echo "找不到 arm64 的 .app，先跑 build-macos-cross" >&2; exit 1; }
rm -rf "$APP"
cp -a "$ARM_APP" "$APP"
llvm-lipo-18 -create "$ARM" "$X86" -output "$APP/Contents/MacOS/EchoTeam" 2>/dev/null \
  || llvm-lipo -create "$ARM" "$X86" -output "$APP/Contents/MacOS/EchoTeam"
chmod +x "$APP/Contents/MacOS/EchoTeam"
file "$APP/Contents/MacOS/EchoTeam"

echo
echo "=== 3. 重新 ad-hoc 签名 ==="
if ! command -v rcodesign > /dev/null; then
  echo "安装 rcodesign …"
  # CARGO_HOME 挂在宿主缓存上时会重复安装，先判存在再装
  if [ ! -x /root/.cargo/bin/rcodesign ]; then
    cargo install apple-codesign --locked 2>&1 | tail -2
  fi
fi
export PATH=/root/.cargo/bin:$PATH
# 合并已经破坏了原签名，必须重签（Apple Silicon 对签名完整性是强校验的）
rcodesign sign "$APP" 2>&1 | tail -2

echo
echo "=== 4. 打包 DMG ==="
# DMG 需要造 HFS+ 卷的工具与 libdmg-hfsplus，只有 echoteam-dmg-builder 镜像里有。
# 在别的镜像里跑就跳过，由调用方用那个镜像补这一步 —— 与其在这里重复装一遍
# 工具链，不如让"造 app"和"装 dmg"各自只依赖自己的镜像。
if [ -x /usr/sbin/hfsprogs-check ] || ls /usr/sbin | grep -q "^hfsprogs"; then
  HAVE_HFS=1
else
  HAVE_HFS=0
fi
if [ "$HAVE_HFS" = "1" ] && command -v dmg-hfsplus > /dev/null; then
  bash /work/EchoTeamClient/scripts/docker/make-dmg.sh "$APP" "$OUT/EchoTeam-0.1.0-universal.dmg"
else
  echo "跳过：本镜像缺少 HFS+ 工具与 dmg-hfsplus"
  echo "改用 echoteam-dmg-builder 打包，见 scripts/docker/make-dmg.sh"
fi
