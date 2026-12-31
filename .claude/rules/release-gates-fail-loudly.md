---
paths:
  - ".github/workflows/**"
  - "scripts/build.js"
  - "scripts/sentry-upload-gate.js"
  - "build/verify-no-source-maps.js"
  - "build/verify-build-origin.js"
  - "scripts/verify-official-build.js"
  - "vite.config.mts"
---
# Rule: a release gate fails, it never skips quietly

A gate that stops doing its job without saying so is worse than no gate, because it still reads as
coverage. This has now cost four releases across three failure modes. v0.35.0 split three ways
because build success proved nothing about what was attached to the release. v0.37.0 and v0.38.0
shipped with zero sourcemaps and zero native debug files: the `KANGENTIC_SENTRY_TOKEN` secret had never been created,
so both upload gates read falsy and no-opped, and separately the Sentry bundler plugins skip their
upload whenever `NODE_ENV` is not `production`, logging that only at debug level and deleting the
sourcemaps anyway. Every job reported success throughout. The cost lands later, on whoever tries to
read `Si`, `b`, `cc` in a minified stack. The rpm upgrade gate then passed a re-run of v0.39.1 after
v0.40.0 had shipped: its baseline was the newest tag that was not its own, dnf downgraded 0.40.0 to
0.39.1 without complaint, and `rpm -q` confirmed the version it was asked about.

## The rule

Any step in the release path that exists to guarantee something must fail when it cannot.

- **A missing precondition fails the release, it does not skip it.** If a required secret or
  environment value is absent, exit non-zero with an `::error::` naming what to set and where. Do
  not warn and continue. Put the check in a preflight job the build depends on, so it costs seconds
  rather than a 90-minute matrix.
- **State the branch taken, on every run.** A step that can no-op prints which way it went, at
  normal log level. Silence is indistinguishable from success.
- **Assert the positive condition, not the absence of a known-bad one.** `NODE_ENV !== 'production'`
  catches "nobody set it", which is the failure that actually ships; `NODE_ENV === 'development'` is
  unreachable wherever the value is pinned upstream, and passes while doing nothing.
- **An attempted-and-failed operation is fatal when it was intended.** In a build authorized to
  upload (CI, or a local `KANGENTIC_SENTRY_UPLOAD=1`), a present token means an upload was meant
  to happen: throw rather than log. A local build that merely holds a token (a developer's
  persisted one) is not intent; it announces the skip and why, which is the "state the branch
  taken" bullet above, not a warning past a failure. Reserve non-fatal warnings for genuinely
  optional work.
- **A job named in `needs:` is also named in `if:` whenever that `if:` contains a status-check
  function.** GitHub implies `success()` on a job whose `if:` names none, and that implied gate is
  what skips the job when a dependency failed. Naming `always()`, `cancelled()`, or `failure()`
  replaces it, so a `needs:` entry missing from the condition lets the job run when its dependency
  FAILED. This is the specific shape that let three matrix legs race past a broken barrier. It is
  not only `always()`: `!cancelled()` reads like a cancellation guard and does the same thing, and
  both publish jobs, the demo deploy, the poster job (`attach-posters`) and the Homebrew tap job
  (`bump-homebrew`) use it.
- **A job downstream of a conditional job carries a status function of its own.** The implied
  `success()` reads every job upstream, not only the direct `needs:`, and a skipped ancestor skips
  the job. `create-tag` runs only on a manual dispatch, so on every tag push it is skipped, and a
  job below it with no status function is skipped too while the run reads green. The poster gate ran
  on no release through v0.60.0 for exactly this reason.
- **A gate runs before what it gates.** The poster gate ran after the web demo was already deployed,
  so every release from v0.73.0 to v0.76.0 shipped a demo whose gate was red, and nothing stopped.
  `deploy-demo.yml` now deploys only after its shoot, smoke and gate pass, and a gate it skips on
  purpose (a rollback) is skipped on `plan`'s own output, never read from the raw input.
- **A package manager channel fails visibly and blocks nothing.** `bump-homebrew` runs after
  `publish-release`, and nothing names it in `needs:`, so a failure cannot hold the release back. It
  carries no `continue-on-error`, which would hide the failure on every release after. A missing
  secret fails inside the job, not in a preflight. This is the one deliberate exception to the first
  bullet, because a channel must not be able to stop a release.

## Enforcement (self-maintaining)

