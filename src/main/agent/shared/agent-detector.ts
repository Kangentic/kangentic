import fs from 'node:fs';
import path from 'node:path';
import which from 'which';
import { execVersion, type VersionLaunch } from './exec-version';
import { isNpmShimCandidate, isWindowsCliProgramWhole, missingNpmShimTarget, npmShimTargetPath } from './npm-shim-target';
import {
  isAgentProbeStoreEnabled,
  readProbeFileIdentity,
  recordProbe,
  rememberedProbe,
  sameProbeFiles,
  type ProbeFileIdentity,
  type ProbeKey,
} from './agent-probe-store';
import { cliInvocationForTarget, parseWslCliPath, type CliTarget } from './cli-target';
import { describeWslFailure, resolveWslDistroFacts, type WslDistroFacts } from './wsl-distro';
import { execFileAsync, type ExecOutput, type OffMainExecOptions } from '../../utility-process/off-main-exec';
import { PtyHostExitedError, PtyHostTimeoutError } from '../../pty/host/pty-host-request-errors';
import { childProcessEnv } from '../../shared/child-env';
import { compareCliIdentity, recordDetectedCliIdentity, type CliFileIdentity } from './cli-identity';
import type { AgentInfo, DetectOptions } from '../agent-adapter';
import type { StoredCliTarget } from '../../../shared/types';

/**
 * One walk of the detection pipeline. `allowRemembered` lets a probe be
 * answered from an earlier launch, and `usedMemory` says whether any was: a
 * walk that used none is a live detection like any other.
 */
interface DetectionWalk {
  allowRemembered: boolean;
  usedMemory: boolean;
  /**
   * Set when this walk replaces a cached answer whose file changed on disk. A
   * NOT FOUND it reaches is not kept: an updater caught mid-swap leaves nothing
   * on PATH for a moment, and kept, that would fail every start until Re-detect.
   */
  afterReplacement: boolean;
}

let firstLiveDetectionListener: (() => void) | null = null;

/**
 * Who to tell when a CLI this launch had only remembered is detected for real,
 * which means something is starting it. Main points this at the agent
 * inventory, so the agent's entry is then read from its CLI. One listener for
 * every detector; null clears it.
 */
export function setFirstLiveDetectionListener(listener: (() => void) | null): void {
  firstLiveDetectionListener = listener;
}

/**
 * How long a start waits for a CLI an update is replacing. Claude Code's own update took
 * 4.1 to 4.3 s from the program moved aside to the new one in place, on a fast disk with
 * the download included, so this leaves a slow one about three times that.
 */
const PROGRAM_WAIT_MS = 15_000;

/** How often that wait looks: one or two file reads each time. */
const PROGRAM_POLL_MS = 100;

/** Long enough for a probe that boots the WSL VM after a reboot. */
const WSL_PROBE_TIMEOUT_MS = 30_000;

/**
 * How many VERSION PROBES a candidate name may spend. The realistic worst case
 * is a working-directory hit plus a PATHEXT pair plus one duplicate PATH entry;
 * the cap keeps a generic alias such as Cursor's `agent` from turning into an
 * open-ended series of 5s spawns.
 *
 * It counts probes, not matches, and that distinction is load-bearing. A dead
 * npm shim is skipped without a spawn, so it costs nothing the cap exists to
 * bound. Charging it a slot anyway would let a run of dead shims push the real
 * install out of the window and report NOT FOUND, which is the exact bug the
 * skip was added to fix.
 */
const MAX_PATH_MATCHES_PER_CANDIDATE = 4;

/** Longest slice of a probe's output or error carried into a log line. */
const PROBE_DETAIL_MAX_LENGTH = 200;

/**
 * A failed probe is `transient` when it says nothing about whether the CLI is
 * installed: it exited 0 having printed nothing, or the pty host never answered
 * the exec. A NOT FOUND built on one is answered but never cached, so the next
 * detection probes again (docs/platforms/shells-and-paths.md has the boot race
 * that showed both).
 */
type VersionProbe =
  | { ok: true; version: string; remembered?: true }
  | { ok: false; reason: 'missing' | 'probe-failed' | 'empty-output' | 'unrecognized-output'; detail: string; transient: boolean };

/** Appended to a NOT FOUND line that rests on a transient probe failure. */
const NOT_CACHED_NOTE = 'A probe failed for a reason that says nothing about the install, so this result is not kept and the next detection probes again.';

/** Appended to a NOT FOUND line from a detection that replaced a CLI which changed on disk. */
const REPLACED_NOT_CACHED_NOTE = 'The CLI found earlier changed on disk, and an update may still be replacing it, so this result is not kept and the next detection probes again.';

/**
 * Why a NOT FOUND is not kept, or null when it is. A transient probe failure
 * is named first, since it alone would keep the result out.
 */
function notCachedNoteOf(transient: boolean, walk: DetectionWalk): string | null {
  if (transient) return NOT_CACHED_NOTE;
  if (walk.afterReplacement) return REPLACED_NOT_CACHED_NOTE;
  return null;
}

/** Whether the probe never reached the CLI: the pty host timed out or was gone. */
function isHostUnanswered(error: unknown): boolean {
  return error instanceof PtyHostTimeoutError || error instanceof PtyHostExitedError;
}

/** The failure for a `--version` exec that rejected. */
function probeFailed(error: unknown): Extract<VersionProbe, { ok: false }> {
  return { ok: false, reason: 'probe-failed', detail: describeProbeError(error), transient: isHostUnanswered(error) };
}

