#!/usr/bin/env bash
# 一条命令完成 EchoTeamClient 的一次客户端发行。
#
# 用法：
#   scripts/release.sh 0.3.19 --notes "登录成功退场动画"
#
# 做完全部六步（以前是 6 条命令 + 手工 cp，漏一步就得从头再来）：
#   1. 预检：版本号格式 / 工作区干净 / docker 镜像 / 令牌 / 服务端可达
#   2. 版本号五处同步：package.json、package-lock.json、src-tauri/Cargo.toml、
#      src-tauri/tauri.conf.json、src-tauri/Cargo.lock
#   3. 四端构建：Android(release) → 签名；Windows NSIS；macOS universal
#      （.dmg + 自更新用的 .app.tar.gz）；Web（同源 dist，服务端直接托管）
#   4. 把要登记的三个文件拷进 <data_dir>/releases/files/
#   5. 逐平台登记（scripts/publish-release.mjs）：android / macos×2 / windows / web
#   6. 提交版本号并 push
#
# 断点续跑：任何一步失败，修好后加 --skip-build 复用 dist-release/ 里已有产物。
#
# 选项：
#   --notes TEXT       发行说明（写进更新提示；不填就用版本号）
#   --skip-build       不构建，直接用 dist-release/ 里已有产物（只拷贝/登记/提交）
#   --only LIST        只做其中几端，逗号分隔：android,windows,macos,web
#   --skip-publish     只构建 + 拷贝，不登记
#   --skip-git         不 commit / push
#   --no-push          只 commit 不 push
#   --api-base URL     壳里注入的后端地址（默认 http://192.168.31.151:8788）
#   --server URL       更新服务地址（默认 http://127.0.0.1:8788）
#   --data-dir DIR     服务端数据目录（默认 ~/.local/share/echoteam/data）
#   --token TOKEN      管理员令牌（默认 $ECHOTEAM_TOKEN，其次 /tmp/token.txt）
#   --ks-pass FILE     Android 密钥库密码文件（默认 $ECHOTEAM_PASSWORD_FILE，
#                      其次 ~/.config/echoteam/keystore-password，再次 /tmp/ks-pass）
#   -h, --help
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# 非交互 shell 里常常没有 nvm 的 node —— 补一下，不然 npm/脚本全找不到
if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do
    if [ -x "$d/node" ]; then
      export PATH="$d:$PATH"
      break
    fi
  done
fi
command -v node >/dev/null 2>&1 || { echo "找不到 node（也没在 ~/.nvm 里找到）" >&2; exit 1; }

VERSION=""
NOTES=""
SKIP_BUILD=0
SKIP_PUBLISH=0
SKIP_GIT=0
NO_PUSH=0
ONLY="android,windows,macos,web"
API_BASE="http://192.168.31.151:8788"
SERVER="http://127.0.0.1:8788"
DATA_DIR="${ECHOTEAM_DATA_DIR:-$HOME/.local/share/echoteam/data}"
TOKEN="${ECHOTEAM_TOKEN:-}"
KS_PASS="${ECHOTEAM_PASSWORD_FILE:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --notes) NOTES="${2:?--notes 缺少值}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-publish) SKIP_PUBLISH=1; shift ;;
    --skip-git) SKIP_GIT=1; shift ;;
    --no-push) NO_PUSH=1; shift ;;
    --only) ONLY="${2:?--only 缺少值}"; shift 2 ;;
    --api-base) API_BASE="${2:?--api-base 缺少值}"; shift 2 ;;
    --server) SERVER="${2:?--server 缺少值}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:?--data-dir 缺少值}"; shift 2 ;;
    --token) TOKEN="${2:?--token 缺少值}"; shift 2 ;;
    --ks-pass) KS_PASS="${2:?--ks-pass 缺少值}"; shift 2 ;;
    -h|--help)
      awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "$0"
      exit 0
      ;;
    -*) echo "未知选项：$1" >&2; exit 2 ;;
    *) VERSION="$1"; shift ;;
  esac
done

if [ -z "$VERSION" ]; then
  echo "缺少版本号：scripts/release.sh <X.Y.Z> --notes '…'（--help 看用法）" >&2
  exit 2
fi
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "版本号必须是 X.Y.Z 三段数字：$VERSION" >&2
  exit 2
fi

has_platform() {
  case ",$ONLY," in
    *",$1,"*) return 0 ;;
    *) return 1 ;;
  esac
}

# ── 进度与耗时 ──────────────────────────────────────────────────────────────
T_ALL=$(date +%s)
STAGE_T0=$T_ALL
stage() {
  STAGE_T0=$(date +%s)
  printf '\n\033[1;36m[%s] %s\033[0m\n' "$(date +%T)" "$*"
}
stage_done() {
  printf '\033[2m        %s 用时 %ds\033[0m\n' "$1" "$(( $(date +%s) - STAGE_T0 ))"
}

# ── 1. 预检 ─────────────────────────────────────────────────────────────────
stage "预检"

