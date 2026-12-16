#!/usr/bin/env bash
# bash scripts/sign-android.sh <unsigned.apk>。只签名和校验，不登记发行。
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd)
apk=$(realpath "${1:?请指定未签名 APK}")
ks=${ECHOTEAM_KEYSTORE_FILE:-$HOME/.cache/echoteam-build/android/echoteam-release.keystore}
pw=${ECHOTEAM_PASSWORD_FILE:-$HOME/.config/echoteam/keystore-password}
[[ -s $apk && -s $ks ]] || { echo '缺少 APK 或密钥库' >&2; exit 1; }
[[ -f $pw && -O $pw && -s $pw && ! -L $pw && $(stat -c %a "$pw") =~ ^[46]00$ ]] || {
  echo '需要当前用户专有的密码文件（权限 600 或 400）' >&2; exit 1;
}
cd "$root"
version=$(node -p "require('./package.json').version")
mkdir -p dist-release
tmp=$(mktemp -d dist-release/.sign-XXXXXXXX)
trap 'rm -f "$tmp/signed.apk"; rmdir "$tmp"' EXIT
out=dist-release/EchoTeam-$version-android-arm64.apk
[[ ! -e $out ]] || { echo '目标已存在，停止以免覆盖' >&2; exit 1; }
docker run --rm --network none --mount "type=bind,src=$apk,dst=/input.apk,readonly" \
  --mount "type=bind,src=$(realpath "$ks"),dst=/release.keystore,readonly" \
  --mount "type=bind,src=$(realpath "$pw"),dst=/run/pass,readonly" \
  echoteam-android-builder bash -ec '
    cd "$ANDROID_HOME/build-tools/36.0.0"
    ./zipalign -c 4 /input.apk
    ./apksigner sign --ks /release.keystore --ks-pass file:/run/pass --out /tmp/signed.apk /input.apk >&2
    cp /tmp/signed.apk /dev/stdout
  ' > "$tmp/signed.apk"
node scripts/publish-release.mjs --server http://127.0.0.1:8788 --dry-run \
  --platform android --arch aarch64 --version "$version" --file "$tmp/signed.apk"
ln "$tmp/signed.apk" "$out"
echo "已生成 $out"