/**
 * Configuration for a per-agent detector. Each CLI has a different
 * binary name, version-string format, and (for some) well-known
 * fallback install locations - but the detection pipeline itself is
 * identical across all agents.
 */
export interface AgentDetectorConfig {
  /**
   * Binary name passed to `which()`. Must match what the agent
   * publishes on PATH (e.g. "claude", "codex", "gemini", "aider").
   */
  binaryName: string;

  /**
   * Additional PATH names to try, in order, when `binaryName` is absent
   * or fails its version probe. Default: none.
   *
   * This exists for CLIs that publish more than one shim and whose
   * shortest name is not theirs alone. Cursor installs BOTH `cursor-agent`
   * and `agent`; xAI's Grok CLI also installs `agent`, and on Windows its
   * `agent.exe` beats Cursor's `agent.cmd` in PATHEXT order. Probing the
   * unambiguous name first is what stops one vendor's generic shim from
   * deciding whether another vendor's CLI is installed.
   *
   * `parseVersion` still guards every candidate, so an alias can only ever
   * resolve a binary that produces THIS agent's version format.
   */
  binaryAliases?: string[];

  /**
   * Additional absolute paths to check when the user has not
   * configured an override and PATH-based `which()` lookup fails.
   * Needed for the macOS GUI launch case where Electron launched
   * from Finder/Dock doesn't inherit the user's shell PATH.
   * Default: empty (no fallbacks checked).
   */
  fallbackPaths?: string[];

  /**
   * Given raw `<binary> --version` stdout (whitespace-trimmed),
   * return the extracted version string with any product-name
   * prefix/suffix stripped, or null if unparseable.
   *
   * Examples per agent:
   * - Claude: strip `(Claude Code)` suffix
   * - Codex:  strip `codex-cli ` prefix
   * - Aider:  strip `aider ` prefix
   * - Gemini: identity (raw output already is the version)
   */
  parseVersion(raw: string): string | null;

  /**
   * The words that make the CLI print its version, for a CLI with no
   * `--version` (Oz prints it from `dump-debug-info`). Fixed words, never user
   * input: on Windows they join a shell command line. Default `--version`.
   */
  versionArgs?: readonly string[];

  /**
   * A program to start directly, with no shell, for the version probe of a
   * path found on this machine, or null to probe the path as usual. For a CLI
   * whose launcher hides its output from a pipe: Warp's `oz.cmd` sets
   * `WARP_CLI_MODE=1` and runs `warp.exe`, a GUI-subsystem program, and run
   * through cmd it prints nothing, so Oz was never found on Windows. Not asked
   * for a WSL path, which is probed inside its distro.
   */
  versionLaunch?(candidatePath: string): VersionLaunch | null;

  /**
   * True when the adapter runs a CLI installed inside a WSL distro (its
   * `supportsWslCli`). A configured `\\wsl.localhost\...` path is then probed
   * inside the distro; without it the path is reported unsupported.
   */
  supportsWslCli?: boolean;
}

/** Seams for the WSL probe, so its logic runs on every OS under test. */
export interface AgentDetectorDependencies {
  platform?: NodeJS.Platform;
  resolveFacts?: (distro: string) => Promise<WslDistroFacts>;
  runWsl?: (file: string, args: readonly string[], options: OffMainExecOptions) => Promise<ExecOutput>;
  programWaitMs?: number;
  programPollMs?: number;
}

/**
 * Shared CLI detector used by every agent adapter. Handles:
 * - Promise caching + in-flight dedup, per override path
 * - User-configured override path with failure reporting
 * - PATH-based discovery via `which()`, every match in order, not only the
 *   first: `which` checks that a shim file exists, never that it works, and
 *   on Windows it searches the working directory before PATH, so a stale
 *   npm shim in a project root would otherwise hide a real install
 * - Skipping an npm shim whose target script is gone without spawning it
 * - Well-known fallback paths (macOS GUI launch case)
 * - Graceful null return on all errors
 *
 * Per-agent detectors (ClaudeDetector, CodexDetector, GeminiDetector,
 * and Aider's inlined detection) all extend or compose this class
 * with a 5-line config, eliminating ~60 lines of duplicated
 * boilerplate across four files.
 *
 * Override semantics: when the user supplies an override path and it
 * fails (binary missing, --version returns nothing), we report
 * `{found: false, path: overridePath, version: null}` WITHOUT falling
 * through to PATH lookup. This preserves the user's explicit choice -
 * masking it by silently using PATH would hide the misconfiguration.
 *
 * Cross-platform: uses `which()` (handles Windows .exe/.cmd/.bat
 * extensions), `fs.existsSync()` (identical on all three platforms),
 * and `path.join()` implicitly via the shared `execVersion()` helper.
 */
