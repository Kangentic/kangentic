---
paths:
  - "src/main/linux-home-install/**"
  - "src/main/entry.ts"
  - "src/main/updater.ts"
  - "src/main/shared/child-env.ts"
  - "src/main/agent/shared/bridge-utils.ts"
  - "src/shared/release/version-compare.ts"
  - "build/linux-base-manifest.js"
  - "build/afterPack.js"
  - "electron-builder.yml"
  - "packages/launcher/bin/kangentic.js"
  - "scripts/verify-linux-home-launch.mjs"
---

# Rule: the installed Linux package starts versions newer than itself

A Linux update unpacks into the user's home folder, and the deb or rpm in `/opt` starts it. That is
what makes an update need no password. It also means the code in `/opt` cannot be fixed without
one: a package installed today starts versions made long after it. Before this, 52 of 56 long Linux
runs that ended after a newer release came back on the same version. How it works and what was
measured: [docs/releases/deployment.md](../../docs/releases/deployment.md), "Linux auto-update".

## The rule

- **Only the package starts a home copy.** Ubuntu allows Chromium's sandbox by the AppArmor profile
  of the file in `/opt`, and a program it starts keeps that. A relaunch from a copy goes through
  `relaunchOptions()`, never a bare `app.relaunch()`.
- **Never pass `--no-sandbox`.** A copy that cannot be sandboxed does not run. Its update goes
  through the package manager.
- **A copy never holds a `chrome-sandbox` file.** Chromium stops outright on one that is not root's
  and setuid. The handoff names the package's helper instead, when that one is usable.
- **`state.json` and `linux-base.json` only gain fields.** A package many releases old reads and
  writes them, and saves a field it does not know back as it read it. Never rename a field, change
  what one means, or change the versions folder or the `discard` note's name. A field about one
  version goes in that version's entry, since a rollback empties `versions` and keeps the rest. The
  npx launcher reads both files too.
- **An unreadable `state.json` is not an empty one.** Code that saves or deletes by the record reads
  it with `loadHomeInstallRecord`, which throws, so it never drops versions it could not see.
- **A version is started only when `state.json` lists it,** and its start is saved before it runs.
  The copy confirms by setting `unconfirmedStarts` to 0 when its window is ready. Moving that later
  than ready-to-show makes every old package give up on it. One exception: a copy that has run here
  before starts even when that save fails, since the package may be far behind its databases.
- **Raise `LINUX_BASE_REVISION` (`build/linux-base-manifest.js`) when a release needs something only
  the package manager can put in place:** a new library in `depends`, a changed install script or
  AppArmor profile, or a handoff change an old package cannot do. Every Linux user then approves one
  password, so do not raise it for a change old packages do without.
- **A release a system is too old to run goes nowhere.** The unpack checks `glibc` in
  `linux-base.json` before the base revision, and the updater never leaves `unsupported_system` to
  the package manager, whose package would ask for a password and then refuse. A raised minimum is no
  reason to raise `LINUX_BASE_REVISION`.
- **`src/main/entry.ts` stays small and reads no user data.** It runs in a package that may be far
  older than the config and the databases beside it.
- **A path of ours that is written to disk or given to an agent goes through `stableInstallPath`,**
  since the folder of the running version is deleted two updates later.

## Enforcement (self-maintaining)

- **Test (mechanical, CI):** `tests/unit/linux-base-revision.test.ts` pins a hash of the `depends`
  lists and the deb's fpm arguments, electron-builder's install scripts and AppArmor profile, and the code of the handoff and
  the shared modules bundled into it, without comments. A change to any of them fails until the
  revision is decided again.
- **Tests (mechanical, CI):** `linux-launch-handoff.test.ts` runs the version choice and every way a
  started version can end over real folders. `linux-home-unpack.test.ts`,
  `updater-linux-home.test.ts` and `launcher-linux-home.test.ts` do the same for the unpack, the
  updater and `npx kangentic`, the last against the record the app itself writes.
- **Release gate:** `scripts/verify-linux-home-launch.mjs` runs in both Linux legs of `release.yml`.
  It installs the package just built, restricts user namespaces as Ubuntu's desktop does, and
  requires that the package starts an update sandboxed, that a rollback note and a crashing update
  both open the package, and that the same copy started directly does not run. Without that last
  one the run proves nothing, so it fails. `release-workflow-gates.test.ts` pins the step.
- **Review:** `/code-review` judges whether a kept revision is right, and whether a new
  `app.relaunch` or a new path written to disk goes through the helpers above.

## Scope

Packaged deb and rpm installs. Previews, tests and dev runs load the app directly. An install that
pacman owns has no part in this, and pacman updates it.
