# EchoTeam 桌面端的构建环境（Ubuntu 目标）。
#
# 为什么用容器而不是直接在宿主机装依赖：Tauri 在 Linux 上编译需要六个系统
# 开发包（webkit2gtk / gtk3 / soup3 / javascriptcore / dbus / xdo）的头文件，
# 全部要 root 权限才能装。宿主机是共享的 4090 工作站，不该为了一个前端壳
# 去改它的系统包集合；容器把这份"污染"关在镜像里，删掉即复原。
#
# 用法见 scripts/build-desktop.sh（它负责传 VITE_ECHOTEAM_API 并取产物）。
FROM docker.m.daocloud.io/library/ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8

# ── 0. apt 源换成国内镜像 ──────────────────────────────────────────────────
# 官方 archive.ubuntu.com 在这台机器上约 30 KB/s，装完 webkit2gtk 那套依赖
# 要十几分钟；阿里云镜像实测快两个数量级。24.04 的源是 deb822 格式
# （ubuntu.sources），不是老的 sources.list，所以改的是 URIs 字段。
RUN sed -i -E \
        's#https?://(archive\.ubuntu\.com|security\.ubuntu\.com)/ubuntu#http://mirrors.aliyun.com/ubuntu#g' \
        /etc/apt/sources.list.d/ubuntu.sources \
    && head -8 /etc/apt/sources.list.d/ubuntu.sources

# ── 1. 系统依赖 ────────────────────────────────────────────────────────────
# libwebkit2gtk-4.1-dev 是 Tauri v2 在 Ubuntu 22.04+ 上的 WebView 后端；
# 24.04 已经把 4.0 换成 4.1，装错版本会导致 pkg-config 找不到 "webkit2gtk-4.1"。
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential pkg-config curl wget file ca-certificates git \
        libwebkit2gtk-4.1-dev \
        libgtk-3-dev \
        libsoup-3.0-dev \
        libjavascriptcoregtk-4.1-dev \
        libayatana-appindicator3-dev \
        librsvg2-dev \
        libdbus-1-dev \
        libxdo-dev \
        libssl-dev \
        patchelf \
        xz-utils \
    && rm -rf /var/lib/apt/lists/*

# ── 2. Rust ────────────────────────────────────────────────────────────────
# RUSTUP_DIST_SERVER 指到 rsproxy：官方 static.rust-lang.org 拉安装器时会
# 挂在 "info: downloading installer" 上六分钟无进展（同样的网络下国内镜像秒过）。
ENV RUSTUP_DIST_SERVER=https://rsproxy.cn
ENV RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain stable --profile minimal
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

# ── 3. Node ────────────────────────────────────────────────────────────────
# NodeSource 的 22.x：仓库里的 smoke 脚本用到了内置 WebSocket（Node 22+）。
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /work
