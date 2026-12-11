# EchoTeam Android（APK）的构建环境。
#
# 为什么是容器：一次 Android 构建要 JDK 17 + Android SDK + NDK + 四个 Rust
# 交叉编译 target，加起来 6-8 GB。装进宿主机等于给共享工作站塞一整套移动端
# 工具链，而且版本冲突会波及机器上其它项目。容器里怎么折腾都不影响宿主。
#
# 用法见 scripts/build-android.sh。
FROM docker.m.daocloud.io/library/ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8

# apt 源换国内镜像：官方源在这台机器上约 30 KB/s，Android 镜像要装 JDK +
# 一堆构建工具，走官方源要十几分钟。24.04 的源是 deb822 格式。
RUN sed -i -E \
        's#https?://(archive\.ubuntu\.com|security\.ubuntu\.com)/ubuntu#http://mirrors.aliyun.com/ubuntu#g' \
        /etc/apt/sources.list.d/ubuntu.sources

# ── 1. 基础工具 ────────────────────────────────────────────────────────────
# openjdk-17 是 Tauri v2 的 Android 模板（AGP 8.x + Gradle 8.x）要求的下限；
# unzip 给 sdkmanager 解包用，它在解压 SDK 组件时调用系统 unzip。
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential pkg-config curl wget file ca-certificates git unzip \
        openjdk-17-jdk-headless \
        libssl-dev \
    && rm -rf /var/lib/apt/lists/*

# ── 2. Android SDK ─────────────────────────────────────────────────────────
ENV ANDROID_HOME=/opt/android-sdk
ENV ANDROID_SDK_ROOT=/opt/android-sdk
ENV NDK_VERSION=26.3.11579264
ENV CMDLINE_TOOLS_VERSION=11076708

RUN mkdir -p "$ANDROID_HOME/cmdline-tools" && cd /tmp \
    && wget -q "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" \
    && unzip -q "commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" -d "$ANDROID_HOME/cmdline-tools" \
    && mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest" \
    && rm "commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip"
ENV PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH

# Tauri 2.13 生成的模板写的是 compileSdk 37，但 37 目前只在 sdkmanager 的
# 可用列表里挂着、实际没有发布包（装它会报 Failed to find package）。
# 所以装 36，并由构建脚本把工程里的 compileSdk/targetSdk 对齐到 36。
# NDK 26.x 是 v2 文档指定的版本线。
# licenses 必须显式接受，否则 sdkmanager 会静默跳过需要的包。
RUN yes | sdkmanager --licenses > /dev/null \
    && sdkmanager --install \
        "platform-tools" \
        "platforms;android-36" \
        "build-tools;36.0.0" \
        "ndk;${NDK_VERSION}" \
    && rm -rf "$ANDROID_HOME/.temp" "$ANDROID_HOME/.downloadIntermediates"

ENV NDK_HOME=$ANDROID_HOME/ndk/$NDK_VERSION
ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64

# ── 3. Rust + 四个 Android target ──────────────────────────────────────────
# arm64 是几乎全部现役手机；armv7 覆盖老低端机；x86_64 给模拟器。
#
# RUSTUP_DIST_SERVER 指到 rsproxy：官方 static.rust-lang.org 拉安装器时会
# 挂在 "info: downloading installer" 上六分钟无进展（同样的网络下国内镜像秒过）。
ENV RUSTUP_DIST_SERVER=https://rsproxy.cn
ENV RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain stable --profile minimal \
    && /root/.cargo/bin/rustup target add \
        aarch64-linux-android \
        armv7-linux-androideabi \
        i686-linux-android \
        x86_64-linux-android
ENV PATH=/root/.cargo/bin:$PATH

# ── cargo 源换国内镜像 ─────────────────────────────────────────────────────
# crates.io 官方 sparse 索引在这台机器上抓不动：`cargo fetch` 会停在
# "Updating crates.io index" 十分钟以上，进程 CPU 时间为 0（纯网络等待），
# 而容器内 curl 同一个域名却只要 0.2s。换 rsproxy 后 100 秒拉完 723 MB。
#
# 写进镜像而不是 docker run 的参数：任何一次 cargo 调用都要用到它，包括
# tauri CLI 内部自己触发的构建。要换源直接改这段再重建镜像。
RUN mkdir -p /root/.cargo && printf '%s\n' \
        '[source.crates-io]' \
        'replace-with = "rsproxy-sparse"' \
        '' \
        '[source.rsproxy-sparse]' \
        'registry = "sparse+https://rsproxy.cn/index/"' \
        > /root/.cargo/config.toml \
    && cat /root/.cargo/config.toml

# ── 4. Node ────────────────────────────────────────────────────────────────
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /work
