![AthenaSIP Logo](docs/logos/athenasip_small_white.svg)

# AthenaPhone

[![CI](https://github.com/tomdionysus/athenaphone/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/tomdionysus/athenaphone/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/tomdionysus/athenaphone/branch/develop/graph/badge.svg)](https://codecov.io/gh/tomdionysus/athenaphone)
[![CodeQL](https://github.com/tomdionysus/athenaphone/actions/workflows/codeql.yml/badge.svg?branch=develop)](https://github.com/tomdionysus/athenaphone/actions/workflows/codeql.yml)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Release](https://img.shields.io/github/v/release/tomdionysus/athenaphone)](https://github.com/tomdionysus/athenaphone/releases)

An open source, standards-compliant SIP softphone for Android: audio and
video calls through any SIP server you choose, with no proprietary
components and no hosted service in the middle.

Developed with substantial use of AI-assisted implementation. If this troubles
you greatly, there are [many alternatives](https://en.wikipedia.org/wiki/Comparison_of_VoIP_software).
GPL-3.0-or-later; see [`LICENSE`](LICENSE).

**Status:** works on Android against servers that offer WebRTC media
(Asterisk with `webrtc = yes`, [AthenaSIP](https://github.com/tomdionysus/athenasip)).
Commodity providers that offer plain RTP do not work yet; the move to the
[PJSIP](https://www.pjsip.org) engine that fixes it is the current work. Not
yet published to an app store. iOS is targeted but has never been built.

## Build and install

You need Node 22, JDK 17, the Android SDK with NDK 27.1.12297006, make and
Perl, and a phone running Android 7 (API 24) or newer with USB or wireless
debugging on.

```bash
npm install
tools/ci.sh android
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

That builds PJSIP, OpenSSL and Opus for the phone from pinned sources (once,
about ten minutes, into `build/pjsip/`), then a standalone APK for 64-bit
phones. Leave out
`-PreactNativeArchitectures` to build every ABI. Without a release key it is
signed with the public debug key: it installs, but it is not fit for
distribution. [Building](docs/building.md) covers the release key.

## Set up an account

1. **Settings, Add account.** Choose the transport; the port defaults to
   5060 for UDP and TCP and 5061 for TLS.
2. For a server whose certificate comes from a private CA, paste the CA's
   PEM into **CA certificate**. Verification cannot be turned off.
3. Tap the account to make it active. The banner turns green once it is
   registered.

**Remain in background** (on by default) keeps the app online off screen.
If calls stop arriving, exempt AthenaPhone from battery optimisation, and on
phones with an app locker, lock it in the recent-apps view.

## Documentation

| | |
|---|---|
| [Building](docs/building.md) | [Using the app](docs/using.md) |
| [Standards](docs/standards.md) | [Architecture](docs/architecture.md) |
| [Testing](docs/testing.md) | [Releasing](docs/releasing.md) |
| [Principles and laws](docs/principles-and-laws.md) | [Contributing](CONTRIBUTING.md) |
| [Roadmap](TODO/ACTIVE.md) | [Changelog](CHANGELOG.md) |
| [Code of Conduct](CODE_OF_CONDUCT.md) | |

Copyright (C) 2026 Tom Cully
