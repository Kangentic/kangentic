import { promises as fsPromises, readFileSync } from 'node:fs';
import { trackEvent, getAnalyticsClientId } from './analytics';
import type { UpdateTriggerWord } from '../update-install-record';

/**
 * The curated feature vocabulary for adoption tracking. Deliberately curated:
 * each feature adds up to one `feature_used` event per user per day, so the
 * list is a budget decision, not a free enum (see docs/telemetry/usage-analytics.md's event
 * budget; at the measured rate each entry costs roughly twelve events a day
 * fleet-wide). Renderer-reported features arrive over IPC and are validated
 * against this list, so a compromised or drifted renderer cannot invent
 * event vocabulary. The Command Terminal is `command_terminal`; there is no
 * separate transient-session event.
 */
export const ANALYTICS_FEATURES = [
  'command_terminal',
  'worktree_session',
  'board_profile',
  'popout_window',
  'browser_pane',
  'mcp_server',
  'mobile_bridge',
  'usage_dashboard',
  'quick_find',
  'settings',
  'agent_monitor',
  'semantic_memory',
  'dictation',
  'backlog',
  'changes_panel',
  'conversation_viewer',
  'board_integration',
  'pull_request',
  'workflow',
] as const;

export type AnalyticsFeature = (typeof ANALYTICS_FEATURES)[number];

const featureSet: ReadonlySet<string> = new Set(ANALYTICS_FEATURES);

/** Type guard for renderer-supplied feature names crossing the IPC boundary. */
export function isKnownAnalyticsFeature(value: string): value is AnalyticsFeature {
  return featureSet.has(value);
}

/**
 * Onboarding funnel steps, each fired at most once per install so the funnel
 * reads as install counts per step (where do new installs stall?).
 * `first_project` rides the project_create path; the rest ride the first task
 * create / agent spawn / done-move.
 */
export const ONBOARDING_MILESTONES = [
  'first_project',
  'first_task',
  'first_spawn',
  'first_task_complete',
] as const;

export type OnboardingMilestone = (typeof ONBOARDING_MILESTONES)[number];

interface UsageFlags {
  milestones: Partial<Record<OnboardingMilestone, true>>;
  featureFirstUse: Partial<Record<AnalyticsFeature, true>>;
  /** The app version of the previous run, for update_outcome detection. */
  lastRunVersion?: string;
  /** Hosts already reported as an unrecognised artifact domain, so each is reported once per install. */
  reportedArtifactDomains?: string[];
}

/** How many unrecognised artifact domains one install remembers (and so reports). */
const MAX_REPORTED_ARTIFACT_DOMAINS = 100;

/**
 * Lifetime once-per-install flags, persisted beside analytics-client-id.json
 * in the global config dir (NOT per-project: milestones describe the install).
 * Null until initUsageAnalytics runs; while null, lifetime-once events
 * (feature_first_use, onboarding_milestone) are skipped entirely rather than
 * fired unbounded, and only the in-memory daily-deduped feature_used flows.
 *
 * Deliberately NOT gated on whether analytics is enabled: trackEvent already
 * no-ops when disabled, and a dev/opted-out install burning its lifetime flags
 * sends nothing either way. Dev machines are not real installs; an opted-out
 * user stays opted out.
 */
let usageFlags: UsageFlags | null = null;
let usageFlagsPath: string | null = null;

/** True only when initUsageAnalytics found no flags file at all (ENOENT). A
 *  corrupt or wrong-shaped file proves an earlier run wrote it, so it leaves
 *  this false and first_launch never fires for that install. */
let usageFlagsFileWasMissing = false;

/** In-memory once-per-UTC-day dedup for feature_used. Resets on app restart,
 *  which can only under-dedup (an extra event after a same-day restart), never
 *  inflate past one per feature per app run per day. */
const featureUsedDay = new Map<AnalyticsFeature, string>();

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The install id for the two lifetime-once events (see setAnalyticsClientId):
 *  it turns "N first uses" into "N installs reached this step". Omitted while
 *  unresolved: startup loads these flags before it awaits the client-id
 *  resolver, so a lifetime event in that window (only startup recovery's
 *  first_spawn, which a brand-new install cannot have) goes out without it.
 *  Never merged into the daily feature_used. */
function lifetimeEventProps(): { clientId?: string } {
  const clientId = getAnalyticsClientId();
  return clientId ? { clientId } : {};
}