export class AgentDetector {
  /** Completed detections, keyed by the override they were asked about ('' for none). */
  private readonly cached = new Map<string, AgentInfo>();
  /** Detections still running, keyed the same way. */
  private readonly inflight = new Map<string, Promise<AgentInfo>>();
  /** The detection that filled the cache most recently, for callers holding no path. */
  private latest: AgentInfo | null = null;
  /** Bumped by `invalidateCache`, so a detection that was running then caches nothing. */
  private generation = 0;
  /**
   * Results `detect()` answers with but never caches: a WSL distro whose facts
   * could not be read, and a NOT FOUND that rests on a transient probe failure
   * (`VersionProbe`).
   */
  private readonly uncacheable = new WeakSet<AgentInfo>();
  /**
   * Detections answered at least partly from an earlier launch, keyed like
   * `cached`. Kept apart from it on purpose: `cached` and `latest` are what a
   * spawn and `getCachedVersion` read, and a remembered version can be stale
   * (see `detect`).
   */
  private readonly remembered = new Map<string, AgentInfo>();
  /**
   * Keys whose CLI was replaced on disk and has not been found since. Every NOT FOUND
   * they reach stays uncached, so an install repaired later is seen by the next start.
   */
  private readonly lostToReplacement = new Set<string>();
  /** Starts waiting for an update to finish, keyed like `cached`, each with the answer from before it. */
  private readonly updateWaits = new Map<string, { found: AgentInfo; wait: Promise<AgentInfo> }>();
  /** Remembered detections still running. A live detection never joins one. */
  private readonly rememberedInflight = new Map<string, Promise<AgentInfo>>();
  /** Told the path of a cached CLI that changed on disk, before it is detected again. */
  private cliReplacedListener: ((cliPath: string) => void) | null = null;
  /**
   * The file each found result's path resolved to when this detector found it.
   * Kept per result, not read from the shared record in `cli-identity.ts`: a
   * second key or detector that found the same path and detected again first
   * would have rewritten that record, and this one's stale answer would read
   * `same`.
   */
  private readonly foundIdentities = new WeakMap<AgentInfo, CliFileIdentity>();
  private readonly platform: NodeJS.Platform;
  private readonly resolveFacts: (distro: string) => Promise<WslDistroFacts>;
  private readonly runWsl: (file: string, args: readonly string[], options: OffMainExecOptions) => Promise<ExecOutput>;
  private readonly programWaitMs: number;
  private readonly programPollMs: number;

  constructor(private readonly config: AgentDetectorConfig, dependencies: AgentDetectorDependencies = {}) {
    this.platform = dependencies.platform ?? process.platform;
    this.resolveFacts = dependencies.resolveFacts ?? ((distro) => resolveWslDistroFacts(distro));
    this.runWsl = dependencies.runWsl ?? execFileAsync;
    this.programWaitMs = dependencies.programWaitMs ?? PROGRAM_WAIT_MS;
    this.programPollMs = dependencies.programPollMs ?? PROGRAM_POLL_MS;
  }

  /**
   * Resolve the CLI's path and version. Results are cached per override
   * path, so two projects whose CLI paths differ each get their own CLI;
   * call `invalidateCache()` to force a re-check. Concurrent calls for the
   * same override during an in-flight detection share the same promise so
   * the CLI is only inspected once.
   *
   * A detection still running when the cache is invalidated answers its own
   * callers but never fills the cache: it was asked about the old override.
   * Before this, a CLI path saved while startup detection ran was overwritten
   * by the old path, and every spawn after it started the old CLI.
   *
   * Two tiers. With no options every probe behind the answer is a live one, and
   * the result is what a spawn uses. With `allowRemembered` a probe whose file
   * is unchanged since an earlier launch is answered from the probe store with no process started,
   * and that result is kept apart, marked `remembered`: it is shown, never
   * spawned from. A live result, cached or still running, always answers
   * first, so a remembered one is used only until something probes for real.
   *
   * A cached CLI is answered only while its path still resolves to the file
   * this detector found it as (`foundIdentities`). Claude Code's native installer
   * replaces itself in the background, and a start hours later typed a path that
   * was gone, and so did its retry (Sentry DESKTOP-3Q). Once the file changed, that
   * one key is dropped and detected again live, and a NOT FOUND it reaches is not
   * kept. Other keys, running detections and the remembered map are left alone.
   *
   * On Windows a start waits, bounded, for a cached CLI whose program an update is
   * replacing (`detectThroughUpdate`). The shim is unchanged for the first part of one,
   * so the cache answered it and the shell refused the program (Sentry DESKTOP-76, 3Q
   * and 2J). Every start for that key shares the one wait: once the cached answer is
   * dropped, a second start would read nothing on PATH and keep that NOT FOUND. A list
   * (`allowRemembered`) is never held by it, and shows the answer from before the update.
   */
  async detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo> {
    const key = overridePath || '';
    const updating = this.updateWaits.get(key);
    if (updating) return options?.allowRemembered ? updating.found : updating.wait;
    const found = this.cached.get(key);
    if (!found || options?.allowRemembered || !this.isBeingReplaced(found)) return this.detectNow(overridePath, options);

    const wait = this.detectThroughUpdate(overridePath, found);
    this.updateWaits.set(key, { found, wait });
    try {
      return await wait;
    } finally {
      if (this.updateWaits.get(key)?.wait === wait) this.updateWaits.delete(key);
    }
  }

  /**
   * Detect a CLI whose program is missing or a placeholder now. A path that is gone may
   * have moved, so it is looked for elsewhere first. Otherwise, and when nothing else is
   * found, wait for the program to be whole. One that never is, as after an update that
   * was cut short, is detected again as replaced, so the start is refused as NOT FOUND or
   * runs another install on PATH, and neither is typed at a shell that cannot run it.
   *
   * A refresh (`invalidateCache`) during the wait does not end it: the update finishes
   * either way, and the start would be refused seconds before it could run. The NOT FOUND
   * such a refresh read from the half-done install is looked at again here.
   */
  private async detectThroughUpdate(overridePath: string | null | undefined, found: AgentInfo): Promise<AgentInfo> {
    if (found.path && !fs.existsSync(found.path)) {
      const moved = await this.detectNow(overridePath);
      if (moved.found) return moved;
    }
    const whole = await this.waitForWholeProgram(found);
    const key = overridePath || '';
    const current = this.cached.get(key);
    if (current && !current.found) this.cached.delete(key);
    const neverCameBack = current === found && !whole;
    return this.detectNow(overridePath, { replaced: !current?.found || neverCameBack });
  }

