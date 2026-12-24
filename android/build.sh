#!/usr/bin/env bash
# Builds the DevProxy VPN companion APK with plain Android SDK tools (no Gradle/NDK).
# Output: android/build/devproxy-vpn.apk  (copied into dist/android by the extension build)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
BT="$SDK/build-tools/$(ls "$SDK/build-tools" | sort -V | grep -v '^37' | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-* | sort -V | tail -1)"
ANDROID_JAR="$PLATFORM/android.jar"
OUT="$HERE/build"
KEYSTORE="$HERE/devproxy-debug.keystore"

echo "build-tools: $BT"
echo "platform:    $PLATFORM"

rm -rf "${OUT:?}/classes" "${OUT:?}/dex"
mkdir -p "$OUT/classes" "$OUT/dex"

javac --release 11 -nowarn -d "$OUT/classes" -classpath "$ANDROID_JAR" \
  $(find "$HERE/src" -name '*.java')

"$BT/d8" --min-api 29 --lib "$ANDROID_JAR" --output "$OUT/dex" $(find "$OUT/classes" -name '*.class')

"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$ANDROID_JAR" --manifest "$HERE/AndroidManifest.xml"
(cd "$OUT/dex" && zip -q -j "$OUT/unsigned.apk" classes.dex)

"$BT/zipalign" -f -p 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"

if [ ! -f "$KEYSTORE" ]; then
  # Dev-only signing key, kept stable so `adb install -r` can upgrade the app.
  keytool -genkeypair -keystore "$KEYSTORE" -storepass devproxy -keypass devproxy \
    -alias devproxy -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=DevProxy Debug" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:devproxy --key-pass pass:devproxy \
  --out "$OUT/devproxy-vpn.apk" "$OUT/aligned.apk"
rm -f "$OUT/unsigned.apk" "$OUT/aligned.apk" "$OUT/devproxy-vpn.apk.idsig"
echo "built $OUT/devproxy-vpn.apk"
