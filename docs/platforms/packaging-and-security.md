---
type: Reference
title: Packaging and security
description: How native modules (better-sqlite3, node-pty, koffi, sqlite-vec, onnxruntime) are packaged and unpacked from the asar, the afterPack worker and source map checks, Electron fuses, the NSIS ACL grant, the auto-update platform guard per OS, and the Linux deb and rpm dependencies.
tags: [packaging, asar, fuses, linux, auto-update]
sources:
  - resource: electron-builder.yml
  - resource: build/afterPack.js
  - resource: build/verify-unpacked-worker.js
  - resource: build/msvc-runtime.js
  - resource: build/verify-no-source-maps.js
  - resource: build/verify-build-origin.js
  - resource: build/installer.nsh
  - resource: build/linux-base-manifest.js
  - resource: src/shared/release/linux-minimum.json
  - resource: scripts/verify-old-linux-refused.sh
  - resource: src/main/updater.ts
  - resource: src/main/agent/shared/bridge-utils.ts
  - resource: src/main/utility-process/stderr-tail.ts
---
# Packaging and security

## Native Modules

| Module | Build Strategy | Packaging |
|--------|---------------|-----------|
| better-sqlite3 | Node-API (13+): every platform's addon ships in the package as `prebuilds/<platform>-<arch>.node`; no rebuild needed | Included via `files` in `electron-builder.yml`, with the C++ and SQLite source and its build-time `node_modules` (the `node-addon-api` headers, never loaded at runtime) excluded; unpacked via `asarUnpack`, because the `kangentic-retrieval` utility process, its checkpoint thread and the pty host's transcript worker open the project databases from the unpacked tree. `build/afterPack.js` deletes every prebuild but the target's (glibc on Linux) before the load probes run, and any `build/` folder, since 13.2.0 loads a compiled addon there ahead of a prebuild |
| node-pty | Pinned exactly to `1.2.0-beta.19` for its ConPTY handle lock (DESKTOP-1V; see `tests/unit/node-pty-version-pin.test.ts`). Prebuilt NAPI binaries, no rebuild needed, except the macOS `spawn-helper`, which is compiled from `build/spawn-helper/spawn-helper.c` at package time (see [macOS Code Signing](macos.md#macos-code-signing)) | Included via `files`; the whole package unpacked from asar via `asarUnpack`, since the `kangentic-pty-host` utility process loads it from the unpacked tree. `build/afterPack.js` deletes every `prebuilds/<dir>` but the target's `<platform>-<arch>`, and the `.pdb` debug symbols in the one it keeps |
| sherpa-onnx-node | Prebuilt platform-specific binaries (no rebuild needed) | Included via `files` (`sherpa-onnx-node/**` plus the `sherpa-onnx-*/**` platform packages), unpacked from asar via `asarUnpack: node_modules/sherpa-onnx-*/**` (the voice dictation engine, which runs in its own `kangentic-dictation` utilityProcess - see `.claude/rules/dictation-out-of-process.md` / DESKTOP-X) |
| koffi | Prebuilt Node-API binary in a per-platform `@koromix/koffi-*` package; no rebuild needed | Included via `files` (`koffi/**` plus `@koromix/koffi-*/**`), unpacked via `asarUnpack` because a native addon cannot be dlopen'd from inside an asar. The `kangentic-pty-host` utility process loads it on Windows and macOS for the task leftover reap (`src/main/pty/process-tag/`), and the afterPack gate makes one native call through it there. Main, the pty host and the retrieval worker also load it on macOS for the App Nap activity (`src/main/platform/app-nap-activity.ts`), and main loads it on Windows for Stay awake's power request (`src/main/platform/stay-awake-blocker.ts`) |
| libheif-js | WebAssembly build of libheif (LGPL-3.0); no rebuild needed. Kept external so the LGPL code ships as its own package | Included via `files` (`node_modules/libheif-js/**`), unpacked via `asarUnpack` because the artifact picture thread loads it from the unpacked tree to decode an HEIC |
| sqlite-vec | Loadable SQLite extension shipped as per-platform binary packages; no rebuild needed | Included via `files` (`sqlite-vec/**` plus the `sqlite-vec-*/**` platform packages), unpacked via `asarUnpack` because SQLite's dlopen cannot read a loadable extension inside an asar archive (conversation-memory retrieval) |
| @huggingface/transformers | Pure JavaScript (transformers.js); no rebuild needed | Included via `files`, unpacked via `asarUnpack` so the embed worker resolves it from the unpacked tree by plain node_modules resolution |
| onnxruntime-node | Prebuilt native binaries (`onnxruntime_binding.node`, plus `onnxruntime.dll` and `DirectML.dll` on Windows). 1.30.0 ships none for Intel macOS, so the Knowledge Graph reports itself unavailable there (`src/shared/retrieval/embedding-runtime.ts`). On Linux x64 its install script would also download the CUDA, TensorRT and provider-bridge libraries from nuget.org. Every workflow whose `npm ci` runs install scripts skips that with `ONNXRUNTIME_NODE_INSTALL: skip`, because Linux embeds on WebGPU or CPU and never loads them, and `build/afterPack.js` removes any that an install without the skip left (logging which branch it took), so no Linux package ships them. On Windows the binding and `onnxruntime.dll` import the MSVC runtime, which no part of the install provides, so `build/msvc-runtime.js` copies it in beside them ([Windows](windows.md#the-msvc-runtime-beside-onnxruntime)) | Included via `files`, unpacked via `asarUnpack` because a native `.node` addon cannot be dlopen'd from inside asar (the embed worker's execution provider) |
| onnxruntime-web | Pure JavaScript; retained only as transformers' optional peer, its wasm path currently unused | Included via `files` and unpacked alongside the others |
| onnxruntime-common | Pure JavaScript; required at module scope by both transformers.js and onnxruntime-node | Included via `files` and unpacked, because the embed worker resolves from the unpacked tree only (see below) |
| sharp, `@img/*`, detect-libc, semver | sharp's prebuilt libvips binding (`@img/sharp-<platform>`) plus its pure-JavaScript runtime deps; transformers.js requires sharp at module scope even though the worker never touches an image | Included via `files` and unpacked, for the same reason |

The `files` array in `electron-builder.yml` explicitly whitelists `.vite/build/**`, `package.json`, `better-sqlite3`, `node-pty`, `sherpa-onnx-node`, the `sherpa-onnx-*` platform packages, `koffi`, the `@koromix/koffi-*` platform packages, `libheif-js`, `sqlite-vec`, the `sqlite-vec-*` platform packages, `@huggingface/transformers`, `onnxruntime-node`, `onnxruntime-web`, `onnxruntime-common`, `sharp`, the `@img/*` packages, `detect-libc`, and `semver`. The whitelist governs the app's own files; electron-builder copies every production dependency from `package.json` into the asar on its own, so for a runtime dependency the question is never whether it is in the asar but whether it is unpacked. That also makes the `dependencies` block itself a packaging decision: on 0.41.0 it resolved to 302 packages, most of them already bundled into `.vite/build/**`, where 121 were needed (measured then; a new external such as `koffi` adds its own). `.claude/rules/dependency-block-parity.md` is what keeps it there.

The embed worker's closure is the one that bites: the worker is forked from `app.asar.unpacked`, and Node resolution from a real directory never looks inside the asar, so a package the worker reaches only transitively (transformers.js requires `onnxruntime-common` and `sharp` at module scope) must be unpacked too, or the worker exits 1 at module load on every fork. 0.38.0 and 0.39.0 shipped that way (Sentry DESKTOP-6, DESKTOP-H). `build/afterPack.js` now runs `build/verify-unpacked-worker.js` after packing, once per worker with an unpacked native closure to verify (embed, dictation, the retrieval worker and the pty host; line-count and worktree-copy are bundled whole by esbuild and have no unpacked closure to check). For the retrieval worker it also loads better-sqlite3 and sqlite-vec under the packaged Electron binary, and for the pty host it spawns a real process with node-pty and, on Windows and macOS, loads koffi and makes one native call through it, both before the fuses turn `ELECTRON_RUN_AS_NODE` off: it loads each worker's external(s) from the unpacked tree in a child `node` whose module resolution is fenced to that tree (an unfenced probe would find the repo's own `node_modules` above `out/` and pass), and fails the package with the child's stderr when anything is missing. Four worker threads get a probe of their own under the packaged binary: the retrieval worker's checkpoint thread is started and checkpoints one WAL (`verifyRetrievalCheckpointThreadLoads`), the pty host's spawn worker thread is started and runs one child (`verifySpawnWorkerLoads`), its transcript worker thread is started and writes one transcript chunk (`verifyTranscriptWorkerLoads`), and main's artifact picture thread is started and decodes one HEIC to a small PNG (`verifyPictureThreadLoads`). The dictation worker (DESKTOP-X) reuses the same gate for `sherpa-onnx-node`. The embed worker gets two more steps. On Windows, afterPack first copies the MSVC runtime beside onnxruntime's binding and fails when no new enough redist is found, when it lacks a DLL the binaries import, or when any such DLL is not there afterwards (DESKTOP-38, `build/msvc-runtime.js`; the version rule and what a local build needs are in [Windows](windows.md#the-msvc-runtime-beside-onnxruntime)). On every target it then loads the binding under the packaged Electron binary (`verifyEmbedRuntimeLoads`), and on Windows that probe reads `process.report`'s list of loaded modules and fails when a runtime DLL came from anywhere but beside the binding. A build machine always has the runtime in System32, so a load alone would pass a package that lacks it. `npm run package` runs it too, so the gate holds locally, not only on the release matrix. The embed probe is skipped on exactly one kind of target: one with no onnxruntime binding that `src/shared/retrieval/embedding-runtime-gaps.json` lists (Intel macOS). There the app never forks the worker, and afterPack says so in the build log. A target with no binding that the file does not list fails the package instead, so a packaging filter that drops onnxruntime's binaries cannot read as a skip.

Separately, how the embed, line-count, worktree-copy, dictation and retrieval workers and the pty host are forked bites on Windows too.
`UTILITY_PROCESS_STDIO` in `src/main/utility-process/stderr-tail.ts` must never mix `inherit` with
a real handle (`pipe` or `ignore`) across the stdout and stderr slots. Electron gives an `inherit`
slot no Windows branch, so its handle stays null, and it passes both handles to
`ServiceProcessHost` anyway. Electron's patch to `child_process_launcher_helper_win.cc` arms the
child's inherit list when either handle is valid, then fills the null slot from
`GetStdHandle(STD_OUTPUT_HANDLE)`, which is NULL in a packaged GUI build because there is no
console. `SetHandleInformation` on that null handle fails a `PCHECK` in `launch_win.cc` and kills
the main process outright. 0.39.1 shipped `['ignore', 'inherit', 'pipe']` and crashed that way
(Sentry DESKTOP-S); the array is now `['ignore', 'ignore', 'pipe']`. All-`inherit` (what passing no
`stdio` gives you) and all-real are both safe, but omitting `stdio` also drops the piped stderr the
crash reports need, so every worker passes the constant. `npm start` cannot catch this, because a dev
terminal hands the process a valid stdout handle. `tests/unit/stderr-tail.test.ts` guards the
mixing rule and also scans every `utilityProcess.fork` call site for the shared constant.

### Bridge Script Unpacking

Bridge scripts (`event-bridge.js`, `status-bridge.js`, `plan-approval-bridge.js`, `background-shell-hint-bridge.js`, `browser-policy-bridge.js`, `design-edit-bridge.js`, `mcp-relay-bridge.js`) are run by agent CLIs, as hooks or as an MCP server, in a separate `node` process outside Electron. Plain Node.js cannot read files inside asar archives, so `asarUnpack` names them individually, alongside `embed-worker.js`, `line-count-worker.js`, `worktree-copy-worker.js`, `dictation-worker.js`, `retrieval-worker.js`, `pty-host.js`, and `plugins/**` (the utility processes are forked from the unpacked tree, so these are unpacked for them rather than for the hook bridges). Four worker threads are unpacked the same way, because Node's own loader reads a worker thread's file and cannot read inside an asar: the pty host's `pty-host-spawn-worker.js` and `pty-host-transcript-worker.js`, the retrieval worker's `retrieval-checkpoint-thread.js`, and main's `artifact-picture-thread.js`, which turns an HEIC added to an artifact into a PNG and encodes the pictures main takes of a board. The picture thread loads `libheif-js` from the unpacked `node_modules`. libheif-js is LGPL-3.0, so it ships as its own unmodified package with its license files and is never bundled, and the afterPack gate decodes an HEIC through the thread under the packaged Electron binary. Only the entries `asarUnpack` names under `.vite/build/` in `electron-builder.yml` are extracted to `app.asar.unpacked/`; the rest of the directory stays inside the archive. The `resolveBridgeScript()` function in `src/main/agent/shared/bridge-utils.ts` rewrites `app.asar` to `app.asar.unpacked` in resolved paths when running in a packaged build. On a Linux version running from the home folder it also returns the path through the `versions/current` link, because some agents keep it after that version is deleted ([Linux auto-update](../releases/deployment.md#linux-auto-update)).

## Packaging

electron-builder handles platform-specific packaging via `electron-builder.yml`:

| Platform | Format | Builder |
|----------|--------|---------|
| Windows | Installer | NSIS |
| macOS | Disk image + ZIP | DMG |
| Linux | Package | deb, rpm |

### Windows installer script

`build/installer.nsh` (`nsis.include`) does three jobs: the folder grant below, the
installer window's text, and opening the new version after a quit's silent install when Kangentic was
opened during it (`openAfterQuitUpdate`). While it installs an update with its window showing, that window reads
"Updating Kangentic..." in the app's shipped languages (`customCheckAppRunning`). Only the install
at launch shows a window; a quit and Restart to update install silently. A first install keeps
electron-builder's own text. The macro replaces a hook in electron-builder's template, so
`tests/unit/nsis-update-text.test.ts` pins the template parts it calls. See
[Auto-Update Behavior](../releases/deployment.md#auto-update-behavior).

### Windows install-folder ACL grant

The `customInstall` macro in `build/installer.nsh` runs on
every install and every `--updated` auto-update, which recreates the folder, and on a per-user
(`CurrentUser`) install it runs `icacls "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX)` to give ALL
APPLICATION PACKAGES read access. Electron 44.5 aborts at launch when the install folder's ACL
carries an AppContainer entry without that one (electron/electron#51761). A failed `icacls` is
logged and the install continues. Delete the grant once electron-builder ships
it (electron-builder#10242); `tests/unit/nsis-acl-grant.test.ts` fails when it does.

## Linux System Dependencies

The deb is built with xz compression (`deb.compression` in `electron-builder.yml`). The app unpacks the deb itself for an update in the home folder, and where `dpkg-deb` is missing it reads `data.tar.xz` with `tar`, which needs `xz`.

The deb package declares `depends` on Electron's required system libraries (`libnss3`, `libatk-bridge2.0-0`, `libgtk-3-0`, `libgbm1`, `libasound2t64 | libasound2`, `libdrm2`, `libxshmfence1`); the alternation covers Ubuntu 24.04+'s rename of `libasound2` to `libasound2t64`. The rpm package declares `depends` as `.so` soname capabilities (`libnss3.so()(64bit)`, `libatk-1.0.so.0()(64bit)`, `libgtk-3.so.0()(64bit)`, `libgbm.so.1()(64bit)`, `libasound.so.2()(64bit)`, `libdrm.so.2()(64bit)`, `libxshmfence.so.1()(64bit)`) rather than package names, because RPM package names differ per distro (Fedora `libxshmfence` vs. openSUSE `libxshmfence1`) while every distro's rpmbuild auto-generates a `Provides:` for the soname itself. See `.claude/rules/linux-package-dependencies.md`. Without these, the app crashes on launch, or fails to install at all, on fresh Linux installations.

**The oldest Linux.** Both packages also refuse a system older than glibc 2.34 or libstdc++ from GCC 11, because better-sqlite3's Linux binaries need `GLIBC_2.34` and `GLIBCXX_3.4.29`. Nothing declared that through 0.77.0, so Ubuntu 20.04 installed an app that could not open its database (Sentry DESKTOP-98). It is not a new minimum. None of the releases tried on Ubuntu 20.04 (0.1.0, 0.2.0, 0.10.0, 0.20.0, 0.30.0, 0.40.0 and 0.43.2) opened, and the node-pty and better-sqlite3 binaries in each need glibc 2.34. Every native file in the 0.77.0 debs was read on both CPUs, and nothing but better-sqlite3 needs more than glibc 2.28. `src/shared/release/linux-minimum.json` holds the two numbers. `tests/unit/linux-minimum-system.test.ts` reads the binaries in `node_modules` and fails when the packages, the npx launcher, the README, the installation guide or the launcher's README name another minimum. npm installs some of those binaries for one CPU only, so `package-smoke.yml` runs the test again on arm64 every night.

- The rpm asks for the symbol versions, `libc.so.6(GLIBC_2.34)(64bit)` and `libstdc++.so.6(GLIBCXX_3.4.29)(64bit)`.
- The deb asks for `libc6 (>= 2.34)` and `libstdc++6 (>= 11)` as `Pre-Depends`, set through `deb.fpm`. `electron-updater` runs `dpkg -i` and then `apt-get install -f -y`. Measured on Ubuntu 20.04, a plain `Depends` let the first command overwrite the installed version and the second remove it. With `Pre-Depends`, `dpkg` refuses before it unpacks, and an installed 0.43.2 kept every file. That matters once the minimum is raised, when the version being replaced does work.
- `npx kangentic` reads glibc from Node's process report and refuses before it downloads. On musl there is none to read, so that check lets it through.
- The release workflow installs both packages on a system that is too old and fails unless they are refused for the C library (`scripts/verify-old-linux-refused.sh`).

electron-updater's last choice for an rpm, `rpm -Uvh --nodeps`, ignores all of this. It runs only where zypper, dnf and yum are all missing.

Linux desktop identity: `package.json` sets `desktopName` to `kangentic.desktop` and `electron-builder.yml` sets `linux.syncDesktopName: true`, so the installed `.desktop` file takes that name and its `StartupWMClass` and Electron's window class both read `kangentic`. `app.setBadgeCount` (the app icon badge) reaches a launcher only when the name matches that file, and returns false on a desktop with no launcher support, which is normal. `tests/unit/linux-package-deps.test.ts` pins the file name.

Neither package depends on a font. The interface in Chinese, Japanese or Korean needs a CJK font on the system. The Ubuntu desktop installs one. A minimal install or a container may have none, and then that text renders as empty boxes. The app names no UI font, so Chromium's fallback picks the CJK font by the page's `<html lang>`. Measured on Ubuntu with both a Chinese and a Japanese font installed, zh-CN drew in the Chinese one and ja in the Japanese one ([Display language and i18n](../architecture/i18n.md)).

## Auto-Update Platform Guard

Auto-update via `electron-updater` runs on **all three platforms**, except on a pacman-owned Linux install. `initUpdater` in `src/main/updater.ts` stops in three cases: dev mode, a packaged build with no `app-update.yml` in its resources (one packaged without `--publish`), which sends one `app_error` usage event with `message: missing_manifest`, and an install pacman owns, whose updates come through pacman (see [Linux auto-update](../releases/deployment.md#linux-auto-update)). None of the three names a platform in the guard itself.

Linux is included because `electron-updater` ships `DebUpdater` / `RpmUpdater` and selects one via the `package-type` marker `electron-builder` writes into `resourcesPath` for every fpm target in its `supportsAutoUpdate` list. `quitMayInstall` keeps `autoInstallOnAppQuit` `false` on Linux. An update in the home folder needs no install, and the package manager always elevates, where an auth prompt on the quit path is both confusing and race-prone. On macOS `initUpdater` sets `disableDifferentialDownload`, because the cached `update.zip` the differential path reads gets evicted under disk pressure and the resulting `ENOENT` was once our dominant updater failure. See [Linux auto-update](../releases/deployment.md#linux-auto-update).

Four platform-specific FAILURES have no branch in that guard, because each is recognized by the error it produces rather than by `process.platform`. On Linux a denied elevation prompt is counted and never filed. A `.deb` install with no `dpkg` or `apt` updates only in the home folder, so an update that needs the package manager fails there. On macOS an app running from a read-only volume never updates, and neither does a copy re-signed after download, whose signature no release can satisfy. The app tells the user about the last three. See [macOS read-only volumes](../releases/deployment.md#macos-read-only-volumes), [macOS signature mismatch](../releases/deployment.md#macos-signature-mismatch), [Linux auto-update](../releases/deployment.md#linux-auto-update) and the "counted, not reported" entries in [Error reporting (Sentry)](../telemetry/error-reporting.md#counted-not-reported).

Release notes are not gated by that guard either. The Updates page reads earlier releases from GitHub, and the running version's own notes are also inlined into the renderer bundle at build time, so it works for every install route: an `npx kangentic` upgrade and a manual installer run both open on the Updates page at the next launch. See [Auto-Update Behavior](../releases/deployment.md#auto-update-behavior).

## No source maps in the package

Source maps go to Sentry and never ship. The Sentry upload deletes the maps it generated, and
`!**/*.map` in `electron-builder.yml`'s `files` keeps out the ones `node_modules` carries.
`build/verify-no-source-maps.js` checks the result, as the first step of `build/afterPack.js`. It
reads the `app.asar` header, which lists unpacked files too, and fails the package on any `.map`
file. It also fails when the asar is missing or does not list `.vite/build/index.js`, so a wrong
path cannot read as a clean package. Running in `afterPack` stops a release leg before it signs or
uploads anything to the draft. `package-smoke.yml` runs `npm run package` on a pull request that
touches packaging, and that runs this check too.

`afterPack` then prints whether the packaged app is marked as an official build, and fails when it
cannot read the mark. The release legs require `official`
([The official build mark](../releases/deployment.md#the-official-build-mark)).

## Security Fuses

`build/afterPack.js` sets every Electron fuse explicitly and passes `strictlyRequireAllFuses`, so
`flipFuses` fails the build when an Electron upgrade adds a fuse the config does not set, rather
than shipping it at whatever default it came with. The load probes above run the same binary just
before, and on Linux the kernel can hold it mapped a few milliseconds after a probe's child exits,
so `flipFusesWhenBinaryIdle` retries an `ETXTBSY` from `flipFuses` for about ten seconds (40 tries,
250 ms apart) and then fails the package with that error. Any other error fails it at once.

- **RunAsNode disabled.** The app binary cannot be used as a Node.js runtime.
- **NodeOptions disabled.** Blocks `NODE_OPTIONS` injection.
- **Inspection disabled.** No `--inspect` debugging in production.
- **Cookie encryption enabled.** Encrypts stored cookies.
- **ASAR integrity validation enabled.** Verifies the archive has not been tampered with.
- **OnlyLoadAppFromAsar enabled.** Code loads only from the asar, never from an extracted directory.
- **LoadBrowserProcessSpecificV8Snapshot disabled**, Electron's default. No browser-process
  snapshot is built.
- **GrantFileProtocolExtraPrivileges enabled**, Electron's default, and load-bearing: every window
  loads the renderer over `file://` through `loadFile`, its lazy chunks and the Monaco workers
  included. Turning it off needs a `protocol.handle` migration first.
- **WasmTrapHandlers enabled**, Electron's default.

`tests/unit/afterpack-unpacked-worker-verification.test.ts` pins each value by name, fails when
`@electron/fuses` knows a fuse the config does not set, and reads the installed Electron binary's
fuse wire so a bump that adds a fuse fails before any packaging run.
