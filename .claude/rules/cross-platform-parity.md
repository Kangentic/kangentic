---
paths:
  - "tests/**"
  - "src/main/pty/**"
  - "src/main/agent/**"
  - "src/main/git/**"
  - "src/main/utility-process/**"
  - "src/main/retrieval/**"
  - "src/main/**/*path*"
---

# Rule: code and tests must behave identically across Windows, macOS, Linux, and CI

The team develops and dogfoods on Windows, but CI runs its checks (typecheck, build,
lint, unit, UI, and E2E tests) on **headless Linux** (`ubuntu-24.04`; the E2E/electron tier under
xvfb). That label is pinned on purpose. The runner note at the top of `.github/workflows/ci.yml`
says why and how to move off it. Anything that silently depends
on the local OS therefore passes on a developer's machine and fails only in CI, where it is
slowest and most expensive to diagnose. This bit us with four UI tests (the Ctrl+N hotkey and the
three split-divider drag tests) that were green on local Windows and red on every CI run because
they leaned on OS-specific timing, cross-test state, and pixel-exact layout. Production code has
the mirror risk: a hardcoded separator or shell assumption runs fine where it was written and
breaks on the next platform.

## The rule

### Code (any committed source)

- **Never hardcode platform-specific values.** Build paths with `path.join` / `path.sep`, never
  literal `\` or `/`. Derive locations at runtime (`app.getPath`, `configDir`, `__dirname`, env
  vars), never machine-absolute paths. See [[no-personal-info]].
- **Guard OS-specific branches explicitly** on `process.platform` and handle all three of
  `win32` / `darwin` / `linux`. Shell, PTY, and CLI-argument construction must account for
  PowerShell quoting, WSL exe/arg splitting, and POSIX shells (the patterns the `platform-guard`
  agent checks).
- **A Windows exec command head is built with `quoteCmdExecutable`**
  (`src/shared/utils/shell-quote.ts`), never `"${path}"` by hand. cmd expands a `%NAME%` in the head,
  then cannot find the path.
- **File operations are Windows-aware:** `fs.rmSync` / `fs.rm` use `{ force: true }` (and
  `{ recursive: true }` for trees) because Windows locks open files. Do not assume an unlink
  succeeds while a handle is open.
- **Line endings:** author with `\n`; never assert on or emit `\r\n` literally. Let git's
  normalization handle CRLF.
- **A packaged Windows GUI process has no console**, so `GetStdHandle` returns NULL there and a
  dev terminal will never show you the difference. Concretely, `utilityProcess.fork`'s `stdio`
  must not mix `inherit` with a real handle (`pipe` or `ignore`) across the stdout and stderr
  slots: Electron leaves the `inherit` slot's handle null, Electron's own patch to
  `child_process_launcher_helper_win.cc` still pushes it into the child's inherit list, and
  `SetHandleInformation` fails a fatal `PCHECK` that kills the main process (Sentry DESKTOP-S).
  All-`inherit` and all-real are both safe. `UTILITY_PROCESS_STDIO` in
  `src/main/utility-process/stderr-tail.ts` is the single place this is decided.
- **A child's env comes from `src/main/shared/child-env.ts`.** On Windows main's `process.env`
  holds `CHROME_CRASHPAD_PIPE_NAME`, and an Electron program a child starts registers with our
  crash handler through it (Sentry DESKTOP-1S). Build an env with `childProcessEnv(overrides)`,
  or pass a caller's through `withoutOwnProcessVariables(env)`, never `{ ...process.env }` or
  `env: process.env`. Never delete the variable from main's own `process.env`. Kangentic's
  renderer, GPU and utility processes find the handler through it. A deliberate exception carries
  `// crashpad-env-ok: <reason>`. What still inherits it by decision is listed in
  `docs/platforms/windows.md`, "Windows: the handler's pipe name".

### Tests (unit, UI, E2E)

A test must pass on CI's headless Linux runner, not merely on local Windows. Concretely:

- **No cross-test state leakage in a shared-page suite.** Each test owns its setup: open the
  panel/dialog it needs from a known state rather than relying on a previous test leaving it
  open. A single flaky interaction must never cascade into later failures. (This was the
  split-divider root cause.)
- **No pixel-exact or zero-tolerance layout assertions.** Scrollbar widths, font metrics, and
  sub-pixel rounding differ between Windows and headless Linux. Assert on programmatic state (a
  store value, a data attribute) when one exists; when asserting geometry, use a real tolerance,
  never `toBeLessThan(exactValue)` against a freshly measured float.
- **No OS-dependent timing assumptions.** Wait for the condition (`expect.poll`,
  `locator.waitFor`, `toBeVisible`/`toBeHidden` with a timeout), never a bare
  `waitForTimeout`. A control mounted "just now" on a fast local machine may attach its listeners
  a tick later under CI load: poll for the effect.
- **Real input is read from live geometry.** Read an element's `boundingBox` immediately before a
  drag/click, confirm the container has non-zero width, and prefer asserting the *effect* via
  state over re-measuring pixels.
- **No machine-specific paths or personal info** in fixtures (use `C:\\Users\\dev`, `/mock/...`).
  See [[writing-style]] for the dash ban that also applies to authored test text.
- **Test filesystem writes stay under `os.tmpdir()`.** Derive every write target from
  `fs.mkdtempSync(path.join(os.tmpdir(), ...))` or a mocked home directory. Never pass a
  hardcoded absolute root (`/projects/...`, `C:\\...`) to a write call (`mkdirSync`,
  `writeFileSync`, `rmSync`, `mkdtempSync`, and the like): it is writable on a developer's
  Windows drive but `EACCES` on CI's Linux runner, where `/` is the unwritable filesystem root.
  This is green locally and red on every CI push. A `cwd:` / `path:` string passed to a command
  builder or pure path function is fine; the ban is on actual on-disk write arguments.

