# macOS 交叉编译环境（在 Linux 上产出 .app / .dmg）。
#
# 为什么单独一个镜像：本文件末尾的三样东西每次构建都要用——
#   clang/lld（Mach-O 链接）、解包好的 macOS SDK（80 MB）、rcodesign
# 其中 clang+llvm 约 100 MB、rcodesign 要 cargo install 编译几分钟。
# 放在 --rm 容器里现装，一次构建光是准备就要十来分钟；固化之后只剩编译时间。
#
# 与 android 镜像共用底子：那个镜像已有 Rust + Node + 完整的 crates 缓存，
# 再拉一遍纯属浪费。
FROM echoteam-android-builder

ENV DEBIAN_FRONTEND=noninteractive
ENV SDKROOT=/opt/MacOSX.sdk

# ── 1. Mach-O 链接工具链 ───────────────────────────────────────────────────
# clang 做编译器驱动，lld 提供 ld64 模式的 Mach-O 链接器（`-fuse-ld=lld`）。
# llvm 包里有 llvm-lipo（把两个架构合并成 universal）与 llvm-ar。
RUN apt-get update && apt-get install -y --no-install-recommends \
        clang lld llvm zip \
    && rm -rf /var/lib/apt/lists/*

# ── 2. macOS SDK ──────────────────────────────────────────────────────────
# 关键认识：SDK 里的 libSystem.B.tbd 等是**文本符号存根**，链接只需要符号名，
# 不需要真正的 dylib 二进制——这是"能在 Linux 上链接 macOS 程序"的根本原因。
#
# 许可：SDK 版权归苹果，其许可协议不覆盖"在非苹果硬件上使用"。技术可行
# 不等于许可允许；内部试验与对外分发是两个不同的法律处境。
# SDK 通过 bind mount 从宿主缓存放进来，不在镜像里下载：
# 从 GitHub Releases 拉这份 76 MB 的包，实测只有 20-30 KB/s（要 50 分钟），
# 而宿主上早就有缓存（scripts/build-macos-*.sh 首次运行就会下）。
#
# 准备：mkdir -p scripts/docker/.sdk && cp <SDK tar.xz> scripts/docker/.sdk/
# 该目录已在 .gitignore 里（80 MB 不入库）。
RUN --mount=type=bind,source=scripts/docker/.sdk,target=/sdk,ro \
    mkdir -p "$SDKROOT" \
    && tar -xf /sdk/MacOSX15.4.sdk.tar.xz -C "$SDKROOT" --strip-components=1 \
    && test -f "$SDKROOT/SDKSettings.json"

# ── 3. rcodesign（Linux 上的 codesign）─────────────────────────────────────
# Apple Silicon 强制要求二进制带签名。ad-hoc 签名不需要证书，rcodesign 是
# 纯 Rust 实现，Linux 可用。装它要编译几分钟，所以放进镜像。
RUN cargo install apple-codesign --locked \
    && /root/.cargo/bin/rcodesign --version

# ── 4. 构建期自检 ──────────────────────────────────────────────────────────
# 这三条中任何一条不满足，后面都会以难懂的方式失败
# （"library not found for -lSystem" / "command not found"），早失败更好。
RUN set -eux; \
    clang --version | head -1; \
    test -f "$SDKROOT/usr/lib/libSystem.B.tbd"; \
    /root/.cargo/bin/rcodesign --version

# ── 5. 预装两个 macOS 的 Rust std target ──────────────────────────────────
# 不预装的话，镜像里没有 aarch64/x86_64-apple-darwin，每次 `docker run --rm`
# 都要重新 `rustup target add`（各 ~25 MB）。rsproxy 对 rust-std 会 504，
# 回落到 static.rust-lang.org 时又可能只有几十 KB/s —— 实测一次发布在这
# 卡了 15 分钟（2026-12-24）。装进镜像后这一步是 0 秒。
# rsproxy 在构建期也可能 504，失败就换官方源再试一次。
RUN rustup target add aarch64-apple-darwin x86_64-apple-darwin \
    || (export RUSTUP_DIST_SERVER=https://static.rust-lang.org \
               RUSTUP_UPDATE_ROOT=https://static.rust-lang.org/rustup && \
        rustup target add aarch64-apple-darwin x86_64-apple-darwin) \
    && rustup target list --installed | grep -qx aarch64-apple-darwin \
    && rustup target list --installed | grep -qx x86_64-apple-darwin

ENV PATH=/root/.cargo/bin:$PATH

WORKDIR /work
