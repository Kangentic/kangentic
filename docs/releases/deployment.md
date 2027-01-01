---
type: Reference
title: Deployment
description: "How a release ships and installs update: auto-update per platform, Linux updates in the home folder and through the package manager, the release.yml sequence (draft, build matrix, asset check, publish, npm, demo with its posters, package manager channels), shipping the web demo between releases, the Homebrew and winget channels and what the in-app updater does under each, signing secrets, the merged macOS update feed, rollback and cache clearing."
tags: [release, auto-update, ci, signing]
sources:
  - resource: .github/workflows/release.yml
  - resource: .github/workflows/deploy-demo.yml
  - resource: scripts/verify-dispatch-ref.mjs
  - resource: scripts/demo-refresh.mjs
  - resource: scripts/lib/demo-refresh.mjs
  - resource: scripts/assemble-demo-site.mjs
  - resource: scripts/sweep-orphan-workflow-runs.mjs
  - resource: .github/workflows/demo-poster-gate.yml
  - resource: electron-builder.yml
  - resource: src/main/updater.ts
  - resource: scripts/release-assets.js
  - resource: scripts/verify-release-assets.js
  - resource: scripts/verify-official-build.js
  - resource: build/verify-build-origin.js
  - resource: scripts/merge-mac-update-feeds.js
  - resource: scripts/patch-mac-update-info.js
  - resource: scripts/release-channels.js
  - resource: src/main/updater-release-notes.ts
  - resource: src/main/updater-mac-signing.ts
  - resource: src/main/updater-restart-waiter.ts
  - resource: src/main/updater-launch-install.ts
  - resource: src/main/update-install-record.ts
  - resource: build/installer.nsh
  - resource: src/main/updater-release-history.ts
  - resource: src/main/updater-linux-command.ts
  - resource: src/main/entry.ts
  - resource: src/main/linux-home-install/home-install-record.ts
  - resource: src/main/linux-home-install/launch-handoff.ts
  - resource: src/main/linux-home-install/unpack-package.ts
  - resource: src/main/linux-home-install/home-install.ts
  - resource: src/main/linux-home-install/base-install.ts
  - resource: src/main/linux-home-install/stable-install-path.ts
  - resource: build/linux-base-manifest.js
  - resource: src/main/platform/system-glibc.ts
  - resource: src/shared/release/linux-minimum.json
  - resource: scripts/verify-old-linux-refused.sh
  - resource: scripts/verify-linux-home-launch.mjs
  - resource: src/main/updater-setting.ts
  - resource: src/renderer/components/updates/release-notes-sections.ts
  - resource: src/renderer/stores/updater-store.ts
  - resource: src/renderer/components/updates/UpdatesPage.tsx
  - resource: src/renderer/hooks/useUpdateToasts.ts
  - resource: src/renderer/components/updates/update-state.tsx
  - resource: src/renderer/components/updates/ReleaseSections.tsx
  - resource: src/renderer/components/updates/EarlierReleases.tsx
  - resource: src/renderer/lib/update-notices.ts
  - resource: src/shared/release/release-urls.ts
  - resource: src/shared/release/version-compare.ts
  - resource: build/verify-signed-team-id.js
  - resource: src/shared/release/apple-team-id.json
  - resource: .github/workflows/signing-credentials.yml
  - resource: build/windowsSign.js
  - resource: .github/workflows/agent-clis.yml
---
# Deployment

This document covers the full deployment pipeline for maintainers and the update experience for users.

## For Users

### Install

```bash
npx kangentic
```

This downloads the pre-built binary for your platform, installs it, and launches the app. After the first run, the app updates itself on Windows, macOS, and Linux. The table below shows what each platform asks of the user.

### Auto-Update Behavior

