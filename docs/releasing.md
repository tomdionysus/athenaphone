# Releasing

Work happens on `develop`; `main` is the last stable state and is reached
only by merging `develop`.

1. On `develop`: set the version in `package.json` (`npm version x.y.z
   --no-git-tag-version`, which also updates the lock file). The Android
   `versionName` and `versionCode` are read from it.
2. Move what shipped from `TODO/ACTIVE.md` to a new `## x.y.z` section at the
   top of `TODO/COMPLETED.md`, rename `## Unreleased` in `CHANGELOG.md` to
   `## x.y.z`, and update "Resume here".
3. `npm run check` and `npm run format:check` pass, and a release build
   installs and registers on a phone.
4. Commit as "Release x.y.z: <what it brings>".
5. Merge into `main` with a merge commit, "Merge develop for x.y.z".
6. Tag `main` with an annotated tag: `git tag -a x.y.z -m "AthenaPhone x.y.z"`.
   Exactly `x.y.z`, no `v`, no suffix.
7. Push `develop`, `main` and the tag, then publish a GitHub release for the
   tag, with that version's section of `CHANGELOG.md` as its notes.

`versionCode` is `major * 10000 + minor * 100 + patch`, so every release
installs over the one before.
