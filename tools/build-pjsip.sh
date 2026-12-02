#!/bin/sh
#
# AthenaPhone - Open Source SIP Softphone
#
# Copyright (C) 2026 Tom Cully <mail@tomcully.com>
# Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
#
# Build PJSIP with OpenSSL, Opus and libvpx from pinned, checksummed sources.
#
#   tools/build-pjsip.sh fetch           download and verify the sources
#   tools/build-pjsip.sh ndk             download and verify the Android NDK (Linux x86_64;
#                                        elsewhere set ANDROID_NDK_ROOT to the SDK's NDK)
#   tools/build-pjsip.sh host            OpenSSL, Opus, libvpx and PJSIP for this machine
#   tools/build-pjsip.sh android <abi>   the same for Android: arm64-v8a or x86_64
#
# Everything goes under build/pjsip/ (WORK overrides). JOBS sets the
# parallelism (default 2). Nothing here is RSA: TLS is OpenSSL's, and the
# certificates and keys in use are the servers' and the accounts' own.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WORK:-$ROOT/build/pjsip}"
JOBS="${JOBS:-2}"
SRC="$WORK/src"

PJSIP_VERSION=2.17
PJSIP_URL="https://github.com/pjsip/pjproject/archive/refs/tags/$PJSIP_VERSION.tar.gz"
PJSIP_SHA256=065fe06c06788d97c35f563796d59f00ce52fe9558a52d7b490a042a966facce

OPENSSL_VERSION=3.5.9
OPENSSL_URL="https://www.openssl.org/source/openssl-$OPENSSL_VERSION.tar.gz"
OPENSSL_SHA256=603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a

OPUS_VERSION=1.6.1
OPUS_URL="https://downloads.xiph.org/releases/opus/opus-$OPUS_VERSION.tar.gz"
OPUS_SHA256=6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1

# VP8 is what is offered; H.264 on Android comes from the platform's
# MediaCodec. libvpx keeps VP9, which PJSIP's codec links whether offered or
# not (config_site turns it off).
VPX_VERSION=1.17.0
VPX_URL="https://github.com/webmproject/libvpx/archive/refs/tags/v$VPX_VERSION.tar.gz"
VPX_SHA256=1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a
VPX_OPTIONS="--disable-shared --enable-static --enable-pic --disable-examples --disable-tools --disable-docs --disable-unit-tests"

# The NDK the app builds with (android/build.gradle, ndkVersion 27.1.12297006).
NDK_RELEASE=r27b
NDK_URL="https://dl.google.com/android/repository/android-ndk-$NDK_RELEASE-linux.zip"
NDK_SHA1=6fc476b2e57d7c01ac0c95817746b927035b9749
NDK="${ANDROID_NDK_ROOT:-$WORK/android-ndk-$NDK_RELEASE}"
ANDROID_API=24

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

sha1() {
  if command -v sha1sum >/dev/null 2>&1; then sha1sum "$1" | cut -d' ' -f1; else shasum -a 1 "$1" | cut -d' ' -f1; fi
}

# download <url> <file> <expected> <sha256|sha1>
download() {
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  got="$($4 "$2")"
  if [ "$got" != "$3" ]; then
    echo "checksum mismatch for $2: expected $3, got $got" >&2
    rm -f "$2"
    exit 1
  fi
}

fetch() {
  mkdir -p "$SRC"
  download "$PJSIP_URL" "$SRC/pjproject-$PJSIP_VERSION.tar.gz" "$PJSIP_SHA256" sha256
  download "$OPENSSL_URL" "$SRC/openssl-$OPENSSL_VERSION.tar.gz" "$OPENSSL_SHA256" sha256
  download "$OPUS_URL" "$SRC/opus-$OPUS_VERSION.tar.gz" "$OPUS_SHA256" sha256
  download "$VPX_URL" "$SRC/libvpx-$VPX_VERSION.tar.gz" "$VPX_SHA256" sha256
  echo "sources verified in $SRC"
}

ndk() {
  if [ -x "$NDK/ndk-build" ]; then
    echo "NDK already at $NDK"
    return
  fi
  mkdir -p "$WORK"
  download "$NDK_URL" "$WORK/android-ndk-$NDK_RELEASE-linux.zip" "$NDK_SHA1" sha1
  (cd "$WORK" && unzip -q "android-ndk-$NDK_RELEASE-linux.zip")
  echo "NDK at $NDK"
}

# unpack <name-version> <dir>: a fresh copy of a source tree
unpack() {
  rm -rf "$2"
  mkdir -p "$2"
  tar -xzf "$SRC/$1.tar.gz" -C "$2" --strip-components=1
}

# The PJSIP settings every target shares: TLS and DTLS-SRTP on OpenSSL, SDES
# as well, and DTLS-SRTP offered first, as WebRTC servers require. Video with
# VP8 and PJSIP's own libyuv; the color bar source stays, for tests.
config_site() {
  cat > "$1/pjlib/include/pj/config_site.h" <<EOF
$2
#define PJ_HAS_SSL_SOCK 1
#define PJMEDIA_HAS_SRTP 1
#define PJMEDIA_SRTP_HAS_DTLS 1
#define PJMEDIA_SRTP_HAS_SDES 1
#define PJMEDIA_HAS_OPUS_CODEC 1
#define PJMEDIA_HAS_VIDEO 1
#define PJMEDIA_HAS_VPX_CODEC_VP9 0
/* The default 4000 bytes refuses an INVITE whose SDP a media relay has
   filled with ICE candidates; servers send messages well past that. */
#define PJSIP_MAX_PKT_LEN 16384
#include <pj/config_site_sample.h>
EOF
}