| Platform | Update mechanism | User action |
|----------|-----------------|-------------|
| Windows | `electron-updater` (NSIS) | Click Restart to update, on the update toast or the Updates page, or quit normally while Automatic updates is on, which installs silently after the app closes. An update still waiting at the next launch installs before the app opens (below). |
| macOS | `electron-updater` | Click Restart to update, on the update toast or the Updates page, or quit normally while Automatic updates is on. Requires code signing - see [macOS signing note](#macos-auto-update-requires-signing) - and the app must not be running from a read-only volume - see [macOS read-only volumes](#macos-read-only-volumes) - or from a copy re-signed after download - see [macOS signature mismatch](#macos-signature-mismatch). A user who cannot write to the app's folder needs an administrator to approve the install - see [macOS updates need an administrator](#macos-updates-need-an-administrator). |
| Linux | `electron-updater` downloads the deb, and the app unpacks it into the home folder | Close and reopen the app while Automatic updates is on, or click Restart to update. Neither asks for a password. A few updates still go through the package manager, which does - see [Linux auto-update](#linux-auto-update). |

**An update installs only while Kangentic is closed or opening, or when the user clicks Restart to update.** The app never restarts itself for an update. Versions through 0.76.0 did, once no agent was working and the computer had been idle for 15 minutes. One other restart installs too: the one a Graphics acceleration change asks for, when a quit would have installed the update (`quitAndInstallIfUpdatePending`).

Auto-update is implemented in `src/main/updater.ts`, and the renderer side is the Updates page (`src/renderer/components/updates/`), the rail's Update item and one toast.

**Finding a release.** The updater checks 5 seconds after launch, then every 15 minutes, and again when the computer wakes or unlocks and when the network comes back. A wake, an unlock or the network within a minute of the last check asks for none. The Updates page's Check for updates always checks. A check reads GitHub's release feed and `latest*.yml`, not the rate-limited API. A found update downloads in the background. A later check that finds the version already downloaded changes nothing, so a blocked install stays blocked and is not handed to the installer again. The one exception is a block for a full disk, which each check tries again (see "A full disk" below). A download that fails twice returns the status to what it was before, so Check for updates comes back and the next check tries again.

**What the user sees.** The updater pushes one status (`UpdateStatus`, `IPC.UPDATE_STATUS`): checking, downloading, ready, waiting, up to date, or blocked. The rail's Update item is always there, and its lucide cloud is that status with no badge: `CloudCheck` up to date, `CloudBackup` breathing while it checks, `CloudDownload` while it downloads, and `CloudExclamationPoint` in the accent blue once there is something to do. A downloaded version raises one persistent toast, "A new update to Kangentic is available", with Restart to update, once per version (recorded in `lastSeenReleaseNotesVersion`). The button restarts straight away. When agents are working, it opens the Updates page instead, which shows the wait and Cancel, and a Cancel does not bring the toast back. A click anywhere else on the card opens the Updates page. Where installing asks for a password the button carries a lock and the tip "Asks for your password", and the toast stays up after a click that restarts straight away, since a cancelled prompt leaves the app open. The toast closes if the install becomes blocked. A newer version while it is up changes it in place, and nothing toasts while the Updates page is open. The Updates page opens by itself once per installed version (After the restart, below). Nothing else does.

**The Updates page** replaced the release-notes and What's New dialogs. Its header card shows the status, the version, the release date and one action: Restart to update (with a lock and "Asks for your password" where installing needs one), Cancel while it waits for agents, or Check for updates. Below, the release's notes in the changelog's sections and order (Breaking changes, Features, Fixes, Other), each with a count; a section longer than six lines shows five and Show N more. Earlier releases are collapsed rows that open to the same display. They come from GitHub's releases list (`api.github.com`, fetched once per run by `src/main/updater-release-history.ts`, and again only when a newer version appears). A failed load is not kept, so the next open of the page tries again. The page header carries the Automatic updates switch, the same setting as Settings > Behavior. The rail's Update item, the status bar's version pill and the toast open the page.

**Restart to update waits for agents.** With an agent working, the restart waits (status `waiting`, "N agents are still working. Kangentic restarts when they finish.") and runs once every local agent is at a safe point (`quickSafePoint`) and has stayed there through a 3-second settle (`src/main/updater-restart-waiter.ts`). It counts again on each session event, on each task start's progress, and every 5 seconds, so a start that was aborted cannot hold the wait. Cancel stops the wait. A session on an SSH host does not hold it, since a quit leaves those running.

**Automatic updates** (`autoUpdate`, on by default). On: a normal quit installs on Windows and macOS, and Windows also installs at launch (next). On Linux the update is in place once it is unpacked, and the next launch opens it. Off: it still checks and downloads, and installs only on Restart to update. The one exception is a Mac where the update downloaded while the setting was on. Squirrel already holds it and installs it on the next quit.

electron-updater reads `autoInstallOnAppQuit` once, as a download finishes. An update that downloaded with the setting off was therefore never armed, and turning the setting on afterwards left a quit installing nothing on Windows and Restart to update doing nothing on macOS. `followAutoUpdateSetting` now announces the cached package again when the setting is turned on, so both work in the same run. `tests/unit/updater-late-auto-update.test.ts` drives the real updater classes through it.

**Install at launch (Windows).** A quit does not always install: the computer shuts down, or the app is killed. So a launch that finds a downloaded update installs it first (`src/main/updater-launch-install.ts`), before any window, database or agent. It checks the feed once and hashes the package, with 4 seconds for both, and downloads nothing. While it checks, nothing shows. Then the installer's own window reads "Updating Kangentic..." and opens the new version when it is done.

- **Each version is tried once.** The try is saved to `<configDir>/update-install.json` before the installer starts, and a try that cannot be saved does not run. So an installer that fails or is blocked costs one launch that opens nothing, and the next launch opens the app. A quit or Restart to update can still install that version.
- **A feed that is offline, slow or already on a newer version opens the app** with no notice, and the normal check takes over.
- **Opening Kangentic again while that installer runs** ends quietly. Its window is already on screen. An open while a quit or a restart is still installing ends quietly too, because that installer closes any copy of the app it finds. A restart's installer opens the new version by itself. A quit's does not, so the app first leaves an empty `reopen-after-update` file beside the installer, and `build/installer.nsh` opens the new version when it finds one. All of this holds for 2 minutes after the install started. An installer still running past that is hung, so the app opens, starts no second installer and keeps the version's one try.
- It is skipped for `--cwd=` launches, ephemeral and dev runs, and a package that needs administrator rights.

Measured on 2026-12-31 with real installs of a renamed build on a GitHub Windows runner. A user's disk and antivirus differ, so read these as the shape and not as a promise:

| Case | Result |
|---|---|
| Open with an update waiting | The installer's window at 2 to 3 seconds, the new version on screen at 31 to 45 seconds (five runs) |
| Open with nothing to install | 1.3 seconds |
| Feed never answers | The app opens at 5 seconds |
| Installer fails | That click opens nothing. The next opens the app in 1.1 seconds |
| Quit, then open 1 or 3 seconds later | The new version opens by itself at 31 to 32 seconds, and nothing shows until then |
| Quit, then open 6 seconds later | Nothing opens. The installer has removed the old files and not yet written the new ones, so no code of ours can run |

**After the restart**, the first launch on a new version opens on the Updates page, however the update was installed. The project, its task windows and its agents restore underneath, and Escape, the rail's Projects, another page, the Command Terminal shortcut or opening a task leaves it. The version counts as seen when the user leaves the page (`lastWhatsNewShownVersion`, see [App config keys](../settings/app-config.md#top-level)), so a quit with the page up opens on it again. A fresh install never does, since it seeds the key. While the user is still there, the header's pill reads Updated until a check for updates has answered. Every earlier release newer than the version they came from is marked New to you, for the whole run. A newer update that is already downloaded takes the header card, and the release just installed is then the first earlier release, already open. The content area stays empty until the launch check has run (`finishLaunchCheck` in `updater-store.ts`), so the board never shows ahead of the page. Leaving puts the keyboard in the front task window's terminal, or the bottom panel's with no window open. A Command Terminal panel that was open at quit reopens once the user leaves. This replaced a 5 second "Updated to" toast, which was easy to miss. The running version's notes come from the GitHub list, or, when that cannot be read, from `RELEASE_NOTES.md` inlined into the renderer bundle at build time (`src/renderer/lib/baked-release-notes.ts`, via Vite's `?raw`), so the build always carries its own notes. The file is not in the packaged app (`electron-builder.yml`'s `files:` is a whitelist), so inlining is also the only way to read it at runtime. v0.1.0 users must manually update to v0.2.0 - auto-update kicks in from v0.2.0 onward.

### macOS read-only volumes

Squirrel.Mac replaces the app bundle in place, so an app that cannot be written over cannot update. Launching Kangentic straight from the mounted `.dmg` is the common way to end up there, and App Translocation produces the same result for a quarantined bundle run from an arbitrary folder. The install downloads normally, and the handoff to Squirrel then fails with `Cannot update while running on a read-only volume`.

That is a property of where the app was launched from, not a defect, so it is counted and never filed as an issue. It is also one of the few updater failures the app tells the user about, because nothing else would: the install stays on its current version indefinitely and says nothing. The status turns `blocked`, and the Updates page header shows "Move Kangentic to Applications to keep it updated." in place of Restart to update. It is state rather than a notice, so a condition every check rediscovers only sets the same state again. Dragging the app to Applications and relaunching from there is the fix.

Note the ordering: because `MacUpdater` announces the finished download before handing it to Squirrel, the status is briefly `ready` before it turns `blocked`. A Restart to update clicked in that moment is inert rather than visibly failing. Squirrel errored, so `squirrelDownloadedUpdate` was never set, and `MacUpdater.quitAndInstall` takes its else branch: it registers a listener for an `update-downloaded` that will not arrive, skips `checkForUpdates()` because `autoInstallOnAppQuit` is already true on macOS, and returns. Nothing quits and nothing errors. The blocked header is the explanation the user gets.

### A full disk

An update that the disk has no room for fails after it downloads. On a Mac, Squirrel.Mac's `ditto` stops with `No space left on device` while it unpacks the update into ShipIt's cache. On Windows and Linux, the download's own write fails with `ENOSPC`. On Linux the unpack into the home folder first asks for free space of five times the deb's size, and stops with the same code when it is not there. It is counted and never filed (DESKTOP-6P). The status turns `blocked`, and the Updates page header says "Free up disk space to install this update." in place of Restart to update, which could not install anything.

Unlike the read-only volume, the condition can clear, so the block ends by itself. Every scheduled check that finds the same version hands the cached update to Squirrel again. With Automatic updates on, MacUpdater unpacks each download at once, so the block ends when Electron's own updater reports the update unpacked, and Restart to update installs it. With the setting off, a Mac unpacks on the Restart to update click, so the check puts the button back and a click that still finds the disk full blocks again. On Windows and Linux the next finished download ends it. The decision and its one known gap are in the comment on `blockedForDiskSpace` (`src/main/updater.ts`).

### macOS updates need an administrator

Squirrel.Mac's ShipIt replaces the bundle with administrator rights when the user running the app cannot write to it or to its folder. The usual case is an app an administrator copied into /Applications, run by a standard user. macOS then shows a password prompt for ShipIt's helper. A Cancel ends with `OSStatus error -60006` (`errAuthorizationCanceled`), and refused rights (a wrong password, or an account that is no administrator) end with `OSStatus error -60005` (`errAuthorizationDenied`). Restart to update has been clicked by then, and nothing quits.

Both are counted and never filed (DESKTOP-4M). A Cancel says nothing, because the user just chose it. A denial turns the status `blocked`, and the Updates page header says macOS needs an administrator to install the update: a standard user gets the same refusal on every attempt. The page header shows one blocked reason at a time, the latest the updater met. An administrator signing in at the prompt, or moving the app to a folder the user owns, is the fix. Such a Mac also reads `passwordRequired`, so Restart to update carries the lock.

### macOS signature mismatch

Squirrel.Mac installs an update only when its signature satisfies the designated requirement of the copy that is running. Ours names the bundle identifier and our Team ID, so any release we sign satisfies it. A copy that was re-signed after it left us carries a different requirement. An ad-hoc signature's requirement is its own cdhash, which no release can ever match. Squirrel then refuses every download with `code failed to satisfy specified code requirement(s)` (errSecCSReqFailed), on every check.

The app reports the failure to Sentry as one issue, tagged with how the running copy is signed (`running_signing`; see [Error reporting](../telemetry/error-reporting.md)). `our-team` on that tag means the copy is ours and the release's signing is the suspect. Anything else means the copy was changed on that machine, and then the status turns `blocked`: the Updates page header says to download Kangentic again, with a link to the latest release. A copy signed by us is not blocked, because a fresh download would fetch the same release. The Team ID the app compares against lives in `src/shared/release/apple-team-id.json`, and `build/afterSign.js` fails a macOS release leg whose signature or `APPLE_TEAM_ID` disagrees with it.

DESKTOP-2R was the first report: one install refused 0.57.0 and 0.57.1 on every check. One lead is still unverified. The `npx kangentic` launcher extracts the macOS zip with `unzip` rather than `ditto` (`packages/launcher/bin/kangentic.js`). It never re-signs, so it is an unlikely source of an ad-hoc copy, but an install through it has not been checked on a Mac. To settle it, install through `npx kangentic` on a Mac and run:

```bash
codesign --verify --deep --strict ~/Applications/Kangentic.app
codesign -dv ~/Applications/Kangentic.app
```

The first must print nothing and exit 0. The second must show our `TeamIdentifier` and no `Signature=adhoc`.

### Linux auto-update

An update needs no password. The deb or rpm in `/opt` stays as it was installed, and later versions unpack into `${XDG_DATA_HOME:-~/.local/share}/kangentic/versions/<version>`. An `XDG_DATA_HOME` that is not an absolute path is ignored. The app in `/opt` starts the newest one that works.

1. **Download.** The app downloads the deb on deb and rpm systems alike, since unpacking one needs no rpm tools. electron-updater checks it against the feed's `sha512`.
2. **Unpack.** It unpacks in the background with `dpkg-deb`, or `tar` and `xz` where that is missing, checks that a program in it runs, and gives the folder its final name in one rename. Only then does the update show as ready, without the lock. An unpack that was cut short (a timeout, a killed program, no free file handles) is tried again at the next check, three times in one run. The unpack took 8 seconds on a CI runner, and a version takes about 670 MB.
3. **Open.** Any launch starts `/opt/Kangentic/kangentic`. Its launch entry (`src/main/entry.ts`) runs before the app is loaded, picks a version, saves that it is about to start it, and starts it with the same arguments. It waits, with no window, until that version says its own window is ready, and for two minutes at most. Past that it ends and the version runs on. It exits 0 after handing over or starting again, and 1 only when the handover itself failed.
4. **Fall back.** A version that crashes before its window, or cannot be started at all, is dropped after one try, and the version before it opens instead. One that has opened before is only skipped for the rest of that launch, because the computer may be what changed and the package can be many releases behind the databases. The next launch tries it again, and three starts without a window drop it. A version that exits normally, or that a logout ends, is not counted.
5. **Clean up.** A minute after a version opens or an update unpacks, older ones are deleted except the newest that has run here, and so is a waiting one that a newer update replaced before it ever ran. A version some process still runs from stays.

The app keeps what it knows about these versions in `state.json` beside them. When that file cannot be read, the launch opens the package and changes nothing, and the running app neither saves nor deletes. When it holds no valid JSON, the next launch starts it over and forgets the versions.

Nothing is replaced while the app runs, and a quit does no work. With Automatic updates off, the launch opens only a version that has run before or that Restart to update chose.

**Why the app in `/opt` starts it.** Ubuntu 24.04 lets a program use Chromium's sandbox only when an AppArmor profile allows it, and the deb installs that profile for the file in `/opt`. A program that file starts keeps the profile. Measured on 2026-12-31 on an `ubuntu-24.04` runner with `kernel.apparmor_restrict_unprivileged_userns=1`:

| How the copy in the home folder was started | Result |
|---|---|
| Directly, from a shell | Does not start |
| By the app in `/opt` | Sandboxed |
| By the app in `/opt`, with the copy's `chrome-sandbox` file deleted | Sandboxed |
| Directly, with `CHROME_DEVEL_SANDBOX` naming a root-owned helper | Sandboxed |

Every copy ships without `chrome-sandbox`, because Chromium stops when that file is there and is not root's. When the helper in `/opt` is root-owned and setuid, the launch names it as well, which covers systems with user namespaces turned off. The app never passes `--no-sandbox`. Unpacking without root worked on Debian 12, Ubuntu 24.04, Fedora and openSUSE Tumbleweed.

**The first of these updates still asks for a password.** A release from before this one knows only the package manager, so each existing install approves one more.

**When the package manager still installs an update:**

- The release needs something only a package can put in place. `resources/linux-base.json` carries a base revision (`build/linux-base-manifest.js`), and a release with a higher one than the installed package, or with no such file, goes through the package manager.
- The home folder cannot run programs (mounted `noexec`), the unpack failed, or the version would not start there.

Restart to update then carries the lock. On an rpm system the downloaded deb is no use for that, so the next launch downloads the rpm.

**A release this Linux system is too old to run** is not installed at all. `linux-base.json` also names the oldest glibc the release runs on (`glibc`, from `src/shared/release/linux-minimum.json`). The app compares it with its own system after unpacking and before the base revision. When the system is older, the app deletes the unpacked files, logs it and stays on its version. It shows nothing, never hands the release to the package manager, and leaves that version alone for the rest of the run. If an older update was waiting for the package manager, that offer goes too, because the download replaced its package. A glibc that cannot be read blocks nothing. An installed version from before home folder updates relies on the package's own refusal instead (see [Linux System Dependencies](../platforms/packaging-and-security.md#linux-system-dependencies)): it keeps offering the update, each try fails, and the installed version stays.

**What the system shows.** The package manager lists the version it installed, which can be older than the one that runs. Removing the package leaves the home folder versions behind (see [Uninstall](../user-guide/installation.md#linux-1)), and they no longer start. Installing any other package version by hand wins: the launch sees that `/opt` changed and forgets the versions in the home folder.

**Agents get stable paths.** Hook files on disk name scripts inside the app, and a version's folder is deleted two updates later. Those paths go through `versions/current`, a link to whichever version runs.

`app_launch` carries `installPlace` (`package` or `home`) on Linux packages, which is how we see whether this works. Before it, from 2026-12-10 on, 52 of 56 long Linux runs that ended after a newer release came back on the same version.

#### Through the package manager

This is the path for the cases above, and the only one for a release from before home folder updates. Nothing extra is configured to make it work:

- `electron-updater` ships `DebUpdater`, `RpmUpdater`, and `PacmanUpdater` beside `AppImageUpdater`. Its `autoUpdater` export picks one by reading a `package-type` marker from `resourcesPath`.
- `electron-builder` writes that marker, plus `app-update.yml`, into every fpm target in its `supportsAutoUpdate` list (`deb`, `rpm`, `pacman`). Both files are already inside the shipped `.deb` and `.rpm`.
- Installing shells out to the system package manager. For rpm it prefers `zypper` / `dnf` / `yum` and falls back to `rpm -Uvh`, so dependencies resolve through the distro's own tooling. For deb it runs `dpkg -i` first and only calls `apt-get install -f -y` afterwards to repair missing dependencies, using `apt` directly just when `dpkg` is absent. Note this is the reverse of the launcher's own order, which prefers `apt` (see [packages/launcher/README.md](../../packages/launcher/README.md)).

Two behaviors follow from that:

**A system authentication prompt appears on install.** The package manager always elevates. `electron-updater` prefers a graphical helper (`pkexec`, `gksudo`, `kdesudo`, `beesu`) and falls back to `sudo`. On a desktop with a polkit agent this is a normal password dialog.

**The package manager never installs on quit or at launch.** `autoInstallOnAppQuit` is forced to `false` on Linux (`src/main/updater.ts`), because an auth prompt raised as the window disappears is both confusing and liable to lose a race with session teardown. The update stays staged until the user explicitly restarts. Upstream made the same call for these targets in a later major.

**A desktop with no graphical elevator installs from a terminal.** When none of the four helpers is on PATH, `electron-updater` runs bare `sudo`, which has no terminal to ask on from a GUI app and exits 1 at once, so nothing quits. The updater's `error` handler runs `sudo -n true` in the pty host to confirm sudo needs a password. If it does, the status turns `blocked`, and the Updates page header shows "No graphical password prompt, such as pkexec, is installed." with the command that installs the package already downloaded, and a Copy button: `sudo apt install <file>` for a `.deb` (`dpkg -i` without apt), `sudo dnf install`, `zypper install` or `yum install <file>` for an `.rpm`. The file is the path electron-updater reports for the download (`src/main/updater-linux-command.ts`, which finds the manager by its file in the system bin folders and starts no process). With no manager for the package, the header links the release page instead. Every click is counted and none is filed. A host whose `sudo -n` succeeds reports the failure, because there the package manager itself failed, and so does one whose probe is inconclusive (killed, timed out, could not start, or the pty host gave no answer). The report says which, as `sudo_probe` and `sudo_probe_failure`. The user can fall back to `npx kangentic@latest`, which needs a package manager too. The launcher takes the `.rpm` only when `rpm` exists and `apt` does not, otherwise the `.deb`, and it runs `sudo dpkg -i` when there is no `apt`. So on a host with no `apt`, `dpkg` or `rpm`, the launcher fails as well.

On 2026-11-22 the probe was measured on Debian 13 with sudo 1.9.16p2, in a `debian:trixie` container rather than a desktop install. A user in the `sudo` group with a password ran it as the pty host does: `execFile` with no terminal, stdin from `/dev/null`, in its own session. It exited 1 with `sudo: a password is required`. It still exited 1 right after that user ran `sudo -S -v` in their own shell, so a credential cached in another terminal does not reach the probe. It exited 0 only with a `NOPASSWD` sudoers rule. So in that container's stock sudo setup the probe answers `cannot-elevate`.

That handler always logs the failure. It counts it as `app_error` unless `isTransientUpdaterError` matches it first (a network blip, or a download failing with a 5xx, 408, 429 or 618 status), and it does not always file a Sentry issue. `isElevationDeniedError` suppresses exit 126 and 127 from an elevation front-end, the two codes `pkexec` uses when the user dismissed the authentication dialog or was not authorized, because neither is a defect we can ship a fix for. A failure carrying any other code still reports, including a package manager's own, except a bare `sudo` exit 1 whose `sudo -n` probe also fails, described above. See the "counted, not reported" entries in [Error reporting (Sentry)](../telemetry/error-reporting.md#counted-not-reported).

**A `.deb` install with no package manager updates only in the home folder.** `electron-updater` reads the `deb` marker whatever unpacked the package, so a `.deb` extracted outside dpkg runs `DebUpdater` on a host with neither `dpkg` nor `apt`. An update that unpacks at home needs neither. One that needs the package manager still downloads, and Restart to update is offered as usual. A click then fails before any elevation with `Neither dpkg nor apt command found. Cannot install .deb package.`, so nothing quits. The status turns `blocked`, and the Updates page header shows that error word for word with a link to the release page. Unlike the macOS case, the block comes from the click rather than the download. Every click is counted and none is filed.

**A pacman-owned install never starts the updater.** An Arch package that repackages our `.deb` keeps its `deb` marker, so it would land in the case above with pacman managing the same files. `isOwnedByPacman` (`src/main/updater.ts`) looks for the installed package, not a version in the home folder. It reads `/var/lib/pacman/local` at startup, and when the `files` list of a package named `kangentic` or `kangentic-*` names the installed package's resources folder, `initUpdater` logs the skip and stops. No update downloads and no toast appears, the Updates page says this build does not update itself, and pacman delivers the update. It reads pacman's claim rather than dpkg's absence on purpose: a miss here leaves today's behavior, where a miss on a dpkg check would end updates on every Debian and Ubuntu install. A copy unpacked elsewhere on the same host is not claimed by that list, so it still takes the path above.

#### What verifies a Linux update

Integrity is checked, authenticity is not signature-based:

- **Checked:** the manifest is fetched over HTTPS from GitHub, and the downloaded package is verified against the `sha512` that manifest declares (`AppUpdater.executeDownload`). A tampered or truncated download is rejected before anything is installed.
- **Not checked:** the package's own GPG signature. Our deb/rpm are unsigned (there is no Linux signing key, which is also why the CI install gate passes `--nogpgcheck`), and electron-updater installs them with `--nogpgcheck` / `--allow-unsigned-rpm` / `dpkg -i` accordingly.
- **Writable by the user:** a version in the home folder can be changed by any program that user runs, as the per-user install on Windows can.

That is more than the `npx kangentic` install path checks. The launcher trusts HTTPS to GitHub and hashes nothing it downloads. It is weaker than Windows, where electron-updater additionally checks the Authenticode signature against the publisher name embedded in `app-update.yml`.

Tightening this requires two things together, and neither exists yet: GPG-signing the packages at release time, and electron-updater's `allowUnverifiedLinuxPackages: false`, which is a v27 flag not present in the 6.x line this app pins. Setting the flag without the signing key would break every Linux update, so the two must land together.

### Install a Specific Version

```bash
npx kangentic@0.2.0
```

The launcher version matches the app version. This downloads the exact matching release.

### Rollback

To roll back to a previous version, run `npx kangentic@X.Y.Z` with the desired version. On Windows, the NSIS installer will replace the current version. On macOS, the .app is replaced in `~/Applications/`. On Linux, the newer versions in the home folder are dropped, and the package manager runs only when the installed package is another version.

## For Maintainers

### Release Sequencing

1. **`/release patch`** (or `minor`/`major`) - analyzes conventional commits, bumps version in root `package.json` + `packages/launcher/package.json`, writes the CHANGELOG entry with `scripts/release-changelog.mjs` (which leaves out `/code-review` bookkeeping commits: a fan-out audit row, and the empty commit carrying a pass's ledger) + user-friendly release notes (commit subjects plus any `Release-Note:` line in a commit body) written to `RELEASE_NOTES.md` at the repo root, commits, tags, pushes. Each entry links one GitHub number, the issue its PR closed or else the PR, found per commit with `gh api .../commits/<sha>/pulls` because rebase merges leave no `(#N)` in a subject. A direct push with no PR links its commit by short SHA instead. A fix whose commit names a Sentry shortId and carries a `Release-Note:` line is an ordinary Fixes entry in the symptom's words, with no shortId (see [Error reporting](../telemetry/error-reporting.md), What the user sees).
2. **`electron-builder.yml`'s `releaseInfo.releaseNotesFile: RELEASE_NOTES.md`** bakes that file's contents into every generated `latest*.yml` update manifest at build time. `electron-updater`'s GitHub provider prefers a populated `releaseNotes` key over its Atom-feed fallback, so this is also the source for the pending version's notes on the Updates page (see [Auto-Update Behavior](#auto-update-behavior)). The page reads earlier releases from the GitHub release bodies (step 5 sets each from this same file), and falls back to the running build's own copy, inlined into the renderer bundle at build time. All three therefore render identical markdown, which is what the page's "Full notes on GitHub" link opens. The headings are fixed (Breaking changes, Features, Fixes, Other) because the page draws a section per heading.
3. **Tag push triggers `release.yml`** - each build leg runs in its own `release-<platform>` environment (Settings > Environments), which is where an approval rule goes. Builds all five targets (Windows x64, macOS arm64 and x64, Linux x64 and arm64), signs binaries (when signing secrets are configured), creates a **draft** GitHub Release with artifacts attached. Before any of that, the `preflight-symbols` job fails the release in seconds if the `KANGENTIC_SENTRY_TOKEN` repository secret is missing, and `preflight-signing` does the same for the Apple signing and notarization secrets (`build/afterSign.js` only logs a skip, so a missing one would ship an un-notarized Mac build) and for the two Azure sign-in values, `AZURE_TENANT_ID` and `AZURE_CLIENT_ID` (a missing one would fail the Windows leg at its sign-in step, after the tag and the draft release exist). Both gate `create-draft-release`, so a failure leaves no orphaned draft behind. Without that secret the build produces no sourcemaps and no native debug files, which is how v0.37.0 and v0.38.0 shipped with unreadable stacks while every job reported success (see [Error reporting (Sentry)](../telemetry/error-reporting.md#sourcemaps-and-debug-files)). With the secret set, the build still fails when any bundle's sourcemap misses the upload, and packaging fails on any `.map` in the asar. `/release` checks the same secret before it tags, since on a tag push the tag already exists by the time the workflow starts. Before it tags, `/release` also reads the last scheduled `package-smoke.yml`, `integrations.yml` and `signing-credentials.yml` runs and stops when one did not succeed, is older than 48 hours, or is missing. It reads `agent-clis.yml` too and reports it without stopping (`.claude/skills/release/SKILL.md`, Pre-flight step 8, and [Scheduled checks](scheduled-checks.md)).
4. **Run the [release smoke checklist](release-checklist.md)** against the built artifacts. Automated tests use mock CLI fixtures, so this is the only place real model latency, real tool calls, and conversation continuity across resume get exercised. It does not gate publishing: `publish-release` fires as soon as the builds succeed (step 5), so the lever for a failure here is [Rollback](#rollback), not withholding the release. To gate on the checklist instead, the approval in step 3 has to be the decision point.
5. **The `publish-release` job publishes the draft automatically** once every platform build succeeds: it clears draft status (`--draft=false`) and sets the body from `RELEASE_NOTES.md` in the same `gh release edit` call, so the release is never live with an empty body. Any human gate sits earlier, on the `release-<platform>` environments in step 3 - `publish-release` declares no `environment:` of its own, so nothing blocks between the builds finishing and the release going live. Before publishing it rebuilds `latest-mac.yml` to list both macOS arches (see [One macOS feed for both arches](#one-macos-feed-for-both-arches)). Watch the run at [github.com/Kangentic/kangentic/actions](https://github.com/Kangentic/kangentic/actions), NOT the releases page. `/release` Step 7 waits on the run with `gh run watch` and confirms `draft: false`, 21 assets (the 20 build assets plus `demo-posters-X.Y.Z.zip` from step 8), the live demo at revision 0, and the new `npm view kangentic version` before it opens the releases page at all. Opening it while the builds are still running is how v0.39.0 shipped published and empty: it puts a Publish button in front of a human for the ten minutes when clicking it does the most damage, and electron-builder uploads only into a draft, so a hand-publish mid-run makes every platform job skip its artifacts while every one still exits 0.
6. **The `publish-npm` job in `release.yml`** publishes the launcher package to npm after `publish-release` succeeds, using Trusted Publishing (OIDC) - no token required.
7. **The `deploy-demo` job in `release.yml`** calls `deploy-demo.yml` with the release tag once `publish-release` has succeeded. It builds the static web demo at the `/kangentic/` base, shoots the docs poster set from that build (`npm run demo:posters`; `demo/README.md`, "The poster set"), smoke-tests the same bytes with `npm run test:demo`, and compares every poster to its live frame on Windows, macOS and Linux (`demo-poster-gate.yml`). Only when all of that passes does it publish to GitHub Pages at [kangentic.github.io/kangentic](https://kangentic.github.io/kangentic/), about 40 minutes after the release. The deploy carries the demo, its poster zip, and every README's hero (`readme/board-dark.png` and `readme/board-light.png`, the board poster in `rust` and `clay`). They go live together or not at all: after a failure the release stands, the run is red, and the previous demo, posters and README image stay up. `/release` Step 7, "When the demo did not ship", repairs it as revision 1. The deploy also fails loudly when Pages is not enabled with the GitHub Actions source or the `github-pages` environment does not allow `v*` tags to deploy.
   - **Between releases,** `/demo-workflow`'s refresh card (`/refresh-demo`) dispatches the same workflow. It first runs it from `main` with `ref=demo-candidate/<version>` and `publish: false`, which does everything but the deploy, and shows the owner every still that differs from the live set. On the owner's yes it publishes from `demo/<version>`. A rollback dispatches a `demo-v<version>-r<N>` tag. `main` is never deployed. See `demo/README.md`, "Shipping a demo change between releases".
   - **What it will build.** Its `dispatch-ref` job resolves the `ref` with `scripts/verify-dispatch-ref.mjs` before anything from it runs. The ref must be a branch, a tag, or a commit one of them reaches, so a fork's pull ref or commit is refused. `scripts/demo-refresh.mjs plan` then refuses a publish of `main`, of a version that is not the newest release, or of a commit that never landed on `main`. The `deploy` job runs `recheck` before it publishes: it stops when the live demo is no longer the one `plan` read, since a re-run of failed jobs keeps the old plan. The workflow sets `cache-mode: none`, so no job in it can read or write the Actions cache. Without that, a run dispatched on `main` would have `main`'s cache scope, and the ref's own install scripts could write cache entries `ci.yml` and `publish-protocol.yml` restore. The jobs that run the ref hold `contents: read` only. The OIDC token lives on the `deploy` job, and Pages write on `deploy` and `dispatch-ref`, where `configure-pages` fails a repository with Pages off before the build. Both run only the workflow's own commit, never the ref.
8. **The `attach-posters` job in `release.yml`** puts the zip that was just deployed on the release as `demo-posters-X.Y.Z.zip`: one 3200 by 2000 still per demo scene in the `clay` and `rust` themes plus a `manifest.json`, and under the manifest's `hero` key the landing page's hero at 1x and 2x. [kangentic.com](https://kangentic.com)'s figures read the deployed set, and this is a copy of it. The job runs only after a successful deploy, so at release time the asset and the live demo are one set. A later refresh replaces only the site's set, which `scenes.json` names. It is outside `scripts/release-assets.js` on purpose, since that manifest is verified before this job runs, and it uploads with `--clobber` so a re-run replaces the asset in place.
9. **The `bump-homebrew` job in `release.yml`** moves the Homebrew tap after `publish-release` succeeds. [Install channels](#install-channels) covers how. A failure here also lands after the release is live.
10. **`npx kangentic`** now downloads the new version's signed binaries.
11. **`/release` Step 8 marks the Sentry issues this release fixes.** It scans the released commit range for `DESKTOP-*` shortIds and resolves each one against `Kangentic@X.Y.Z`, the release that carries the fix. It runs last because the Sentry release object is created by the bundler plugin during the build in step 3, so it does not exist any earlier, and a marker naming the release an issue was last seen on reopens that issue on exactly the builds that lack the fix. The step reports rather than blocks: the release is already published by then. See [the sentry skill's "Resolution markers"](../../.claude/skills/sentry/SKILL.md) for the request shapes and the traps.

**Queuing a release behind work in flight.** `/release-workflow [patch|minor|major|X.Y.Z] [#N ...]`,
typed in a Command Terminal or run there by an agent the owner asked, builds and starts a board
workflow named `Release X.Y.Z`. Asked to release once some cards land, the agent runs it at once
with those cards named, so the workflow does the waiting. The cards it
names, or the ones the owner picks from those past To Do, join it where they are. A release task
runs `/release` once they are all in Done. A kangentic.com task runs that repo's
`/sync-release X.Y.Z` once the release task is in Done, which it reaches only after Step 7 has
checked the published release. The release task's route is Executing alone, so its
`Findings: applied` line takes it straight to Done. With no bump named, the title is a prediction
from the commit subjects, and the release task renames both cards if `/release` derives another
version. The release task files no tasks. Its doc fixes ride the release commit, and once the
release is verified it lands its fixes to the release process itself, such as a wrong line in
`/release` or a release script, on main with `/merge-back`. See
`.claude/skills/release-workflow/SKILL.md`.

**Sweeping leftover workflow runs.** GitHub lists a workflow in the Actions sidebar while any of its
runs exist, after its file and its branch are gone. So `/release` pre-flight item 7 runs
`scripts/sweep-orphan-workflow-runs.mjs`, which deletes the runs of every workflow whose file is not
on main. It skips a `dynamic/` path such as Dependabot, and any workflow with a run on a branch that
still exists or on an open pull request's head, a fork's included, or with a run that has not
completed, which GitHub refuses to delete. A run on main protects nothing,
since the file is gone from it. It prints each workflow it deleted runs for and each one it skipped
with the reason, and `--dry-run` deletes nothing. A failure is reported and the release goes on. A
nightly workflow was rejected because it would cost a CI job and need a token that can delete runs,
and releases already come every few days. The rule is `.claude/rules/scratch-probes.md`.

### Commit Conventions

All commits must use [Conventional Commits](https://www.conventionalcommits.org/) format. A husky commit-msg hook runs commitlint to enforce this. The config in `package.json` extends `@commitlint/config-conventional` with one change: footer lines have no length cap, because a `/code-review` commit carries its `Refuted:` and `Decisions:` ledger as one trailer-shaped line per item, and a later pass reads each item back from that one line (`tests/unit/review-ledger-commitlint.test.ts`). The commit skills (`/commit`, `/pull-request`, `/merge-pull-request`, `/merge-back`) auto-generate conventional commit messages from diffs.

The skills write the message to `.kangentic/COMMIT_MSG.tmp` and run `git commit -F` on it. After a compaction, Claude Code's Write tool refuses to overwrite a file it has not read, so a leftover file once committed under the previous commit's message. Two hooks stop that. `.husky/post-commit` deletes the file after every commit, so a failed Write leaves `git commit -F` nothing to read. The commit-msg hook also refuses a message identical to HEAD's. An amend that keeps HEAD's author date, a merge, and a cherry-pick being finished pass, and a rebase never runs the hook. An amend with `--reset-author` or `--date` is refused, so reword it or pass `--no-verify` (`tests/unit/commit-message-hooks.test.ts`).

Common prefixes: `feat:`, `fix:`, `refactor:`, `chore:`, `docs:`, `test:`, `perf:`, `ci:`, `build:`. Add `!` after the type for breaking changes (e.g., `feat!:`).

### Release Permissions

Releases require two things:
- **Write** role (minimum) to trigger the workflow or push a tag
- **`release-<platform>` environment reviewer** to approve the workflow run, when the environments carry a reviewer rule

Each build leg names its own environment: `release-linux`, `release-linux-arm64`, `release-windows`, `release-macos-arm64` and `release-macos-x64`. Add required reviewers to each in Settings > Environments; even Admin users cannot bypass environment approval. `release-windows` is also the environment the nightly `signing-credentials.yml` signs in from, so a reviewer rule there holds that nightly until someone approves it. GitHub creates an environment the workflow names on its first run, with no rules, so a newly added leg runs unreviewed until one is added. Secrets stay repository secrets, which every environment inherits; `preflight-signing` and `preflight-symbols` read them with no environment at all.

### Code Signing Secrets

Signing only activates when the corresponding env vars are present. Local dev builds remain unsigned. A release requires the five Apple secrets and the two Azure values: `preflight-signing` fails the run before anything builds when one is missing, and names every missing one. Without that check a missing Azure value would fail the Windows leg at its sign-in step, after the tag and the draft release exist.

| Secret | Source |
|--------|--------|
| `APPLE_CERTIFICATE_BASE64` | Developer ID Application certificate (`.p12`), base64-encoded |
| `APPLE_CERTIFICATE_PASSWORD` | Password of that `.p12` |
| `APPLE_ID` | Apple ID email |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password (not account password) |
| `APPLE_TEAM_ID` | Apple Developer Team ID |
| `AZURE_TENANT_ID` | Azure AD tenant ID. Says where to sign in, and is not a credential |
| `AZURE_CLIENT_ID` | App registration (service principal) client ID. Says which app, and is not a credential |

The signing endpoint (`https://eus.codesigning.azure.net/`), the Trusted Signing account name and the certificate profile name are not secrets. `release.yml` sets them as literals in the build step's env (`AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_CERT_PROFILE`). `build/windowsSign.js` signs when the account is named and otherwise logs that it skipped.

**The Windows sign-in has no secret, so nothing in it expires.** The Windows leg runs `azure/login`, which hands Azure the OIDC token GitHub issues the job. Azure accepts it through a federated credential on the app registration (Entra, App registrations, the app, Certificates & secrets, Federated credentials):

| Field | Value |
|---|---|
| Issuer | `https://token.actions.githubusercontent.com` |
| Subject | `repo:Kangentic/kangentic:environment:release-windows` |
| Audience | `api://AzureADTokenExchange` |

The subject is the Windows leg's environment. Entra matches it exactly, with no wildcard, so renaming the repository, the organization or that environment breaks the sign-in until the credential's subject is changed to match. The app registration keeps its Trusted Signing Certificate Profile Signer role on the signing account. A client secret on the app, and an `AZURE_CLIENT_SECRET` repository secret, are no longer read by anything. Delete both: until then the secret still signs as Kangentic for anyone who holds it. `/release` names a leftover `AZURE_CLIENT_SECRET` in its pre-flight report until it is gone.

Two details in the workflow carry weight:

- **The token is taken early.** GitHub's OIDC token is good for minutes and the build signs later than that. Right after the sign-in, a step asks the Azure CLI for a code signing token, which the CLI caches for about an hour. The Windows build takes under ten minutes (5.5 on v0.59.0). The same step fails in seconds when the app has lost its signing role.
- **Only the Azure CLI's sign-in is tried.** `Invoke-TrustedSigning` would otherwise try nine other kinds first. `build/windowsSign.js` excludes each one (`EXCLUDED_CREDENTIALS`), as Microsoft's own signing action does for this setup.

`signing-credentials.yml` signs in the same way, in the same environment, every night, and `tests/unit/scheduled-workflows.test.ts` fails when the two sign-ins differ or either reads a client secret.

`build/windowsSign.js` gives `Invoke-TrustedSigning` Microsoft's timestamp server (`http://timestamp.acs.microsoft.com`). The timestamp is what keeps a signature good: a Trusted Signing certificate lasts about three days, and Windows judges a signature with no timestamp against today's date, so it stops verifying the day its certificate ends. The module adds a timestamp only when it is given a server. The installers through 0.59.0 were signed without one, so each of those signatures has lapsed and Windows treats those downloads as it treats an unsigned file. `tests/unit/windows-sign.test.ts` holds the argument in the command, and `signing-credentials.yml` signs a file through the hook every night and fails when the signature carries no timestamp.

The Team ID is also committed, in `src/shared/release/apple-team-id.json`. It is public, since every signed copy prints it in `codesign -dv`. The app reads it to tell its own signature from a re-signed one (see [macOS signature mismatch](#macos-signature-mismatch)). `build/verify-signed-team-id.js`, run from `afterSign`, fails a macOS leg when `APPLE_TEAM_ID` or the signed app's `TeamIdentifier` differs from the file. If the signing team ever changes, update the file in the same change. A build without `APPLE_TEAM_ID` logs that it skipped the check.

The launcher publishes to npm via Trusted Publishing (OIDC), so no npm token secret is
required. The `publish-npm` job proves its identity to npm per-run with a short-lived OIDC
token (`id-token: write`). Configure the trusted publisher on npmjs.com for the `kangentic`
package: GitHub Actions, org `Kangentic`, repo `kangentic`, workflow `release.yml`.

### macOS Auto-Update Requires Signing

Electron's `autoUpdater` on macOS only works with signed apps (Electron docs: "mandatory for auto-update on macOS"). Released builds are always signed and notarized: `preflight-signing` blocks a release when an Apple secret is missing. Only a local or ad-hoc build (`mac.identity` set to `-`, as package-smoke builds) is unsigned, and for such a build:

- macOS users will NOT receive auto-updates
- They must re-run `npx kangentic` manually to get new versions
- The Gatekeeper bypass is required on each install (see [Installation Guide](../user-guide/installation.md#macos-gatekeeper))

### Draft Releases Are Invisible to Auto-Updater

`electron-updater` only sees **published** releases. Draft releases are invisible to the auto-updater and to `npx kangentic`.

That invisibility is what made the v0.35.0 failure user-facing: the three platform jobs it had then each raced
to create their own draft for the same tag, the publish step resolved the tag to the Windows one,
and the macOS and Linux artifacts stayed on drafts nobody could download. Two things now prevent a
repeat. `create-draft-release` creates the single draft before any build starts, so every platform
job attaches to the same release. Then `scripts/verify-release-assets.js` runs before
`--draft=false` and fails the release unless the tag resolves to exactly one release object
carrying all 20 expected build assets, all fully uploaded, with a `latest-mac.yml` that lists both
macOS zips. A build that succeeds on every platform is not evidence that the release is complete;
only the asset check is.

v0.39.0 found the mirror image of that, a release for the tag that is already PUBLISHED and
missing assets. electron-builder's GitHub publisher uploads only into a draft: handed a published
release it logs `existing type not compatible with publishing type` and skips every artifact while
the build still exits 0. So `create-draft-release` decides between four states before any build
starts, rather than reusing whatever release it finds. No release for the tag creates the draft. An
existing draft is reused. A published release that still passes `scripts/verify-release-assets.js`
is left alone, which is what keeps an idempotent re-run of a finished release green. A published
release that does not pass fails the run in seconds with `::error::` lines naming the recovery,
instead of letting every platform build run and skip every upload.

### One macOS feed for both arches

Each macOS leg runs its own electron-builder, which writes a `latest-mac.yml` listing only that
leg's zip, and the second leg's upload deletes and replaces the first's on the release. Left
alone, whichever leg finished last would decide every Mac's updates: an Intel-only feed moves Apple
silicon Macs onto the Intel build under Rosetta, and an arm64-only feed leaves Intel Macs no zip.
`electron-updater`'s `MacUpdater` picks the zip whose URL names `arm64` on Apple silicon and the
other on Intel, so one feed listing both is right for both. `publish-release` builds it with
`scripts/merge-mac-update-feeds.js` before the minimumSystemVersion patch below. The script
downloads both arches' zip and dmg from the release and hashes them (sha512 in base64 and size,
the fields electron-builder writes), so the feed always describes the files a Mac downloads. The
version, release notes and release date come from whichever `latest-mac.yml` is on the release,
and the top-level `path` and `sha512` older clients read name the arm64 zip. Reading the release,
not anything the legs hand over, is what makes it hold on every re-run. Workflow artifacts do not
reliably carry across run attempts, and a re-run over a release that is already published rebuilds
binaries electron-builder never uploads. There the computed feed equals the published one and
nothing is uploaded, which was checked against v0.45.0's real files. The script fails, leaving a
draft, when a zip, a dmg or the feed is missing, or the feed names another version.
`scripts/verify-release-assets.js` then fails the release unless the feed lists every mac zip,
since a one-arch feed carries the right file name. `node scripts/merge-mac-update-feeds.js vX.Y.Z
--dry-run` prints the result without uploading.

Linux needs none of this: electron-updater reads `latest-linux.yml` on x64 and
`latest-linux-arm64.yml` on arm64, and each Linux leg writes its own.

### Macs below the minimum macOS are not offered the update

`electron-updater` skips an update only when `latest-mac.yml` carries `minimumSystemVersion`, and
electron-builder writes `mac.minimumSystemVersion` into `Info.plist` alone, never into the feed.
Without the field, a Mac on a macOS the new Electron dropped (Electron 44 dropped macOS 12)
downloads the update and macOS refuses to open the result. So `publish-release` runs
`scripts/patch-mac-update-info.js` before the asset check. It derives the floor from
`electron-builder.yml`, converts it to the Darwin version the updater compares against
`os.release()` (macOS 13 is `22.0.0`; the updater lets anything that is not full semver through),
replaces the draft's `latest-mac.yml` with `gh release upload --clobber`, and downloads it again to
prove the field landed. A failure leaves the release a draft. Those Macs stay on the last build
that runs on them. `node scripts/patch-mac-update-info.js vX.Y.Z --dry-run` prints the patched feed
for any release without uploading.

### Install channels

| Channel | Install command | Moved by | Lands |
|---------|-----------------|----------|-------|
| Homebrew | `brew install kangentic/tap/kangentic` | `bump-homebrew` commits to [Kangentic/homebrew-tap](https://github.com/Kangentic/homebrew-tap) | At once |
| winget | `winget install Kangentic.Kangentic` | The community [Dumplings](https://github.com/SpecterShell/Dumplings) bot opens a PR to `microsoft/winget-pkgs` | When the bot sees the release and that PR merges, usually within a day |

A package manager and the in-app updater can fight over one install, so each channel has a fixed answer:

| Channel | In-app updater | Why they do not fight |
|---------|----------------|-----------------------|
| Homebrew | On, and it is the update path | The cask sets `auto_updates true`, so `brew upgrade` leaves the app alone unless the installed copy is older, or `--greedy` is passed. Squirrel updates the bundle in place. |
| winget | On | An in-app update runs the same NSIS installer, which rewrites the `DisplayVersion` winget reads from Apps and Features on every install, so `winget upgrade` sees the version that is really there. |
| pacman | Off | pacman owns the files. See [Linux auto-update](#linux-auto-update). |

A stale channel therefore costs little. A new install starts a few versions back, and the app downloads the current version after its first launch and installs it as [Auto-Update Behavior](#auto-update-behavior) describes.

**How `bump-homebrew` fails.** Nothing lists it in `needs:`, so a failure cannot block the release. It carries no `continue-on-error`, which would hide the failure. The run goes red with the release live, and a missing secret fails inside the job, never in a preflight. Repeat just this job with `gh run rerun <runId> --job <jobId>`. That is the opposite of a draft that failed to publish, whose recovery is a full re-run: this job runs against a release that is already complete, and it is idempotent. `scripts/release-channels.js` prints which way it went on every run. It exits 0 when the tap already has this version, and leaves the cask alone when the tag is older than the tap or is not a plain `vX.Y.Z`, so a re-run of an old tag cannot move the tap back. SHA-256 comes from the `digest` the GitHub API reports for each asset, and a missing digest fails the job. `node scripts/release-channels.js homebrew vX.Y.Z --tap-dir <path> --dry-run` prints the cask for any release without writing it.

**Why a tap.** `homebrew/cask` takes a self-submission at 225 stars, 90 forks or 90 watchers, and this repo had 140, 24 and 3 when the tap was set up. Past that bar, submit the cask there, point the docs at it, and retire the tap.

**Why no winget job.** Opening a PR to `microsoft/winget-pkgs` needs a classic personal token on a user account. Fine-grained tokens cannot open it, and a GitHub App cannot be installed on Microsoft's repo. A job of ours would mean a machine account or a personal token in the release secrets, plus a credential to look after. Dumplings needs neither. It is a community project whose `Tasks` folder holds a task per app it watches, Cursor, Claude, Notion and Slack among them, and it opens the PR for each new release. We add one task to it and run nothing. It reads our release, so renaming the installer in `scripts/release-assets.js` means updating that task. Its work is not visible in our release run. If it stops, `winget install` serves an older build, which then updates itself in the app.

**Why no AUR job.** A community-maintained AUR package already exists under the only sensible name, and the AUR does not take a second package for one app, so a job of ours would have nowhere to push. New AUR accounts were also closed when this was decided. The app side works without us, as [Linux auto-update](#linux-auto-update) describes.

**Setting a channel up:**

1. **Homebrew.** Create the public repo `Kangentic/homebrew-tap`. Seed it with the current cask, since `actions/checkout` cannot check out an empty repo and the install command works only once a cask is there: run `node scripts/release-channels.js homebrew vX.Y.Z --tap-dir <clone>`, then commit and push. Turn on deploy keys for the org (Settings > Member privileges), which GitHub leaves off for a new org. Add a deploy key with write access to the tap and store the private half in the `KANGENTIC_HOMEBREW_TAP_DEPLOY_KEY` repository secret. A deploy key does not expire, so nothing needs rotating unless it leaks.
2. **winget's first version.** Submit it once by hand, because winget has no listing for a bot to update until then. It is three small YAML files under `manifests/k/Kangentic/Kangentic/<version>/`, written from any electron-builder NSIS package such as `Bruno.Bruno`, checked with `winget validate --manifest <path>`, and opened as one PR from a personal fork that can be deleted once it merges. The installer entry is `nullsoft`, `user` scope, `x64`. Its `ProductCode` is the Uninstall key's GUID, because the app's `DisplayName` carries the version and winget needs the key to recognize the install across versions. This needs no token in the repo, and it is already done for 0.55.0.
3. **winget updates.** Add a `Tasks/Kangentic.Kangentic` task to Dumplings with a PR. A task is a `Config.yaml` and a `Script.ps1`, and `Tasks/watchexec.watchexec` there is a recent GitHub Releases example.

### GitHub Actions Workflows

| Workflow | Trigger | Purpose |
|----------|---------|---------|
| `ci.yml` | Push to main, PRs | Typecheck, unit tests, UI tests |
| `package-smoke.yml` | PRs touching packaging, the launch entry, `src/main/linux-home-install/`, the pty host, the retrieval worker or their clients; `workflow_dispatch` | `npm run package` on every release target (Windows x64, macOS arm64 and x64 ad-hoc signed, Linux x64 and arm64), each on the same runner the release uses, then `scripts/package-smoke.mjs` runs the packaged app: a terminal, a Knowledge Graph read, a task reap that must stop a detached process the task's terminal left, a user's quit, and a fail on any crash or fallback log line. Not a required check |
| `macos-spawn-helper.yml` | PRs and pushes to main touching the spawn-helper, its gates, `package-lock.json`, the typed launch (`typed-launch.ts`), the launch report (`agent-launch-report.ts`), the spawn flow (`session-spawn-flow.ts`), the two real-shell tests, or the set-aside worktree delete (`removed-worktrees.ts`, `access-rules.ts` and its macOS test) | Compiles and proves Kangentic's macOS spawn-helper on a real Mac, then runs a typed launch and a failed launch through real zsh (`typed-launch-round-trip.test.ts`, `launch-failure-real-shell.test.ts`), and deletes a set-aside worktree whose access rules deny it (`removed-worktrees-macos-acl.test.ts`). Not a required check |
| `task-reap-real-processes.yml` | PRs and pushes to main touching `src/main/pty/process-tag/`, the source files outside it that its tests import (the host process table, the process-tree probe, `zombie-reaper.ts`, `process-liveness.ts`), its tests, `vitest.config.mts`, `package.json` or the lockfile (a koffi bump); `workflow_dispatch` | Runs the task leftover reap against real processes on Linux (with a display, tmux and xterm), macOS on Apple silicon and Intel, and Windows, including the visible-app case. Intel macOS skips the tmux case, since Homebrew has no Intel build to install there. On Windows it unpacks a portable Windows Terminal, pinned by version and SHA-256, and reaps a program in one of its tabs. Prints `csrutil status` on macOS: GitHub's runners have SIP off, so the test stands an `env -i` process in for the environment a SIP-on Mac hides. Not a required check |
| `shell-quoting-windows.yml` | PRs and pushes to main touching `shell-quote.ts`, `paths.ts`, `cli-print.ts`, `hook-utils.ts`, `plan-approval-hook.ts`, `workspace-bridge-copy.ts`, the event and status bridges, the Claude, Aider and Qwen command builders, the Claude, Copilot, Gemini, grok and Qwen hook managers, the `shell-argv-probe.ts` rig, their tests, `vitest.config.mts` or the workflow; `workflow_dispatch` | Runs the live cmd.exe, Windows PowerShell 5.1, pwsh and Git Bash round trips for the shell escapes and the hook and status-line commands on `windows-latest`. Fails if pwsh or Git Bash is missing from the runner. Not a required check |
| `shell-quoting-posix.yml` | PRs and pushes to main touching `shell-quote.ts`, `paths.ts`, the Claude command builder, `launch-output-class.ts`, the round-trip tests and their rig, `vitest.config.mts` or the workflow; `workflow_dispatch` | Installs fish (apt) and nushell (a release tarball pinned by version and SHA-256) on `ubuntu-24.04` and runs the live round trips for their `quoteArg` branches. Fails if either shell is missing. A last step types a launch into pwsh, behind a headless terminal that answers its cursor query, and reads who wrote its output (Sentry DESKTOP-4Z). Not a required check |
| `integrations.yml` | Daily; PRs touching either script, `scripts/lib/check-report.mjs`, the Trello, Jira, Linear and GitLab `constants.ts`, `loopback-sign-in.ts`, `docs-links.ts`, `relay.ts`, `electron-builder.yml`, the launcher's `package.json` or the workflow; `workflow_dispatch` | Two jobs, with no secrets and no `npm ci`. The first runs `scripts/check-integrations.mjs`, which asks Trello, Atlassian (through kangentic.com), Linear and gitlab.com whether the key and client ids the checkout ships still work, and checks kangentic.com's Trello return page, Jira callback and Jira refresh route. A sign-in whose id is empty reports as pending. Each probe is in [Board integration](../integrations/boards.md#daily-sign-in-check). The second runs `scripts/check-distribution.mjs`: the release GitHub calls latest still carries every file and feed, npm's launcher installs it, the landing page shows its star count, and the domain and its certificates are not near their end dates. Each probe is in [Scheduled checks](scheduled-checks.md#daily-distribution-check). `/release` reads the last scheduled run before a tag. Not a required check |
| `release.yml` | Tag push (`v*`) or `workflow_dispatch` | Fail fast if the Sentry symbol-upload secret, an Apple signing secret or an Azure sign-in value is absent, create one draft Release, build the SSH host program archives into it (`build-host`), build + sign all 5 targets into it, rebuild `latest-mac.yml` for both macOS arches from the binaries on the release and write the macOS floor into it, verify the asset manifest, then publish with notes (one atomic `gh release edit`) + publish launcher to npm (via OIDC trusted publishing) + shoot, gate and deploy the web demo with its posters (`deploy-demo.yml`) + attach that poster set (`demo-posters-<version>.zip`) + move the Homebrew tap |
| `deploy-demo.yml` | Called by `release.yml` after `publish-release`; `workflow_dispatch` with a `ref`, `publish` and `rollback`, which `/refresh-demo` drives | Check the ref and pick the revision, build the web demo, shoot its poster set, smoke-test it, gate every poster against its live frame, then deploy the demo, the posters and the README images to GitHub Pages in one step. `publish: false` stops before the deploy and takes any ref |
| `demo-poster-gate.yml` | Called by `deploy-demo.yml` before it deploys; `workflow_dispatch` on a branch, which shoots its own set first | Boots every poster's scene on Windows, macOS and Linux (two shards each) at 1, 1.25, 1.5 and 2x and fails on a different wrap, a moved line box, a terminal on another grid, or a pixel beyond antialiasing (every pixel on Linux, where the posters are shot; every pixel but the text's on Windows and macOS). A case that passes only on its retry fails. Not a required check |
| `signing-credentials.yml` | Nightly at 05:43 UTC; `workflow_dispatch` | Proves the credentials a release signs with still work: signs a throwaway file with Azure Trusted Signing through `build/windowsSign.js` and requires a valid, timestamped signature, asks Apple for the notarization history, reads the Developer ID certificate's end date (red inside 30 days), and asks Sentry whether the symbol-upload token authenticates. `/release` requires its newest scheduled run to be green before a tag. Never on a pull request |
| `agent-clis.yml` | Nightly at 06:11 UTC; PRs touching the rig (`scripts/probe-ssh-rig/transcript-clis.sh`, `transcript-summary.mjs`, `stub-model-api.py`, `tests/unit/remote-transcript-real-cli.test.ts`) or the workflow; `workflow_dispatch` | Installs the newest release of Kimi Code, Goose, OpenCode 1 and 2, Codex, Gemini, Aider and Droid in a container, points each at a stand-in model, and runs each through a conversation and a resume that Kangentic's readers must read. The step summary names each CLI's version and result, and a run whose tests were all skipped fails. `/release` reports its newest scheduled run and does not stop on it. Not a required check |

### CI Build Matrix

The release workflow produces 5 builds, contributing 18 build assets to one release, plus 2 host
program archives from the `build-host` job (below), 20 in all. The full
expected filename set is `scripts/release-assets.js`, which the publish gate checks against and
`tests/unit/release-asset-manifest.test.ts` keeps in sync with `electron-builder.yml` and the
launcher. The `attach-posters` job attaches a twenty-first, `demo-posters-<version>.zip`, after the
web demo is live; it is outside that manifest by design, because the manifest is verified
before the job runs, and the gate does not fail on an asset it does not list.

### The host program (SSH projects)

A project on a remote machine runs its agent through a small program Kangentic installs there: a
pinned Node, the helper bundle and node-pty's Linux prebuild, one archive per CPU
(`kangentic-host-<version>-linux-x64.tar.gz` and `-arm64`, from `scripts/build-host.mjs`). The
`build-host` job runs after `create-draft-release` and before the matrix, because the installers
carry the archives' checksums:

- It attaches the two archives to the draft release, and writes `manifest.json` (version, Node
  version, and per archive the file, SHA-256, size and a download address on this release).
- Each release leg downloads that manifest and electron-builder copies it to `resources/host`
  (`extraResources`). The installer grows by a few hundred bytes, not 90 MB. The app downloads the
  archive for a host's CPU the first time that host needs it, and refuses any bytes whose SHA-256
  is not the manifest's.
- `scripts/verify-host-manifest.js` fails the build-host job if the manifest or an archive is
  wrong, and fails every leg whose packaged `resources/host/manifest.json` is missing or for another
  version. electron-builder alone only warns about a missing `extraResources` source.
- The archive is byte-stable (`scripts/lib/deterministic-tar.mjs`: sorted entries, one mtime, owner
  root, a fixed gzip header). A re-run of the workflow rebuilds the same bytes. If the archive on the
  release ever differs from the rebuilt one, the job fails and replaces nothing, because installers
  already in the field pin the attached bytes.

A local `npm run package` has no manifest, so its Add host says the build has no host program. Run
`npm run build:host` for a development build.

### The official build mark

Usage events and error reports are on by default only in a build this workflow made
([Usage analytics](../telemetry/usage-analytics.md#environment-variables)). The "Build and publish"
step sets `KANGENTIC_OFFICIAL_BUILD: '1'`, and `scripts/build.js` prints whether the build is
official. After packaging, every leg runs `scripts/verify-official-build.js`, which reads the mark
out of the packaged `app.asar` and fails the leg when the app is not official or the mark cannot be
read. A release that lost the variable would otherwise ship an app that reports nothing, with every
job green. The leg has uploaded to the draft by then, and a failed leg stops `publish-release`, so
the release stays a draft.

`build/afterPack.js` reads the same mark on every package and prints it, and fails only when it
cannot be read. A local `npm run package` and `package-smoke.yml` are both unofficial.

### Runners and artifacts

Every leg builds on a runner of its own arch, never cross-built: npm installs only the host's
per-arch native packages (sherpa-onnx, sqlite-vec, koffi, sharp), and `build/afterPack.js` loads
the native modules with the packaged Electron binary. On the Linux x64 leg, onnxruntime-node's
install script would also download its CUDA, TensorRT and provider-bridge libraries from
nuget.org. `release.yml` sets `ONNXRUNTIME_NODE_INSTALL: skip`, because Linux embeds on WebGPU or
CPU and never loads them, so the build does not depend on that download. `build/afterPack.js`
removes any that an install without the skip left and logs which branch it took, so the x64
packages never ship them.

| Runner | Platform | Artifacts |
|--------|----------|-----------|
| `ubuntu-24.04` | linux | `_amd64.deb`, `.x86_64.rpm`, `latest-linux.yml` |
| `ubuntu-24.04-arm` | linux-arm64 | `_arm64.deb`, `.aarch64.rpm`, `latest-linux-arm64.yml` |
| `windows-latest` | windows | `Setup.exe`, `.exe.blockmap`, `latest.yml` |
| `macos-latest` | macos-arm64 | `-arm64.dmg`, `-arm64-mac.zip`, a `.blockmap` for each, its `latest-mac.yml` |
| `macos-26-intel` | macos-x64 | `-x64.dmg`, `-x64-mac.zip`, a `.blockmap` for each, its `latest-mac.yml` |

The four `latest*.yml` files are the update manifests `electron-updater` fetches, so a release
missing one is broken for that platform even when its installer uploaded fine. The two macOS legs'
feeds become one `latest-mac.yml` in `publish-release` (see
[One macOS feed for both arches](#one-macos-feed-for-both-arches)). The Linux arm64 leg runs the
same distro install and upgrade gates as x64, in arm64 containers. Both legs also run
`scripts/verify-linux-home-launch.mjs`, which installs the deb on the runner and requires that it
starts an update from the home folder inside the sandbox, survives one that crashes, and rolls back.
It also unpacks that deb with `dpkg-deb` hidden, as on an rpm system, and compares the two results.
Both legs also install the packages on a system that is too old (the rpm on AlmaLinux 8, the deb on
Ubuntu 20.04) and fail unless the install is refused for the C library, with an older deb left in
place (`scripts/verify-old-linux-refused.sh`). The minimum itself is read from the native files in
`node_modules` by `tests/unit/linux-minimum-system.test.ts`, which the unit tier runs on x64 and
`package-smoke.yml` runs on each Linux leg, so arm64 is read too.
The upgrade gates skip on the
first release that ships arm64, since no older release has an arm64 package to upgrade from, and
never again after it: the skip counts arm64 packages across every older published release, not
the baseline alone.

The Knowledge Graph's local model has no Intel macOS build (onnxruntime-node ships no darwin x64
binding), so `build/afterPack.js` skips the embed worker probe on the Intel leg, and the app
reports the feature unavailable there. See [Knowledge Graph](../architecture/knowledge-graph.md).

Every artifact filename is pinned via `artifactName` in `electron-builder.yml` rather than
inherited from electron-builder's defaults. Three of the five templates (the macOS zip, the dmg,
and the deb) were inherited until v0.35.0; only `nsis` and `rpm` were already pinned. The launcher
hardcodes the names it downloads, so a default change would have silently 404'd `npx kangentic` on
that platform.

Windows ships x64 only; Windows on ARM runs it under emulation. A native arm64 build would lose
vector search (sqlite-vec ships windows-x64 only).

### Local Testing

Test the packaged app locally before releasing:

| Command | What it does |
|---------|-------------|
| `npm run make` | Creates platform installers in `out/make/` |
| `npm run package`, then `node scripts/package-smoke.mjs` | Runs the unpacked app in `out/` isolated (scratch data, user data and project) and checks a terminal, a Knowledge Graph read, a task reap and a clean quit, as the `package-smoke` workflow does. It prints the quit's `[SHUTDOWN] pty-drain:*` lines and fails on `pty-drain:timeout`, which means the quit gave up with the pty host still alive. A local package never uploads symbols, even with a token set; only CI or `KANGENTIC_SENTRY_UPLOAD=1` does. It sends no usage events or error reports by default either, since it is not an official build |
| `npm run publish -- --dry-run` | Builds installers + simulates publishing (no upload) |
| `npm run publish -- --from-dry-run` | Uploads previously dry-run artifacts |

The installed app and `npm run dev` share the same data directory. Set `KANGENTIC_DATA_DIR` to isolate them if needed.

## Troubleshooting

### Update not appearing

- Verify the release is **published** (not draft) on GitHub
- The app checks every 15 minutes - click Check for updates on the Updates page for an immediate check
- On macOS, auto-update requires code signing. Without it, updates won't be detected. Released builds are signed; this applies to a local or ad-hoc build.

### Rollback

Run `npx kangentic@X.Y.Z` with the desired version to download and install that specific release.

On Linux the launcher compares the version it was asked for with the installed package and the
versions in the home folder (`planLinuxLaunch` in `packages/launcher/bin/kangentic.js`):

| Asked for | What happens |
|---|---|
| The newest version there, or a newer one | The app opens. It updates itself to a newer one |
| A newer one, when the app met an update it cannot start from the home folder | The package manager installs it. This is the way out when Restart to update cannot ask for a password |
| The package's own version, with newer ones in the home folder | Those are dropped, with no password |
| Any other older version | The package manager installs it, and the home folder versions are dropped |
| An older version, from the launcher that ran last on this computer | The app opens, since npx keeps launchers in its cache and an old one must not undo updates. `--force` installs it |

To drop them, the launcher leaves an empty `discard` file in the versions folder, and the next launch
acts on it. Quit the app first. Turn Automatic updates off as well, or the app updates itself again.

The package managers disagree about going backwards. `dnf install` of a local rpm performs the
downgrade without complaint, which the release workflow's rpm upgrade gate measured on
`fedora:latest`. `apt install`, `zypper install` and `rpm -U` refuse, so the launcher passes
`--allow-downgrades` to the first and `--oldpackage` to the other two. Launchers up to 0.76.0 did
not. By hand, use `sudo dpkg -i <file>.deb`, `sudo zypper install --oldpackage <file>.rpm` or
`sudo rpm -Uvh --oldpackage <file>.rpm` with the file from
[GitHub Releases](https://github.com/Kangentic/kangentic/releases).

### Clearing update cache

- **Windows:** Delete `%LOCALAPPDATA%\Kangentic\packages\` and restart
- **macOS:** Delete `~/Library/Caches/Kangentic/` and restart
- **Linux:** Quit, delete `${XDG_DATA_HOME:-~/.local/share}/kangentic/versions/`, and start the app, which opens the installed package
