#!/bin/bash
# Build the UI and sign with the owner-controlled certificate for ru.okvionsales.app only.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
tools="$ANDROID_HOME/build-tools/35.0.0"
store="${OKVION_SIGNING_HOME:-$HOME/.android/okvionsales}"
if ! test -s "$store/release.p12" || ! test -s "$store/release.pass"; then
  echo 'Missing release key. Restore the original signing directory before publishing an update.' >&2
  exit 1
fi
./gradlew "$@" :app:assembleRelease
release='app/build/outputs/apk/release'
dest='../output/rustore'
mkdir -p "$dest"
version="$(sed -nE 's/.*"versionName": "([0-9.]+)".*/\1/p' "$release/output-metadata.json" | head -n 1)"
test -n "$version"
signed="$dest/Okvion-Sales-$version.apk"
"$tools/zipalign" -c -P 16 4 "$release/app-release-unsigned.apk"
"$tools/apksigner" sign --ks "$store/release.p12" --ks-key-alias okvionsales \
  --ks-pass "file:$store/release.pass" \
  --v4-signing-enabled false --out "$signed" "$release/app-release-unsigned.apk"
"$tools/apksigner" verify --verbose --print-certs "$signed"
shasum -a 256 "$signed"
