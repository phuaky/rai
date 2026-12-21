#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo 'Open in Brave helper requires macOS.' >&2
  exit 1
fi

rai_script_dir="$(cd "$(dirname "$0")" && pwd)"
rai_app="${1:-$HOME/Applications/rai Open in Brave.app}"
rai_build="$(mktemp -d "${TMPDIR:-/tmp}/rai-brave-build.XXXXXX")"

# Compile before updating the installed app. Keep the build directory for diagnosis.
xcrun clang -O2 -fobjc-arc -framework AppKit \
  "$rai_script_dir/brave-helper/main.m" -o "$rai_build/rai-brave"
mkdir -p "$rai_app/Contents/MacOS"
cp "$rai_build/rai-brave" "$rai_app/Contents/MacOS/rai-brave"
cp "$rai_script_dir/brave-helper/Info.plist" "$rai_app/Contents/Info.plist"
codesign --force --sign - "$rai_app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$rai_app"
printf 'Installed Open in Brave helper: %s\n' "$rai_app"
