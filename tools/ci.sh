#!/bin/sh
#
# AthenaPhone - Open Source SIP Softphone
#
# Copyright (C) 2026 Tom Cully <mail@tomcully.com>
# Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
#
# One step of the checks, the same in GitHub's runner and on a workstation:
#
#   tools/ci.sh check     the header block on every source, Prettier, ESLint, the typecheck
#   tools/ci.sh test      the unit tests, with an lcov report in build/coverage/lcov.info
#   tools/ci.sh android   a release APK for arm64-v8a, signed with the debug key
#
# Each step expects `npm ci` to have run. docs/testing.md has the rest.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

check() {
  missing=0
  for file in $(git ls-files '*.ts' '*.tsx' '*.js' '*.kt' '*.gradle' '*.sh' ':!ios/**'); do
    if ! head -n 8 "$file" | grep -q 'Copyright (C)'; then
      echo "no header block: $file"
      missing=1
    fi
  done
  [ "$missing" -eq 0 ]
  npm run --silent format:check
  npm run --silent lint
  npm run --silent typecheck
}

unit() {
  npx jest --ci --coverage
}

android() {
  (cd android && ./gradlew --no-daemon assembleRelease -PreactNativeArchitectures=arm64-v8a)
}

case "${1:-}" in
  check) check ;;
  test) unit ;;
  android) android ;;
  *)
    echo "usage: tools/ci.sh check|test|android" >&2
    exit 2
    ;;
esac