  /** `detect` without the wait. `replaced` says the caller saw the cached CLI's program go. */
  private async detectNow(overridePath: string | null | undefined, options: DetectOptions & { replaced?: boolean } = {}): Promise<AgentInfo> {
    const replaced = options.replaced === true;
    const key = overridePath || '';
    const cachedResult = this.cached.get(key);
    const afterReplacement = cachedResult === undefined
      ? replaced || this.lostToReplacement.has(key)
      : this.dropIfReplacedOnDisk(key, cachedResult, replaced);
    if (cachedResult && !afterReplacement) return cachedResult;
    const running = this.inflight.get(key);
    if (running) return running;
    // A replaced file has no remembered answer worth reading: it is probed live.
    if (!afterReplacement && options.allowRemembered && isAgentProbeStoreEnabled()) return this.detectRemembered(key, overridePath);

    const generation = this.generation;
    const walk: DetectionWalk = { allowRemembered: false, usedMemory: false, afterReplacement };
    const detection = this.performDetection(overridePath, walk);
    this.inflight.set(key, detection);
    try {
      const result = await detection;
      if (generation === this.generation && afterReplacement) {
        if (result.found) this.lostToReplacement.delete(key);
        else this.lostToReplacement.add(key);
      }
      if (generation === this.generation && !this.uncacheable.has(result)) {
        this.cached.set(key, result);
        this.latest = result;
        // The CLI was only remembered until now, so something is starting it:
        // whoever listed it from the remembered answer reads it for real.
        if (this.remembered.delete(key)) firstLiveDetectionListener?.();
      }
      return result;
    } finally {
      if (this.inflight.get(key) === detection) this.inflight.delete(key);
    }
  }

  /**
   * A detection that may answer its probes from an earlier launch. A walk that
   * used no stored answer (a changed file, a new install, nothing on PATH) ran
   * every probe it needed, so it is cached as the live detection it is.
   */
  private detectRemembered(key: string, overridePath?: string | null): Promise<AgentInfo> {
    const rememberedResult = this.remembered.get(key);
    if (rememberedResult) return Promise.resolve(rememberedResult);
    const running = this.rememberedInflight.get(key);
    if (running) return running;

    const generation = this.generation;
    const walk: DetectionWalk = { allowRemembered: true, usedMemory: false, afterReplacement: false };
    const detection = this.performDetection(overridePath, walk).then((result) => {
      const current = generation === this.generation && !this.uncacheable.has(result);
      if (!walk.usedMemory) {
        if (current && !this.cached.has(key)) {
          this.cached.set(key, result);
          this.latest = result;
        }
        return this.cached.get(key) ?? result;
      }
      // A live detection that landed while this walk ran answers first, as in
      // `detect`. It found nothing remembered to drop, so it told nobody to
      // read this caller's entry for real, and a remembered answer kept now
      // would stay listed for an agent that is in use.
      const live = this.cached.get(key);
      if (live) return live;
      const marked: AgentInfo = { ...result, remembered: true };
      if (current) this.remembered.set(key, marked);
      return marked;
    }).finally(() => {
      if (this.rememberedInflight.get(key) === detection) this.rememberedInflight.delete(key);
    });
    this.rememberedInflight.set(key, detection);
    return detection;
  }

  /**
   * Return the cached CLI version string, or null if detection has
   * not run yet or if the CLI was not found. Does not trigger a new
   * detection. With `cliPath`, the version of the detection that found that
   * path; without one, or when no detection found it (a shim swap can hand
   * the builder a sibling path), the most recent detection's.
   */
  getCachedVersion(cliPath?: string | null): string | null {
    if (cliPath) {
      for (const result of this.cached.values()) {
        if (result.path === cliPath) return result.version ?? null;
      }
    }
    return this.latest?.version ?? null;
  }

  /**
   * The path the most recent live detection found, or null. For a caller
   * holding no path, as `getCachedVersion()` with none is. Does not trigger a
   * new detection.
   */
  getCachedPath(): string | null {
    return this.latest?.found ? this.latest.path : null;
  }

  /**
   * The paths of every CLI a live detection found this run: the ones something
   * is starting, or has started. A remembered detection is not among them.
   */
  liveFoundPaths(): string[] {
    const paths = new Set<string>();
    for (const result of this.cached.values()) {
      if (result.found && result.path) paths.add(result.path);
    }
    return [...paths];
  }

  /**
   * Who to tell when a cached CLI changed on disk and is about to be detected
   * again, so an adapter can drop what it keeps per binary (Claude's `--help`
   * capabilities), which a path alone does not tell apart. One listener per
   * detector; null clears it.
   */
  onCliReplaced(listener: ((cliPath: string) => void) | null): void {
    this.cliReplacedListener = listener;
  }