## Enforcement (self-maintaining)

- **CI is the mechanical backstop for tests (primary):** the `unit`, `ui`, and `e2e-shards` jobs run
  the unit, UI, and E2E (electron, under xvfb at workers=8) tiers on `ubuntu-24.04` on every pull
  request (`.github/workflows/ci.yml`), so a Windows-only-green test now fails CI at every tier - including
  E2E, which previously ran only on local Windows. This is the load-bearing guarantee; keep the UI
  and E2E gates in the required checks.
- **Test for the runner pin:** `tests/unit/ci-workflow-hygiene.test.ts` fails when any Linux
  `runs-on:` or matrix `os` entry in `.github/workflows/*.yml` is not `ubuntu-24.04` or
  `ubuntu-24.04-arm`, so one job cannot drift to another Ubuntu release alone. The same file fails
  on a literal `paths:` filter entry that names a file that no longer exists.
- **Author-time guard for test fs writes (runs locally on Windows AND Linux):**
  `tests/unit/test-fs-writes-sandboxed.test.ts` statically scans `tests/**` for a write call
  (`mkdirSync`, `writeFileSync`, `rmSync`, `mkdtempSync`, and the rest) whose first argument is a
  hardcoded absolute string literal, and fails before the test ever runs. It rides the unit tier,
  so it runs on CI as a PR check (caught and fixed by the Testing column's `/pull-request`
  monitor-and-fix loop) and also locally in `/merge-back` Step 0 for a direct push and in a manual
  `/test` run. Because it is a static scan it flags the absolute-write subclass on any OS, without a
  Linux runner, closing the "green locally, red on CI" gap that let `main` go red by design.
- **Test for utility-process stdio:** `tests/unit/stderr-tail.test.ts` pins `UTILITY_PROCESS_STDIO`
  and fails when it mixes `inherit` with a real handle. A companion scan in the same file walks
  `src/main/**/*.ts` and fails on any `utilityProcess.fork` call that does not pass
  `stdio: UTILITY_PROCESS_STDIO`, so a new call site cannot inline its own literal and drift. This
  one has to be a static assertion rather than a running app, because no tier can reach the bug:
  every tier (including E2E's `_electron.launch()`) starts the app from a terminal, and the one
  workflow that runs a packaged build (`package-smoke.yml`) redirects its output to a file, so each
  hands the app the valid stdout handle that hides it. Both tests ride the unit tier, so CI still
  runs them as a PR check.
- **Test for child envs:** `tests/unit/child-env-parity.test.ts` scans `src/main` and fails on a
  `...process.env` spread or an `env: process.env` outside `child-env.ts` without the marker, and
  on a `delete process.env` of the Crashpad variable. A spawn that passes no env at all is out of
  its reach. The chokepoints each pin their own strip in their unit tests.
- **Test for exec heads:** `tests/unit/shell-quote.test.ts` scans `src/main` and fails on an
  `execAsync` command head quoted by hand instead of through `quoteCmdExecutable`. Runs in CI via
  `npm run test:unit`.
- **Windows shell quoting:** `.github/workflows/shell-quoting-windows.yml` runs the live cmd.exe
  and PowerShell round trips in `command-builder.test.ts` and `auto-name-clean.test.ts` on
  `windows-latest` when the escapes or their tests change, and the hook and status-line round
  trips (`event-bridge.test.ts` and each hook manager's test), which run each CLI's bridge
  commands through Git Bash, both PowerShells and cmd as that CLI does. The Linux unit tier skips
  those blocks, and string pins alone stayed green for a `%%` escape cmd never honored.
  Path-filtered and not a required check, like `task-reap-real-processes.yml`.
- **nushell and fish quoting:** `.github/workflows/shell-quoting-posix.yml` installs both on
  `ubuntu-24.04` and runs the live round trip in `command-builder.test.ts` that types the Claude
  builder's output into each. Neither quotes like POSIX sh, so `quoteArg` has a branch for each,
  and the unit tier, which has neither shell, checks only their string pins. Path-filtered and not
  a required check.
- **Review for code:** the `platform-guard` agent audits `src/main/pty`, `src/main/agent`,
  `src/main/git`, and any `path` / `fs.rm` / `child_process` usage for the code rules above
  (hardcoded `C:\\Users\\`, missing platform guards, missing `{ force: true }`, em-dashes and
  en-dashes).
  `/code-review` flags the test-fragility patterns on changes under `tests/`.
- **Specialist:** the `test-builder` agent encodes the Windows/CI quirks (workers=1 lock,
  single-instance bypass, scrollback races) and is the right tool for de-flaking an
  environment-sensitive test.

The one fs-write subclass excepted, mechanical coverage of the test-authoring conventions is
intentionally CI itself (run the tests on Linux) rather than a static scan, because "depends on
cross-test state" and "pixel-exact assertion" are not reliably detectable by a lint rule. The
read-trigger gap (a brand-new test file does not pre-load this rule) is closed for absolute
writes by the fs-write guard above, which scans the file whether or not the rule loaded, and for
the un-mechanizable conventions by that same CI backstop: a fragile new test is caught the first
time it runs on Linux.

## Scope

Committed source under the platform-sensitive `src/main/` subsystems (pty, agent, git,
utility-process, retrieval, path handling) and all of `tests/`. Marketing capture fixtures
(`tests/captures/`) that intentionally pin OS-specific rendering for screenshots are exempt from
the geometry-tolerance conventions.
