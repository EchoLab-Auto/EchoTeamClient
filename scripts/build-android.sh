#!/usr/bin/env bash
# 构建 Android APK。
#
# 前置：Docker。JDK/SDK/NDK/Rust 交叉编译链全在镜像里，宿主机不装任何东西。
#
# 用法：
#   scripts/build-android.sh                              # debug APK（自签名，可直接安装）
#   scripts/build-android.sh http://192.168.31.151:8788   # 指定后端地址
#   scripts/build-android.sh http://host:8788 release     # release APK（未签名，需要自行签名才能装）
#
# 产物：src-tauri/gen/android/app/build/outputs/apk/**/*.apk
set -euo pipefail

API_BASE="${1:-http://192.168.31.151:8788}"
MODE="${2:-debug}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="echoteam-android-builder"

if ! command -v docker >/dev/null 2>&1; then
  echo "需要 docker" >&2
  exit 1
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "首次构建：先造 Android 镜像（JDK+SDK+NDK+Rust targets，约 8-12 分钟）"
  docker build -f "$REPO_ROOT/scripts/docker/android.Dockerfile" -t "$IMAGE" "$REPO_ROOT"
fi

echo "构建目标后端：$API_BASE"
echo "构建模式：$MODE"

echo "构建目标后端：$API_BASE"
echo "构建模式：$MODE"

# 容器里是 root，产物目录会变成 root 所有，宿主用户之后改不动。
# 构建结束时无条件 chown 回来（成功失败都做）。
# 依赖缓存放在宿主：容器是 --rm 的，不挂出来的话每次构建都要重下
# 700+ MB 的 crate（实测耗时几分钟到十几分钟）。
CACHE_ROOT="$HOME/.cache/echoteam-build"
mkdir -p "$CACHE_ROOT/cargo-registry" "$CACHE_ROOT/gradle"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