# 工作区只允许五处版本文件是脏的：否则发行提交会把没提交的改动一起裹进去
dirty="$(git status --porcelain | awk '{print $2}' | grep -v -E '^(package\.json|package-lock\.json|src-tauri/Cargo\.toml|src-tauri/tauri\.conf\.json|src-tauri/Cargo\.lock)$' || true)"
if [ -n "$dirty" ]; then
  echo "工作区有未提交的改动，先提交再发布：" >&2
  echo "$dirty" >&2
  exit 1
fi

for img in echoteam-android-builder echoteam-windows-builder echoteam-macos-builder echoteam-dmg-builder; do
  docker image inspect "$img" >/dev/null 2>&1 || { echo "缺 docker 镜像：$img" >&2; exit 1; }
done

if [ -z "$TOKEN" ] && [ -f /tmp/token.txt ]; then
  TOKEN="$(cat /tmp/token.txt)"
fi
if [ -z "$TOKEN" ]; then
  echo "缺少管理员令牌：--token 或 ECHOTEAM_TOKEN（或 /tmp/token.txt）" >&2
  exit 1
fi

curl -fsS --max-time 5 "$SERVER/api/health" >/dev/null 2>&1 \
  || { echo "服务端不可达：$SERVER" >&2; exit 1; }

if has_platform android && [ -z "$KS_PASS" ]; then
  for f in "$HOME/.config/echoteam/keystore-password" /tmp/ks-pass; do
    if [ -f "$f" ]; then
      KS_PASS="$f"
      break
    fi
  done
  [ -n "$KS_PASS" ] || { echo "找不到 Android 密钥库密码文件（--ks-pass / ECHOTEAM_PASSWORD_FILE）" >&2; exit 1; }
fi

[ -n "$NOTES" ] || NOTES="$VERSION"
echo "版本 $VERSION ｜ 平台 ${ONLY} ｜ 服务端 ${SERVER}"
echo "说明：${NOTES}"
stage_done "预检"

# ── 2. 版本号五处同步 ───────────────────────────────────────────────────────
stage "版本号五处同步 → ${VERSION}"

node - "$VERSION" <<'NODE'
const fs = require('node:fs')
const v = process.argv[2]
const read = f => fs.readFileSync(f, 'utf8')
const write = (f, s) => fs.writeFileSync(f, s)