- **Test (mechanical, CI):** `tests/unit/release-workflow-gates.test.ts` parses
  `.github/workflows/release.yml` and fails when any job whose `if:` carries a status-check
  function (`always()`, `cancelled()`, `failure()`) has a `needs:` entry its `if:` does not
  reference, when the set of such jobs stops matching the list the test names (an empty filter would
  otherwise reduce that check to zero test cases and pass), when a job downstream of `create-tag`
  has no status function of its own, when the draft release stops depending
  on `preflight-symbols`, when that preflight stops being able to fail (`exit 1`) or acquires an
  `environment:` approval gate, or when `release` loses the clause it inherits the gate through.
  It also pins the web demo's deploy by evaluating `deploy-demo.yml`'s own `if:` expressions:
  `assemble` cannot run after a failed or skipped shoot, smoke or gate, it does run for a rollback
  whose gate `plan` skipped, and `deploy` runs only for an assembled site that is to be published,
  after `recheck` has found the live demo unchanged since the plan (a re-run of failed jobs keeps the old plan).
  The gate downloads the artifact the shoot uploaded, checks out the ref it was shot from, and runs
  every shard on all three OSes with `fail-fast: false`. `attach-posters` runs only after a successful
  deploy, uploads with `--clobber`, says whether it attached or replaced, and can fail. The file still
  carries the decision keeping the zip out of `scripts/release-assets.js` (one more expected asset
  would fail the verify that runs before the job). The shoot installs no font, since the demo ships
  its own faces, and no renderer stylesheet may override the font stack the demo's override decides.
  Every README must load its hero from the paths `scripts/assemble-demo-site.mjs` writes.
  `tests/unit/demo-refresh.test.ts` pins every refusal of the `plan` step.
  It also pins the two shapes v0.39.0 and v0.40.0 broke:
  `create-draft-release` must be able to FAIL on a release that is already published and
  incomplete (rather than reusing it, which lets electron-builder skip every upload while the
  builds still exit 0), and the rpm and deb upgrade gates must resolve their baseline as the newest
  published release whose version is numerically LOWER than the build's. Never from
  `/releases/latest`, which returns the release under construction the moment anything publishes
  it, and never as merely the newest tag that is not the build's own, which on a re-run of an older
  tag hands the gate a downgrade: apt refuses it (red, correct) and dnf performs it (green, wrong).
  The test pins the whole jq program as text and also runs it through a real jq against release
  lists shaped like both incidents, since a text pin cannot tell a rule from its predecessor. That
  execution is itself gated on jq being on PATH, so the test asserts jq IS present whenever `CI` is
  set: a runner image that stopped shipping it would otherwise skip every executed case and still
  report green. The step's own version is asserted rather than regex-gated like the API tags,
  because dropping it would leave nothing to compare against. Runs via `npm run test:unit`.
- **Test (mechanical, CI):** the same file pins the tap job: `needs:` is `publish-release` alone, no
  job names it in `needs:`, it has no `continue-on-error` or `environment:`, its first step can fail
  naming its secret, and that secret never reaches a preflight. `tests/unit/release-channels.test.ts`
  pins the decisions in `scripts/release-channels.js`: a re-run of an older tag leaves the cask
  alone, a null digest fails, and the cask expands to an asset the release manifest requires.
- **Test (mechanical, CI):** the same file pins the five-leg matrix. Every Linux gate runs on every
  Linux leg (`startsWith(matrix.platform, 'linux')`, never `== 'linux'`, which silently skipped the
  arm64 leg's distro installs) and names no x64 package. The upgrade gates' first-arch skip counts
  the arch over every published release OLDER than the build, so it can be true once and never
  again; it is pinned as text and executed through jq against a first release, its re-run, and a
  later baseline missing its arm64 package, which must fail. `preflight-signing` must be able to
  fail, carry no `environment:`, check every Apple and Azure secret the legs use, and be named in
  `create-draft-release`'s `needs:` and `if:`: `build/afterSign.js` only logs a notarization skip,
  and `build/windowsSign.js` only logs that it signed nothing.
  `publish-release` must rebuild `latest-mac.yml` from the binaries on the release (never from
  workflow artifacts, which do not reliably carry across run attempts) before the
  minimumSystemVersion patch and the verify, and `scripts/verify-release-assets.js` fails a
  `latest-mac.yml` that does not list every mac zip (`tests/unit/release-asset-manifest.test.ts`,
  `tests/unit/merge-mac-update-feeds.test.ts`), since the legs' uploads replace each other and a
  one-arch feed passes a name check.
- **Test (mechanical, CI):** `tests/unit/upload-native-debug-files.test.ts` pins the build-side
  (esbuild/main+preload) half: the skip line is printed, a present-token upload failure throws, the
  `NODE_ENV` guard rejects unset and non-production values, and `resolveSentryReleaseName` throws
  on a missing or empty `version`. It also pins `isSentryUploadAuthorized`: a token uploads only
  in CI or with `KANGENTIC_SENTRY_UPLOAD=1`, and a local build that holds a token says it skipped
  and why, rather than uploading an unreleased tree. `tests/unit/release-workflow-gates.test.ts`
  pins that the release build step sets `KANGENTIC_SENTRY_UPLOAD: '1'` beside the token, so the
  upload never rests on the runner's own `CI`.
- **Test (mechanical, CI):** `tests/unit/vite-config-sentry-guards.test.ts` pins the mirrored
  renderer half in `vite.config.mts`: `resolveSentryVitePlugins` throws unless `NODE_ENV` is
  `production`, and `resolveSentryReleaseName` throws on a missing or empty `version` - both
  reached by calling the config module's default export directly (`defineConfig` returns it
  unchanged), since neither function is otherwise exported. It also pins the same upload
  authorization as the build side: a local build with a token reaches neither guard, and one with
  `KANGENTIC_SENTRY_UPLOAD=1` reaches both. A table of `CI` and `KANGENTIC_SENTRY_UPLOAD` values
  runs through both halves' checks and fails on any row where they disagree, since a value one
  half accepted and the other refused would upload half a release's symbols with both builds green.
