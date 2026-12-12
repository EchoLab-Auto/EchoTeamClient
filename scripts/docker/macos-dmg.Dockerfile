# 在 Linux 上把 .app 打成 macOS 的 .dmg。
#
# 为什么需要这个镜像：DMG（UDIF）是一个带压缩块的磁盘映像格式，Linux 上没有
# 苹果的 hdiutil。可用的是 libdmg-hfsplus —— 比特币那套确定性构建当年就是用
# 它在 Linux 上产出 macOS 安装包的，这是它最可信的依据。
#
# 制作流程（三步，都要 root 或特权）：
#   1. 用 hfsprogs 造一个 HFS+ 卷（macOS 的原生卷格式）
#   2. loop 挂载后把 .app 拷进去（这一步需要 --privileged）
#   3. libdmg-hfsplus 把该卷压缩成 UDZO 的 .dmg
FROM docker.m.daocloud.io/library/ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# apt 源换国内镜像（官方源在这台机器上约 30 KB/s）
RUN sed -i -E \
        's#https?://(archive\.ubuntu\.com|security\.ubuntu\.com)/ubuntu#http://mirrors.aliyun.com/ubuntu#g' \
        /etc/apt/sources.list.d/ubuntu.sources

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential cmake \
        zlib1g-dev libbz2-dev \
        git ca-certificates \
        hfsprogs \
    && rm -rf /var/lib/apt/lists/*

# libdmg-hfsplus：提供 dmg 命令（HFS+ 卷 → 压缩 DMG）
#
# 两点经验：git clone 的目标父目录必须先存在（/src 不会自动创建）；
# 整条链不要用 `|| true` 兜底 —— 上面那版就是因为兜底掩盖了 clone 失败，
# 镜像里什么都没有却"构建成功"，一路错到运行时才发现命令不存在。
RUN mkdir -p /src \
    && git clone -q --depth 1 https://github.com/fanquake/libdmg-hfsplus.git /src/libdmg \
    && cd /src/libdmg \
    && cmake . > /dev/null \
    && make -j"$(nproc)" > /dev/null \
    && install -m 755 dmg/dmg /usr/local/bin/dmg-hfsplus

RUN set -eux; dmg-hfsplus 2>&1 | head -2; test -x /usr/local/bin/dmg-hfsplus

WORKDIR /work
