# Contributing to AthenaPhone

## Branches

- `main` is the last stable state. Nothing is committed to it directly;
  stable states reach it by merging `develop`.
- `develop` is where work happens. Pull requests target `develop`.
- Work that needs isolation branches off `develop` as `feature/<short-name>`
  and merges back into `develop`.

## Tags and releases

Tags are exactly `x.y.z`: annotated, no `v` prefix, no suffix, cut from
`main`. The tag, `package.json` and the Android `versionName` are the same
number. [docs/releasing.md](docs/releasing.md) has the steps.

## Commits

- Subjects are short imperative prose, under 72 characters. No emoji, no
  ticket prefixes. Say why in the body when it is not obvious.
- Keep unrelated changes in separate commits: a move, a rename, a fix and a
  feature are four commits. A commit that moves files does not change them.
- A commit message ends with its last line of prose. No tool attribution
  trailers.

## Building and testing

[docs/building.md](docs/building.md) has the build;
[docs/testing.md](docs/testing.md) has every test layer. Before a pull
request:

```bash
npm run check          # typecheck, lint, unit tests
npm run format:check   # Prettier
```

Every push runs `tools/ci.sh` on GitHub: the header check, Prettier, ESLint,
the typecheck and the unit tests with coverage, plus CodeQL. The suites
against Asterisk and AthenaSIP, and calls on a phone, are gates run by hand.

Write tests from the RFC, not from the current behaviour: write the test for
what the standard requires, watch it fail, then fix the code. A test is never
deleted; a count that drops is a finding.

## Style

- Prettier (`.prettierrc.js`) and ESLint are authoritative: run
  `npm run format` and `npm run lint`.
- Every source file starts with the header block:

  ```
  //
  // AthenaPhone - Open Source SIP Softphone
  //
  // Copyright (C) 2026 Tom Cully <mail@tomcully.com>
  // Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
  //
  ```

  The same block with `#` opens shell scripts.
- `src/sip` knows nothing of the platform, `src/store` knows nothing of SIP,
  and UI call actions go through `CallController`
  ([architecture](docs/architecture.md)).
- No emoji anywhere: code, comments, logs, docs, commit messages. Every dash
  is a plain hyphen.
- Comments are sparse and explain intent, not mechanics.
- Prefer writing something by hand over adding a library, and say why when a
  dependency really is the right call.
- Nothing we run or serve uses RSA (fixtures included). Servers the phone
  connects to are other people's, and the phone accepts their RSA
  certificates.
- Changes touching registration, call setup, retry or recovery say which law
  in [docs/principles-and-laws.md](docs/principles-and-laws.md) they serve.

## Code of Conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Plan

`TODO/ACTIVE.md` is the plan and `TODO/COMPLETED.md` is the record. Move
items across as they land.
