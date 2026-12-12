#!/usr/bin/env bash
# 可行性探针：能否在 Linux 上产出可运行的 macOS 二进制？
#
# 只验证最关键的一环 —— Mach-O 链接。如果这一步过不了，交叉编译整条路
# 就是死路，后面打包 .app、ad-hoc 签名都不用谈；过了的话剩下的都是体力活。
#
# 依赖：clang（编译器驱动）+ lld（提供 ld64.lld，Mach-O 链接器）+ macOS SDK
# （提供 libSystem.tbd 与各 framework 的符号存根）。
set -euo pipefail

SDK=/opt/MacOSX.sdk
echo "=== 1. 安装 clang / lld ==="
apt-get update -qq
apt-get install -y -qq --no-install-recommends clang lld > /dev/null
clang --version | head -1
ld64.lld --version 2>&1 | head -1 || echo "ld64.lld 缺失"

echo
echo "=== 2. 解包 SDK ==="
mkdir -p "$SDK"
tar -xf /sdk/MacOSX15.4.sdk.tar.xz -C "$SDK" --strip-components=1
echo "SDK 版本: $(/bin/cat "$SDK/SDKSettings.json" 2>/dev/null | head -c 80 || echo 未知)"
echo "libSystem 存根: $(ls "$SDK"/usr/lib/libSystem*.tbd 2>/dev/null | head -1)"
echo "framework 数量: $(ls -d "$SDK"/System/Library/Frameworks/*.framework 2>/dev/null | wc -l)"

echo
echo "=== 3. 加 Rust 的 apple target ==="
rustup target add aarch64-apple-darwin
rustc --version

echo
echo "=== 4. 编译一个最小 Rust 程序（无依赖，只链 libSystem）==="
mkdir -p /tmp/probe/src && cd /tmp/probe
cat > Cargo.toml <<'EOF'
[package]
name = "probe"
version = "0.1.0"
edition = "2021"

[[bin]]
name = "probe"
path = "src/main.rs"
EOF
cat > src/main.rs <<'EOF'
fn main() {
    println!("hello from mach-o");
}
EOF

export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER=clang
export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS="-Clink-arg=--target=aarch64-apple-darwin -Clink-arg=-fuse-ld=lld -Clink-arg=-Wl,-syslibroot,$SDK -Clink-arg=-Wl,-platform_version,macos,11.0,15.4"

cargo build --target aarch64-apple-darwin --release 2>&1 | tail -15

echo
echo "=== 5. 检查产物是不是真的 Mach-O ==="
BIN=/tmp/probe/target/aarch64-apple-darwin/release/probe
ls -la "$BIN" 2>/dev/null || { echo "没有产物"; exit 1; }
file "$BIN"
echo "--- 前 8 字节（Mach-O arm64 应为 cffaedfe 或 cefaedfe）---"
xxd -l 8 "$BIN" 2>/dev/null || od -An -tx1 -N8 "$BIN"
echo "--- 依赖的 dylib ---"
strings "$BIN" | grep -E "^/usr/lib/|libSystem" | head -5

echo
echo "=== 6. ad-hoc 签名工具是否可用 ==="
which rcodesign 2>/dev/null || echo "rcodesign 未装（可用 cargo install apple-codesign）"