/** Serializes flag writes: two milestones landing in the same tick would
 *  otherwise race unordered writeFile calls on one path and can leave the
 *  file holding the OLDER state (or interleaved garbage). The chain keeps
 *  order; each payload is a full snapshot, so the last write wins whole. */
let pendingFlagsWrite: Promise<void> = Promise.resolve();

function persistUsageFlags(): void {
  if (!usageFlags || !usageFlagsPath) return;
  const targetPath = usageFlagsPath;
  const payload = JSON.stringify(usageFlags, null, 2);
  // Fire-and-forget like every other analytics write: losing a flag write
  // means at worst one duplicate lifetime event on a later run.
  pendingFlagsWrite = pendingFlagsWrite
    .then(() => fsPromises.writeFile(targetPath, payload, 'utf-8'))
    .catch(() => {});
}

/** A JSON object (not array/primitive) usable as a flag record; anything else
 *  falls back to empty. Field-level, because a syntactically valid file with
 *  the wrong shape (a string where a record belongs) would otherwise flow
 *  through an `as` cast and make trackMilestone's property write throw a
 *  TypeError out of its call sites (project create, startup). */
function asFlagRecord<FlagKey extends string>(value: unknown): Partial<Record<FlagKey, true>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Partial<Record<FlagKey, true>>)
    : {};
}

/**
 * Load (or create) the lifetime usage flags. Called once at startup from
 * index.ts with a path under the global config dir. Sync read: the file is a
 * few hundred bytes and startup already does sync config reads.
 */
export function initUsageAnalytics(flagsFilePath: string): void {
  usageFlagsPath = flagsFilePath;
  usageFlagsFileWasMissing = false;
  try {
    const parsed = JSON.parse(readFileSync(flagsFilePath, 'utf-8')) as Record<string, unknown> | null;
    const lastRunVersion = parsed?.lastRunVersion;
    const reportedDomains = parsed?.reportedArtifactDomains;
    usageFlags = {
      milestones: asFlagRecord<OnboardingMilestone>(parsed?.milestones),
      featureFirstUse: asFlagRecord<AnalyticsFeature>(parsed?.featureFirstUse),
      lastRunVersion: typeof lastRunVersion === 'string' ? lastRunVersion : undefined,
      reportedArtifactDomains: Array.isArray(reportedDomains)
        ? reportedDomains.filter((domain): domain is string => typeof domain === 'string')
        : undefined,
    };
  } catch (error) {
    // report-ok: a missing file is a first run and a corrupt one starts fresh; the worst case is one repeated lifetime event, not data loss
    usageFlagsFileWasMissing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
    usageFlags = { milestones: {}, featureFirstUse: {} };
  }
}

/**
 * Whether this install has yet to report `domain` as an unrecognised artifact
 * domain, remembering it when so. False once the install has reported
 * `MAX_REPORTED_ARTIFACT_DOMAINS` of them, and before the flags load, so the
 * report can never repeat or run unbounded. The caller checks that error
 * reporting is on first: a claim made with it off would be spent on nothing.
 */
export function claimArtifactDomainReport(domain: string): boolean {
  if (!usageFlags) return false;
  const reported = usageFlags.reportedArtifactDomains ?? [];
  if (reported.includes(domain) || reported.length >= MAX_REPORTED_ARTIFACT_DOMAINS) return false;
  usageFlags.reportedArtifactDomains = [...reported, domain];
  persistUsageFlags();
  return true;
}

/**
 * Record one use of a curated feature. Emits `feature_used` at most once per
 * feature per UTC day, and `feature_first_use` (carrying the install id) at
 * most once per install. Fire-and-forget from any main-process call site;
 * renderer surfaces reach this through the analytics:trackFeatureUsed IPC
 * funnel.
 */
export function trackFeatureUsed(feature: AnalyticsFeature): void {
  const day = currentUtcDay();
  if (featureUsedDay.get(feature) !== day) {
    featureUsedDay.set(feature, day);
    trackEvent('feature_used', { feature });
  }
  if (usageFlags && !usageFlags.featureFirstUse[feature]) {
    usageFlags.featureFirstUse[feature] = true;
    trackEvent('feature_first_use', { feature, ...lifetimeEventProps() });
    persistUsageFlags();
  }
}