  /**
   * Whether the program a found answer starts is missing or a placeholder now. Windows
   * only: elsewhere an installer swaps a link. A path with no recorded file (WSL, a
   * failed read) says nothing, so it reads false.
   */
  private isBeingReplaced(result: AgentInfo): boolean {
    if (this.platform !== 'win32' || !result.found || !result.path || !this.foundIdentities.has(result)) return false;
    return !isWindowsCliProgramWhole(result.path);
  }

  /** Wait until the program `result` starts is whole again. False when the wait ran out first. */
  private async waitForWholeProgram(result: AgentInfo): Promise<boolean> {
    const startedAt = Date.now();
    console.warn(`[agent-detect] ${this.config.binaryName}: ${result.path} is being replaced on disk; waiting for it.`);
    while (Date.now() - startedAt < this.programWaitMs) {
      await new Promise((resolve) => { setTimeout(resolve, this.programPollMs); });
      if (this.isBeingReplaced(result)) continue;
      console.log(`[agent-detect] ${this.config.binaryName}: ${result.path} is whole again after ${Date.now() - startedAt} ms`);
      return true;
    }
    console.warn(`[agent-detect] ${this.config.binaryName}: ${result.path} was still not a whole program after ${this.programWaitMs} ms`);
    return false;
  }

  /**
   * Drop `key`'s cached answer when the file it found no longer is the file
   * detection recorded, or its program never came back (`replaced`), and say whether
   * it did. A NOT FOUND, and a path with no record (WSL, a failed read), read as unchanged.
   */
  private dropIfReplacedOnDisk(key: string, result: AgentInfo, replaced: boolean): boolean {
    if (!result.found || !result.path) return false;
    if (!replaced && compareCliIdentity(result.path, this.foundIdentities.get(result)) !== 'changed') return false;
    this.cached.delete(key);
    if (this.latest === result) this.latest = null;
    console.warn(
      `[agent-detect] ${this.config.binaryName}: ${result.path} (${result.version ?? 'no version'}) changed on disk `
      + 'since detection found it; detecting again.',
    );
    this.cliReplacedListener?.(result.path);
    return true;
  }

  /** A found result for `cliPath`, with the file it resolves to now recorded for it. */
  private foundAt(cliPath: string, version: string | null): AgentInfo {
    const result: AgentInfo = { found: true, path: cliPath, version };
    const identity = recordDetectedCliIdentity(cliPath);
    if (identity) this.foundIdentities.set(result, identity);
    return result;
  }

  /** Clear cached detection results so the next `detect()` call re-runs. */
  invalidateCache(): void {
    this.generation += 1;
    this.cached.clear();
    this.inflight.clear();
    this.updateWaits.clear();
    this.lostToReplacement.clear();
    this.remembered.clear();
    this.rememberedInflight.clear();
    this.latest = null;
  }

