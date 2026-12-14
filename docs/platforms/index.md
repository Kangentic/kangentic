# Platforms

## Shells, paths and environment

* [Shells and paths](shells-and-paths.md) - Shell detection order per OS, how adaptCommandForShell and quoteArg quote for PowerShell, cmd, bash, fish, nushell and WSL, npm .cmd shim launching, Windows cwd fixups, WSL interop limits and agent CLIs installed in a WSL distro (paths, WSLENV, the hook transport, which agents run there), PTY environment stripping (CLAUDE_CODE_*, NO_COLOR, TERM), and config directory locations.

## Packaging

* [Packaging and security](packaging-and-security.md) - How native modules (better-sqlite3, node-pty, koffi, sqlite-vec, onnxruntime) are packaged and unpacked from the asar, the afterPack worker and source map checks, Electron fuses, the NSIS ACL grant, the auto-update platform guard per OS, and the Linux deb and rpm dependencies.

## Per-OS behavior

* [Windows](windows.md) - Windows-only behavior: the AUMID that ties the taskbar icon to the installer shortcut, what Windows 10's ConPTY sends for a clear and the alt screen, the node a bash profile adds put on PATH for Git Bash hooks, the MSVC runtime shipped beside onnxruntime, core.longpaths for worktrees, why MAX_PATH rarely binds and where it does (ninja, CMake), and how CHROME_CRASHPAD_PIPE_NAME is kept from terminal children.
* [macOS](macos.md) - macOS-only behavior: the hidden title bar and traffic lights, the App Nap opt-out held while an agent works, hardened runtime entitlements and notarization, the custom node-pty spawn-helper that clears mach exception ports so terminal children do not report crashes to Kangentic's Crashpad, and the 1024-byte limit on a line typed into a shell that is still starting.

## Power

* [Stay awake](stay-awake.md) - How Stay awake keeps the computer from idle-sleeping while any agent session runs - the rule (task, Command Terminal and workflow agents, local or SSH, battery or not), the per-OS mechanism (a system-required power request through koffi on Windows, Electron's powerSaveBlocker on macOS and Linux), what each OS lists, which Linux desktops honor it, what still sleeps the computer, and how it relates to macOS App Nap.

## Remote machines

* [SSH remote hosts](ssh-remote.md) - Running agents on a Linux host over SSH: the trust model, adding a host without a terminal (fingerprint, password once, key file, SSH config), the program Kangentic installs on the host, how npm run build:host makes it and how an app update replaces it once the host's agents are between turns, how a drop, a quit and a restart behave, how a remote project differs from a local one, how a dev server's port reaches this computer, which agents run there, and the known limits.

## Failure recovery

* [GPU process failures](gpu-failures.md) - Why an unusable GPU process kills the browser process (Chromium's fallback ladder, Linux zygote launch failures), why --disable-gpu alone does not help, how the --in-process-gpu recovery, gpu-health.json records and the graphicsAccelerationEnabled setting work, and how terminals skip WebGL on a Linux with no usable GPU.