- **Test (mechanical, CI):** `tests/unit/sentry-upload-gate.test.ts` pins that an upload took in
  every bundle (`scripts/sentry-upload-gate.js`), because the plugins only warn when one matches
  nothing and `errorHandler` never sees that. It counts the positive case rather than reading their
  log lines, so a reworded warning cannot blind it and a partial upload cannot pass it. The test
  runs the real plugins with the repo's own option objects through real esbuild and a real Vite
  build, and proves no-map builds fail, that the gate reads the ledger after the upload, and that a
  rejected upload still reports its own error. That last one is why the Vite half asserts in a
  sequential `writeBundle`: `closeBundle` runs after a failed write with no error passed in, and a
  throw there replaces the real one. Never sandbox these plugins with an unreachable `url`. A known
  org routes by a region cached from the machine's `sentry` login, so the test replaces the `sentry`
  package in the require cache and asserts no connection was attempted. That stub is the copy
  nested under `@sentry/bundler-plugins`. A rehearsal of a whole release build has to replace our
  top-level `sentry` as well, which `uploadNativeDebugFiles` loads. The gate's plugin name must keep its `sentry-`
  prefix, which is how `demo/vite.config.mts` drops it.
- **Test (mechanical, CI):** `tests/unit/verify-no-source-maps.test.ts` pins the packaged half in
  `build/verify-no-source-maps.js` (run from `build/afterPack.js`) against real asars: a `.map`
  packed or unpacked fails, and so does a missing asar or one that does not list the main bundle,
  since a listing that read nothing would otherwise pass. It also pins `!**/*.map` after every
  positive pattern in `electron-builder.yml`'s `files`, and `afterPack: build/afterPack.js`, the
  line that runs the gate. It runs in `afterPack` rather than as a workflow step so it stops a leg
  before that leg uploads to the draft.
- **Test (mechanical, CI):** `tests/unit/verify-official-build.test.ts` pins that a release ships
  an app marked official, which is what turns usage events and error reports on by default (GitHub
  #1401). `scripts/verify-official-build.js` runs on every leg and reads the mark out of the
  packaged `app.asar`, never from the variable. The test bundles the real
  `src/main/analytics/build-origin.ts` with the constant true, false and absent, packs each into a
  real asar, and only the first passes. Absent leaves both marks in the bundle, so the check fails
  on that too. `release-workflow-gates.test.ts` pins the variable on the build step, the check
  after it with no `if:`, and that no other workflow sets it. `build/afterPack.js` reads the mark
  on every package, so `package-smoke.yml` finds an unreadable one before a tag does.
- **Test (mechanical, CI):** `tests/unit/verify-unpacked-worker.test.ts` pins the packaged
  embed-worker gate in `build/verify-unpacked-worker.js` (run from `build/afterPack.js`): it
  throws with the child's stderr when the worker's externals do not load from the
  `app.asar.unpacked` tree, it logs the verified branch on success, and its probe fences module
  resolution to that tree, proven with a real child `node` against a dependency that exists only
  above the root (the shape that would otherwise pass locally, where the repo's own `node_modules`
  sits above `out/`, and fail on every install). 0.38.0 and 0.39.0 shipped a worker that exited 1
  on every fork with no gate in the way. The same file pins the embed runtime probe, which loads
  onnxruntime's binding under the packaged Electron and, on Windows, fails when an MSVC runtime
  DLL loaded from anywhere but beside it.
- **Test (mechanical, CI):** `tests/unit/msvc-runtime.test.ts` pins `build/msvc-runtime.js`, the
  Windows step that copies the MSVC runtime beside onnxruntime's binding (DESKTOP-38): it fails a
  build with no redist, one older than the binaries' linker version, or one that lacks an imported
  DLL, and its gate fails a binding directory missing any DLL the binaries import.
- **Review:** `/code-review` covers the parts that are judgement rather than shape, mainly whether a
  newly added step that can no-op says so.

The general form ("does this step warn where it should fail") is not mechanizable, so the tests
above deliberately pin the concrete shapes that have already broken a release rather than
attempting the general case.

## Scope

The release path: `.github/workflows/release.yml`, `scripts/build.js`, `vite.config.mts`, and the
scripts they call. It does not govern ordinary application error handling, where continuing past a
recoverable failure is usually right. `.claude/skills/release/SKILL.md` carries the pre-tag half,
since on a tag push the tag exists before any workflow runs.