host() {
  out="$WORK/host"
  build="$out/build"
  # OpenSSL and Opus install into their own prefix, and each build starts from
  # an empty tree: PJSIP puts the --with-ssl prefix's include directory ahead
  # of its own, so pj headers installed there earlier would be compiled in
  # instead of this build's config_site.h.
  deps="$out/deps"
  rm -rf "$out"
  mkdir -p "$build"

  unpack "openssl-$OPENSSL_VERSION" "$build/openssl"
  (cd "$build/openssl" && ./config no-shared no-tests --prefix="$deps" --libdir=lib && make -j"$JOBS" && make install_sw)

  unpack "opus-$OPUS_VERSION" "$build/opus"
  (cd "$build/opus" && ./configure --prefix="$deps" --disable-shared --disable-doc --disable-extra-programs && make -j"$JOBS" && make install)

  unpack "libvpx-$VPX_VERSION" "$build/libvpx"
  # shellcheck disable=SC2086
  (cd "$build/libvpx" && ./configure --prefix="$deps" $VPX_OPTIONS && make -j"$JOBS" && make install)

  unpack "pjproject-$PJSIP_VERSION" "$build/pjproject"
  config_site "$build/pjproject" ""
  (cd "$build/pjproject" &&
    ./configure --prefix="$out" --with-ssl="$deps" --with-opus="$deps" --with-vpx="$deps" --disable-sound \
      --disable-libwebrtc --disable-sdl --disable-ffmpeg --disable-v4l2 --disable-openh264 &&
    make dep && make -j"$JOBS" && make install)
  echo "host build in $out"
}

android() {
  abi="$1"
  case "$abi" in
    arm64-v8a) triple=aarch64-linux-android openssl_target=android-arm64 vpx_target=arm64-android-gcc ;;
    x86_64) triple=x86_64-linux-android openssl_target=android-x86_64 vpx_target=x86_64-android-gcc ;;
    *) echo "unknown ABI: $abi (arm64-v8a or x86_64)" >&2; exit 2 ;;
  esac
  [ -x "$NDK/ndk-build" ] || { echo "no NDK at $NDK: run tools/build-pjsip.sh ndk" >&2; exit 1; }

  # The NDK names its macOS toolchain darwin-x86_64 on Apple silicon too.
  case "$(uname -s)" in
    Darwin) toolchain="$NDK/toolchains/llvm/prebuilt/darwin-x86_64" ;;
    *) toolchain="$NDK/toolchains/llvm/prebuilt/linux-x86_64" ;;
  esac
  out="$WORK/android-$abi"
  build="$out/build"
  deps="$out/deps"
  rm -rf "$out"
  mkdir -p "$build"

  unpack "openssl-$OPENSSL_VERSION" "$build/openssl"
  (cd "$build/openssl" &&
    ANDROID_NDK_ROOT="$NDK" PATH="$toolchain/bin:$PATH" \
      ./Configure "$openssl_target" -D__ANDROID_API__="$ANDROID_API" no-shared no-tests --prefix="$deps" --libdir=lib &&
    PATH="$toolchain/bin:$PATH" make -j"$JOBS" && make install_sw)

  unpack "opus-$OPUS_VERSION" "$build/opus"
  (cd "$build/opus" &&
    CC="$toolchain/bin/$triple$ANDROID_API-clang" AR="$toolchain/bin/llvm-ar" RANLIB="$toolchain/bin/llvm-ranlib" \
      ./configure --host="$triple" --prefix="$deps" --disable-shared --disable-doc --disable-extra-programs &&
    make -j"$JOBS" && make install)

  unpack "libvpx-$VPX_VERSION" "$build/libvpx"
  # shellcheck disable=SC2086
  (cd "$build/libvpx" &&
    CC="$toolchain/bin/$triple$ANDROID_API-clang" CXX="$toolchain/bin/$triple$ANDROID_API-clang++" \
      AR="$toolchain/bin/llvm-ar" AS="$toolchain/bin/$triple$ANDROID_API-clang" LD="$toolchain/bin/$triple$ANDROID_API-clang" \
      STRIP="$toolchain/bin/llvm-strip" NM="$toolchain/bin/llvm-nm" \
      ./configure --target="$vpx_target" --prefix="$deps" $VPX_OPTIONS &&
    make -j"$JOBS" && make install)

  # Video turns on the OpenGL ES renderer and the camera; MediaCodec (H.264)
  # is detected from the NDK's libmediandk.
  unpack "pjproject-$PJSIP_VERSION" "$build/pjproject"
  config_site "$build/pjproject" "#define PJ_CONFIG_ANDROID 1"
  (cd "$build/pjproject" &&
    ANDROID_NDK_ROOT="$NDK" TARGET_ABI="$abi" APP_PLATFORM="android-$ANDROID_API" \
      ./configure-android --use-ndk-cflags --prefix="$out" --with-ssl="$deps" --with-opus="$deps" --with-vpx="$deps" &&
    make dep && make -j"$JOBS" && make install)

  # PJSIP's camera on Android is Java (org.pjsip, found by name from C):
  # android/engine compiles these with the app.
  mkdir -p "$out/java/org/pjsip"
  cp "$build/pjproject/pjmedia/src/pjmedia-videodev/android/PjCamera2.java" \
    "$build/pjproject/pjmedia/src/pjmedia-videodev/android/PjCameraInfo2.java" "$out/java/org/pjsip/"
  echo "android $abi build in $out"
}

case "${1:-}" in
  fetch) fetch ;;
  ndk) ndk ;;
  host) fetch && host ;;
  android) fetch && android "${2:-arm64-v8a}" ;;
  *)
    echo "usage: tools/build-pjsip.sh fetch|ndk|host|android <arm64-v8a|x86_64>" >&2
    exit 2
    ;;
esac