  private async performDetection(overridePath: string | null | undefined, walk: DetectionWalk): Promise<AgentInfo> {
    const name = this.config.binaryName;

    // 1. User-configured override path wins. On failure we report the
    //    configured path with `found: false` rather than falling through
    //    to PATH lookup - that would mask the user's explicit choice.
    if (overridePath) {
      const wslCli = parseWslCliPath(overridePath, this.platform);
      if (wslCli) return this.detectWslOverride(overridePath, wslCli, walk);
      const probe = await this.probeVersion(overridePath, walk);
      if (probe.ok) {
        console.log(`[agent-detect] ${name}: found via override ${overridePath} (${describeVersion(probe)})`);
        return this.foundAt(overridePath, probe.version);
      }
      const notCachedNote = notCachedNoteOf(probe.transient, walk);
      console.warn(
        `[agent-detect] ${name}: override ${overridePath} did not produce a version (${probe.detail})`
        + (notCachedNote ? `. ${notCachedNote}` : ''),
      );
      const result: AgentInfo = { found: false, path: overridePath, version: null, detectionError: probe.detail };
      if (notCachedNote) this.uncacheable.add(result);
      return result;
    }

    // 2. PATH-based discovery via `which()`. Works when Electron is
    //    launched from a terminal that inherited the user's shell PATH,
    //    OR when restoreShellEnv() successfully restored it at startup.
    //    Candidates are tried in order, the unambiguous name first, and
    //    EVERY match for a name is walked in `which` order (on Windows the
    //    working directory first, then each PATH entry by PATHEXT), spending
    //    at most MAX_PATH_MATCHES_PER_CANDIDATE version probes. A match
    //    that fails its version probe does NOT stop the search: that is the
    //    shared-shim case (Grok's `agent.exe` shadowing Cursor's `agent.cmd`)
    //    and the dead-shim case (an npm `.cmd` left behind in a project root
    //    after its package was removed), where the right answer is to keep
    //    looking rather than conclude the agent is missing. A dead npm shim is
    //    recognized from its content and skipped without a spawn.
    const pathMatchSummaries: string[] = [];
    let sawTransientFailure = false;
    for (const candidate of [name, ...(this.config.binaryAliases ?? [])]) {
      const matches = await this.resolvePathMatches(candidate);
      let probedCount = 0;
      let skippedDeadShimCount = 0;
      let untriedCount = 0;
      for (const matchPath of matches) {
        // The cap is a PROBE budget, so a dead shim skipped below never
        // consumes it. Once the budget is gone the rest are counted, not
        // examined, so the NOT FOUND line can say how many were left.
        if (probedCount >= MAX_PATH_MATCHES_PER_CANDIDATE) {
          untriedCount += 1;
          continue;
        }
        if (isNpmShimCandidate(matchPath)) {
          const missingTarget = missingNpmShimTarget(matchPath);
          if (missingTarget !== null) {
            skippedDeadShimCount += 1;
            console.warn(
              `[agent-detect] ${name}: "${candidate}" matched ${matchPath}, an npm shim whose target `
              + `${missingTarget} does not exist; skipping it without a version probe.`,
            );
            continue;
          }
        }
        probedCount += 1;
        const probe = await this.probeVersion(matchPath, walk);
        if (probe.ok) {
          console.log(`[agent-detect] ${name}: found via PATH at ${matchPath} (${describeVersion(probe)})`);
          return this.foundAt(matchPath, probe.version);
        }
        if (probe.transient) sawTransientFailure = true;
        console.warn(
          `[agent-detect] ${name}: "${candidate}" resolved to ${matchPath} but ${describeProbeFailure(probe)}; `
          + 'trying the next match.',
        );
      }
      if (matches.length > 0) {
        pathMatchSummaries.push(
          `${candidate}: ${matches.length} found, ${probedCount} probed, ${skippedDeadShimCount} skipped as dead npm shims`
          + (untriedCount > 0 ? `, ${untriedCount} beyond the cap of ${MAX_PATH_MATCHES_PER_CANDIDATE} not tried` : ''),
        );
      }
    }

    // 3. Well-known fallback locations. Needed when Electron is launched
    //    from Finder/Dock on macOS and does not inherit the shell PATH
    //    AND restoreShellEnv() failed. Homebrew installs live at
    //    /opt/homebrew/bin or /usr/local/bin, Claude's official installer
    //    at ~/.claude/local/claude, etc.
    const fallbackPaths = this.config.fallbackPaths ?? [];
    const existingFallbacks: string[] = [];
    for (const fallbackPath of fallbackPaths) {
      if (!fs.existsSync(fallbackPath)) continue;
      existingFallbacks.push(fallbackPath);
      const probe = await this.probeVersion(fallbackPath, walk);
      if (probe.ok) {
        console.log(`[agent-detect] ${name}: found via fallback ${fallbackPath} (${describeVersion(probe)})`);
        return this.foundAt(fallbackPath, probe.version);
      }
      if (probe.transient) sawTransientFailure = true;
    }

    // Not found anywhere. Log enough to diagnose bug reports - which PATH
    // matches were tried and why each was passed over, plus which fallback
    // paths were checked, so a user who reports "still not detected" can
    // immediately see whether their install location needs to be added to
    // the fallback list or configured as cliPath.
    const pathSegmentCount = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).length;
    const missingCount = fallbackPaths.length - existingFallbacks.length;
    const notCachedNote = notCachedNoteOf(sawTransientFailure, walk);
    console.warn(
      `[agent-detect] ${name}: NOT FOUND. PATH had ${pathSegmentCount} segments; ` +
      `PATH matches tried: ${pathMatchSummaries.length > 0 ? pathMatchSummaries.join('; ') : 'none'}; ` +
      `${existingFallbacks.length}/${fallbackPaths.length} fallback paths existed but failed version probe; ` +
      `${missingCount} did not exist on disk. Configure cliPath in Settings if installed elsewhere.` +
      (notCachedNote ? ` ${notCachedNote}` : ''),
    );
    const notFound: AgentInfo = { found: false, path: null, version: null };
    if (notCachedNote) this.uncacheable.add(notFound);
    return notFound;
  }

  /**
   * Every `which` match for `candidate`, in `which` order, de-duplicated and
   * UNCAPPED. The caller applies the probe budget, because only it knows which
   * matches actually cost a spawn.
   *
   * De-duplication is case-insensitive on Windows only, where PATHEXT is
   * expanded to both cases and a PATH entry listed at both user and machine
   * scope returns each file twice. macOS volumes are case-insensitive too, but
   * `which` does not generate case variants there the way PATHEXT expansion
   * does: it would take a PATH already carrying two case-different spellings of
   * one directory, which is a malformed PATH rather than a case this needs to
   * absorb.
   */
  private async resolvePathMatches(candidate: string): Promise<string[]> {
    let found: unknown;
    try {
      found = await which(candidate, { all: true, nothrow: true });
    } catch {
      // `nothrow` covers the real package; a test double may still reject.
      return [];
    }
    const uniqueMatches: string[] = [];
    const seenKeys = new Set<string>();
    for (const matchPath of toMatchList(found)) {
      const key = process.platform === 'win32' ? matchPath.toLowerCase() : matchPath;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      uniqueMatches.push(matchPath);
    }
    return uniqueMatches;
  }

  /**
   * A configured path into a WSL distro. Windows cannot run a Linux binary or
   * follow the distro's symlinks (`~/.local/bin/claude` is one), so neither
   * `fs.existsSync` nor `execVersion` applies: the probe runs `--version`
   * inside the distro, on the PATH its interactive shell gives the user, and a
   * failure carries the error the distro printed.
   */
  private async detectWslOverride(
    overridePath: string,
    wslCli: { distro: string; linuxCliPath: string },
    walk: DetectionWalk,
  ): Promise<AgentInfo> {
    const name = this.config.binaryName;
    const cliTarget: StoredCliTarget = { kind: 'wsl', distro: wslCli.distro };
    if (!this.config.supportsWslCli) {
      console.warn(`[agent-detect] ${name}: override ${overridePath} is a WSL path, and ${name} does not run from WSL`);
      return { found: false, path: overridePath, version: null, cliTarget, unsupportedTarget: true };
    }

    // Remembered by path alone. Nothing on this side identifies the file: a
    // stat over the distro's UNC path starts the distro, which is the cost a
    // remembered answer exists to avoid.
    const storeKey = this.probeKey(overridePath);
    if (walk.allowRemembered) {
      const stored = await rememberedProbe(storeKey);
      if (stored) {
        walk.usedMemory = true;
        return stored.outcome.ok
          ? { found: true, path: overridePath, version: stored.outcome.version, cliTarget }
          : { found: false, path: overridePath, version: null, cliTarget, detectionError: stored.outcome.detail };
      }
    }

    let target: CliTarget;
    try {
      target = { kind: 'wsl', ...wslCli, facts: await this.resolveFacts(wslCli.distro) };
    } catch (error) {
      const detectionError = error instanceof Error ? error.message : String(error);
      console.warn(`[agent-detect] ${name}: could not read WSL distro ${wslCli.distro} for ${overridePath} (${detectionError})`);
      // Not cached: the facts read keeps no failure either (`resolveWslDistroFacts`),
      // so a distro that was stopped or still booting is found by the next detection.
      const result: AgentInfo = { found: false, path: overridePath, version: null, cliTarget, detectionError };
      this.uncacheable.add(result);
      return result;
    }

    const invocation = cliInvocationForTarget(target, this.config.versionArgs ?? ['--version']);
    try {
      const output = await this.runWsl(invocation.file, invocation.args, {
        env: childProcessEnv({ WSL_UTF8: '1' }),
        timeout: WSL_PROBE_TIMEOUT_MS,
        windowsHide: true,
      });
      const raw = output.stdout.trim() || output.stderr.trim();
      const parsed = raw ? this.config.parseVersion(raw) : null;
      if (parsed) {
        console.log(`[agent-detect] ${name}: found in WSL ${wslCli.distro} at ${wslCli.linuxCliPath} (${parsed})`);
        recordProbe({ ...storeKey, files: [], outcome: { ok: true, version: parsed }, probedAt: new Date().toISOString() });
        return { found: true, path: overridePath, version: parsed, cliTarget };
      }
      // Empty output is transient here as it is for a Windows path (`VersionProbe`).
      const detectionError = raw ? firstLine(raw) : 'empty output';
      if (raw) recordProbe({ ...storeKey, files: [], outcome: { ok: false, detail: detectionError }, probedAt: new Date().toISOString() });
      return this.wslOverrideNotFound(
        `${overridePath} did not produce a version (${detectionError})`,
        { found: false, path: overridePath, version: null, cliTarget, detectionError },
        !raw,
      );
    } catch (error) {
      const detectionError = truncate(describeWslFailure(error));
      return this.wslOverrideNotFound(
        `${overridePath} failed its version probe in WSL (${detectionError})`,
        { found: false, path: overridePath, version: null, cliTarget, detectionError },
        isHostUnanswered(error),
      );
    }
  }

  /** Log a WSL override's NOT FOUND, and keep it out of the cache when it rests on a transient failure. */
  private wslOverrideNotFound(description: string, result: AgentInfo, transient: boolean): AgentInfo {
    console.warn(`[agent-detect] ${this.config.binaryName}: ${description}` + (transient ? `. ${NOT_CACHED_NOTE}` : ''));
    if (transient) this.uncacheable.add(result);
    return result;
  }

  /** What the probe store files an answer under: this detector, its version command, the path. */
  private probeKey(candidatePath: string): ProbeKey {
    return { detector: this.config.binaryName, args: (this.config.versionArgs ?? ['--version']).join(' '), path: candidatePath };
  }

  private async probeVersion(candidatePath: string, walk: DetectionWalk): Promise<VersionProbe> {
    try {
      if (!fs.existsSync(candidatePath)) {
        return { ok: false, reason: 'missing', detail: 'the file does not exist on disk', transient: false };
      }
      const versionArgs = this.config.versionArgs;
      const launch = this.config.versionLaunch?.(candidatePath) ?? null;
      // Read before the probe and again after it: an answer is never kept
      // against a file an update replaced while the probe ran.
      const filesBefore = isAgentProbeStoreEnabled() ? await probeFilesOf(candidatePath, launch) : null;
      if (walk.allowRemembered && filesBefore) {
        const stored = await rememberedProbe(this.probeKey(candidatePath));
        if (stored && sameProbeFiles(stored.files, filesBefore)) {
          walk.usedMemory = true;
          return stored.outcome.ok
            ? { ok: true, version: stored.outcome.version, remembered: true }
            : { ok: false, reason: 'unrecognized-output', detail: stored.outcome.detail, transient: false };
        }
      }
      // Passes only the arguments this detector sets, so execVersion's own
      // defaults stay in one place.
      const runProbe = (timeout?: number): Promise<{ stdout: string; stderr: string }> => {
        if (launch) return execVersion(candidatePath, timeout, versionArgs, launch);
        if (versionArgs) return execVersion(candidatePath, timeout, versionArgs);
        return timeout === undefined ? execVersion(candidatePath) : execVersion(candidatePath, timeout);
      };
      let output: { stdout: string; stderr: string };
      try {
        output = await runProbe();
      } catch (error) {
        // A timeout says the binary is slow, not that it is the wrong one, and
        // every agent is probed at once at boot: a CLI answering in 1.3 s alone
        // timed out at 5 s among the rest and vanished from the agent list.
        // So once more with room, by which point the rest have mostly finished.
        if (!isProbeTimeout(error)) return probeFailed(error);
        try {
          output = await runProbe(SLOW_PROBE_TIMEOUT_MS);
        } catch (retryError) {
          return probeFailed(retryError);
        }
      }
      const raw = output.stdout.trim() || output.stderr.trim();
      // Exit 0 with nothing on either stream names no tool at all, so it is
      // not evidence of a different one (see `VersionProbe`).
      if (!raw) return { ok: false, reason: 'empty-output', detail: 'empty output', transient: true };
      const parsed = this.config.parseVersion(raw);
      // The two answers that say something about the file itself, so the two the store keeps.
      const outcome = parsed && parsed.length > 0
        ? { ok: true as const, version: parsed }
        : { ok: false as const, detail: firstLine(raw) };
      if (filesBefore) {
        const filesAfter = await probeFilesOf(candidatePath, launch);
        if (filesAfter && sameProbeFiles(filesBefore, filesAfter)) {
          recordProbe({ ...this.probeKey(candidatePath), files: filesAfter, outcome, probedAt: new Date().toISOString() });
        }
      }
      return outcome.ok
        ? { ok: true, version: outcome.version }
        : { ok: false, reason: 'unrecognized-output', detail: outcome.detail, transient: false };
    } catch (error) {
      return probeFailed(error);
    }
  }
}

