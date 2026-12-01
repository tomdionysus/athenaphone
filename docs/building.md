# Building

## What you need

- Node 22.11 or newer and npm.
- JDK 17.
- The Android SDK, with the NDK version `android/build.gradle` names; Gradle
  installs the rest on first build.
- make and Perl, for PJSIP and OpenSSL.
- A phone running Android 7 (API 24) or newer with USB or wireless
  debugging on. The PJSIP engine is built for arm64-v8a only so far, so an
  emulator runs the app on JsSIP alone.

`npm install` also applies the patches in `patches/` (see
[architecture](architecture.md#patches)).

## A release build

A release build carries its JavaScript bundle and runs without a computer.

```bash
npm install
ANDROID_NDK_ROOT=$ANDROID_HOME/ndk/27.1.12297006 tools/build-pjsip.sh android arm64-v8a
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
adb install -r app/build/outputs/apk/release/app-release.apk
```

The second line builds PJSIP, OpenSSL and Opus from pinned, checksummed
sources into `build/pjsip/` (once, about ten minutes). `tools/ci.sh android`
does the second and third lines in one, skipping PJSIP when it is built.
Leave out `-PreactNativeArchitectures` to build every ABI. The version the
app reports comes from `package.json`.

Both signing keys are EC P-256. A release build is signed with the release
key when `android/keystore.properties` exists (gitignored), with these lines:

```
storeFile=/path/to/athenaphone-release.p12
storePassword=...
keyAlias=athenaphone
keyPassword=...
```

Without it, a release build is signed with the public debug key in
`android/app`: it installs, but it is not fit for distribution. Android
refuses to install a build signed with one key over a build signed with
another; uninstall first.

Over wireless adb an install takes minutes.

## A development build

A debug build loads its JavaScript from Metro on your computer and reloads
as you edit.

```bash
npm start
npm run android
```

The phone reaches Metro through `adb reverse tcp:8081 tcp:8081`, which has to
be set again for every adb session. Without it the app closes about three
seconds after launch, with nothing on screen to say why.

## Icons

`scripts/generate-icons.sh` rasterises the launcher icons from
`assets/logo/`. It needs `rsvg-convert`. Run it after changing the logo, and
commit the PNGs it writes.

## iOS

The tree has an `ios/` project, but it has never been built. It needs Xcode
and CocoaPods (`cd ios && pod install`).
