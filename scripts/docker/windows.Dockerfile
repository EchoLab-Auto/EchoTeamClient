# Windows 交叉编译环境（在 Linux 上产出 .exe）。
#
# 为什么单独一个镜像：mingw-w64 与 NSIS 合计约 200 MB，装在别的镜像里会让
# 那些镜像平白变大；而每次 `--rm` 新容器现装一次要三四分钟——把工具链固化
# 进镜像，日常构建就只剩编译时间。
#
# 与 echoteam-android-builder 的关系：那个镜像已经有 Rust + Node，本镜像
# 用 FROM 它，只补 mingw 与 NSIS，避免再拉一遍 700 MB 的 crates 缓存。
FROM echoteam-android-builder

ENV DEBIAN_FRONTEND=noninteractive

# mingw-w64：提供 x86_64-w64-mingw32-gcc（链接器与 C 编译器，Rust 的
# x86_64-pc-windows-gnu 目标靠它产出 PE32+）。
# nsis：提供 makensis，Tauri 的 bundler 用它生成安装包。
# zip：免安装包的打包。
# 只装 x86_64 那套：`mingw-w64` 是元包，会把 i686 与 x86_64 各两种线程模型
# 全装上（约 200 MB），而我们只需要 64 位——省一半下载时间。
# posix 线程模型是 Rust std 需要的（win32 模型缺 std::thread 的部分支持）。
RUN apt-get update && apt-get install -y --no-install-recommends \
        gcc-mingw-w64-x86-64-posix \
        g++-mingw-w64-x86-64-posix \
        binutils-mingw-w64-x86-64 \
        nsis \
        zip \
    && rm -rf /var/lib/apt/lists/*

# Rust 的 Windows 目标（std）与 gnu 工具链
RUN rustup target add x86_64-pc-windows-gnu

# 构建期自检：这两条中任何一条不满足，后面所有构建都会以难懂的方式失败
# （"linker not found" / "makensis: command not found"），在这里早失败更好。
RUN set -eux; \
    x86_64-w64-mingw32-gcc --version | head -1; \
    makensis -VERSION

WORKDIR /work
