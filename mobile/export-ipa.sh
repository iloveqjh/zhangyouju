#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# -eq 2 ]] || fail '用法：bash export-ipa.sh /路径/ExportOptions.plist /路径/新输出目录'
[[ $(uname -s) == Darwin ]] || fail '导出签名安装包需要 macOS 和 Xcode。'
for tool in xcodebuild codesign security plutil ditto node npm; do
  command -v "$tool" >/dev/null || fail "缺少构建工具 $tool。"
done

options_dir=$(cd -- "$(dirname -- "$1")" && pwd -P)
options="$options_dir/$(basename -- "$1")"
[[ -f "$options" ]] || fail '找不到 Xcode 导出的 ExportOptions.plist。'
plutil -lint -s "$options"
destination=$(plutil -extract destination raw -o - "$options" 2>/dev/null || true)
[[ -z "$destination" || "$destination" == export ]] || fail '请选择导出到本地的 Xcode 选项。'

output_dir=$(cd -- "$(dirname -- "$2")" && pwd -P)
output="$output_dir/$(basename -- "$2")"
[[ ! -e "$output" && ! -L "$output" ]] || fail '请指定一个尚不存在的输出目录。'

mobile_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/ledger-ios.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

cd -- "$mobile_dir"
npm ci
npm run sync:ios
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$work/Ledger.xcarchive" archive
xcodebuild -exportArchive -archivePath "$work/Ledger.xcarchive" \
  -exportOptionsPlist "$options" -exportPath "$work/export"

packages=("$work/export/"*.ipa)
[[ ${#packages[@]} -eq 1 && -s "${packages[0]}" ]] || fail 'Xcode 未导出唯一的 IPA 文件。'
ditto -x -k "${packages[0]}" "$work/package"
apps=("$work/package/Payload/"*.app)
[[ ${#apps[@]} -eq 1 && -f "${apps[0]}/embedded.mobileprovision" ]] \
  || fail '安装包缺少唯一的应用或设备描述文件。'
codesign --verify --deep --strict -R='anchor apple generic' "${apps[0]}"
security cms -D -i "${apps[0]}/embedded.mobileprovision" -o "$work/profile.plist"
if ! plutil -extract ProvisionedDevices json -o - "$work/profile.plist" | node -e '
  const devices = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const expected = process.env.LEDGER_IOS_DEVICE_UDID?.trim().toLowerCase();
  const eligible = Array.isArray(devices) && devices.some(device =>
    typeof device === "string" && device.length > 0 && (!expected || device.toLowerCase() === expected));
  process.exitCode = eligible ? 0 : 1;
'; then
  fail '设备描述文件未授权已注册设备或未包含指定 iPhone。请核对导出选项。'
fi

mkdir -- "$output"
cp -- "${packages[0]}" "$output/Ledger.ipa"
printf '已导出并核验签名 %s\n' "$output/Ledger.ipa"