/**
 * Every file that decides what a version probe of `candidatePath` answers: the
 * path itself, the script an npm shim hands to node (an update can replace the
 * package and leave the shim as it was), and the program a launcher starts in
 * the path's place. Null when any of them cannot be read, which keeps the
 * answer out of the store: nothing would say when it changed.
 */
async function probeFilesOf(candidatePath: string, launch: VersionLaunch | null): Promise<ProbeFileIdentity[] | null> {
  const candidate = await readProbeFileIdentity(candidatePath);
  if (!candidate) return null;
  const files = [candidate];
  const shimTarget = isNpmShimCandidate(candidatePath) ? npmShimTargetPath(candidatePath) : null;
  for (const dependency of [shimTarget, launch?.file ?? null]) {
    if (!dependency) continue;
    const identity = await readProbeFileIdentity(dependency);
    if (!identity) return null;
    files.push(identity);
  }
  return files;
}

/** A found version for a log line, saying when no process was started for it. */
function describeVersion(probe: Extract<VersionProbe, { ok: true }>): string {
  return probe.remembered ? `${probe.version}, remembered from an earlier launch` : probe.version;
}

/**
 * `which(name, { all: true, nothrow: true })` resolves `string[]` or null. A
 * plain string is accepted too: the unit suites that stub `which` resolve a
 * single path, and iterating that as an array would probe it one character
 * at a time.
 */
