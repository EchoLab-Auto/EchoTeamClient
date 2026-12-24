#!/usr/bin/env bash
# 在容器内把 EchoTeam.app 装进一个 HFS+ 卷并压缩成 .dmg（需要 --privileged）。
#
# 三步：造卷 → 挂载后拷贝 → 压缩。中间任何一步失败都直接退出，不留半成品。
set -euo pipefail

APP_SRC="${1:-/release/cross/EchoTeam.app}"
OUT="${2:-/release/EchoTeam-0.1.0-arm64.dmg}"
IMG=/tmp/EchoTeam.img
MNT=/mnt/dmgvol

[ -d "$APP_SRC" ] || { echo "找不到 .app：$APP_SRC" >&2; exit 1; }

echo "=== 1. 造 HFS+ 卷 ==="
# 卷大小按 .app 体积 + 16 MB 余量：太紧会导致 macOS 打开时提示空间不足，
# 太大则 DMG 里全是空洞（压缩后虽小，但挂载后显示的容量会很怪）。
APP_MB=$(du -sm "$APP_SRC" | cut -f1)
SIZE_MB=$((APP_MB + 16))
echo ".app 占 ${APP_MB} MB，卷给 ${SIZE_MB} MB"
rm -f "$IMG"
dd if=/dev/zero of="$IMG" bs=1M count="$SIZE_MB" status=none
/usr/sbin/mkfs.hfsplus -v EchoTeam "$IMG" > /dev/null
echo "卷已创建"

echo
echo "=== 2. 挂载并拷贝 ==="
mkdir -p "$MNT"
mount -o loop,rw "$IMG" "$MNT"
cleanup() { umount "$MNT" 2>/dev/null || true; }
trap cleanup EXIT

cp -a "$APP_SRC" "$MNT/EchoTeam.app"
# 拖拽安装的惯例：卷根目录放一个指向 /Applications 的软链接
ln -sfn /Applications "$MNT/Applications"
sync

echo "卷内容："
ls -la "$MNT"

umount "$MNT"
trap - EXIT

echo
echo "=== 3. 压缩成 DMG（UDZO）==="
rm -f "$OUT"
dmg-hfsplus "$IMG" "$OUT" > /dev/null
ls -lh "$OUT"
echo "SHA256: $(sha256sum "$OUT" | cut -d' ' -f1)"

echo
echo "=== 4. 自检 ==="
# UDIF 的判据只有一条：文件尾部 512 字节的 koly 块，前 4 字节是 'koly'。
# 不用 `file`——它在这个镜像里没装，且它给出的 "zlib compressed data"
# 会让人误以为文件不对（DMG 的数据区本来就是压缩流）。
KOLY=$(tail -c 512 "$OUT" | head -c 4)
echo "尾部魔数：$KOLY（应为 koly）"
[ "$KOLY" = "koly" ] || { echo "不是合法 UDIF"; exit 1; }

# 容器里是 root，写出来的文件在宿主上归 nobody（600/644）——交还宿主用户，
# 不然下次宿主侧的脚本读它会被权限挡住（见 build-macos-dmg.sh 的说明）。
if [ -n "${HOST_UID:-}" ]; then
  chown "$HOST_UID:${HOST_GID:-$HOST_UID}" "$OUT"
fi