# NDK 的 clang 会写进 cargo 的配置文件里，容器与宿主的路径必须一致
# （都是 /work/...），否则第二次构建会指向一个不存在的编译器路径。
docker run --rm \
  -v "$REPO_ROOT:/work/EchoTeamClient" \
  -v "$(dirname "$REPO_ROOT")/ui-frame:/work/ui-frame" \
  -w /work/EchoTeamClient \
  -e VITE_ECHOTEAM_API="$API_BASE" \
  -e MODE="$MODE" \
  -v "$CACHE_ROOT/cargo-registry:/root/.cargo/registry" \
  -v "$CACHE_ROOT/gradle:/root/.gradle" \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  "$IMAGE" \
  bash -lc "
    restore_owner() {
      chown -R \"\$HOST_UID:\$HOST_GID\" \
        /work/EchoTeamClient/node_modules \
        /work/EchoTeamClient/dist \
        /work/EchoTeamClient/src-tauri/target \
        /work/EchoTeamClient/src-tauri/gen \
        /work/ui-frame/node_modules \
        /work/ui-frame/dist 2>/dev/null || true
    }
    trap restore_owner EXIT
    set -euo pipefail
    # ui-frame 的 dist 是构建产物、不入库（见它自己的 prepare.mjs 说明）。
    # 缺了它，EchoTeamClient 的类型检查和打包都会失败，而报错信息指向
    # 具体某个组件，很容易被误判成 EchoTeamClient 的问题。
    if [ ! -f /work/ui-frame/dist/index.d.ts ]; then
      echo 'ui-frame 缺少构建产物，先构建它…'
      ( cd /work/ui-frame && npm install --no-audit --no-fund && npm run build )
    fi
    # node_modules 只在缺失、或依赖清单比它新时才装。
    # 原来这里无条件 rm -rf node_modules && npm install：67 个包要 39s，
    # 占整个 Android 构建的六成，而依赖几乎从不变。判据用 npm 自己写的
    # node_modules/.package-lock.json 的 mtime（npm install 会更新它）。
    if [ ! -d node_modules ] \
       || [ package.json -nt node_modules/.package-lock.json ] \
       || [ package-lock.json -nt node_modules/.package-lock.json ]; then
      npm install --no-audit --no-fund
    fi
    # 前端构建交给 tauri android build 的 beforeBuildCommand（npm run build）
    # —— 这里原来先跑了一次 npm run build，tauri 又跑一遍，等于白做一遍。
    # VITE_ECHOTEAM_API 由 docker -e 传进容器环境，beforeBuildCommand 同样
    # 继承得到。

    # gen/android 是生成物，但首次必须生成一次；之后它被提交进仓库，
    # 因为里面有针对明文 HTTP 的 Manifest 改动（见下）。
    if [ ! -d src-tauri/gen/android ]; then
      echo '首次生成 Android 工程…'
      npx tauri android init --ci
    fi

    # Android 9+ 默认禁止明文 HTTP。测试部署的后端是 http://，不开这个开关
    # 请求会被系统直接掐断（表现为'无法连接服务端'，且没有任何提示）。
    # Gradle wrapper 的发行包默认从 services.gradle.org 取，那个地址会 302 到
    # release-assets.githubusercontent.com —— 在这台机器上直接超时（60s 无响应）。
    # 腾讯云镜像目录结构相同，换掉即可。dist 会缓存进挂载出来的
    # GRADLE_USER_HOME，只下载一次。
    # 这里用两次纯字符串替换而不是正则：properties 文件里写的是
    # \`https\://\`（带反斜杠），正则表达它要套三层转义，容易写成错的。
    WRAPPER=src-tauri/gen/android/gradle/wrapper/gradle-wrapper.properties
    if ! grep -q 'mirrors.cloud.tencent.com' \"\$WRAPPER\"; then
      echo '把 Gradle 发行包换成国内镜像…'
      sed -i -e 's#services.gradle.org/distributions/#mirrors.cloud.tencent.com/gradle/#' \
             -e 's#downloads.gradle.org/distributions/#mirrors.cloud.tencent.com/gradle/#' \
             \"\$WRAPPER\"
    fi

    # 工程模板的 compileSdk 是 37，镜像里装的是 36（37 没有发布包，见 Dockerfile）。
    # 不动这个就会在 Gradle 阶段报 Failed to find target with hash string android-37。
    sed -i -E 's/^(\s*compileSdk = )37$/\136/; s/^(\s*targetSdk = )37$/\136/' \\
      src-tauri/gen/android/app/build.gradle.kts

    # release 构建不会自动开明文 HTTP（debug 的 build.gradle.kts 里已写死 true）。
    if [ \"\$MODE\" = release ]; then
      sed -i 's|manifestPlaceholders\[\"usesCleartextTraffic\"\] = \"false\"|manifestPlaceholders[\"usesCleartextTraffic\"] = \"true\"|' \
        src-tauri/gen/android/app/build.gradle.kts
    fi

    MANIFEST=src-tauri/gen/android/app/src/main/AndroidManifest.xml
    if ! grep -q 'usesCleartextTraffic' \"\$MANIFEST\"; then
      echo '在 Manifest 里开启明文 HTTP…'
      sed -i 's|<application\(.*\)>|<application\1 android:usesCleartextTraffic=\"true\">|' \"\$MANIFEST\"
    fi

    # 只打 arm64：覆盖全部现役手机。不加 --target 时打出来的是 universal
    # APK，四个 ABI（arm64/armv7/x86/x86_64）全塞进一个包，体积翻四倍。
    #
    # \`tauri android build\` 没有 \`--release\` 这个参数——**release 是默认行为**，
    # \`--debug\` 才是切到调试构建。原来这里写的是 \`--$MODE\`，debug 碰巧能用，
    # release 会直接报 \`unexpected argument '--release' found\` 并中止。
    if [ \"\$MODE\" = debug ]; then
      npx tauri android build --apk --debug --target aarch64
    else
      npx tauri android build --apk --target aarch64
    fi
  "