function toMatchList(found: unknown): string[] {
  if (Array.isArray(found)) {
    return found.filter((entry): entry is string => typeof entry === 'string');
  }
  return typeof found === 'string' ? [found] : [];
}

function describeProbeFailure(probe: Extract<VersionProbe, { ok: false }>): string {
  switch (probe.reason) {
    case 'missing':
      return 'the file does not exist on disk';
    case 'probe-failed':
      return `its --version probe failed (${probe.detail})`;
    case 'empty-output':
      return 'its --version exited without printing anything';
    case 'unrecognized-output':
      return `its --version output did not match this agent (likely a different tool publishing the same name): "${probe.detail}"`;
  }
}

/** The second, lone `--version` attempt after a timeout. */
const SLOW_PROBE_TIMEOUT_MS = 15_000;

/** Whether `execVersion` rejected because its timeout killed the probe. */
function isProbeTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const killed: unknown = Object.getOwnPropertyDescriptor(error, 'killed')?.value;
  const signal: unknown = Object.getOwnPropertyDescriptor(error, 'signal')?.value;
  return killed === true && typeof signal === 'string';
}

/**
 * A one-line account of why `execVersion` rejected, built from the fields
 * child_process attaches to the error: a numeric exit code with the first
 * informative stderr line (for a dead npm shim, node's "Cannot find module"),
 * a string code such as ENOENT, or the 5s timeout's signal.
 */
function describeProbeError(error: unknown): string {
  if (!(error instanceof Error)) return truncate(String(error));
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;
  const signal: unknown = Object.getOwnPropertyDescriptor(error, 'signal')?.value;
  const killed: unknown = Object.getOwnPropertyDescriptor(error, 'killed')?.value;
  const stderr: unknown = Object.getOwnPropertyDescriptor(error, 'stderr')?.value;
  const stderrLine = typeof stderr === 'string' ? firstInformativeLine(stderr) : '';
  if (killed === true && typeof signal === 'string') return `timed out (${signal})`;
  if (typeof code === 'number') return stderrLine ? `exit code ${code}: ${stderrLine}` : `exit code ${code}`;
  if (typeof code === 'string') return stderrLine ? `${code}: ${stderrLine}` : code;
  return firstLine(error.message);
}

/** The first stderr line that names an error, else the first non-empty line. */
function firstInformativeLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const errorLine = lines.find((line) => /error/i.test(line));
  return truncate(errorLine ?? lines[0] ?? '');
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((candidateLine) => candidateLine.trim().length > 0) ?? '';
  return truncate(line.trim());
}

function truncate(text: string): string {
  return text.length > PROBE_DETAIL_MAX_LENGTH ? `${text.slice(0, PROBE_DETAIL_MAX_LENGTH)}...` : text;
}