/**
 * Record an onboarding funnel step, at most once per install, carrying the
 * install id so the funnel reads as installs per step. No-op until
 * initUsageAnalytics has loaded the lifetime flags.
 */
export function trackMilestone(step: OnboardingMilestone): void {
  if (!usageFlags || usageFlags.milestones[step]) return;
  usageFlags.milestones[step] = true;
  trackEvent('onboarding_milestone', { step, ...lifetimeEventProps() });
  persistUsageFlags();
}

/**
 * Bucket an absolute task count for board_snapshot, so board size reads as a
 * distribution without ever sending an exact per-user count.
 */
export function bucketTaskCount(count: number): string {
  if (count === 0) return '0';
  if (count <= 9) return '1-9';
  if (count <= 49) return '10-49';
  if (count <= 199) return '50-199';
  return '200+';
}

/** Numeric-tuple compare of dotted versions; non-numeric segments compare 0. */
function isVersionDowngrade(fromVersion: string, toVersion: string): boolean {
  const fromParts = fromVersion.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const toParts = toVersion.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(fromParts.length, toParts.length);
  for (let index = 0; index < length; index += 1) {
    const fromSegment = fromParts[index] ?? 0;
    const toSegment = toParts[index] ?? 0;
    if (toSegment < fromSegment) return true;
    if (toSegment > fromSegment) return false;
  }
  return false;
}

export type FirstRunAfterUpdate = 'yes' | 'no' | 'unknown';
let firstRunOfVersion: FirstRunAfterUpdate = 'unknown';

export interface LaunchInstallState {
  /** Whether the global index.db was on disk before this launch opened it.
   *  Every release has opened it on every boot, so it marks an existing
   *  install from before the flags file (and lastRunVersion) existed. */
  globalDbExistedAtLaunch: boolean;
  /** What started the install of the running version, saved before it ran (`updateTriggerFor`). */
  updateTrigger: UpdateTriggerWord | 'unknown';
}

/**
 * Detect an applied update (or rollback) by comparing this run's version with
 * the persisted previous run's. `trigger` is what started the install (`quit`,
 * `restart`, `launch`), or `unknown` when the app did not start it. Fired once per launch from index.ts. A failed
 * update never reaches here; it reports through app_error `source: 'updater'`
 * (and Sentry). A first run ever records the baseline, and sends `first_launch`
 * when nothing an earlier run writes was on disk: no flags file and no global
 * database. Writing the baseline spends that once, with analytics on or off.
 */
export function trackUpdateOutcome(currentVersion: string, installState: LaunchInstallState): void {
  if (!usageFlags) return;
  const previousVersion = usageFlags.lastRunVersion;
  // Read before the overwrite below. A first-ever run reads `yes` too: the
  // first run of this version, after an update or a fresh install alike.
  firstRunOfVersion = previousVersion === currentVersion ? 'no' : 'yes';
  if (previousVersion === currentVersion) return;
  if (previousVersion) {
    trackEvent('update_outcome', {
      result: isVersionDowngrade(previousVersion, currentVersion) ? 'rolled_back' : 'applied',
      fromVersion: previousVersion,
      toVersion: currentVersion,
      trigger: installState.updateTrigger,
    });
  } else if (usageFlagsFileWasMissing && !installState.globalDbExistedAtLaunch) {
    trackEvent('first_launch');
  }
  usageFlags.lastRunVersion = currentVersion;
  persistUsageFlags();
}

/**
 * Whether this run is the first of its version, for a report that may say
 * whether an installer left a file out (Sentry DESKTOP-4Q). `unknown` when the
 * flags never loaded or `trackUpdateOutcome` has not run yet.
 */
export function firstRunAfterUpdate(): FirstRunAfterUpdate {
  return firstRunOfVersion;
}

/** Settles once every flag write queued so far has landed (or failed). Tests
 *  await it before deleting the flags file's directory: a write still in
 *  flight recreates a file mid-delete and the removal fails with ENOTEMPTY
 *  (seen on CI's Linux unit shard). */
export function waitForUsageFlagWritesForTests(): Promise<void> {
  return pendingFlagsWrite;
}

/** Reset module state between unit tests (vitest shares module instances). */
export function resetUsageAnalyticsForTests(): void {
  usageFlags = null;
  usageFlagsPath = null;
  usageFlagsFileWasMissing = false;
  featureUsedDay.clear();
  firstRunOfVersion = 'unknown';
}