// package.json：顶层 version（第一处）
{
  const file = 'package.json'
  const s = read(file)
  write(file, s.replace(/^(\s*"version":\s*")[^"]+(")/m, `$1${v}$2`))
}

// package-lock.json：顶层 version + packages[""].version 都写成同一个值 → 全量替换旧值
// 旧值从 lock 文件自己读（顶层第一个 version 就是根包版本）：不能读 package.json，
// 上面那段已经把它改成本次的 v 了（2026-12-24 踩过一次：old===v 直接跳过）。
{
  const file = 'package-lock.json'
  const s = read(file)
  const m = s.match(/"version":\s*"([^"]+)"/)
  if (!m) throw new Error('package-lock.json 读不到顶层 version')
  const old = m[1]
  if (old !== v) {
    const parts = s.split(`"version": "${old}"`)
    if (parts.length < 3) throw new Error(`package-lock.json 里找不到两处 ${old}`)
    write(file, parts.join(`"version": "${v}"`))
  }
}

// src-tauri/Cargo.toml：`version = "x.y.z"` 第一处
{
  const file = 'src-tauri/Cargo.toml'
  const s = read(file)
  write(file, s.replace(/^version = "[^"]+"/m, `version = "${v}"`))
}

// src-tauri/tauri.conf.json：顶层 version
{
  const file = 'src-tauri/tauri.conf.json'
  const s = read(file)
  write(file, s.replace(/^(\s*"version":\s*")[^"]+(")/m, `$1${v}$2`))
}

// src-tauri/Cargo.lock：只改 echoteam-client 那个包的 version，别的包不动
{
  const file = 'src-tauri/Cargo.lock'
  const s = read(file)
  write(
    file,
    s.replace(
      /(name = "echoteam-client"\nversion = ")[^"]+(")/,
      `$1${v}$2`
    )
  )
}

for (const [file, re] of [
  ['package.json', new RegExp(`"version": "${v}"`)],
  ['package-lock.json', new RegExp(`"version": "${v}"`, 'g')],
  ['src-tauri/Cargo.toml', new RegExp(`^version = "${v}"$`, 'm')],
  ['src-tauri/tauri.conf.json', new RegExp(`"version": "${v}"`)],
  ['src-tauri/Cargo.lock', new RegExp(`name = "echoteam-client"\\nversion = "${v}"`)],
]) {
  const m = read(file).match(re)
  if (!m) throw new Error(`${file} 的版本号没同步成 ${v}`)
  console.log(`  ${file}: ${[...m].length} 处 → ${v}`)
}
NODE

stage_done "版本同步"

# ── 3. 构建 ─────────────────────────────────────────────────────────────────
APK_ART="dist-release/EchoTeam-${VERSION}-android-arm64.apk"
MAC_ART="dist-release/EchoTeam-${VERSION}-macos-universal.app.tar.gz"
WIN_ART="dist-release/EchoTeam-${VERSION}-windows-x64-setup.exe"
FILES_DIR="${DATA_DIR}/releases/files"

if [ "$SKIP_BUILD" = 0 ]; then
  if has_platform android; then
    stage "Android：release 构建"
    rm -f "$APK_ART"
    bash scripts/build-android.sh "$API_BASE" release
    APK="$(ls -t src-tauri/gen/android/app/build/outputs/apk/*/release/*.apk | head -1)"
    [ -f "$APK" ] || { echo "找不到未签名 APK" >&2; exit 1; }
    stage_done "Android 构建"

    stage "Android：正式密钥签名 + 验签"
    ECHOTEAM_PASSWORD_FILE="$KS_PASS" bash scripts/sign-android.sh "$APK"
    stage_done "Android 签名"
  fi

  if has_platform windows; then
    stage "Windows：交叉编译 + NSIS"
    bash scripts/build-windows-cross.sh "$API_BASE"
    stage_done "Windows 构建"
  fi

  if has_platform macos; then
    stage "macOS：universal 构建（.dmg + .app.tar.gz）"
    bash scripts/build-macos-dmg.sh "$API_BASE"
    stage_done "macOS 构建"
  fi

  if has_platform web; then
    stage "Web：同源 dist（不注入 API 基点）"
    # 上面几端的构建会把 VITE_ECHOTEAM_API 烤进 dist；服务端托管的是同源
    # 页面，必须是不带基点的这一份 —— 所以 Web 放最后、显式清掉该变量。
    env -u VITE_ECHOTEAM_API npm run build
    stage_done "Web 构建"
  fi
else
  echo
  echo "（--skip-build：复用 dist-release/ 里已有产物）"
fi

# 产物齐全性检查（不构建时也要查）
if has_platform android; then [ -f "$APK_ART" ] || { echo "缺 $APK_ART（去掉 --skip-build 重跑）" >&2; exit 1; }; fi
if has_platform macos; then [ -f "$MAC_ART" ] || { echo "缺 $MAC_ART（去掉 --skip-build 重跑）" >&2; exit 1; }; fi
if has_platform windows; then [ -f "$WIN_ART" ] || { echo "缺 $WIN_ART（去掉 --skip-build 重跑）" >&2; exit 1; }; fi

# ── 4. 拷进 releases/files ─────────────────────────────────────────────────
stage "拷贝产物 → ${FILES_DIR}"
mkdir -p "$FILES_DIR"
if has_platform android; then cp -f "$APK_ART" "$FILES_DIR/"; fi
if has_platform macos; then cp -f "$MAC_ART" "$FILES_DIR/"; fi
if has_platform windows; then cp -f "$WIN_ART" "$FILES_DIR/"; fi
ls -lh "$FILES_DIR" | grep "$VERSION" || true
stage_done "拷贝"

# ── 5. 登记发行 ─────────────────────────────────────────────────────────────
if [ "$SKIP_PUBLISH" = 0 ]; then
  stage "登记发行（publish-release.mjs）"
  pub() {
    node scripts/publish-release.mjs \
      --server "$SERVER" --token "$TOKEN" --version "$VERSION" --notes "$NOTES" "$@" \
      | tail -3
  }
  if has_platform android; then
    pub --platform android --arch aarch64 --kind apk --file "$FILES_DIR/$(basename "$APK_ART")"
  fi
  if has_platform macos; then
    pub --platform macos --arch aarch64 --kind app --file "$FILES_DIR/$(basename "$MAC_ART")"
    pub --platform macos --arch x86_64 --kind app --file "$FILES_DIR/$(basename "$MAC_ART")"
  fi
  if has_platform windows; then
    pub --platform windows --arch x86_64 --kind nsis --file "$FILES_DIR/$(basename "$WIN_ART")"
  fi
  if has_platform web; then
    pub --platform web --arch any --kind web
  fi
  stage_done "登记"
else
  echo
  echo "（--skip-publish：不登记）"
fi

# ── 6. 提交 + 推送 ──────────────────────────────────────────────────────────
if [ "$SKIP_GIT" = 0 ]; then
  stage "提交版本号并推送"
  git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/tauri.conf.json src-tauri/Cargo.lock
  if git diff --cached --quiet; then
    echo "  版本号无变化，跳过提交"
  else
    git commit -q -m "chore(release): ${VERSION} —— ${NOTES}" \
      -m "版本号五处同步，四端重新构建并登记（含 macOS 通用包 aarch64 / x86_64 两条）。"
  fi
  if [ "$NO_PUSH" = 0 ]; then
    git push origin HEAD
  fi
  stage_done "提交推送"
else
  echo
  echo "（--skip-git：不提交不推送）"
fi

printf '\n\033[1;32m✔ %s 发布完成，总用时 %ds\033[0m\n' "$VERSION" "$(( $(date +%s) - T_ALL ))"
