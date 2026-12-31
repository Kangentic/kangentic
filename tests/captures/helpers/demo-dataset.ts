/**
 * The sample install: three projects in two groups, their boards, sessions, backlog, usage, and
 * the terminal recordings behind every running session. One dataset, two consumers: the marketing
 * captures (through `buildMarketingPreConfig()` in marketing-fixture.ts) and the web build
 * (demo/vite.config.mts), so the two cannot drift.
 *
 * Names were chosen with the user on GitHub star and fork data (see demo/README.md): Contoso is
 * the one placeholder company developers in the Microsoft world already know, spring-petclinic
 * is the most-forked sample repo on GitHub, and Online Boutique is the cloud-native reference app.
 *
 * Every timestamp is an OFFSET from boot (`minutesAgo`), so a card reads "3 min ago" whenever the
 * frame opens; a capture that needs a fixed clock pins `Date.now` on the page.
 *
 * No Node imports on purpose: the returned script string runs inside the page against the mock,
 * and demo/vite.config.mts serializes this module into the static build.
 */

import { buildModelCapabilityFields, humanizeClaudeModelId } from '../../../src/main/agent/adapters/claude/model-display-name';
import { buildDictationInfo } from '../../../src/main/transcription/dictation-info';
import { selectEngine } from '../../../src/main/transcription/engines/engine-selection';
import { DEFAULT_CONFIG } from '../../../src/shared/types';
import type { PRChecks } from '../../../src/shared/types';
import type {
  KnowledgeGraphClustering, KnowledgeGraphCoverageSummary, KnowledgeGraphEdge, KnowledgeGraphGranularity,
  KnowledgeGraphIndexSummary, KnowledgeGraphStatus, LocalArtifact, LocalArtifactSummary, MonitorRowTrack, PerToolStat, ProjectRemote, SshHostConnectionState,
} from '../../../src/shared/types';
import { boardEnds, routeSteps, taskPlace, type StepColumn } from '../../../src/shared/workflows/workflow-route';
import { resolveEmbeddingModel } from '../../../src/shared/retrieval/embedding-models';
import { COMMAND_RAIL_COLLAPSED_WIDTH_PX } from '../../../src/shared/command-terminal/command-terminal-rail';
import { APP_RAIL_WIDTH_PX } from '../../../src/renderer/components/layout/app-chrome';
import { NO_SOURCE, sourceStatusOf, sumIndexCounts, summaryStatusOf } from '../../../src/shared/retrieval/index-summary';
import archivedRunsFixture from '../fixtures/demo/archived/runs.json';
import historyFixture from '../fixtures/demo/archived/history.json';
import knowledgeGraphFixture from '../fixtures/demo/graph/knowledge-graph.json';
import dictationRecordingFixture from '../fixtures/demo/dictation/settings-search.json';
import subscriptionsLayoutArtifactFixture from '../fixtures/demo/artifacts/si43saksh7k3/artifact.json';
import { summarizeLocalArtifact } from '../../../src/shared/artifacts/local-artifacts';

export interface DemoScrollbackMap {
  /** Session id to the serialized terminal stream replayed into that session's xterm. */
  [sessionId: string]: string;
}

/** One file of a recorded working tree, in the shape the mock's git.diffFiles returns. */
export interface DemoDiffFile {
  path: string;
  status: string;
  binary?: boolean;
  insertions: number;
  deletions: number;
  original: string;
  modified: string;
  language: string | null;
}

export interface DemoDiff {
  files: DemoDiffFile[];
  totalInsertions: number;
  totalDeletions: number;
}

export interface DemoChangesMap {
  /** Session id to the working tree its agent left behind. */
  [sessionId: string]: DemoDiff;
}

/** One commit of a scaffolded project's history, in git:commitGraph's shape. */
export interface DemoHistoryCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorTimestamp: string;
  subject: string;
}

export interface DemoBlameLine {
  line: number;
  hash: string;
  shortHash: string;
  author: string;
  date: string;
}

/**
 * The git history behind a scaffolded project, as scripts/capture-demo-history.mjs reads it out
 * of the repo the capture matrix records against: commits newest first, the diff each commit
 * introduces, and the blame of every file a recorded session modified (its recorded working
 * tree applied uncommitted, so the agent's own lines blame as uncommitted).
 */
export interface DemoHistory {
  project: string;
  branch: string;
  tipHash: string;
  commits: DemoHistoryCommit[];
  diffs: Record<string, DemoDiff>;
  blame: Record<string, Record<string, { lines: DemoBlameLine[] }>>;
}

interface DemoProjectGroup {
  id: string;
  name: string;
  position: number;
  is_collapsed: boolean;
}

interface DemoProject {
  id: string;
  name: string;
  path: string;
  github_url: string | null;
  default_agent: string;
  group_id: string | null;
  position: number;
  lastOpenedMinutesAgo: number;
  createdDaysAgo: number;
  /** The project's Browser default URL (Settings, Browser): where a task's Browser pane opens. */
  dev_url?: string;
  /** A page under demo/guest/ that stands in for what the project serves at `dev_url`, for the web
   *  build's iframe stand-in of the desktop's webview (demo/webview-shim.js). Its data is the
   *  project's and its presentation is authored (demo/README.md, Browser guest). */
  guest_page?: string;
  /**
   * Where a project on a remote host lives (#913): the host's id and the folder there. `path` is then
   * the empty stand-in folder this computer keeps for it, under the config folder's remote-projects.
   */
  remote?: ProjectRemote;
}

/**
 * A host the sample install is connected to, in the SSH tab's shape (`SshHostStatus`), with its times
 * as offsets from boot like every other row.
 */
interface DemoSshHost {
  id: string;
  name: string;
  destination: string;
  /** Null for My SSH config: the user's own SSH setup, with no key file of Kangentic's. */
  key_path: string | null;
  key_created: boolean;
  createdDaysAgo: number;
  state: SshHostConnectionState;
  /** When the connection last changed state, which the row prints as "since". */
  stateChangedMinutesAgo: number;
}

interface DemoLane {
  /** Unique across a project's boards, since a task names its column by project and slug. */
  slug: string;
  /** The board the column is on, when it is not the project's home board. */
  board?: string;
  name: string;
  /** What the column is for, which its header shows as a tip. */
  description?: string;
  role: 'todo' | 'done' | null;
  color: string;
  icon: string;
  is_archived: boolean;
  auto_spawn: boolean;
  permission_mode: string | null;
  /** The column's agent (the swimlane's agent_override); null inherits the project default. */
  agent: string | null;
}

interface DemoTask {
  id: string;
  projectId: string;
  display_id: number;
  title: string;
  description: string;
  lane: string;
  position: number;
  agent: string | null;
  session_id: string | null;
  worktree_folder: string | null;
  branch_name: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_state: 'open' | 'draft' | 'merged' | 'closed' | null;
  pr_merge_readiness: 'ready' | 'failing' | 'blocked' | 'conflicting' | 'queued' | 'running' | 'unknown' | null;
  base_branch: string | null;
  labels: string[];
  priority: number;
  attachment_count: number;
  createdDaysAgo: number;
  updatedMinutesAgo: number;
  archivedDaysAgo?: number;
  /** The tracker issues the task is linked to (#1317), drawn as the card's issue pill. */
  issue_links?: Array<{ url: string; tracker: 'github'; issue_id: string; display_id: string; repository: string; title: string }>;
  /**
   * The task's local artifacts as its card and window list them (`Task.local_artifacts`), built by
   * main's own `summarizeLocalArtifact` from an artifact an agent saved in a recording
   * (`fixtures/demo/artifacts/`), never written by hand.
   */
  local_artifacts?: LocalArtifactSummary[];
}

interface DemoSession {
  id: string;
  taskId: string | null;
  projectId: string;
  agent: string;
  status: 'running' | 'suspended' | 'queued';
  activity: 'thinking' | 'idle' | 'permission' | null;
  /**
   * What a `permission` session waits for: the kind its agent's adapter reports for the prompt
   * its recording rests on. A question tool's pick-an-option dialog is a question; a tool prompt
   * ("Do you want to...", "Apply this change?") and a plan to approve are approvals, as Claude's
   * PermissionRequest entry tags ExitPlanMode. Its seeded reason carries it, so the card draws
   * the bubble or the shield. Never chosen to balance the board: a wait no recording shows is
   * not seeded.
   */
  waitKind?: 'question' | 'approval';
  /** How long before its recording's end the live frame opens this working session, when not the manifest's liveTailMs. */
  liveTailMs?: number;
  startedMinutesAgo: number;
  model: { id: string; displayName: string } | null;
  effort: string | null;
  permissionMode: string;
  contextPercent: number | null;
  contextWindowSize: number;
  costUsd: number;
  durationMinutes: number;
  peek: string[];
  events: Array<{ minutesAgo: number; tool: string; detail: string }>;
  transient?: boolean;
  /** A Command Terminal's slot. Main stamps one on every terminal it starts, and the panel pairs a
   *  running terminal to its window by it. */
  commandTerminalSlot?: string;
  commandTerminalBranch?: string;
  isolated?: boolean;
  rateLimits?: boolean;
}

interface DemoBacklogItem {
  id: string;
  projectId: string;
  title: string;
  description: string;
  priority: number;
  labels: string[];
  position: number;
  external_source: string | null;
  external_id: string | null;
  external_url: string | null;
  createdDaysAgo: number;
}

/**
 * The sample install's Command Terminal rail width (`AppConfig.commandTerminalRail`): 248px, a
 * width a person can drag the rail to, not the app's 300px default. The Command Terminal
 * recordings were measured beside the rail when it was fixed at 248, and at 300 each pane of a
 * tiled pair is a few columns short of its tiled recording, so the frame plays the single one
 * instead. Recording the tiled Command Terminal runs and boots again at the default's grid lets
 * this go back to the default; the spring-petclinic and online-boutique boots are Codex runs,
 * which need Codex credits (demo/README.md, Live replay).
 */
export const SAMPLE_INSTALL_RAIL_WIDTH_PX = 248;

// ---------------------------------------------------------------- ids
export const PROJECT_CONTOSO = 'proj-contoso-web';
export const PROJECT_PETCLINIC = 'proj-spring-petclinic';
export const PROJECT_BOUTIQUE = 'proj-online-boutique';
// The project on a remote host, which only the SSH scenes add (DEMO_SCENE_PROJECTS below).
export const PROJECT_REDIS = 'proj-redis';
export const HOST_BUILD_SERVER = 'host-build-server';
export const GROUP_CONTOSO = 'group-contoso';
export const GROUP_OSS = 'group-open-source';

export const TASK_MIDDLEWARE = 'task-cw-middleware';
// The other tasks a scene names: the second working session (tiled beside the middleware
// window), the Bugfixes card in Diagnose, and the To Do card a context-menu scene opens on.
export const TASK_API_CLIENT = 'task-cw-api-client';
export const TASK_WEBSOCKET = 'task-cw-websocket';
export const TASK_AUTH = 'task-cw-auth';
// The rest of the running workflow the workflows scenes join (WORKFLOW_HARDEN_API_SEEDS in
// scenes.ts): two Done cards, the card in Code Review, and the second To Do card.
export const TASK_SCHEMA = 'task-cw-done-schema';
export const TASK_LOGGING = 'task-cw-done-logging';
export const TASK_RATE_LIMIT = 'task-cw-rate-limit';
export const TASK_API_ERRORS = 'task-cw-api-errors';
// The Integration test coverage card, whose PR the sample install has failing (DEMO_PR_CHECKS).
export const TASK_INTEGRATION = 'task-cw-integration';
export const SESSION_WEBSOCKET = 'sess-cw-websocket';
export const SESSION_MIDDLEWARE = 'sess-cw-middleware';
export const SESSION_API_CLIENT = 'sess-cw-api-client';
export const SESSION_RATE_LIMIT = 'sess-cw-rate-limit';
export const SESSION_INTEGRATION = 'sess-cw-integration';
export const SESSION_CONTOSO_TERMINAL = 'sess-cw-terminal-1';
export const SESSION_PETCLINIC_FLAKY = 'sess-pc-flaky-tests';
export const SESSION_PETCLINIC_SEARCH = 'sess-pc-owner-search';
export const SESSION_PETCLINIC_CACHE = 'sess-pc-caffeine';
export const SESSION_BOUTIQUE_REDIS = 'sess-ob-redis-ttl';
export const SESSION_BOUTIQUE_MTLS = 'sess-ob-mtls';
export const SESSION_BOUTIQUE_A11Y = 'sess-ob-currency-a11y';
export const SESSION_BOUTIQUE_OTEL = 'sess-ob-otel';
export const SESSION_EMPTY_STATES = 'sess-cw-empty-states';
export const SESSION_VITE8 = 'sess-cw-vite8';
export const SESSION_RETRY_401 = 'sess-cw-retry-401';
export const SESSION_LIVE_HTTPS = 'sess-cw-live-https';
export const SESSION_PETCLINIC_BOOT35 = 'sess-pc-boot-35';
// The one scene-only task and its session (DEMO_SCENE_TASKS below): a review that calls
// Kangentic's own MCP tools, which only the task-mcp scene seeds.
export const TASK_VALIDATE = 'task-cw-validate';
export const SESSION_VALIDATE = 'sess-cw-validate';
// A design task whose agent drew a canvas and saved it with kangentic_artifact_save, which only
// the artifacts-canvas scene seeds.
export const TASK_SUBSCRIPTIONS_LAYOUT = 'task-cw-subscriptions-layout';
export const SESSION_SUBSCRIPTIONS_LAYOUT = 'sess-cw-subscriptions-layout';
/**
 * The canvas that task's agent saved in its recording, as its `artifact.json` holds it (read back
 * by scripts/lib/demo-mcp-capture.mjs, times moved to the frame clock). The web build serves its
 * files beside the viewer page (demo/vite.config.mts), and the artifacts-canvas scene seeds it.
 */
export const DEMO_SUBSCRIPTIONS_ARTIFACT = subscriptionsLayoutArtifactFixture as LocalArtifact;

/**
 * The record as it stood the moment version `number` was saved: the versions up to it, the next
 * number after it, its save time as the record's last change, and no notes waiting. The Artifacts
 * view opens on the newest version and nothing in a window's saved state names another, so a scene
 * that shows an earlier version seeds the record from before the later saves, which main wrote
 * the same way at the time.
 */
export function artifactAsOfVersion(artifact: LocalArtifact, number: number): LocalArtifact {
  const versions = artifact.versions.filter((version) => version.number <= number);
  const saved = versions.find((version) => version.number === number);
  if (!saved) throw new Error(`${artifact.id} has no v${number}`);
  if (versions.length === artifact.versions.length) return artifact;
  const { pendingPrompt: _laterNotes, published: _laterPublish, ...rest } = artifact;
  return { ...rest, versions, nextVersion: number + 1, updatedAt: saved.savedAt };
}
// The redis board's two cards with an agent on the host: a plan waiting in Planning, and the
// Executing card whose window the SSH project scene floats beside the board.
export const TASK_REDIS_SLOWLOG = 'task-rd-slowlog';
export const TASK_REDIS_EXPIRE = 'task-rd-expire';
export const SESSION_REDIS_SLOWLOG = 'sess-rd-slowlog';
export const SESSION_REDIS_EXPIRE = 'sess-rd-expire';
// A To Do card on the redis board, which a visitor's drag starts from the host's recorded boots.
export const TASK_REDIS_OBJECT_FREQ = 'task-rd-object-freq';

// The sample install is a Windows machine, as the recording machine and the mock's platform are.
const HOME = 'C:\\Users\\dev';
/** Where a task's worktree lives under its project, as the desktop lays it out. */
const WORKTREE_SUBPATH = '\\.kangentic\\worktrees\\';

export const DEMO_GROUPS: DemoProjectGroup[] = [
  // Named for the client rather than the category, which is how an agency groups a sidebar and
  // which says WHY these are grouped. "Open source" stays a category beside it: mixing the two
  // shapes is what real sidebars do, and the two repos under it are recognizable enough that
  // calling them "other" would undersell them.
  { id: GROUP_CONTOSO, name: 'Contoso', position: 0, is_collapsed: false },
  { id: GROUP_OSS, name: 'Open source', position: 1, is_collapsed: false },
];

export const DEMO_PROJECTS: DemoProject[] = [
  // The dev URL is the scaffold's own Vite port (its `dev` script, which the Command Terminal
  // recording lists); the guest page shows the scaffold's store data there, in an authored layout.
  { id: PROJECT_CONTOSO, name: 'contoso-web', path: `${HOME}\\work\\contoso-web`, github_url: 'https://github.com/contoso/contoso-web', default_agent: 'claude', group_id: GROUP_CONTOSO, position: 0, lastOpenedMinutesAgo: 2, createdDaysAgo: 140, dev_url: 'http://localhost:5173/', guest_page: 'contoso-web.html' },
  { id: PROJECT_PETCLINIC, name: 'spring-petclinic', path: `${HOME}\\oss\\spring-petclinic`, github_url: 'https://github.com/spring-projects/spring-petclinic', default_agent: 'codex', group_id: GROUP_OSS, position: 1, lastOpenedMinutesAgo: 35, createdDaysAgo: 61 },
  { id: PROJECT_BOUTIQUE, name: 'online-boutique', path: `${HOME}\\oss\\online-boutique`, github_url: 'https://github.com/GoogleCloudPlatform/microservices-demo', default_agent: 'codex', group_id: GROUP_OSS, position: 2, lastOpenedMinutesAgo: 90, createdDaysAgo: 24 },
];

/**
 * Projects only a scene adds, never the sample install, for the reason scene-only rows exist
 * (DEMO_SCENE_TASKS): a fourth project would change every sidebar, Monitor and usage figure already
 * placed, and the Knowledge Graph, the archived history and the capture matrix's history all
 * iterate DEMO_PROJECTS. The seed adds one when a scene's `rows` name a task on it, and opens the
 * frame on it.
 *
 * redis lives on a Linux host the install reaches over SSH: its agents run there, in the host's
 * folder, and this computer keeps an empty stand-in folder where main keeps one
 * (PATHS.remoteProjectShell, `<configDir>/remote-projects/<projectId>`).
 */
export const DEMO_SCENE_PROJECTS: DemoProject[] = [
  {
    id: PROJECT_REDIS, name: 'redis', path: `${HOME}\\AppData\\Roaming\\kangentic\\remote-projects\\${PROJECT_REDIS}`,
    github_url: 'https://github.com/redis/redis', default_agent: 'claude', group_id: GROUP_OSS, position: 3,
    lastOpenedMinutesAgo: 1, createdDaysAgo: 12, remote: { hostId: HOST_BUILD_SERVER, path: '/home/dev/redis' },
  },
];

/**
 * The hosts the sample install has added, seeded only alongside a scene-only project on one, so a
 * frame without one (settings-ssh among them) keeps an empty Hosts card. Build server is the Add
 * host form's own example name, signed in with My SSH config.
 */
export const DEMO_SSH_HOSTS: DemoSshHost[] = [
  { id: HOST_BUILD_SERVER, name: 'Build server', destination: 'dev@build-box', key_path: null, key_created: false, createdDaysAgo: 12, state: 'connected', stateChangedMinutesAgo: 190 },
];

/**
 * The version each agent's CLI answers with on a host, which the context bar of a session there
 * prints (the mock's `__mockHostAgentVersions`). It is the version the host's recordings ran on,
 * so the bar and the terminal's own banner agree.
 */
export const DEMO_HOST_AGENT_VERSIONS: Record<string, string> = { claude: '2.1.328' };

/**
 * The model each agent runs on a host, with its context window, as the host's recordings print
 * it (Opus 5.5 on its 200K window, where the sample install's own Claude recordings ran on Opus 5
 * with 1M). The host's sessions use it, and so does a session a visitor starts on a host project,
 * whose boot is one of those recordings.
 */
export const DEMO_HOST_AGENT_MODELS: Record<string, { model: { id: string; displayName: string }; contextWindowSize: number }> = {
  claude: { model: { id: 'claude-opus-5-5', displayName: 'Opus 5.5' }, contextWindowSize: 200000 },
};

/** The seven default lanes, mirroring src/main/db/migrations/default-data.ts. */
const DEFAULT_LANES: DemoLane[] = [
  { slug: 'todo', name: 'To Do', role: 'todo', color: '#6b7280', icon: 'layers', is_archived: false, auto_spawn: false, permission_mode: null, agent: null },
  { slug: 'planning', name: 'Planning', role: null, color: '#8b5cf6', icon: 'map', is_archived: false, auto_spawn: true, permission_mode: 'plan', agent: null },
  { slug: 'executing', name: 'Executing', role: null, color: '#3b82f6', icon: 'square-terminal', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'review', name: 'Code Review', role: null, color: '#f59e0b', icon: 'code', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'testing', name: 'Testing', role: null, color: '#06b6d4', icon: 'flask-conical', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'merge', name: 'Merge', role: null, color: '#f97316', icon: 'merge', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'done', name: 'Done', role: 'done', color: '#10b981', icon: 'circle-check-big', is_archived: true, auto_spawn: false, permission_mode: null, agent: null },
];

/** contoso-web names Claude on every auto-spawn column past Executing, the way a configured board does. */
const CONTOSO_LANES: DemoLane[] = [
  ...DEFAULT_LANES.slice(0, 3),
  ...DEFAULT_LANES.slice(3).map((lane) => (lane.auto_spawn ? { ...lane, agent: 'claude' } : lane)),
];

/** The home board's id, which a project with one board has without naming it. */
function homeBoardId(projectId: string): string {
  return `${projectId}-board`;
}

export const BOARD_CONTOSO_FEATURES = homeBoardId(PROJECT_CONTOSO);
export const BOARD_CONTOSO_BUGFIXES = 'board-cw-bugfixes';

/**
 * The named boards of each project that has more than one, home board first. contoso-web shows that
 * one project can hold two different layouts: Features is the stock seven columns, and Bugfixes
 * takes a bug from a failing test to a checked fix. A recording whose agent reads this board through
 * `kangentic_*` prints the board names, so a change here means recording those again.
 */
export const DEMO_BOARDS_BY_PROJECT: Record<string, Array<{ id: string; name: string }>> = {
  [PROJECT_CONTOSO]: [
    { id: BOARD_CONTOSO_FEATURES, name: 'Features' },
    { id: BOARD_CONTOSO_BUGFIXES, name: 'Bugfixes' },
  ],
};

/**
 * Bugfixes shares To Do and Done with Features and nothing else: no name, color or icon of the four
 * between appears there (tests/unit/demo-board-layouts.test.ts). The purposes are descriptions and
 * not automations, because a card dragged here replays a boot recorded with the plain task prompt.
 * Diagnose is a plan mode column, since it reads code and changes none. Every column that starts an
 * agent names Claude, as Features' do.
 */
const BUGFIXES_LANES: DemoLane[] = [
  { ...DEFAULT_LANES[0], slug: 'bugfixes-todo' },
  { slug: 'bugfixes-reproduce', name: 'Reproduce', description: 'Write a failing test that shows the bug.', role: null, color: '#ec4899', icon: 'bug', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'bugfixes-diagnose', name: 'Diagnose', description: 'Find the root cause before changing code.', role: null, color: '#a16207', icon: 'stethoscope', is_archived: false, auto_spawn: true, permission_mode: 'plan', agent: null },
  { slug: 'bugfixes-fix', name: 'Fix', description: 'Make the smallest change that turns the failing test green.', role: null, color: '#84cc16', icon: 'wrench', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { slug: 'bugfixes-verify', name: 'Verify', description: 'Review the diff, run the full suite, and check the original report again.', role: null, color: '#d946ef', icon: 'clipboard-check', is_archived: false, auto_spawn: true, permission_mode: null, agent: null },
  { ...DEFAULT_LANES[DEFAULT_LANES.length - 1], slug: 'bugfixes-done' },
].map((lane) => ({ ...lane, board: BOARD_CONTOSO_BUGFIXES, agent: lane.auto_spawn ? 'claude' : null }));

/** Every column of each project, its home board's first. `demoLanesByBoard` splits them by board. */
export const DEMO_LANES_BY_PROJECT: Record<string, DemoLane[]> = {
  [PROJECT_CONTOSO]: [...CONTOSO_LANES, ...BUGFIXES_LANES],
  [PROJECT_PETCLINIC]: DEFAULT_LANES,
  [PROJECT_BOUTIQUE]: DEFAULT_LANES,
  [PROJECT_REDIS]: DEFAULT_LANES,
};

/**
 * The id the seed gives a column, from its project and its slug. Exported because a scene that
 * patches a column names one, and a scene's `__mock*` seed gets none of the id validation a
 * `tasks` or `sessions` patch gets (`tests/unit/scene-registry.test.ts`). A typo'd id fails
 * SILENTLY in the worst way available here: the dialog still opens, the slot still reads "Add
 * automation", the ready selector still resolves, and the alt written from that frame is wrong.
 * The registry test resolves every seeded id through this function, so the formula has one home
 * and the guard cannot drift from what the seed actually writes.
 */
export function demoLaneId(projectId: string, slug: string): string {
  return `lane-${projectId.replace(/^proj-/, '')}-${slug}`;
}

/** A project's columns split by board, in board order. A column's position is its place in its own board. */
export function demoLanesByBoard(projectId: string): Array<{ boardId: string; lanes: DemoLane[] }> {
  const boards: Array<{ boardId: string; lanes: DemoLane[] }> = [];
  for (const lane of DEMO_LANES_BY_PROJECT[projectId] ?? []) {
    const boardId = lane.board ?? homeBoardId(projectId);
    const board = boards.find((candidate) => candidate.boardId === boardId);
    if (board) board.lanes.push(lane);
    else boards.push({ boardId, lanes: [lane] });
  }
  return boards;
}

/** Every column id the sample install seeds, for that guard. */
export function demoLaneIds(): string[] {
  return Object.entries(DEMO_LANES_BY_PROJECT).flatMap(
    ([projectId, lanes]) => lanes.map((lane) => demoLaneId(projectId, lane.slug)),
  );
}

/**
 * The step track a Monitor row carries for a plain task in each column, keyed by column id. Main's
 * snapshot (monitor-aggregator.ts) computes it with these same three functions. A plain task's
 * track depends only on its board and its column, so one per column covers every row the sample
 * install seeds and every column a timeline moves a card into.
 */
export function demoMonitorTracksByLane(): Record<string, MonitorRowTrack> {
  const tracks: Record<string, MonitorRowTrack> = {};
  for (const projectId of Object.keys(DEMO_LANES_BY_PROJECT)) {
    for (const { lanes } of demoLanesByBoard(projectId)) {
      const columns: StepColumn[] = lanes.map((lane, index) => ({
        id: demoLaneId(projectId, lane.slug), name: lane.name, color: lane.color, icon: lane.icon,
        role: lane.role, position: index, is_archived: lane.is_archived, is_ghost: false,
      }));
      const ends = boardEnds(columns);
      for (const column of columns) {
        const plainTask = {
          swimlane_id: column.id, archived_at: null,
          route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [],
        };
        tracks[column.id] = { steps: routeSteps(columns, plainTask), ends, place: taskPlace(columns, plainTask) };
      }
    }
  }
  return tracks;
}

/**
 * A label is coloured only when the colour changes what the reader does about it: something is
 * broken (red) or something is slow (amber). Everything else classifies the work rather than
 * flagging it, so it takes one muted slate and stays quiet.
 *
 * This is deliberately not a colour per label. Twelve saturated hues put seven of them on the
 * contoso board at once, which reads as decoration rather than as a team's convention, and a
 * board that looks decorated is the first thing a viewer distrusts about a demo. A new label
 * joins the slate group unless it means broken or slow.
 */
/*
 * A label carries ONE hex, and the frame ships a dark default theme and a light one (the site
 * embeds theme=sand), so each colour is judged on its WORST contrast across the two rather than on
 * how it looks in whichever was opened last. There is a hard ceiling on that: a single colour
 * cannot clear 4.5 against both a near-black and a near-white ground, because the luminance that
 * maximises the worse side lands at about 4.07 for both. So these are chosen to sit as close to
 * that ceiling as a recognizable palette step allows, and 4.5 is not reachable by any hex.
 *
 * Measured against #18181b and #faf7f2, worst of the two: defect 3.96, risk 3.92, build 3.53,
 * neutral 3.72. A colour also has to survive a SECOND test that contrast cannot see. The board
 * already means something by most of the spectrum: emerald #34d399 is a working agent, honey
 * #e3b341 is a session that needs you, the default priority badges take yellow #eab308, orange
 * #f97316 and red #ef4444, the seven swimlane accents run violet through emerald, and the usage
 * dashboard adds six chart series. A label colour landing near any of those reads as a status
 * the user then has to unlearn, so each is also scored on CIE76 distance from every one of them.
 *
 * Four candidates were rejected on that second test after passing the first, and two of them were
 * the colours this board shipped with. Red-600 for bug sat 11 from the Urgent priority badge,
 * close enough that the backlog table rendered an orange High badge and a red bug pill in one row
 * with nothing between them but the title. Amber-700 for perf sat 24 from the High badge.
 * Purple-500 sat 10 from the Planning column and cyan-600 sat 15 from the Testing column, which
 * is the pair a card sits directly beneath. Teal-600 sat 20 from the chart green and 34 from the
 * working spinner, the one confusion a board full of green activity cannot afford.
 *
 * Sweeping hue, saturation and lightness for colours that clear 3.45 on both grounds AND stay 30
 * or more from every reserved colour leaves two windows: magenta through rose, and a warm band
 * that is open only at low saturation, because every reserved colour there is a bright signal.
 * Hence a plum family at 22 percent saturation, plus one warm step from the second window.
 *
 * The family holds two steps and no more. Both grounds have to stay legible, which pins lightness
 * near 50 percent, so there is no room for a light and a dark step of one colour and hue is the
 * only axis left. At 36 percent saturation two steps sit 32 apart and read as two colours; at the
 * softness this board wants they collapse to 17, and below 28 percent no pair in the family
 * clears 26 at all. So defect and risk are deliberately siblings (17), which is the honest way to
 * show that the labels sharing them are related, while build stands apart from both (37 and 51)
 * and from neutral (36).
 */
const LABEL_DEFECT = '#a4647d';
const LABEL_RISK = '#9c6398';
const LABEL_BUILD = '#94815f';
const LABEL_NEUTRAL = '#64748b';

export const DEMO_LABEL_COLORS: Record<string, string> = {
  bug: LABEL_DEFECT,
  security: LABEL_RISK,
  a11y: LABEL_RISK,
  perf: LABEL_DEFECT,
  feature: LABEL_BUILD,
  refactor: LABEL_NEUTRAL,
  tests: LABEL_NEUTRAL,
  design: LABEL_NEUTRAL,
  docs: LABEL_NEUTRAL,
};

function worktree(projectPath: string, folder: string | null): string | null {
  return folder ? `${projectPath}${WORKTREE_SUBPATH}${folder}` : null;
}

// ---------------------------------------------------------------- tasks
const CONTOSO = `${HOME}\\work\\contoso-web`;
const PETCLINIC = `${HOME}\\oss\\spring-petclinic`;
const BOUTIQUE = `${HOME}\\oss\\online-boutique`;

/** The boards' own tasks, live and archived, which the scenes and recordings are built around. */
const DEMO_BOARD_TASKS: DemoTask[] = [
  // contoso-web
  { id: TASK_AUTH, projectId: PROJECT_CONTOSO, display_id: 1, title: 'Add user auth flow', description: 'Implement OAuth2 login with GitHub and Google providers', lane: 'todo', position: 0, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['feature', 'security'], priority: 2, attachment_count: 1, createdDaysAgo: 3, updatedMinutesAgo: 340 },
  { id: TASK_API_ERRORS, projectId: PROJECT_CONTOSO, display_id: 2, title: 'Refactor API error handling', description: 'Standardize error responses and add error codes', lane: 'todo', position: 1, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['refactor'], priority: 1, attachment_count: 0, createdDaysAgo: 5, updatedMinutesAgo: 1500 },
  { id: TASK_WEBSOCKET, projectId: PROJECT_CONTOSO, display_id: 3, title: 'Fix WebSocket reconnection', description: 'Handle dropped connections with exponential backoff', lane: 'bugfixes-diagnose', position: 0, agent: 'claude', session_id: SESSION_WEBSOCKET, worktree_folder: 'fix-websocket-abc123', branch_name: 'fix-websocket-reconnection', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['bug'], priority: 3, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 4 },
  { id: TASK_MIDDLEWARE, projectId: PROJECT_CONTOSO, display_id: 4, title: 'Extract auth middleware', description: 'Move auth logic into reusable Express middleware', lane: 'executing', position: 0, agent: 'claude', session_id: SESSION_MIDDLEWARE, worktree_folder: 'auth-middleware-def456', branch_name: 'extract-auth-middleware', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['refactor'], priority: 2, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 1 },
  { id: TASK_API_CLIENT, projectId: PROJECT_CONTOSO, display_id: 5, title: 'Generate API client types', description: 'Request and response interfaces for every route in server/routes.ts, and apiFetch generic over them', lane: 'executing', position: 1, agent: 'claude', session_id: SESSION_API_CLIENT, worktree_folder: 'api-types-ghi789', branch_name: 'generate-api-types', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 1, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 12 },
  { id: 'task-cw-empty-states', projectId: PROJECT_CONTOSO, display_id: 8, title: 'Onboarding empty states', description: 'First-run screens for the dashboard, projects, and billing pages before any data exists', lane: 'planning', position: 0, agent: null, session_id: SESSION_EMPTY_STATES, worktree_folder: 'empty-states-stu901', branch_name: 'onboarding-empty-states', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['design'], priority: 2, attachment_count: 3, createdDaysAgo: 4, updatedMinutesAgo: 95 },
  { id: TASK_RATE_LIMIT, projectId: PROJECT_CONTOSO, display_id: 6, title: 'Add rate limiting', description: 'Implement per-user rate limiting on API endpoints', lane: 'review', position: 0, agent: 'copilot', session_id: SESSION_RATE_LIMIT, worktree_folder: 'rate-limit-jkl012', branch_name: 'add-rate-limiting', pr_number: 42, pr_url: 'https://github.com/contoso/contoso-web/pull/42', pr_state: 'open', pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 2, attachment_count: 0, createdDaysAgo: 3, updatedMinutesAgo: 22, issue_links: [{ url: 'https://github.com/contoso/contoso-web/issues/29', tracker: 'github', issue_id: '29', display_id: '#29', repository: 'contoso/contoso-web', title: 'Public API has no request limits' }] },
  { id: 'task-cw-integration', projectId: PROJECT_CONTOSO, display_id: 7, title: 'Integration test coverage', description: 'Add integration tests for auth and billing flows', lane: 'testing', position: 0, agent: 'cursor', session_id: SESSION_INTEGRATION, worktree_folder: 'integration-tests-mno345', branch_name: 'integration-tests', pr_number: 38, pr_url: 'https://github.com/contoso/contoso-web/pull/38', pr_state: 'open', pr_merge_readiness: 'failing', base_branch: 'main', labels: ['tests'], priority: 1, attachment_count: 0, createdDaysAgo: 4, updatedMinutesAgo: 6 },
  { id: 'task-cw-vite8', projectId: PROJECT_CONTOSO, display_id: 9, title: 'Upgrade to Vite 8', description: 'Move the build to Vite 8 and drop the legacy Rollup plugins', lane: 'merge', position: 0, agent: null, session_id: SESSION_VITE8, worktree_folder: 'vite-8-pqr678', branch_name: 'upgrade-vite-8', pr_number: 45, pr_url: 'https://github.com/contoso/contoso-web/pull/45', pr_state: 'open', pr_merge_readiness: 'ready', base_branch: 'main', labels: [], priority: 1, attachment_count: 0, createdDaysAgo: 6, updatedMinutesAgo: 48 },
  { id: 'task-cw-done-deploy', projectId: PROJECT_CONTOSO, display_id: 10, title: 'Set up CI/CD pipeline', description: 'GitHub Actions for build, test, deploy', lane: 'done', position: 0, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'setup-cicd', pr_number: 31, pr_url: 'https://github.com/contoso/contoso-web/pull/31', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 0, attachment_count: 0, createdDaysAgo: 12, updatedMinutesAgo: 4300, archivedDaysAgo: 3 },
  { id: TASK_SCHEMA, projectId: PROJECT_CONTOSO, display_id: 11, title: 'Database schema migration', description: 'Add billing tables and indexes', lane: 'done', position: 1, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'billing-schema', pr_number: 35, pr_url: 'https://github.com/contoso/contoso-web/pull/35', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 0, attachment_count: 0, createdDaysAgo: 10, updatedMinutesAgo: 2900, archivedDaysAgo: 2 },
  { id: TASK_LOGGING, projectId: PROJECT_CONTOSO, display_id: 12, title: 'Structured logging', description: 'Replace console.log with pino structured logging', lane: 'done', position: 2, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'structured-logging', pr_number: 37, pr_url: 'https://github.com/contoso/contoso-web/pull/37', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: ['refactor'], priority: 0, attachment_count: 0, createdDaysAgo: 8, updatedMinutesAgo: 1450, archivedDaysAgo: 1 },

  // Three bugs that are in the repo the matrix records against (scripts/demo-repos/contoso-web), on
  // the Bugfixes board beside Fix WebSocket reconnection.
  { id: 'task-cw-load-error', projectId: PROJECT_CONTOSO, display_id: 13, title: 'Failed load shows 0 subscriptions', description: 'When the request fails, App.tsx sets the error status but never shows it, so the page reads 0 subscriptions', lane: 'bugfixes-todo', position: 0, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['bug'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 310 },
  { id: 'task-cw-retry-401', projectId: PROJECT_CONTOSO, display_id: 14, title: 'apiFetch retries a rejected token', description: 'A 401 is retried three times with backoff, so an expired session waits over a second before it fails', lane: 'bugfixes-reproduce', position: 0, agent: null, session_id: SESSION_RETRY_401, worktree_folder: 'retry-401-vwx234', branch_name: 'no-retry-on-401', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['bug'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 14 },
  { id: 'task-cw-live-https', projectId: PROJECT_CONTOSO, display_id: 15, title: 'Live updates blocked over HTTPS', description: 'App.tsx always opens a ws:// socket, which browsers block as mixed content on an https page', lane: 'bugfixes-fix', position: 0, agent: null, session_id: SESSION_LIVE_HTTPS, worktree_folder: 'live-https-yzb890', branch_name: 'live-updates-over-https', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['bug'], priority: 3, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 6 },

  // spring-petclinic
  { id: 'task-pc-vets-paging', projectId: PROJECT_PETCLINIC, display_id: 1, title: 'Add pagination to the vets list', description: 'The /vets page renders every vet; page it like the owners list and keep the JSON endpoint stable', lane: 'todo', position: 0, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['feature'], priority: 1, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 600 },
  { id: 'task-pc-layout-dialect', projectId: PROJECT_PETCLINIC, display_id: 2, title: 'Replace Thymeleaf fragments with the layout dialect', description: 'Every template repeats the header and footer fragments; move to one layout', lane: 'todo', position: 1, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['refactor'], priority: 0, attachment_count: 0, createdDaysAgo: 7, updatedMinutesAgo: 2100 },
  { id: 'task-pc-testcontainers', projectId: PROJECT_PETCLINIC, display_id: 3, title: 'Migrate integration tests to Testcontainers', description: 'Replace the MySQL and Postgres docker-compose profiles in the integration tests with Testcontainers', lane: 'planning', position: 0, agent: 'codex', session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['tests'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 3 },
  { id: 'task-pc-flaky-tests', projectId: PROJECT_PETCLINIC, display_id: 4, title: 'Fix flaky PetClinicIntegrationTests on MySQL', description: 'testOwnerDetails fails one run in ten on the MySQL profile; suspect the visit ordering', lane: 'executing', position: 0, agent: 'codex', session_id: SESSION_PETCLINIC_FLAKY, worktree_folder: 'flaky-mysql-9b8c7d', branch_name: 'fix-flaky-mysql-integration', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['bug'], priority: 3, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 2 },
  { id: 'task-pc-owner-search', projectId: PROJECT_PETCLINIC, display_id: 5, title: 'Add owner search by phone number', description: 'The find-owners form only searches last name; add a telephone field and a repository query', lane: 'executing', position: 1, agent: 'gemini', session_id: SESSION_PETCLINIC_SEARCH, worktree_folder: 'owner-phone-search-1e2d3c', branch_name: 'owner-search-by-phone', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 1, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 9 },
  { id: 'task-pc-boot-35', projectId: PROJECT_PETCLINIC, display_id: 6, title: 'Upgrade the toolchain to Java 25', description: 'java.version in pom.xml, the GitHub Actions matrix, and the Dockerfile base image', lane: 'review', position: 0, agent: 'claude', session_id: SESSION_PETCLINIC_BOOT35, worktree_folder: 'java-25-7a6b5c', branch_name: 'java-25-toolchain', pr_number: 1412, pr_url: 'https://github.com/spring-projects/spring-petclinic/pull/1412', pr_state: 'draft', pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 2, attachment_count: 0, createdDaysAgo: 3, updatedMinutesAgo: 130 },
  { id: 'task-pc-caffeine', projectId: PROJECT_PETCLINIC, display_id: 7, title: 'Cache vets with Caffeine instead of JCache', description: 'Drop the JCache config in favour of the Caffeine starter; keep the cache name so the actuator view stays', lane: 'testing', position: 0, agent: 'opencode', session_id: SESSION_PETCLINIC_CACHE, worktree_folder: 'caffeine-cache-3c4d5e', branch_name: 'vets-cache-caffeine', pr_number: 1408, pr_url: 'https://github.com/spring-projects/spring-petclinic/pull/1408', pr_state: 'open', pr_merge_readiness: null, base_branch: 'main', labels: ['perf'], priority: 1, attachment_count: 0, createdDaysAgo: 4, updatedMinutesAgo: 17 },
  { id: 'task-pc-done-java21', projectId: PROJECT_PETCLINIC, display_id: 8, title: 'Bump Java to 21', description: 'Toolchain, CI matrix, and the Dockerfile base image', lane: 'done', position: 0, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'java-21', pr_number: 1391, pr_url: 'https://github.com/spring-projects/spring-petclinic/pull/1391', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 0, attachment_count: 0, createdDaysAgo: 14, updatedMinutesAgo: 8600, archivedDaysAgo: 5 },
  { id: 'task-pc-done-postgres', projectId: PROJECT_PETCLINIC, display_id: 9, title: 'Add a Postgres profile', description: 'application-postgres.properties plus the docker-compose service', lane: 'done', position: 1, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'postgres-profile', pr_number: 1397, pr_url: 'https://github.com/spring-projects/spring-petclinic/pull/1397', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 0, attachment_count: 0, createdDaysAgo: 11, updatedMinutesAgo: 7200, archivedDaysAgo: 4 },

  // online-boutique
  { id: 'task-ob-checkout-retry', projectId: PROJECT_BOUTIQUE, display_id: 1, title: 'Add retry with backoff to checkoutservice gRPC calls', description: 'PlaceOrder fails hard when paymentservice restarts; wrap the client calls with a bounded exponential retry', lane: 'todo', position: 0, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['bug'], priority: 3, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 400 },
  { id: 'task-ob-locust', projectId: PROJECT_BOUTIQUE, display_id: 2, title: 'Locust load profile for cartservice', description: 'Extend loadgenerator with a cart-heavy scenario so the Redis change can be measured', lane: 'todo', position: 1, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['perf'], priority: 1, attachment_count: 0, createdDaysAgo: 3, updatedMinutesAgo: 1900 },
  { id: 'task-ob-py313', projectId: PROJECT_BOUTIQUE, display_id: 3, title: 'Move recommendationservice to Python 3.13', description: 'Base image, grpcio pin, and the profiler dependency that has no 3.13 wheel yet', lane: 'planning', position: 0, agent: 'codex', session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: [], priority: 1, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 240 },
  { id: 'task-ob-redis-ttl', projectId: PROJECT_BOUTIQUE, display_id: 4, title: 'cartservice: expire abandoned carts in Redis', description: 'Carts never expire; set a TTL on write and refresh it on read so the memory store stops growing', lane: 'executing', position: 0, agent: 'codex', session_id: SESSION_BOUTIQUE_REDIS, worktree_folder: 'cart-ttl-8d9e0f', branch_name: 'cartservice-redis-ttl', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['bug', 'perf'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 5 },
  { id: 'task-ob-mtls', projectId: PROJECT_BOUTIQUE, display_id: 5, title: 'Istio strict mTLS for the frontend namespace', description: 'PeerAuthentication in STRICT mode plus the DestinationRules the frontend needs to keep talking to the services', lane: 'executing', position: 1, agent: 'opencode', session_id: SESSION_BOUTIQUE_MTLS, worktree_folder: 'istio-mtls-2b3c4d', branch_name: 'istio-strict-mtls', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['security'], priority: 2, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 41 },
  { id: 'task-ob-currency-a11y', projectId: PROJECT_BOUTIQUE, display_id: 6, title: 'Frontend: currency selector keyboard and screen-reader support', description: 'The header currency dropdown is a styled div; make it a real select with a label', lane: 'review', position: 0, agent: 'copilot', session_id: SESSION_BOUTIQUE_A11Y, worktree_folder: 'currency-a11y-5e6f7a', branch_name: 'frontend-currency-a11y', pr_number: 2941, pr_url: 'https://github.com/GoogleCloudPlatform/microservices-demo/pull/2941', pr_state: 'open', pr_merge_readiness: 'conflicting', base_branch: 'main', labels: ['a11y'], priority: 1, attachment_count: 0, createdDaysAgo: 3, updatedMinutesAgo: 75 },
  { id: 'task-ob-otel', projectId: PROJECT_BOUTIQUE, display_id: 7, title: 'OpenTelemetry traces for shippingservice', description: 'Instrument the gRPC server with the otel Go SDK and export to the collector already in the cluster', lane: 'testing', position: 0, agent: 'codex', session_id: SESSION_BOUTIQUE_OTEL, worktree_folder: 'otel-shipping-6f7a8b', branch_name: 'shippingservice-otel', pr_number: 2937, pr_url: 'https://github.com/GoogleCloudPlatform/microservices-demo/pull/2937', pr_state: 'open', pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 1, attachment_count: 0, createdDaysAgo: 4, updatedMinutesAgo: 30 },
  { id: 'task-ob-done-go124', projectId: PROJECT_BOUTIQUE, display_id: 8, title: 'Bump Go to 1.24 across services', description: 'go.mod, the Dockerfiles, and the release workflow', lane: 'done', position: 0, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'go-1-24', pr_number: 2921, pr_url: 'https://github.com/GoogleCloudPlatform/microservices-demo/pull/2921', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 0, attachment_count: 0, createdDaysAgo: 9, updatedMinutesAgo: 5800, archivedDaysAgo: 3 },
  { id: 'task-ob-done-skaffold', projectId: PROJECT_BOUTIQUE, display_id: 9, title: 'Update the Skaffold profiles for the new registry', description: 'Image names in the manifests and the kustomize overlays, from gcr.io/google-samples to us-central1-docker.pkg.dev/google-samples/microservices-demo', lane: 'done', position: 1, agent: 'claude', session_id: null, worktree_folder: null, branch_name: 'skaffold-registry', pr_number: 2915, pr_url: 'https://github.com/GoogleCloudPlatform/microservices-demo/pull/2915', pr_state: 'merged', pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 0, attachment_count: 0, createdDaysAgo: 12, updatedMinutesAgo: 9000, archivedDaysAgo: 6 },
];

/** One older Done task, as fixtures/demo/archived/history.json lists it. */
interface DemoHistoryEntry {
  id: string;
  project: string;
  title: string;
  description: string;
  archivedDaysAgo: number;
  /** The upstream sample's own commit this task is, and its parent, which the run starts from. */
  upstream: { commit: string; parent: string; pr: number | null } | null;
}

/**
 * The archived-task history file. Not `DemoHistory`, the exported git history above: two
 * interfaces of one name in a module merge into a single type that is neither.
 */
interface DemoArchivedHistory {
  model: string;
  effort: string;
  tasks: DemoHistoryEntry[];
}

/** The install's older history, whose runs give the Knowledge Graph its depth. */
export const DEMO_HISTORY = historyFixture as DemoArchivedHistory;

/**
 * The history as Done task rows, archived on their fixture dates. Each project's history takes
 * ticket numbers after its board tasks', oldest first, so no card on a board changes number; the
 * cost is that an old task carries a higher number than a newer live one. An upstream task links
 * the sample's own merged pull request when its commit names one.
 */
function demoHistoryTasks(boardTasks: DemoTask[]): DemoTask[] {
  const rows: DemoTask[] = [];
  for (const project of DEMO_PROJECTS) {
    const ownBoard = boardTasks.filter((task) => task.projectId === project.id);
    let nextDisplayId = Math.max(0, ...ownBoard.map((task) => task.display_id)) + 1;
    let nextPosition = ownBoard.filter((task) => task.lane === 'done').length;
    const entries = DEMO_HISTORY.tasks
      .filter((entry) => entry.project === project.name)
      .sort((left, right) => right.archivedDaysAgo - left.archivedDaysAgo);
    for (const entry of entries) {
      const pr = entry.upstream?.pr ?? null;
      rows.push({
        id: entry.id, projectId: project.id, display_id: nextDisplayId++, title: entry.title, description: entry.description,
        lane: 'done', position: nextPosition++, agent: 'claude', session_id: null, worktree_folder: null,
        branch_name: taskSlugOf(entry.id),
        pr_number: pr, pr_url: pr && project.github_url ? `${project.github_url}/pull/${pr}` : null, pr_state: pr ? 'merged' : null,
        pr_merge_readiness: null, base_branch: 'main', labels: [], priority: 0, attachment_count: 0,
        createdDaysAgo: entry.archivedDaysAgo + 1, updatedMinutesAgo: entry.archivedDaysAgo * 1440, archivedDaysAgo: entry.archivedDaysAgo,
      });
    }
  }
  return rows;
}

export const DEMO_TASKS: DemoTask[] = [...DEMO_BOARD_TASKS, ...demoHistoryTasks(DEMO_BOARD_TASKS)];

// ---------------------------------------------------------------- sessions
// The models the recordings were made on, named the way each CLI prints them.
const OPUS = { id: 'claude-opus-5', displayName: 'Opus 5 (1M)' };
const CODEX = { id: 'gpt-5.5', displayName: 'GPT-5.5' };
const GEMINI = { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash' };
const OPENCODE = { id: 'opencode/big-pickle', displayName: 'Big Pickle' };
const COPILOT = { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna' };
// Cursor and Gemini both run their session on a router rather than a named model, and print that
// router ("Auto") in their own status line. Kangentic does not show a router: it reads the model
// the router RESOLVED to, from Cursor's init event and Gemini's session history, so a card names a
// real model. These are the two the recordings' context windows fit, 1M each: gemini-3-flash is
// the Flash tier in resolveGeminiContextWindowSize (Pro is 2M), and the Cursor id and its display
// string are as "cursor-agent --list-models" prints them, which is Sonnet-first, not 4.5-first.
const CURSOR = { id: 'claude-4.5-sonnet', displayName: 'Claude Sonnet 4.5' };
/** The model a fresh spawn of each agent runs on, for the context bar of a session a visitor starts. */
const MODEL_BY_AGENT: Record<string, { id: string; displayName: string }> = { claude: OPUS, codex: CODEX, gemini: GEMINI, opencode: OPENCODE, copilot: COPILOT, cursor: CURSOR };
/**
 * The model ids a scene's column patches name, so each is spelled once. Opus 5 and GPT-5.5 are
 * what the recordings ran on; Sonnet 5 is a column choice (the build step of a board that plans
 * on Opus, as this repo's own kangentic.json does), not a recorded session.
 */
export const DEMO_COLUMN_MODELS = { opus: OPUS.id, sonnet: 'claude-sonnet-5', codex: CODEX.id } as const;
/** Claude's model list: the two ids the columns name, plus the Haiku its picker lists beside them. */
const CLAUDE_MODELS = [DEMO_COLUMN_MODELS.opus, DEMO_COLUMN_MODELS.sonnet, 'claude-haiku-4-5'];
/**
 * The floating aliases Claude's picker probe derives for that list, one per family, each naming
 * the version it ran at recording time. The Model fields list them in a "Latest" group.
 */
const CLAUDE_ALIASES = [
  { id: 'opus', resolvesTo: DEMO_COLUMN_MODELS.opus },
  { id: 'sonnet', resolvesTo: DEMO_COLUMN_MODELS.sonnet },
  { id: 'haiku', resolvesTo: 'claude-haiku-4-5' },
];
/** The mock's global default, which a lane with no permission mode of its own spawns in. */
const DEFAULT_PERMISSION_MODE = 'acceptEdits';

export const DEMO_SESSIONS: DemoSession[] = [
  { id: SESSION_WEBSOCKET, taskId: 'task-cw-websocket', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 14, model: OPUS, effort: 'medium', permissionMode: 'plan', contextPercent: 12, contextWindowSize: 1000000, costUsd: 0.42, durationMinutes: 14, peek: ['Read src/lib/websocket.ts, src/App.tsx', 'Claude has written up a plan and is ready to execute'], events: [{ minutesAgo: 2, tool: 'Read', detail: 'src/lib/websocket.ts' }, { minutesAgo: 1, tool: 'Grep', detail: 'websocket' }, { minutesAgo: 0.3, tool: 'ExitPlanMode', detail: 'Plan ready for approval' }], rateLimits: true },
  { id: SESSION_MIDDLEWARE, taskId: TASK_MIDDLEWARE, projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'thinking', startedMinutesAgo: 47, model: OPUS, effort: 'high', permissionMode: 'acceptEdits', contextPercent: 53, contextWindowSize: 1000000, costUsd: 2.47, durationMinutes: 47, peek: ['Write server/middleware/auth.ts', 'Edit server/routes.ts', 'Bash npm test'], events: [{ minutesAgo: 6, tool: 'Read', detail: 'server/routes.ts' }, { minutesAgo: 4, tool: 'Write', detail: 'server/middleware/auth.ts' }, { minutesAgo: 2, tool: 'Edit', detail: 'server/routes.ts' }, { minutesAgo: 0.5, tool: 'Bash', detail: 'npm test' }], rateLimits: true },
  // A 25 s tail, so the board flips this card from working to needs-you inside the first 30 s of
  // every loop=1 cycle: the agent's last stretch is its final think, then the "Done." summary lands
  // and the turn ends. The open frame in its recording is cut at the same tail.
  { id: SESSION_API_CLIENT, taskId: 'task-cw-api-client', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'thinking', liveTailMs: 25000, startedMinutesAgo: 88, model: OPUS, effort: 'high', permissionMode: 'acceptEdits', contextPercent: 65, contextWindowSize: 1000000, costUsd: 2.87, durationMinutes: 88, peek: ['Write src/types/api.ts', 'Edit src/lib/http-client.ts', 'Bash npm run typecheck'], events: [{ minutesAgo: 4, tool: 'Write', detail: 'src/types/api.ts' }, { minutesAgo: 2, tool: 'Edit', detail: 'src/lib/http-client.ts' }, { minutesAgo: 0.5, tool: 'Bash', detail: 'npm run typecheck' }] },
  { id: SESSION_RATE_LIMIT, taskId: 'task-cw-rate-limit', projectId: PROJECT_CONTOSO, agent: 'copilot', status: 'running', activity: 'idle', startedMinutesAgo: 130, model: COPILOT, effort: null, permissionMode: 'acceptEdits', contextPercent: 51, contextWindowSize: 1000000, costUsd: 4.15, durationMinutes: 130, peek: ['Read server/rate-limit.ts', 'Edit server/rate-limit.ts', 'Bash npm test'], events: [{ minutesAgo: 24, tool: 'Read', detail: 'server/rate-limit.ts' }, { minutesAgo: 22, tool: 'Edit', detail: 'server/rate-limit.ts' }, { minutesAgo: 20, tool: 'Bash', detail: 'npm test' }], isolated: true },
  { id: SESSION_INTEGRATION, taskId: 'task-cw-integration', projectId: PROJECT_CONTOSO, agent: 'cursor', status: 'running', activity: 'idle', startedMinutesAgo: 26, model: CURSOR, effort: null, permissionMode: 'acceptEdits', contextPercent: 9, contextWindowSize: 1000000, costUsd: 0.78, durationMinutes: 26, peek: ['Read server/routes.ts', 'Write tests/auth.integration.test.ts'], events: [{ minutesAgo: 3, tool: 'Read', detail: 'server/routes.ts' }, { minutesAgo: 1, tool: 'Write', detail: 'tests/auth.integration.test.ts' }] },
  { id: SESSION_CONTOSO_TERMINAL, taskId: null, projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'idle', startedMinutesAgo: 9, model: OPUS, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 4, contextWindowSize: 1000000, costUsd: 0.06, durationMinutes: 9, peek: ['Summarize what this repository does', 'Baked for 13s'], events: [], transient: true, commandTerminalSlot: 'slot-1', commandTerminalBranch: 'main' },
  { id: SESSION_EMPTY_STATES, taskId: 'task-cw-empty-states', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 98, model: OPUS, effort: 'medium', permissionMode: 'plan', contextPercent: 16, contextWindowSize: 1000000, costUsd: 0.38, durationMinutes: 98, peek: ['Read src/App.tsx', 'Claude has written up a plan and is ready to execute'], events: [{ minutesAgo: 12, tool: 'Read', detail: 'src/App.tsx' }, { minutesAgo: 9, tool: 'Grep', detail: 'empty' }, { minutesAgo: 6, tool: 'ExitPlanMode', detail: 'Plan ready for approval' }], rateLimits: true },
  { id: SESSION_VITE8, taskId: 'task-cw-vite8', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 51, model: OPUS, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 31, contextWindowSize: 1000000, costUsd: 1.05, durationMinutes: 51, peek: ['Bash npx tsc --noEmit', 'Claude wants to fetch content from vitest.dev'], events: [{ minutesAgo: 14, tool: 'Read', detail: 'package.json' }, { minutesAgo: 6, tool: 'Bash', detail: 'npx tsc --noEmit' }, { minutesAgo: 2, tool: 'WebFetch', detail: 'https://vitest.dev/guide/migration.html' }] },
  { id: SESSION_RETRY_401, taskId: 'task-cw-retry-401', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'idle', startedMinutesAgo: 18, model: OPUS, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 5, contextWindowSize: 1000000, costUsd: 0.41, durationMinutes: 18, peek: ['Write tests/http-client.test.ts', 'Bash npm test'], events: [{ minutesAgo: 16, tool: 'Read', detail: 'src/lib/http-client.ts' }, { minutesAgo: 15, tool: 'Write', detail: 'tests/http-client.test.ts' }, { minutesAgo: 14, tool: 'Bash', detail: 'npm test' }] },
  // The run took 29 s. A 20 s tail opens it still reading, so the edit and the test run land live.
  { id: SESSION_LIVE_HTTPS, taskId: 'task-cw-live-https', projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'thinking', liveTailMs: 20000, startedMinutesAgo: 11, model: OPUS, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 7, contextWindowSize: 1000000, costUsd: 0.6, durationMinutes: 11, peek: ['Read src/App.tsx', 'Bash ls src tests'], events: [{ minutesAgo: 1, tool: 'Grep', detail: 'ws://' }, { minutesAgo: 0.5, tool: 'Read', detail: 'src/App.tsx' }] },

  { id: SESSION_PETCLINIC_FLAKY, taskId: 'task-pc-flaky-tests', projectId: PROJECT_PETCLINIC, agent: 'codex', status: 'running', activity: 'thinking', startedMinutesAgo: 21, model: CODEX, effort: 'high', permissionMode: 'bypassPermissions', contextPercent: 34, contextWindowSize: 400000, costUsd: 0.91, durationMinutes: 21, peek: ['Read PetClinicIntegrationTests.java', 'rg -n @OrderBy src/main/java'], events: [{ minutesAgo: 8, tool: 'Read', detail: 'src/test/java/org/springframework/samples/petclinic/PetClinicIntegrationTests.java' }, { minutesAgo: 2, tool: 'Bash', detail: 'rg -n "@OrderBy\\(" src/main/java' }] },
  { id: SESSION_PETCLINIC_SEARCH, taskId: 'task-pc-owner-search', projectId: PROJECT_PETCLINIC, agent: 'gemini', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 39, model: GEMINI, effort: null, permissionMode: 'default', contextPercent: 18, contextWindowSize: 1000000, costUsd: 0.33, durationMinutes: 39, peek: ['ReadFolder src/main/java/org/springframework/samples/petclinic/owner', 'Allow execution of [Shell] .\\gradlew.bat test?'], events: [{ minutesAgo: 12, tool: 'ReadFile', detail: 'src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java' }, { minutesAgo: 9, tool: 'Shell', detail: '.\\gradlew.bat test' }] },
  { id: SESSION_PETCLINIC_CACHE, taskId: 'task-pc-caffeine', projectId: PROJECT_PETCLINIC, agent: 'opencode', status: 'running', activity: 'idle', startedMinutesAgo: 58, model: OPENCODE, effort: null, permissionMode: 'acceptEdits', contextPercent: 27, contextWindowSize: 200000, costUsd: 0, durationMinutes: 58, peek: ['Read src/main/java/org/springframework/samples/petclinic/system/CacheConfiguration.java', 'Grep cache'], events: [{ minutesAgo: 17, tool: 'Read', detail: 'src/main/java/org/springframework/samples/petclinic/system/CacheConfiguration.java' }, { minutesAgo: 9, tool: 'Grep', detail: 'cache' }] },
  { id: SESSION_PETCLINIC_BOOT35, taskId: 'task-pc-boot-35', projectId: PROJECT_PETCLINIC, agent: 'claude', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 133, model: OPUS, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 24, contextWindowSize: 1000000, costUsd: 0.83, durationMinutes: 133, peek: ['Edit pom.xml', 'Edit .github/workflows/maven-build.yml'], events: [{ minutesAgo: 40, tool: 'Read', detail: 'pom.xml' }, { minutesAgo: 36, tool: 'Edit', detail: 'pom.xml' }, { minutesAgo: 33, tool: 'Edit', detail: '.github/workflows/maven-build.yml' }] },

  { id: SESSION_BOUTIQUE_REDIS, taskId: 'task-ob-redis-ttl', projectId: PROJECT_BOUTIQUE, agent: 'codex', status: 'running', activity: 'idle', startedMinutesAgo: 33, model: CODEX, effort: 'medium', permissionMode: 'bypassPermissions', contextPercent: 41, contextWindowSize: 400000, costUsd: 1.12, durationMinutes: 33, peek: ['Read src/cartservice/src/cartstore/RedisCartStore.cs', 'Edit RedisCartStore.cs'], events: [{ minutesAgo: 9, tool: 'Read', detail: 'src/cartservice/src/cartstore/RedisCartStore.cs' }, { minutesAgo: 5, tool: 'Edit', detail: 'src/cartservice/src/cartstore/RedisCartStore.cs' }] },
  { id: SESSION_BOUTIQUE_MTLS, taskId: 'task-ob-mtls', projectId: PROJECT_BOUTIQUE, agent: 'opencode', status: 'suspended', activity: null, startedMinutesAgo: 210, model: OPENCODE, effort: null, permissionMode: 'acceptEdits', contextPercent: 18, contextWindowSize: 200000, costUsd: 0, durationMinutes: 62, peek: ['Write istio-manifests/frontend-peerauth.yaml', 'Write istio-manifests/frontend-destinationrule.yaml'], events: [{ minutesAgo: 152, tool: 'Write', detail: 'istio-manifests/frontend-peerauth.yaml' }, { minutesAgo: 150, tool: 'Write', detail: 'istio-manifests/frontend-destinationrule.yaml' }] },
  { id: SESSION_BOUTIQUE_A11Y, taskId: 'task-ob-currency-a11y', projectId: PROJECT_BOUTIQUE, agent: 'copilot', status: 'running', activity: 'thinking', startedMinutesAgo: 96, model: COPILOT, effort: null, permissionMode: 'acceptEdits', contextPercent: 38, contextWindowSize: 200000, costUsd: 0.7, durationMinutes: 96, peek: ['Edit src/frontend/templates/header.html', 'Shell go test ./...'], events: [{ minutesAgo: 41, tool: 'Edit', detail: 'src/frontend/templates/header.html' }, { minutesAgo: 40, tool: 'Shell', detail: 'go test ./...' }], isolated: true },
  { id: SESSION_BOUTIQUE_OTEL, taskId: 'task-ob-otel', projectId: PROJECT_BOUTIQUE, agent: 'codex', status: 'running', activity: 'thinking', startedMinutesAgo: 44, model: CODEX, effort: 'medium', permissionMode: 'bypassPermissions', contextPercent: 23, contextWindowSize: 400000, costUsd: 0.21, durationMinutes: 44, peek: ['Read src/shippingservice/main.go', 'rg -n otel src/shippingservice'], events: [{ minutesAgo: 7, tool: 'Read', detail: 'src/shippingservice/main.go' }, { minutesAgo: 2, tool: 'Bash', detail: 'rg -n otel src/shippingservice' }] },
];

/**
 * Rows only a scene seeds, never the sample install: a scene names them in its `rows`, and the
 * seed adds them before it derives anything (buildDemoPreConfig). The same reason the workflow and
 * completed-task seeds are scene data applies: a new contoso card would change every contoso
 * figure, the Monitor's row count and the usage, and the Knowledge Graph fixture counts the
 * install's tasks, so a dataset row would also need that graph rebuilt from conversations the
 * recording machine no longer keeps.
 *
 * Validate's terminal is a recording like any other (the manifest lists it), made against a preview
 * whose MCP server answers from this board with the task in place, so every ticket number, column
 * and path its `kangentic_*` calls print is this row's. It takes the next free contoso ticket after
 * the archived history, which the preview's allocator hands it when the capture seeds the board
 * (scripts/capture-demo-sessions.mjs, a manifest entry marked `mcp`). The number is a literal, not
 * computed: the recording prints it, so a dataset change that moves the next free ticket has to
 * fail (tests/unit/scene-registry.test.ts) rather than renumber the card away from its terminal.
 *
 * The redis rows are the board of a project on a remote host (DEMO_SCENE_PROJECTS), which a scene
 * naming any of them opens on. Its first five tickets went to work that is not on the board, so
 * its cards start at #6. The To Do cards have no agent yet; a visitor's drag starts one from the
 * boots the matrix recorded on the host.
 */
export const DEMO_SCENE_TASKS: DemoTask[] = [
  { id: TASK_VALIDATE, projectId: PROJECT_CONTOSO, display_id: 71, title: 'Validate request bodies', description: 'Reject malformed request bodies on the API routes with a 400 that names the fields that failed', lane: 'review', position: 1, agent: 'claude', session_id: SESSION_VALIDATE, worktree_folder: 'validate-requests-yza567', branch_name: 'validate-request-bodies', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['feature'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 2 },
  { id: TASK_SUBSCRIPTIONS_LAYOUT, projectId: PROJECT_CONTOSO, display_id: 72, title: 'Subscriptions page layout', description: 'Draw two layouts for the subscriptions page, a table and cards, so the team can pick one before anyone builds it', lane: 'executing', position: 1, agent: 'claude', session_id: SESSION_SUBSCRIPTIONS_LAYOUT, worktree_folder: 'subscriptions-page-layout-c3d8f1', branch_name: 'subscriptions-page-layout', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'main', labels: ['design'], priority: 1, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 1, local_artifacts: [summarizeLocalArtifact(DEMO_SUBSCRIPTIONS_ARTIFACT)] },

  // redis, on the Build server host
  { id: TASK_REDIS_SLOWLOG, projectId: PROJECT_REDIS, display_id: 6, title: 'Per-command slowlog threshold', description: 'Let one command have its own slowlog threshold, so a command that is slow by design, such as KEYS, is logged above a higher threshold than slowlog-log-slower-than', lane: 'planning', position: 0, agent: 'claude', session_id: SESSION_REDIS_SLOWLOG, worktree_folder: 'per-command-slowlog-7be2d0', branch_name: 'per-command-slowlog', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'unstable', labels: ['feature'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 3 },
  { id: TASK_REDIS_EXPIRE, projectId: PROJECT_REDIS, display_id: 7, title: 'Pin EXPIRE with a negative TTL', description: 'Add a test to tests/unit/expire.tcl that pins what EXPIRE does when the TTL is negative', lane: 'executing', position: 0, agent: 'claude', session_id: SESSION_REDIS_EXPIRE, worktree_folder: 'pin-expire-negative-ttl-4c1a9e', branch_name: 'pin-expire-negative-ttl', pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: 'unstable', labels: ['tests'], priority: 2, attachment_count: 0, createdDaysAgo: 1, updatedMinutesAgo: 1 },
  { id: 'task-rd-replication-flake', projectId: PROJECT_REDIS, display_id: 8, title: 'Fix flaky replication test on slow disks', description: 'Find which full sync case in tests/integration/replication.tcl flakes when the disk is slow, and make it wait for the replica rather than for a fixed time', lane: 'todo', position: 0, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['bug', 'tests'], priority: 3, attachment_count: 0, createdDaysAgo: 2, updatedMinutesAgo: 310 },
  { id: 'task-rd-resp3-map', projectId: PROJECT_REDIS, display_id: 9, title: 'Trim allocations in the RESP3 map reply', description: 'Check what building the RESP3 map reply for HGETALL on a large hash allocates in src/networking.c, and cut any allocation made per field and value pair', lane: 'todo', position: 1, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['perf'], priority: 1, attachment_count: 0, createdDaysAgo: 5, updatedMinutesAgo: 2600 },
  { id: TASK_REDIS_OBJECT_FREQ, projectId: PROJECT_REDIS, display_id: 10, title: 'Document OBJECT FREQ decay', description: 'Say in the OBJECT FREQ help how the LFU counter decays with lfu-decay-time, and that the command errors unless maxmemory-policy is an LFU policy', lane: 'todo', position: 2, agent: null, session_id: null, worktree_folder: null, branch_name: null, pr_number: null, pr_url: null, pr_state: null, pr_merge_readiness: null, base_branch: null, labels: ['docs'], priority: 0, attachment_count: 0, createdDaysAgo: 9, updatedMinutesAgo: 7100 },
];

/**
 * The scene-only rows' sessions.
 *
 * The redis sessions run Claude Code 2.1.328 on Linux in their tasks' worktrees on the host
 * (scripts/capture-agent-scrollback.js --wsl), on Opus 5.5 with its 200K window, as the banner
 * prints. The plan session ends on its plan waiting for approval. The Executing session was cut as
 * its edit to tests/unit/expire.tcl landed, 19 s in, so it opens 10 s before that (its liveTailMs):
 * a still paints its git log call and the reads in flight, and the live frame plays the reads, its
 * one line of prose and the edit. Its open frame was cut at that tail by
 * scripts/backfill-demo-timelines.mjs, so a re-record has to choose the tail again.
 *
 * Validate's session runs on the model its recording ran on (the CLI's header reads Opus 5.5 at
 * high effort, and its transcript names claude-opus-5-5). Its `liveTailMs` is cut to this
 * recording: the live frame opens once the first two `kangentic_*` calls have printed their results
 * (kangentic_get_current_task and kangentic_list_columns, which lists both of contoso's boards),
 * which is what a still paints, and plays the column check and the move from there. The half minute
 * before that is the review itself, the verbose diff and file reads, which would bury the tool
 * calls a figure of this scene is about. The open frame was cut from the stream at this tail by
 * scripts/backfill-demo-timelines.mjs, so a re-record has to choose the tail again.
 */
export const DEMO_SCENE_SESSIONS: DemoSession[] = [
  { id: SESSION_REDIS_SLOWLOG, taskId: TASK_REDIS_SLOWLOG, projectId: PROJECT_REDIS, agent: 'claude', status: 'running', activity: 'permission', waitKind: 'approval', startedMinutesAgo: 5, model: DEMO_HOST_AGENT_MODELS.claude.model, effort: 'medium', permissionMode: 'plan', contextPercent: 24, contextWindowSize: DEMO_HOST_AGENT_MODELS.claude.contextWindowSize, costUsd: 0.74, durationMinutes: 2, peek: ['Read src/slowlog.c', 'Claude has written up a plan and is ready to execute'], events: [{ minutesAgo: 4.6, tool: 'Read', detail: 'src/slowlog.c' }, { minutesAgo: 4.2, tool: 'Bash', detail: 'grep -rn slowlogWouldLog src/' }, { minutesAgo: 3.4, tool: 'ExitPlanMode', detail: 'Plan ready for approval' }] },
  { id: SESSION_REDIS_EXPIRE, taskId: TASK_REDIS_EXPIRE, projectId: PROJECT_REDIS, agent: 'claude', status: 'running', activity: 'thinking', liveTailMs: 10000, startedMinutesAgo: 1, model: DEMO_HOST_AGENT_MODELS.claude.model, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 8, contextWindowSize: DEMO_HOST_AGENT_MODELS.claude.contextWindowSize, costUsd: 0.18, durationMinutes: 1, peek: ['Bash git log --oneline -15 -- src/expire.c', 'Read src/expire.c'], events: [{ minutesAgo: 0.2, tool: 'Bash', detail: 'git log --oneline -15 -- src/expire.c' }, { minutesAgo: 0.1, tool: 'Read', detail: 'src/expire.c' }] },
  { id: SESSION_VALIDATE, taskId: TASK_VALIDATE, projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'thinking', liveTailMs: 8000, startedMinutesAgo: 1, model: { id: 'claude-opus-5-5', displayName: 'Opus 5.5 (1M)' }, effort: 'high', permissionMode: 'acceptEdits', contextPercent: 6, contextWindowSize: 1000000, costUsd: 0.42, durationMinutes: 1, peek: ['- Done (done): 0 completed'], events: [{ minutesAgo: 0.4, tool: 'Bash', detail: 'npm test' }, { minutesAgo: 0.06, tool: 'kangentic_get_current_task', detail: '#71' }, { minutesAgo: 0.05, tool: 'kangentic_list_columns', detail: 'contoso-web' }], rateLimits: true },
  // The recording stops on the save's result (the manifest's stopWhen) with the turn still going, as
  // Validate's stops on its move, so the session is working. It ran on Fable 5.2 at medium effort,
  // as the CLI's banner reads and the transcript names claude-fable-5-2, with its 1M window. Its
  // context is the recording's last status line (61,164 tokens, a minute in), its cost the
  // transcript's usage up to the save at Fable 5.2's published prices, and its events the
  // recording's own calls, timed back from where it was cut.
  { id: SESSION_SUBSCRIPTIONS_LAYOUT, taskId: TASK_SUBSCRIPTIONS_LAYOUT, projectId: PROJECT_CONTOSO, agent: 'claude', status: 'running', activity: 'thinking', startedMinutesAgo: 1, model: { id: 'claude-fable-5-2', displayName: 'Fable 5.2 (1M)' }, effort: 'medium', permissionMode: 'acceptEdits', contextPercent: 6, contextWindowSize: 1000000, costUsd: 0.69, durationMinutes: 1, peek: ['kangentic_send_session_message with agent: "task" and that task\'s taskId.', '✽ Effecting… (1m 14s · ↓ 6.0k tokens)'], events: [{ minutesAgo: 1.1, tool: 'kangentic_get_current_task', detail: '#72' }, { minutesAgo: 1.1, tool: 'kangentic_design_guide', detail: 'read' }, { minutesAgo: 0.2, tool: 'Bash', detail: 'python gen.py' }, { minutesAgo: 0.02, tool: 'kangentic_artifact_save', detail: 'Subscriptions layout' }] },
];

/** Every task the build carries: the sample install's, then the scene-only rows. */
export const DEMO_ALL_TASKS: DemoTask[] = [...DEMO_TASKS, ...DEMO_SCENE_TASKS];

/** The redis board's cards, which both SSH scenes name in their `rows` so they open on the same board. */
export const DEMO_REDIS_ROWS: string[] = DEMO_SCENE_TASKS.filter((task) => task.projectId === PROJECT_REDIS).map((task) => task.id);

/** Every session the build carries, and so every one it needs a recording for: the sample install's, then the scene-only rows'. */
export const DEMO_ALL_SESSIONS: DemoSession[] = [...DEMO_SESSIONS, ...DEMO_SCENE_SESSIONS];

/** A session by id, from the sample install or the scene-only rows: what the recorder and loaders look one up in. */
export function findDemoSession(sessionId: string): DemoSession | undefined {
  return DEMO_ALL_SESSIONS.find((session) => session.id === sessionId);
}

/**
 * One archived task's last run, as scripts/capture-demo-archived-runs.mjs recorded it: a real
 * headless Claude Code run of the task's prompt in its own clone of the repo, measured with main's
 * own transcript parsers and the run's own cost and duration (fixtures/demo/archived/runs.json).
 */
export interface DemoArchivedRun {
  agent: string;
  agentVersion: string;
  model: string;
  permissionMode: string;
  prompt: string;
  /** The commit an upstream repo's run started from, or null for the scaffold. */
  ref: string | null;
  /** The agent's own id for the run's history, which the Knowledge Graph capture indexes. */
  agentSessionId: string;
  /** The effort the run was asked for; absent on a run made at the CLI's default. */
  effort?: string;
  capturedAt: string;
  durationMs: number;
  costUsd: number;
  numTurns: number;
  inputTokens: number;
  outputTokens: number;
  tools: Record<string, number>;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

export const DEMO_ARCHIVED_RUNS: Record<string, DemoArchivedRun> = archivedRunsFixture;

/** A task's id without its `task-` prefix, which a history task's branch and session ids are named from. */
export function taskSlugOf(taskId: string): string {
  return taskId.replace(/^task-/, '');
}

/** The id the seed gives an archived task's last session; its summary and its graph node share it. */
export function archivedSessionIdOf(taskId: string): string {
  return `sess-${taskSlugOf(taskId)}`;
}

/** The prompt an archived task's run was given: what Kangentic's default template sends for the task. */
export function archivedRunPromptOf(task: Pick<DemoTask, 'title' | 'description'>): string {
  return task.description ? `${task.title}: ${task.description}` : task.title;
}

/**
 * What each archived task's last session cost and did, which the Completed Tasks dialog lists
 * (`sessions.listSummaries`, keyed by task id). Main captures this at suspend from the session's
 * own telemetry, and so is this: each row is its task's recorded run (DEMO_ARCHIVED_RUNS), never
 * written by hand. The model is the one the run's main conversation ran on, never its advisor's,
 * named as the CLI's status line names it, and the tool count is the sum of the breakdown. A task
 * in Done with no run is left out here, so the recorder can load this module before every run
 * exists; the build refuses to seed one (`buildDemoPreConfig`), and
 * tests/unit/demo-archived-summaries.test.ts fails on the gap.
 */
export interface DemoArchivedSummary {
  taskId: string;
  /** The run's model as a card names it. */
  modelDisplayName: string;
  /** The effort the run was made at, or null when it took the CLI's default. */
  effort: string | null;
  /** The permission mode the run was made in, which the completed task view's Runs table shows. */
  permissionMode: string;
  costUsd: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Calls per tool, in the names the run's transcript reports. */
  tools: Record<string, number>;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/**
 * Every archived task: in Done with no session on the board, so its last run is a recorded one.
 * The run recorder and the Knowledge Graph capture read this list too.
 */
export const DEMO_ARCHIVED_TASKS: DemoTask[] = DEMO_TASKS.filter((task) => task.archivedDaysAgo && !task.session_id);

/** Every archived task with no recorded run yet; the build refuses to seed while any is listed. */
export const DEMO_ARCHIVED_TASKS_WITHOUT_RUN: string[] = DEMO_ARCHIVED_TASKS
  .filter((task) => !DEMO_ARCHIVED_RUNS[task.id])
  .map((task) => task.id);

/** A run's model as a card names it: the dataset's own name for the model the recordings ran on,
 *  otherwise the Claude adapter's humanized id. */
function runModelDisplayName(modelId: string): string {
  const known = Object.values(MODEL_BY_AGENT).find((model) => model.id === modelId);
  return known?.displayName ?? humanizeClaudeModelId(modelId) ?? modelId;
}

export const DEMO_ARCHIVED_SUMMARIES: DemoArchivedSummary[] = DEMO_ARCHIVED_TASKS
  .filter((task) => DEMO_ARCHIVED_RUNS[task.id])
  .map((task) => {
    const { model, effort, permissionMode, costUsd, durationMs, inputTokens, outputTokens, tools, filesChanged, linesAdded, linesRemoved } = DEMO_ARCHIVED_RUNS[task.id];
    return {
      taskId: task.id, modelDisplayName: runModelDisplayName(model), effort: effort ?? null, permissionMode,
      costUsd, durationMs, inputTokens, outputTokens, tools, filesChanged, linesAdded, linesRemoved,
    };
  });

/**
 * How long a recorded run's tool calls took, which its transcript does not say: each call at its
 * tool's typical duration, any other tool at the fallback. The Completed Tasks row's tool popover
 * reads the result, and so does every run row of the completed-task scenes' report, whose rows
 * must add back to the row's (demo-task-report.ts). Both read archivedToolBreakdown, so the two
 * cannot disagree. The seed applier is handed its results, never a copy of the rule.
 */
const ARCHIVED_TOOL_MEAN_MS: Readonly<Record<string, number>> = { Read: 300, Grep: 250, Edit: 400, Write: 350, Bash: 6000 };
const ARCHIVED_TOOL_FALLBACK_MEAN_MS = 500;

/** A recorded run's calls per tool as the per-tool table reads them, in the run's own tool order. */
export function archivedToolBreakdown(tools: Record<string, number>): PerToolStat[] {
  return Object.keys(tools).map((toolName) => ({
    toolName,
    callCount: tools[toolName],
    totalDurationMs: tools[toolName] * (Object.hasOwn(ARCHIVED_TOOL_MEAN_MS, toolName) ? ARCHIVED_TOOL_MEAN_MS[toolName] : ARCHIVED_TOOL_FALLBACK_MEAN_MS),
    interruptedCount: 0,
  }));
}

export const DEMO_BACKLOG: DemoBacklogItem[] = [
  { id: 'backlog-cw-dark-mode', projectId: PROJECT_CONTOSO, title: 'Dark mode for the dashboard', description: 'Token pass over the dashboard cards and charts; the marketing site already ships both themes', priority: 2, labels: ['design'], position: 0, external_source: null, external_id: null, external_url: null, createdDaysAgo: 9 },
  { id: 'backlog-cw-invoice-pdf', projectId: PROJECT_CONTOSO, title: 'Invoice PDF export', description: 'Customers ask for a downloadable invoice from the billing page', priority: 1, labels: ['feature'], position: 1, external_source: 'github', external_id: '112', external_url: 'https://github.com/contoso/contoso-web/issues/112', createdDaysAgo: 15 },
  { id: 'backlog-cw-flaky-e2e', projectId: PROJECT_CONTOSO, title: 'Flaky checkout e2e on Firefox', description: 'The Playwright checkout spec times out on Firefox one run in five', priority: 3, labels: ['bug'], position: 2, external_source: 'github', external_id: '118', external_url: 'https://github.com/contoso/contoso-web/issues/118', createdDaysAgo: 4 },
  { id: 'backlog-pc-i18n-de', projectId: PROJECT_PETCLINIC, title: 'German translations for the visit forms', description: 'messages_de.properties is missing the visit keys added in the last release', priority: 1, labels: ['docs'], position: 0, external_source: 'github', external_id: '1420', external_url: 'https://github.com/spring-projects/spring-petclinic/issues/1420', createdDaysAgo: 6 },
  { id: 'backlog-ob-chaos', projectId: PROJECT_BOUTIQUE, title: 'Chaos test: kill paymentservice during checkout', description: 'A repeatable failure drill for the retry work', priority: 2, labels: ['tests'], position: 0, external_source: null, external_id: null, external_url: null, createdDaysAgo: 3 },
  { id: 'backlog-ob-helm', projectId: PROJECT_BOUTIQUE, title: 'Publish the Helm chart to the OCI registry', description: 'The chart lives in the repo but is not pushed on release', priority: 1, labels: [], position: 1, external_source: null, external_id: null, external_url: null, createdDaysAgo: 11 },
];

/** One ended contoso-web Command Terminal conversation the Earlier list shows (CommandTerminalHistoryEntry, timed relative to now). */
export interface DemoCommandTerminalConversation {
  agentSessionId: string;
  /** The terminal's name when it ended, or null when nothing named it and its first prompt names the row. */
  label: string | null;
  firstPrompt: string;
  agentName: string;
  endedMinutesAgo: number;
  /** What the `command_terminal` corpus holds for it: the text the Earlier search reads. AUTHORED, see below. */
  text: string;
}

/**
 * Ended Command Terminal conversations in contoso-web, newest first, for the Earlier list. Scene
 * data, never the sample install: only a scene whose seeds set `__mockCommandTerminalEarlier` gets
 * them (the seed's Earlier section below), because a rail with an Earlier list would change every
 * Command Terminal figure already placed, the tiled one the site crops included.
 *
 * The rows are metadata like a task title: names, first prompts and when each ended. "Checkout
 * flake on Firefox" is the one a user named; the others read as the Automation agent names a
 * terminal, and the auth question kept no name, so its first prompt names it. The `text` is
 * AUTHORED: no Command Terminal conversation in the sample install was recorded with a transcript,
 * and a scene that shows an In conversations hit needs a passage to show. So the
 * `command-terminal-earlier` scene says so in its description. The query that scene types,
 * "checkout", reaches a name (the first row), a first prompt behind a name (the cart total), and
 * two conversations by their text alone (the CI keys and the invoice PDF).
 */
export const DEMO_COMMAND_TERMINAL_EARLIER: DemoCommandTerminalConversation[] = [
  {
    agentSessionId: '6f1c2a9e-3b7d-4c55-9a0e-1d84b2f7c301', label: 'Checkout flake on Firefox', agentName: 'claude', endedMinutesAgo: 42,
    firstPrompt: 'the checkout spec fails on Firefox about one run in five, find out why',
    text: 'The checkout spec clicks Pay before the payment form has mounted its card field. Chromium renders it within the default timeout and Firefox sometimes does not, so the click lands on a disabled button. Waiting for the card field to be enabled instead of a fixed timeout fixed it in 40 local runs.',
  },
  {
    agentSessionId: '0d9b47e2-85a1-4f3c-b6d2-7e19c0a4f512', label: 'Cart total rounding', agentName: 'claude', endedMinutesAgo: 1460,
    firstPrompt: 'why is the cart total off by a cent at checkout?',
    text: 'The cart adds each line price as a float and rounds once at the end, so three items at 19.99 with tax come out a cent high. Storing amounts in cents in src/lib/money.ts and rounding per line matches what the payment provider charges.',
  },
  {
    agentSessionId: '9a2e5c71-4d08-4b6f-8c3a-52f1e9d7b623', label: null, agentName: 'claude', endedMinutesAgo: 2890,
    firstPrompt: 'what does server/middleware/auth.ts check before a request reaches the routes?',
    text: 'It reads the bearer token from the Authorization header, verifies its signature and expiry, and attaches the user to the request. Routes registered before it in server/routes.ts, the health check and the login route, skip it.',
  },
  {
    agentSessionId: 'c4f80b13-6e2a-4a97-9d51-3b6ae0c8d734', label: 'Payment keys in CI', agentName: 'claude', endedMinutesAgo: 4410,
    firstPrompt: 'set up the payment environment variables for the CI workflow',
    text: 'The CI workflow now reads PAYMENT_TEST_KEY from the repository secrets and passes it to the e2e job only, so the checkout and refund specs run against the test account. Pull requests from forks do not get the secret, so those two specs skip there instead of failing.',
  },
  {
    agentSessionId: '27b6d8f4-1c39-4e0a-a7f5-8e2c4b9d1045', label: 'Vite 8 build warnings', agentName: 'claude', endedMinutesAgo: 7350,
    firstPrompt: 'clean up the build warnings after the Vite upgrade',
    text: 'Two warnings were deprecated options in vite.config.ts and one was a dynamic import Rollup could not analyze. All three are gone and the build output is the same size.',
  },
  {
    agentSessionId: 'e85a3f2d-9b14-4c7e-8f06-a1d72c5e3b56', label: 'Invoice PDF layout', agentName: 'claude', endedMinutesAgo: 12980,
    firstPrompt: 'sketch how the billing page could export an invoice as a PDF',
    text: 'The invoice can reuse the order summary the checkout confirmation already renders: render it server side to HTML, then print it to PDF in a route under server/routes.ts. The billing page only needs a Download link that calls that route with the order id.',
  },
];

/**
 * Agents the sample install reports as installed: those the boards use, at the versions the
 * recordings were made on. `capabilities` is what each adapter's discovery reports for this
 * install, and the Column Manager reads it: without it a Codex column's form hides its Model
 * field. Each block is whole, since the mock's merge is shallow.
 *
 *   - Claude: its --help effort levels, and the model fields from the adapter's own
 *     buildModelCapabilityFields, so a column on claude-opus-5 reads "Opus 5" and an `opus`
 *     column reads "Opus", as on the desktop.
 *   - Codex: no effort levels. Its effort is config.toml only, so Kangentic offers none
 *     (discoverCodexCapabilities), and its models come from session history: the one recorded.
 *   - Copilot: the --reasoning-effort choices its help lists, and its recorded model.
 *
 * `reportsTurnEnd` is each adapter's `runtime.reportsTurnEnd`, as main's agent list reports it,
 * and the Column Manager reads it: an agent that says nothing when a turn ends has On agent turn
 * end blocked on its column. Codex reports it through its Stop hook (task #859). The mock's own
 * list leaves it out, which reads as runnable everywhere.
 * `reportsUserMessages` is main's `canReadTurnUserMessages(adapter)`: only an adapter with a
 * queued-input reader (`readQueuedUserMessages`) can take a Text match on Your message.
 * tests/unit/scene-registry.test.ts holds every entry here to its adapter.
 */
export const DEMO_AGENT_OVERRIDES: Record<string, Record<string, unknown>> = {
  claude: {
    version: '2.1.270',
    reportsTurnEnd: true,
    reportsUserMessages: true,
    capabilities: {
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsModelOverride: true,
      ...buildModelCapabilityFields(CLAUDE_MODELS, CLAUDE_ALIASES),
    },
  },
  codex: {
    found: true, path: '/usr/local/bin/codex', version: '0.141.0',
    reportsTurnEnd: true,
    reportsUserMessages: false,
    capabilities: { supportsModelOverride: true, models: [CODEX.id], effortLevels: [] },
  },
  gemini: { found: true, path: '/usr/local/bin/gemini', version: '0.58.0', reportsTurnEnd: true, reportsUserMessages: false },
  opencode: { found: true, path: '/usr/local/bin/opencode', version: '1.18.30', reportsTurnEnd: true, reportsUserMessages: false },
  copilot: {
    found: true, path: '/usr/local/bin/copilot', version: '1.0.83',
    reportsTurnEnd: true,
    reportsUserMessages: false,
    capabilities: { supportsModelOverride: true, models: [COPILOT.id], effortLevels: ['low', 'medium', 'high', 'xhigh'] },
  },
};

/**
 * What the Dictation tab reads from `dictation.getInfo`, built by main's own `buildDictationInfo`
 * rather than written here. The mock's default answers with empty model lists, so both model rows
 * read None whatever the config says, which made the feature look switched off in every figure.
 *
 * The machine is the sample install's Windows box, and nothing renders the profile. What matters is
 * the tier it resolves to: this one is `accurate-base`, so the default config runs the Best preset,
 * Nemotron streaming live and Parakeet v3 to refine. A machine on `streaming-tiny` runs Light, with
 * no refinement model at all. The CPU name is detection's own
 * fallback, and AVX2 is false because detection cannot read it on Windows.
 *
 * Both selected models are cached: the sample install has used dictation, which is why the
 * `dictation` scene's chip reads Listening rather than a model download. The answer is fixed at the
 * default config, so after a visitor changes Mode the model list still names these two.
 */
const DEMO_DICTATION_HARDWARE = {
  cpuModel: 'Unknown CPU', cpuCores: 8, totalRamGb: 16, hasAvx2: false, gpu: 'none', platform: 'win32', arch: 'x64',
} as const;
const DEMO_DICTATION_CONFIG = DEFAULT_CONFIG.dictation ?? {};
const DEMO_DICTATION_SELECTION = selectEngine(DEMO_DICTATION_HARDWARE, DEMO_DICTATION_CONFIG);
export const DEMO_DICTATION_INFO = buildDictationInfo(
  DEMO_DICTATION_HARDWARE,
  DEMO_DICTATION_CONFIG,
  [DEMO_DICTATION_SELECTION.liveModelId, DEMO_DICTATION_SELECTION.finalModelId]
    .filter((modelId): modelId is string => modelId !== null),
);
/**
 * What `tasks.listPrChecks` answers for the sample install's PRs whose rows read `failing`:
 * the Changes panel's Pull request section and the Changes button's badge read it. Task #7's
 * integration tests broke one CI job, and coverage dropped under the patch target. Job ids
 * are in the shape a real Actions run carries, so the GitHub connector's log path would take
 * them.
 */
export const DEMO_PR_CHECKS: Record<string, PRChecks> = {
  [TASK_INTEGRATION]: {
    checksPageUrl: 'https://github.com/contoso/contoso-web/pull/38/checks',
    checks: [
      { id: '61840239511', name: 'Lint', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239511', status: 'passed', hasLog: true },
      { id: '61840239587', name: 'Typecheck', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239587', status: 'passed', hasLog: true },
      { id: '61840239642', name: 'Unit tests', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239642', status: 'passed', hasLog: true },
      { id: '61840239718', name: 'Integration tests (auth)', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239718', status: 'failed', hasLog: true },
      { id: '61840239790', name: 'Integration tests (billing)', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239790', status: 'passed', hasLog: true },
      { id: '61840239866', name: 'Build', group: 'CI', url: 'https://github.com/contoso/contoso-web/actions/runs/22918350142/job/61840239866', status: 'passed', hasLog: true },
      { id: 'status/codecov/patch', name: 'codecov/patch', group: null, url: 'https://app.codecov.io/gh/contoso/contoso-web/pull/38', status: 'failed', hasLog: false },
      { id: 'status/codecov/project', name: 'codecov/project', group: null, url: 'https://app.codecov.io/gh/contoso/contoso-web/pull/38', status: 'passed', hasLog: false },
    ],
  },
};

/** The live and refinement models the default config runs on the sample install's machine. */
export const DEMO_DICTATION_MODELS = {
  liveModelId: DEMO_DICTATION_SELECTION.liveModelId,
  finalModelId: DEMO_DICTATION_SELECTION.finalModelId,
};

/** One recorded utterance: what the engine streamed while the key was held, and what it committed on release. */
export interface DemoDictationRecording {
  source: { kind: string; model?: string; voice?: number; text?: string };
  liveModelId: string;
  finalModelId: string;
  language: string;
  frameMs: number;
  /** When the key was let go, from the press. */
  releaseMs: number;
  releaseBufferMs: number;
  /** Each live partial and the audio time, from the press, of the frame that produced it. */
  partials: Array<{ t: number; text: string }>;
  /** The refined text the release commits, and how long the refinement took. */
  final: { text: string; decodeMs: number };
}

/**
 * What the demo's silent microphone "hears": one utterance recorded by
 * scripts/record-dictation-demo.mjs, which runs the dictation worker's own engine code on the
 * models above over a synthesized clip of someone saying a Dictation tab row's name. Nothing in it
 * is written by hand. The seed replays it on a press (the dictation section of the applier below),
 * and tests/unit/demo-dictation-recording-seeded.test.ts holds it to these models.
 */
export const DEMO_DICTATION_RECORDING: DemoDictationRecording = dictationRecordingFixture;

// ---------------------------------------------------------------- the Knowledge Graph
/**
 * The Knowledge Graph the sample install's conversations make, built by main's own pipeline (index,
 * embed, lay out, cluster, name) on the machine that recorded them, and read back out by
 * scripts/capture-demo-knowledge-graph.mjs into fixtures/demo/graph/knowledge-graph.json. Nothing in it is
 * placed or named by hand. A node carries what the pipeline computed (its place, size, regions,
 * and the agent name main resolved); its title, model, cost and times are joined from the rows
 * below when the seed runs, as main's `documentMetadata` joins the same rows on the desktop, so a
 * node always agrees with its card. `withoutNode` names each recorded session the map does not
 * draw, with the reason (no transcript Kangentic can read, for Cursor and Copilot).
 */
export interface DemoKnowledgeGraphNode {
  docKey: string;
  sessionId: string;
  taskId: string | null;
  agent: string | null;
  x: number;
  y: number;
  z: number;
  chunkCount: number;
  clusters: Record<KnowledgeGraphGranularity, number>;
}

export interface DemoKnowledgeGraphProject {
  projection: {
    nodes: DemoKnowledgeGraphNode[];
    edges: KnowledgeGraphEdge[];
    nodeNeighbors: Array<Array<{ index: number; similarity: number }>>;
    clusterings: KnowledgeGraphClustering[];
    signature: string;
    modelTag: string;
    dimensions: number;
    storageBytes: number;
  };
  coverage: KnowledgeGraphCoverageSummary;
  index: KnowledgeGraphIndexSummary;
  withoutNode: Array<{ sessionId: string; reason: string }>;
}

export interface DemoKnowledgeGraph {
  modelTag: string;
  /** Keyed by the sample install's project id. */
  projects: Record<string, DemoKnowledgeGraphProject>;
}

export const DEMO_KNOWLEDGE_GRAPH = knowledgeGraphFixture as unknown as DemoKnowledgeGraph;

/** What a page receives of one project's map: the fixture's, less the capture's notes on what it left out. */
export type DemoKnowledgeGraphShippedProject = Omit<DemoKnowledgeGraphProject, 'withoutNode'>;

/**
 * The maps as the seed reads them, inline or fetched (`buildDemoPreConfig`'s `knowledgeGraph`).
 * One function builds both, so the file the web build emits and the copy a seed carries cannot
 * differ in shape.
 */
export function shippedKnowledgeGraph(): { projects: Record<string, DemoKnowledgeGraphShippedProject> } {
  return {
    projects: Object.fromEntries(Object.entries(DEMO_KNOWLEDGE_GRAPH.projects).map(([projectId, graph]) => [
      projectId,
      { projection: graph.projection, coverage: graph.coverage, index: graph.index },
    ])),
  };
}

/** Every node the three maps draw: the count the `knowledge-graph` scene waits to see drawn. */
export const DEMO_KNOWLEDGE_GRAPH_NODE_TOTAL = Object.values(DEMO_KNOWLEDGE_GRAPH.projects)
  .reduce((sum, project) => sum + project.projection.nodes.length, 0);

/**
 * The config the sample install carries, so Settings and the map's Index panel describe the same
 * index: semantic search on, the default model. No Ask agent is chosen, as on a desktop whose user
 * has not picked one, so pressing Enter in Ask opens Settings.
 *
 * The committed maps predate Granite R2 as the default and carry bge-base's tag
 * (`DEMO_KNOWLEDGE_GRAPH.modelTag`). Nothing a visitor sees reads the tag, so the frame stays
 * consistent; `node scripts/capture-demo-knowledge-graph.mjs` re-embeds them with the default.
 */
export const DEMO_KNOWLEDGE_GRAPH_CONFIG = { ...DEFAULT_CONFIG.knowledgeGraph, enabled: true };

/**
 * What Settings, Knowledge Graph reads from `knowledgeGraph.getStatus()`: main's own shape, summed
 * the way main sums it (`sumIndexCounts`, `summaryStatusOf`, `sourceStatusOf`) over the same three
 * projects' counts the maps carry, so the tab's Index card and the map's agree. The model is the
 * configured default, present. `activeBackend` is left out because no embedding runs
 * in a browser, and `code` because source code is not indexed and main's estimate of a branch is a
 * read of the open project's repository, which this install has no copy of.
 */
const DEMO_KNOWLEDGE_GRAPH_SUMMED = sumIndexCounts(Object.values(DEMO_KNOWLEDGE_GRAPH.projects).map((project) => project.index));
const DEMO_KNOWLEDGE_GRAPH_MODEL = resolveEmbeddingModel(DEMO_KNOWLEDGE_GRAPH_CONFIG.localModel);
export const DEMO_KNOWLEDGE_GRAPH_STATUS: KnowledgeGraphStatus = {
  indexingEnabled: true,
  semantic: 'hybrid',
  model: {
    id: DEMO_KNOWLEDGE_GRAPH_MODEL.id,
    displayName: DEMO_KNOWLEDGE_GRAPH_MODEL.displayName,
    tier: DEMO_KNOWLEDGE_GRAPH_MODEL.tier,
    approxSizeMb: DEMO_KNOWLEDGE_GRAPH_MODEL.approxSizeMb,
    dimensions: DEMO_KNOWLEDGE_GRAPH_MODEL.dimensions,
    state: 'ready',
  },
  summaries: summaryStatusOf(DEMO_KNOWLEDGE_GRAPH_SUMMED.summaries, null),
  sources: {
    conversations: sourceStatusOf(DEMO_KNOWLEDGE_GRAPH_SUMMED, 'conversation', true, null) ?? NO_SOURCE,
    tasks: sourceStatusOf(DEMO_KNOWLEDGE_GRAPH_SUMMED, 'task', true, null) ?? NO_SOURCE,
    commits: sourceStatusOf(DEMO_KNOWLEDGE_GRAPH_SUMMED, 'commit', true, null) ?? NO_SOURCE,
  },
};

// ---------------------------------------------------------------- the applier
/**
 * The script the page runs after the mock has loaded. Everything above is inlined as JSON; the
 * only code is the small applier that turns offsets into timestamps and pushes rows.
 */
/**
 * The code points that are not one cell wide, as flat [lo, hi, lo, hi, ...] ranges: `wide` for
 * two cells, `zero` for none. Built by buildCellWidthTable in demo-scrollback.ts from the app's own
 * width table; the seed's frame applier clips rows by cell with it.
 */
export interface DemoCellWidthTable {
  wide: number[];
  zero: number[];
}

type DemoPreConfigOptions = NonNullable<Parameters<typeof buildDemoPreConfig>[0]>;

/** The options keyed by session id, which a scene-only row's recorded sessions are taken out of. */
const SCENE_ROW_DATA_KEYS = ['scrollback', 'changes', 'peeks', 'ends', 'openFrames', 'tiledFrames', 'peekTimelines', 'messageTrails'] as const;

/**
 * The seed variable each of a row's maps is merged into when a scene names the row: the seed's own
 * variable of that name, or `data.ends` for the clocks the dataset carries. Keyed by
 * SCENE_ROW_DATA_KEYS, so a key added there fails the typecheck until the seed merges it too.
 */
const SCENE_ROW_MERGE_TARGETS: Record<(typeof SCENE_ROW_DATA_KEYS)[number], string> = {
  scrollback: 'scrollback',
  changes: 'changes',
  peeks: 'peeks',
  ends: 'data.ends',
  openFrames: 'openFrames',
  tiledFrames: 'tiledFrames',
  peekTimelines: 'peekTimelines',
  messageTrails: 'messageTrails',
};

/**
 * One scene-only row's recorded sessions, keyed as the seed keys them, so the applier's fold merges
 * each map into its own unchanged: the session-keyed options, and the blame of the files each
 * session modified, by project name and then session id as `history` holds it.
 */
export type DemoSceneRowData = { [Key in (typeof SCENE_ROW_DATA_KEYS)[number]]: NonNullable<DemoPreConfigOptions[Key]> } & {
  blame: Record<string, DemoHistory['blame']>;
};

/**
 * The seed's options split in two: the sample install's, and each scene-only task's recorded
 * sessions (`DEMO_SCENE_SESSIONS`), keyed by task id with an entry for every scene-only task. The
 * maps passed in are copied, never edited, because one set of loaded maps feeds both the seed and
 * the row scripts. The recordings check reads the whole set before this.
 */
function splitSceneRowData(options: DemoPreConfigOptions): { install: DemoPreConfigOptions; rows: Record<string, DemoSceneRowData> } {
  const taskBySession = new Map(DEMO_SCENE_SESSIONS.map((session) => [session.id, session.taskId]));
  // Every map has the same shape, session id to that session's value, so they are split as one
  // loop over an untyped view and handed back under the option types they came in as.
  const rowMaps: Record<string, Record<string, Record<string, unknown>>> = {};
  const rowBlame: Record<string, Record<string, DemoHistory['blame']>> = {};
  for (const task of DEMO_SCENE_TASKS) {
    rowMaps[task.id] = Object.fromEntries(SCENE_ROW_DATA_KEYS.map((key) => [key, {}]));
    rowBlame[task.id] = {};
  }
  const install: Record<string, unknown> = { ...options };
  for (const key of SCENE_ROW_DATA_KEYS) {
    const map: Record<string, unknown> | undefined = options[key];
    if (!map) continue;
    const kept: Record<string, unknown> = {};
    for (const [sessionId, value] of Object.entries(map)) {
      const taskId = taskBySession.get(sessionId);
      if (taskId) {
        rowMaps[taskId][key][sessionId] = value;
      } else {
        kept[sessionId] = value;
      }
    }
    install[key] = kept;
  }
  if (options.history) {
    const history: Record<string, DemoHistory> = {};
    for (const [projectName, projectHistory] of Object.entries(options.history)) {
      const kept: DemoHistory['blame'] = {};
      for (const [sessionId, files] of Object.entries(projectHistory.blame)) {
        const taskId = taskBySession.get(sessionId);
        if (taskId) {
          rowBlame[taskId][projectName] = { ...rowBlame[taskId][projectName], [sessionId]: files };
        } else {
          kept[sessionId] = files;
        }
      }
      history[projectName] = { ...projectHistory, blame: kept };
    }
    install.history = history;
  }
  const rows: Record<string, DemoSceneRowData> = {};
  for (const task of DEMO_SCENE_TASKS) {
    const sessionMaps = rowMaps[task.id] as unknown as Omit<DemoSceneRowData, 'blame'>;
    rows[task.id] = { ...sessionMaps, blame: rowBlame[task.id] };
  }
  return { install: install as DemoPreConfigOptions, rows };
}

/**
 * One classic script per scene-only task, holding its recorded sessions for a seed built with
 * `sceneRowData: 'separate'`. The web build emits each as its own file, and demo/boot.js writes it
 * into the page only on a frame whose scene names the row, so no other frame loads it. It is split
 * by the seed's own rule (splitSceneRowData), so what leaves the seed is exactly what lands here.
 */
export function buildDemoSceneRowScripts(options: DemoPreConfigOptions = {}): Record<string, string> {
  const { rows } = splitSceneRowData(options);
  return Object.fromEntries(Object.entries(rows).map(([taskId, recorded]) => [taskId, [
    `// Generated by demo/vite.config.mts from tests/captures/helpers/demo-dataset.ts: the recorded session of the scene-only task ${taskId}.`,
    `(window.__demoSceneRowData = window.__demoSceneRowData || {})[${JSON.stringify(taskId)}] = ${JSON.stringify(recorded)};`,
    '',
  ].join('\n')]));
}

/**
 * One classic script per recorded browser send, holding the frame its session rests on (the
 * `sendFrames` option). A seed built with `sendFrames: 'separate'` reads them from the page, and
 * demo/boot.js writes a session's script ahead of it only on a frame whose scene shows that
 * session finished, the one place a session rests on its Send. Carried inline, the frame was heap
 * in every frame on a page.
 */
export function buildDemoSendFrameScripts(sendFrames: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(sendFrames).map(([sessionId, frame]) => [sessionId, [
    `// Generated by demo/vite.config.mts from tests/captures/helpers/demo-dataset.ts: the frame ${sessionId} rests on before its recorded Send.`,
    `(window.__demoSendFrames = window.__demoSendFrames || {})[${JSON.stringify(sessionId)}] = ${JSON.stringify(frame)};`,
    '',
  ].join('\n')]));
}

export function buildDemoPreConfig(options: {
  scrollback?: DemoScrollbackMap;
  changes?: DemoChangesMap;
  peeks?: Record<string, string[]>;
  ends?: Record<string, { durationMs: number; stopReason: string }>;
  openFrames?: Record<string, { serialized: string; peek: string[] }>;
  /**
   * What a still paints for a session whose window mounted at the tiled width (loadDemoTiledFrames):
   * the tiled recording's final frame, and a working session's opening frame. Only the sessions
   * the manifest gives a tiled sibling; the rest paint the single recording's frames above.
   */
  tiledFrames?: Record<string, { serialized: string; openFrame: { serialized: string; peek: string[] } | null }>;
  peekTimelines?: Record<string, Array<{ t: number; lines: string[] }>>;
  messageTrails?: Record<string, Array<{ t: number; uuid: string; ts: number; text: string }>>;
  /** How many trail lines main keeps per session (MESSAGE_TRAIL_MAX_ENTRIES), so a replay slices as it does. */
  messageTrailMaxEntries?: number;
  liveTailMs?: number;
  currentProjectId?: string;
  appVersion?: string;
  /** Cell widths for the frame applier (buildCellWidthTable); every code point outside the ranges is one cell. */
  cellWidths?: DemoCellWidthTable;
  /** Each scaffolded project's git history (loadDemoHistory), keyed by project name. */
  history?: Record<string, DemoHistory>;
  /**
   * The screen just before each recorded browser send's note went in (loadDemoSendFrames), keyed
   * by session: what that session rests on while idle, and what the cut rewinds a Send to. Inline,
   * or 'separate' to read the scripts buildDemoSendFrameScripts writes, which demo/boot.js puts in
   * the page only on a frame whose scene shows the session finished.
   */
  sendFrames?: Record<string, string> | 'separate';
  /**
   * Where the seed gets the Knowledge Graph's maps. 'inline' carries them in the seed. 'fetched'
   * reads the file the web build emits beside the recordings, the first time a frame opens the
   * graph, so a frame that never opens it never pays for them. Inline unless said.
   */
  knowledgeGraph?: 'inline' | 'fetched';
  /**
   * Where the seed gets a scene-only row's recorded sessions (their frames, diff, peeks, trail and
   * blame). 'inline' carries them in the seed. 'separate' leaves them to the row's own script
   * (buildDemoSceneRowScripts), which the web build emits and demo/boot.js writes into the page
   * ahead of the seed only on a frame that names the row, so every other frame skips them. Inline
   * unless said.
   */
  sceneRowData?: 'inline' | 'separate';
} = {}): string {
  // The sample install's half of every session-keyed map; the scene-only rows' half is folded back
  // in by the applier, for the rows a scene names.
  const split = splitSceneRowData(options);
  const installed = split.install;
  const dataset = {
    groups: DEMO_GROUPS,
    projects: DEMO_PROJECTS,
    // Column ids are computed HERE, not in the applier below. The applier is generated JS text
    // that cannot import anything, so a formula written there would be a second copy of
    // `demoLaneId` and the guard that resolves a scene's seeded ids would drift from what the
    // seed actually writes. Precomputing keeps it one function.
    lanesByProject: Object.fromEntries(
      Object.keys(DEMO_LANES_BY_PROJECT).map((projectId) => [
        projectId,
        demoLanesByBoard(projectId).flatMap(({ boardId, lanes }) => lanes.map((lane, position) => ({
          ...lane, id: demoLaneId(projectId, lane.slug), board_id: boardId, position,
        }))),
      ]),
    ),
    boardsByProject: DEMO_BOARDS_BY_PROJECT,
    tasks: DEMO_TASKS.map((task) => ({ ...task, swimlane_id: demoLaneId(task.projectId, task.lane) })),
    // Each column's Monitor step track, computed here for the reason the column ids are: the
    // applier cannot import the route functions, and a copy written there would drift.
    monitorTracksByLane: demoMonitorTracksByLane(),
    sessions: DEMO_SESSIONS,
    // Added only when a scene names them (`rows`), folded in below before anything is derived.
    sceneTasks: DEMO_SCENE_TASKS.map((task) => ({ ...task, swimlane_id: demoLaneId(task.projectId, task.lane) })),
    sceneSessions: DEMO_SCENE_SESSIONS,
    // A scene-only row's project when it is not the install's, and the host that project lives on.
    sceneProjects: DEMO_SCENE_PROJECTS,
    sshHosts: DEMO_SSH_HOSTS,
    hostAgentVersions: DEMO_HOST_AGENT_VERSIONS,
    archivedSummaries: DEMO_ARCHIVED_SUMMARIES,
    // One rule for an archived task's session id, read by its summary and its graph node alike.
    archivedSessionIds: Object.fromEntries(DEMO_ARCHIVED_SUMMARIES.map((summary) => [summary.taskId, archivedSessionIdOf(summary.taskId)])),
    // Each archived row's per-tool table, for the applier below, which cannot import the rule.
    archivedToolBreakdowns: Object.fromEntries(DEMO_ARCHIVED_SUMMARIES.map((summary) => [summary.taskId, archivedToolBreakdown(summary.tools)])),
    // Null when the seed fetches the maps instead (the `knowledgeGraph` option).
    knowledgeGraph: options.knowledgeGraph === 'fetched' ? null : shippedKnowledgeGraph(),
    knowledgeGraphConfig: DEMO_KNOWLEDGE_GRAPH_CONFIG,
    knowledgeGraphStatus: DEMO_KNOWLEDGE_GRAPH_STATUS,
    backlog: DEMO_BACKLOG,
    // Shown only by a scene that opts in (__mockCommandTerminalEarlier), read by seedEarlier below.
    commandTerminalEarlier: DEMO_COMMAND_TERMINAL_EARLIER,
    labelColors: DEMO_LABEL_COLORS,
    agentOverrides: DEMO_AGENT_OVERRIDES,
    prChecks: DEMO_PR_CHECKS,
    dictationInfo: DEMO_DICTATION_INFO,
    dictationRecording: DEMO_DICTATION_RECORDING,
    modelByAgent: MODEL_BY_AGENT,
    hostAgentModels: DEMO_HOST_AGENT_MODELS,
    defaultPermissionMode: DEFAULT_PERMISSION_MODE,
    currentProjectId: options.currentProjectId ?? PROJECT_CONTOSO,
    // The real app version, so the status bar and the launch check agree with the build
    // rather than with the mock's placeholder.
    appVersion: options.appVersion ?? null,
    // When each session's recording ends and why (loadDemoEnds): a working session's clock and
    // whether it finishes, without fetching a stream.
    ends: installed.ends ?? {},
    // How long before its recording's end the live frame opens a working session (the manifest's
    // liveTailMs; a session row can carry its own).
    liveTailMs: options.liveTailMs ?? 90000,
  };
  const scrollback = installed.scrollback ?? {};
  const changes = installed.changes ?? {};
  const peeks = installed.peeks ?? {};
  // The frame and Monitor peek at the moment the live frame opens each working session
  // (loadDemoOpenFrames): what a still and the captures show for it.
  const openFrames = installed.openFrames ?? {};
  const tiledFrames = installed.tiledFrames ?? {};
  // How each working session's Monitor peek changes as its recording plays (loadDemoPeekTimelines):
  // the motion a Monitor card shows on the desktop, on the recording's own clock.
  const peekTimelines = installed.peekTimelines ?? {};
  // What each session's agent said, on the recording's own clock (loadDemoMessageTrails). The
  // board card's default Card Preview prints the newest line, so this is the card's own text and
  // it moves with the replay. A session absent here legitimately has none; see the loader.
  const messageTrails = installed.messageTrails ?? {};
  // Both real callers pass MESSAGE_TRAIL_MAX_ENTRIES. It is restated rather than imported because
  // this module must stay free of Node imports (demo/vite.config.mts bundles it for the browser),
  // and the tracker reaches node:events and node:fs.
  const messageTrailMaxEntries = options.messageTrailMaxEntries ?? 5;
  // Every session with a terminal replays a recording; there is no hand-authored fallback. A
  // missing one would be a blank terminal in the frame and in every capture, so it fails the
  // build and the rig instead. Read from every recording passed in, the scene-only rows' with the
  // install's, wherever the seed then carries them.
  const recorded = options.scrollback ?? {};
  const missingRecordings = DEMO_ALL_SESSIONS
    .filter((session) => session.status !== 'queued' && !(typeof recorded[session.id] === 'string' && recorded[session.id].length > 0))
    .map((session) => session.id);
  if (missingRecordings.length > 0) {
    throw new Error(
      `[demo] no terminal recording for ${missingRecordings.join(', ')}: add each to `
      + 'tests/captures/fixtures/demo/manifest.json and run "node scripts/capture-demo-sessions.mjs --skip-existing"',
    );
  }
  // An archived task with no run would draw "-" in every Completed Tasks cell; refuse it here, at
  // build time, rather than at module load, which the recorder itself needs.
  if (DEMO_ARCHIVED_TASKS_WITHOUT_RUN.length > 0) {
    throw new Error(
      `[demo] no recorded run for ${DEMO_ARCHIVED_TASKS_WITHOUT_RUN.length} archived task(s), first ${DEMO_ARCHIVED_TASKS_WITHOUT_RUN[0]}: `
      + 'run "node scripts/capture-demo-archived-runs.mjs"',
    );
  }
  return `
    (function () {
      var data = ${JSON.stringify(dataset)};
      var worktreeSubpath = ${JSON.stringify(WORKTREE_SUBPATH)};
      var scrollback = ${JSON.stringify(scrollback)};
      var changes = ${JSON.stringify(changes)};
      var peeks = ${JSON.stringify(peeks)};
      var openFrames = ${JSON.stringify(openFrames)};
      var tiledFrames = ${JSON.stringify(tiledFrames)};
      var peekTimelines = ${JSON.stringify(peekTimelines)};
      var messageTrails = ${JSON.stringify(messageTrails)};
      var messageTrailMaxEntries = ${JSON.stringify(messageTrailMaxEntries)};
      var cellWidths = ${JSON.stringify(options.cellWidths ?? { wide: [], zero: [] })};
      var history = ${JSON.stringify(installed.history ?? {})};
      var sendFrames = ${installed.sendFrames === 'separate' ? 'window.__demoSendFrames || {}' : JSON.stringify(installed.sendFrames ?? {})};
      // Each scene-only row's recorded sessions, keyed by task id: carried here, or left to the
      // row's own script, which demo/boot.js writes into the page ahead of this one only on a frame
      // that names the row (the \`sceneRowData\` option).
      var sceneRowData = ${options.sceneRowData === 'separate' ? 'window.__demoSceneRowData || {}' : JSON.stringify(split.rows)};
      // The scene-only rows a scene names (its \`rows\`, which demo/boot.js publishes before calling
      // this): each task and its sessions join the install HERE, ahead of the session patches and
      // of everything derived from a row, so a scene can patch one and the Monitor, the usage and
      // the clock describe it like any other. boot.js has already refused an id the build does not
      // carry. The captures seed publishes none.
      //
      // A row on a project the install does not have brings that project with it, ahead of every
      // row, and the frame opens on it: the scene is about that board. A frame shows one project,
      // so rows naming two such projects are refused.
      var sceneProjectId = null;
      (window.__demoSceneRows || []).forEach(function (taskId) {
        var sceneTask = data.sceneTasks.find(function (task) { return task.id === taskId; });
        if (!sceneTask) throw new Error('No scene-only task "' + taskId + '" in the sample install\\'s scene rows');
        var installed = data.projects.some(function (project) { return project.id === sceneTask.projectId; });
        if (!installed) {
          var sceneProject = data.sceneProjects.find(function (project) { return project.id === sceneTask.projectId; });
          if (!sceneProject) throw new Error('No project "' + sceneTask.projectId + '" for the scene-only task "' + taskId + '"');
          if (sceneProjectId !== null) {
            throw new Error('A frame opens on one project, and its scene-only rows name two: "' + sceneProjectId + '" and "' + sceneProject.id + '"');
          }
          data.projects.push(sceneProject);
          sceneProjectId = sceneProject.id;
          data.currentProjectId = sceneProject.id;
        }
        // The row's frames, diff, peeks, trail and blame join the maps the install's sessions are
        // read from, so nothing below can tell a scene-only session from any other.
        var sceneRecorded = sceneRowData[taskId];
        if (!sceneRecorded) throw new Error('No recorded sessions for the scene-only task "' + taskId + '": its scene-rows script did not run before the seed');
        ${SCENE_ROW_DATA_KEYS.map((key) => `Object.assign(${SCENE_ROW_MERGE_TARGETS[key]}, sceneRecorded.${key});`).join('\n        ')}
        Object.keys(sceneRecorded.blame).forEach(function (projectName) {
          if (history[projectName]) Object.assign(history[projectName].blame, sceneRecorded.blame[projectName]);
        });
        data.tasks.push(sceneTask);
        data.sceneSessions.forEach(function (session) { if (session.taskId === taskId) data.sessions.push(session); });
      });
      // The hosts the frame's projects live on, and only those: a frame with no project on a host
      // keeps an empty Hosts card.
      var seededHosts = data.sshHosts.filter(function (host) {
        return data.projects.some(function (project) { return project.remote && project.remote.hostId === host.id; });
      });
      // A scene's session patches (demo/boot.js publishes them before calling this) are folded
      // into the sessions HERE, before anything is derived from one, so the row, the Monitor row,
      // the usage, the activity stats, and the clock all describe the patched session. A patch
      // applied to the rows afterwards left the rest describing the dataset's. The captures seed
      // publishes none, so the sample install is exactly the dataset there.
      var sessionPatches = window.__demoSessionPatches || {};
      data.sessions = data.sessions.map(function (session) {
        var patch = sessionPatches[session.id];
        if (!patch) return session;
        var patched = Object.assign({}, session);
        if (patch.status) patched.status = patch.status;
        if (patch.activity) patched.activity = patch.activity;
        // The moment after a relaunch: main has respawned the agent on its own conversation
        // (resume-suspended.ts) and it has not printed yet. Main has no usage for the new PTY
        // until its status line paints, so the card reads "Resuming agent..." rather than a model.
        if (patch.resuming) patched.resuming = true;
        return patched;
      });
      var now = Date.now();
      function minutesAgo(minutes) { return new Date(now - minutes * 60000).toISOString(); }
      function daysAgo(days) { return minutesAgo(days * 1440); }
      // When an archived task's last run ended: ten minutes before the task was archived, as a Done
      // move suspends a finished agent. Its Completed Tasks row and its graph node both read this.
      function archivedExitedAtMs(task) { return now - task.archivedDaysAgo * 1440 * 60000 - 10 * 60000; }
      var projectsById = {};
      data.projects.forEach(function (project) { projectsById[project.id] = project; });
      // Where a session's agent runs, as main reports it in the session's cwd: this computer's folder
      // for a local project, and for a project on a host the host's own folder, which the stand-in
      // folder under the config folder maps to (remote-worktrees.ts, hostWorktreePathFor).
      function sessionCwdOf(project, localPath) {
        if (!project.remote || localPath.indexOf(project.path) !== 0) return localPath;
        return project.remote.path.replace(/\\/+$/, '') + localPath.slice(project.path.length).replace(/\\\\/g, '/');
      }
      var tasksById = {};
      data.tasks.forEach(function (task) { tasksById[task.id] = task; });
      function laneName(projectId, slug) {
        var lanes = data.lanesByProject[projectId] || [];
        for (var index = 0; index < lanes.length; index++) if (lanes[index].slug === slug) return lanes[index].name;
        return slug;
      }
      // The mock's live state (its session, task, and swimlane arrays), kept so a visitor's
      // drag or click can add a session the way the main process would.
      var mockState = null;

      // What sessions.getActivityStats() serves the Developer tab's activity debug overlay.
      // Derived from the session's OWN seeded events and activity state, never authored: the
      // overlay's whole job is to explain why the engine reports what it reports, and a panel of
      // invented counters beside a real activity pill would be the one thing on this board that
      // does not agree with itself.
      //
      // Most of the snapshot has a documented correct value here rather than a derived one, and
      // that is not a shortcut. In \`compensationCounters\`, "in a clean session every watchdog and
      // forced-transition field reads 0", and no seeded session has had a watchdog fire.
      // \`recentPtyChunks\` is "empty in production builds where the recorder is
      // dead-code-eliminated", which is the build this renderer IS. The background-shell,
      // subagent and internal-agent counters are zero because no seeded session runs any of them.
      //
      // One field is a placeholder and is called out rather than faked: \`permissionAwaitedToolId\`
      // wants the tool_use_id a PermissionRequest hook carried, and a recording keeps the agent's
      // BYTES, not its hook payloads. Null is what the overlay shows for "not captured"; a
      // plausible id would be the invention this comment exists to refuse.
      // A waiting session's reason, as main's engine reports it: the moment it started waiting
      // (its last seeded event) and what it waits for, the kind its recording shows on screen.
      // The card's mark, its tip and the Monitor's line all read the kind off this.
      function waitReasonFor(session) {
        var events = session.events || [];
        var last = events.length > 0 ? events[events.length - 1] : null;
        var since = last ? now - last.minutesAgo * 60000 : now;
        return session.waitKind
          ? { kind: 'permission', since: since, waitKind: session.waitKind }
          : { kind: 'permission', since: since };
      }

      function activityStatsFor(session) {
        var events = session.events || [];
        var last = events.length > 0 ? events[events.length - 1] : null;
        var lastSignalAt = last ? now - last.minutesAgo * 60000 : null;
        var thinking = session.activity === 'thinking';
        var permission = session.activity === 'permission';
        var needsUser = session.activity === 'idle' || permission;
        var reason;
        if (permission) reason = waitReasonFor(session);
        else if (thinking) reason = { kind: 'tool', pendingCount: 1, currentTool: last ? last.tool : null };
        else reason = { kind: 'idle', since: lastSignalAt || now };
        // One entry per seeded tool call, which is exactly the run the engine would have recorded,
        // plus the step that parked the session when it is not still working.
        var transitions = events.map(function (event) {
          return {
            ts: now - event.minutesAgo * 60000,
            from: 'thinking', to: 'thinking', reasonKind: 'tool',
            trigger: 'event:tool_start', counterDelta: 'tools +1',
          };
        });
        if (needsUser && lastSignalAt !== null) {
          transitions.push({
            ts: lastSignalAt,
            from: 'thinking', to: session.activity, reasonKind: permission ? 'permission' : 'idle',
            trigger: permission ? 'event:permission' : 'event:idle',
            counterDelta: permission ? 'permission yes' : 'turn no',
          });
        }
        return {
          sessionId: session.id,
          activity: session.activity,
          reason: reason,
          pendingToolCount: thinking ? 1 : 0,
          subagentDepth: 0,
          backgroundShellIds: [],
          anonymousBackgroundShellCount: 0,
          exemptBackgroundShellIds: [],
          turnActive: thinking,
          permissionPending: permission,
          permissionAwaitedToolId: null,
          permissionWaitKind: permission && session.waitKind ? session.waitKind : null,
          msSinceLastSignal: lastSignalAt === null ? null : now - lastSignalAt,
          lastSignalAt: lastSignalAt,
          lastPtyOutputAt: lastSignalAt,
          msSincePtyOutput: lastSignalAt === null ? null : now - lastSignalAt,
          pendingIdleArmed: false,
          needsUserSince: needsUser ? lastSignalAt : null,
          idleHintPending: false,
          retryFailurePending: false,
          recentTransitions: transitions.slice(-20),
          compensationCounters: {
            staleThinking: 0, bgShellHatch: 0, stuckPendingTools: 0, forceThinking: 0,
            forceIdle: 0, unmatchedBgShellEnd: 0, ignoredInnerSubagentStop: 0,
            duplicateSubagentStop: 0, duplicateSubagentStart: 0, internalAgentToolEvent: 0,
            stuckSubagent: 0,
          },
          recentPtyChunks: [],
        };
      }

      // The trail a session has shown by a given moment of its replay: every line up to then,
      // keeping the newest few, which is exactly what MessageTrailTracker.merge pushes.
      function trailAt(sessionId, offsetMs) {
        var all = messageTrails[sessionId] || [];
        var visible = [];
        for (var index = 0; index < all.length; index++) {
          if (all[index].t > offsetMs) break;
          visible.push({ uuid: all[index].uuid, ts: all[index].ts, text: all[index].text });
        }
        return visible.slice(-messageTrailMaxEntries);
      }
      // Where a session's replay opens: a working session opens its recording a tail before the
      // end, and every other one is already at its end, so it shows the line its agent finished on.
      function replayOpensAt(session) {
        var end = data.ends[session.id];
        var duration = end ? end.durationMs : Infinity;
        var tail = session.activity === 'thinking' ? (session.liveTailMs || data.liveTailMs) : 0;
        return Math.max(0, duration - tail);
      }

      // The Knowledge Graph's snapshots, one per project, and its Projects picker, from graphs
      // (shippedKnowledgeGraph). The map itself is the fixture main's pipeline built
      // (DEMO_KNOWLEDGE_GRAPH); what main's documentMetadata joins from the board's rows is joined
      // here from the same rows, so a node's title, model, cost, tokens, outcome and last activity
      // are the card's own. A working session's last activity is its newest tool call, and an
      // archived task's is when its run ended, the moment its Completed Tasks row records.
      function knowledgeGraphSeed(graphs) {
        var sessionsById = {};
        data.sessions.forEach(function (session) { sessionsById[session.id] = session; });
        var summariesByTask = {};
        data.archivedSummaries.forEach(function (summary) { summariesByTask[summary.taskId] = summary; });
        function laneRole(task) {
          var lanes = data.lanesByProject[task.projectId] || [];
          for (var index = 0; index < lanes.length; index++) if (lanes[index].slug === task.lane) return lanes[index].role;
          return null;
        }
        function nodeFacts(node) {
          var task = node.taskId ? tasksById[node.taskId] : null;
          var facts = {
            title: task ? task.title : null, displayId: task ? task.display_id : null,
            model: null, effort: null, durationMs: null, costUsd: null, tokens: null, lastActivityMs: null,
            outcome: task ? (task.archivedDaysAgo || laneRole(task) === 'done' ? 'done' : 'active') : null,
          };
          var session = sessionsById[node.sessionId];
          if (session) {
            var events = session.events || [];
            var newestMinutesAgo = events.length > 0 ? events[events.length - 1].minutesAgo : (task ? task.updatedMinutesAgo : session.startedMinutesAgo);
            var used = Math.round(session.contextWindowSize * session.contextPercent / 100);
            facts.model = session.model ? session.model.displayName : null;
            facts.effort = session.effort || null;
            facts.durationMs = session.durationMinutes * 60000;
            facts.costUsd = session.costUsd;
            facts.tokens = used > 0 ? used : null;
            facts.lastActivityMs = now - newestMinutesAgo * 60000;
            return facts;
          }
          var summary = task ? summariesByTask[task.id] : null;
          if (summary) {
            facts.model = summary.modelDisplayName;
            facts.effort = summary.effort;
            facts.durationMs = summary.durationMs;
            facts.costUsd = summary.costUsd;
            facts.tokens = summary.inputTokens + summary.outputTokens;
            facts.lastActivityMs = archivedExitedAtMs(task);
          }
          return facts;
        }
        var snapshots = {};
        var projects = [];
        data.projects.forEach(function (project) {
          var graph = graphs.projects[project.id];
          if (!graph) return;
          var newest = null;
          var nodes = graph.projection.nodes.map(function (node) {
            var facts = nodeFacts(node);
            if (facts.lastActivityMs !== null && (newest === null || facts.lastActivityMs > newest)) newest = facts.lastActivityMs;
            return Object.assign({}, node, facts);
          });
          var corpus = function (name) {
            for (var index = 0; index < graph.index.corpora.length; index++) if (graph.index.corpora[index].corpus === name) return graph.index.corpora[index];
            return { documents: 0 };
          };
          snapshots[project.id] = {
            projectId: project.id,
            // Built after the newest conversation it draws, which is what "not stale" means.
            projection: Object.assign({}, graph.projection, { nodes: nodes, builtAt: new Date(newest === null ? now : newest).toISOString() }),
            coverage: graph.coverage, index: graph.index,
            building: false, buildProgress: null, stale: false, semanticAvailable: true,
            projectionKey: project.id + ':' + graph.projection.signature,
          };
          projects.push({
            id: project.id, name: project.name,
            conversations: corpus('conversation').documents, taskRecords: corpus('task').documents,
            lastActivityMs: newest,
          });
        });
        return { snapshots: snapshots, projects: projects };
      }

      // An EMPTY install: the welcome screen a first launch lands on. The frame's boot script sets
      // window.__demoInstall from the scene; nothing but the returning-user markers is seeded, so
      // the renderer hydrates with no project and mounts the welcome screen, whose agent detection
      // grid reads the same agent list the sample install reports.
      var emptyInstall = window.__demoInstall === 'empty';

      window.__mockPreConfigure(function (state) {
        if (emptyInstall) {
          if (data.appVersion) state.config.lastWhatsNewShownVersion = data.appVersion;
          mockState = state;
          return { currentProjectId: null };
        }
        data.groups.forEach(function (group) {
          state.projectGroups.push({ id: group.id, name: group.name, position: group.position, is_collapsed: group.is_collapsed });
        });
        data.projects.forEach(function (project) {
          var projectRow = {
            id: project.id, name: project.name, path: project.path, github_url: project.github_url,
            default_agent: project.default_agent, group_id: project.group_id, position: project.position,
            last_opened: minutesAgo(project.lastOpenedMinutesAgo), created_at: daysAgo(project.createdDaysAgo),
          };
          if (project.remote) projectRow.remote = { hostId: project.remote.hostId, path: project.remote.path };
          state.projects.push(projectRow);
          // The project's Browser default URL, which every task's Browser pane opens on unless
          // the task pins its own (Settings, Browser, Default URL).
          if (project.dev_url) {
            state.projectConfigs[project.path] = Object.assign({}, state.projectConfigs[project.path], { browser: { defaultUrl: project.dev_url } });
          }
          (data.lanesByProject[project.id] || []).forEach(function (lane) {
            state.swimlanes.push({
              id: lane.id,
              projectId: project.id,
              board_id: lane.board_id,
              name: lane.name, description: lane.description || null, role: lane.role, color: lane.color, icon: lane.icon,
              is_archived: lane.is_archived, is_ghost: false,
              permission_mode: lane.permission_mode, permission_strategy: null,
              auto_spawn: lane.auto_spawn, auto_command: null, plan_exit_target_id: null, plan_approval: 'manual',
              agent_override: lane.agent || null, handoff_context: false, max_agents: null,
              position: lane.position, created_at: daysAgo(project.createdDaysAgo),
            });
          });
        });
        data.tasks.forEach(function (task) {
          var project = projectsById[task.projectId];
          var row = {
            id: task.id, projectId: task.projectId, display_id: task.display_id, title: task.title, description: task.description,
            swimlane_id: task.swimlane_id, position: task.position,
            agent: task.agent, session_id: task.session_id,
            worktree_path: task.worktree_folder ? project.path + worktreeSubpath + task.worktree_folder : null,
            worktree_folder: task.worktree_folder, branch_name: task.branch_name,
            pr_number: task.pr_number, pr_url: task.pr_url, pr_state: task.pr_state, pr_merge_readiness: task.pr_merge_readiness, base_branch: task.base_branch,
            use_worktree: task.worktree_folder ? 1 : null, labels: task.labels, priority: task.priority,
            automations_disabled: false,
            attachment_count: task.attachment_count, archived_at: task.archivedDaysAgo ? daysAgo(task.archivedDaysAgo) : null,
            issue_links: task.issue_links || [],
            local_artifacts: task.local_artifacts || [],
            created_at: daysAgo(task.createdDaysAgo), updated_at: minutesAgo(task.updatedMinutesAgo),
          };
          if (task.archivedDaysAgo) state.archivedTasks.push(row); else state.tasks.push(row);
        });
        // The Completed Tasks dialog's cost, duration, token, tool, file, and line cells, timed from
        // when the run ended (archivedExitedAtMs).
        data.archivedSummaries.forEach(function (summary) {
          var task = tasksById[summary.taskId];
          var exitedAtMs = archivedExitedAtMs(task);
          var toolBreakdown = data.archivedToolBreakdowns[summary.taskId];
          state.summaryCache[summary.taskId] = {
            sessionId: data.archivedSessionIds[summary.taskId],
            totalCostUsd: summary.costUsd, totalInputTokens: summary.inputTokens, totalOutputTokens: summary.outputTokens,
            modelDisplayName: summary.modelDisplayName, durationMs: summary.durationMs,
            // The sample install records no Design agent, so none of its cost is Design spend.
            designAgentCostUsd: 0,
            toolCallCount: toolBreakdown.reduce(function (sum, tool) { return sum + tool.callCount; }, 0),
            compactionCount: 0, linesAdded: summary.linesAdded, linesRemoved: summary.linesRemoved, filesChanged: summary.filesChanged,
            taskCreatedAt: daysAgo(task.createdDaysAgo),
            startedAt: new Date(exitedAtMs - summary.durationMs).toISOString(),
            exitedAt: new Date(exitedAtMs).toISOString(), exitCode: 0,
            toolBreakdown: toolBreakdown,
          };
          // The completed task view derives its report from the summary above; the recorded run
          // adds its agent, effort, and permission mode. The runs record no closing message, so the
          // view shows none rather than an authored one.
          state.taskRunFacts[summary.taskId] = { agent: task.agent, effort: summary.effort, permissionMode: summary.permissionMode };
        });
        data.sessions.forEach(function (session, index) {
          var project = projectsById[session.projectId];
          var task = session.taskId ? tasksById[session.taskId] : null;
          state.sessions.push({
            id: session.id, taskId: session.taskId, projectId: session.projectId, pid: 20000 + index,
            status: session.status, shell: 'bash',
            cwd: sessionCwdOf(project, task && task.worktree_folder ? project.path + worktreeSubpath + task.worktree_folder : project.path),
            startedAt: minutesAgo(session.startedMinutesAgo), exitCode: null, resuming: !!session.resuming,
            transient: session.transient || false, branch: session.commandTerminalBranch || null,
            commandTerminalSlot: session.commandTerminalSlot || null,
          });
          if (session.activity) {
            state.activityCache[session.id] = session.activity;
            state.activityStatsCache[session.id] = activityStatsFor(session);
          }
          // A wait's reason is seeded before the renderer mounts, as the trail below is: it names
          // what the agent waits for, so the card paints the bubble or the shield from its first
          // frame. The other sessions keep no seeded reason, as before.
          if (session.activity === 'permission') state.activityReasonCache[session.id] = waitReasonFor(session);
          // Seeded BEFORE the renderer mounts, not pushed after: syncSessions reconciles the store
          // against the getMessageTrails() snapshot, so a push-only seed would be dropped, and a
          // card would paint its description first and then flip.
          var seededTrail = trailAt(session.id, replayOpensAt(session));
          if (seededTrail.length > 0) state.messageTrailCache[session.id] = seededTrail;
          state.eventCache[session.id] = session.events.map(function (event) {
            return { ts: now - event.minutesAgo * 60000, type: 'tool_start', tool: event.tool, detail: event.detail };
          });
        });
        data.backlog.forEach(function (item) {
          state.backlogTasks.push({
            id: item.id, projectId: item.projectId, title: item.title, description: item.description, priority: item.priority,
            labels: item.labels, position: item.position, assignee: null, due_date: null, item_type: null,
            external_id: item.external_id, external_source: item.external_source, external_url: item.external_url,
            sync_status: item.external_source ? 'synced' : null, external_metadata: null, attachment_count: 0,
            created_at: daysAgo(item.createdDaysAgo), updated_at: daysAgo(item.createdDaysAgo),
          });
        });
        state.config.backlog.labelColors = data.labelColors;
        if (data.appVersion) state.config.lastWhatsNewShownVersion = data.appVersion;
        // The concurrency cap leaves room above the running count, so a drag into an auto-spawn
        // column starts an agent the way it does on the desktop rather than queueing it.
        state.config.agent.maxConcurrentSessions = data.sessions.filter(function (session) { return session.status === 'running'; }).length + 4;
        // Semantic search on, as it was when the maps were built, so Settings and the map's Index
        // panel describe the same index.
        state.config.knowledgeGraph = Object.assign({}, data.knowledgeGraphConfig);
        // The Command Terminal rail at the width its recordings were measured beside
        // (SAMPLE_INSTALL_RAIL_WIDTH_PX says why).
        state.config.commandTerminalRail = { width: ${SAMPLE_INSTALL_RAIL_WIDTH_PX}, collapsed: false };
        // The hosts this frame's projects live on go into the mock's own list, so the SSH tab edits,
        // reconnects and removes them as it would a host the visitor added, and counts their
        // projects from the project table. The agents' versions there are the recordings'.
        if (seededHosts.length > 0) {
          window.__mockSeedSshHosts(seededHosts.map(function (host) {
            return {
              host: {
                id: host.id, name: host.name, destination: host.destination, key_path: host.key_path, key_created: host.key_created,
                created_at: daysAgo(host.createdDaysAgo), removed_at: null, reveal_pending: false,
              },
              state: host.state, detail: null, since: minutesAgo(host.stateChangedMinutesAgo), projectCount: 0,
            };
          }));
          window.__mockHostAgentVersions = data.hostAgentVersions;
        }
        mockState = state;
        // The maps themselves are answered by the Knowledge Graph section below, when asked.
        return {
          currentProjectId: data.currentProjectId,
          memoryStatus: data.knowledgeGraphStatus,
        };
      });

      if (data.appVersion) {
        window.electronAPI.app.getVersion = function () { return Promise.resolve(data.appVersion); };
      }
      window.__mockAgentListOverrides = data.agentOverrides;
      // The boards of a project that has several. A scene that seeds its own map replaces this one
      // whole (demo/boot.js assigns it after this script), so it has to carry these too.
      window.__mockProjectBoards = data.boardsByProject;
      // A host's Kangentic program is this app's own version, the one a connection installs, and it
      // holds the terminals running for the host's projects. The mock's fixed answer would print an
      // older program and a count no board in the frame matches.
      // The projects are read through the bridge, as the mock holds them now: Remove and Clear data
      // replace its list, and main stops a cleared project's agents, so they count no more.
      var originalHostProgram = window.electronAPI.ssh.hostProgram;
      window.electronAPI.ssh.hostProgram = function (hostId) {
        var receiver = this;
        var args = arguments;
        return Promise.all([originalHostProgram.apply(receiver, args), window.electronAPI.projects.list()]).then(function (answers) {
          var program = answers[0];
          if (!mockState) return program;
          var onHost = {};
          answers[1].forEach(function (project) {
            if (project.remote && project.remote.hostId === hostId) onHost[project.id] = true;
          });
          var liveSessions = mockState.sessions.filter(function (session) {
            return session.status === 'running' && onHost[session.projectId] === true;
          }).length;
          var version = data.appVersion ? { version: data.appVersion, appVersion: data.appVersion, installedVersions: [data.appVersion] } : {};
          return Object.assign({}, program, version, { liveSessions: liveSessions });
        });
      };
      // The Changes panel's Pull request section, for the PRs whose rows read failing.
      window.__mockPrChecks = data.prChecks;

      // Dictation runs the renderer's whole pipeline for real on a press (the hotkey, the mic
      // request the mock grants, the engine start, the audio worklet over the silent stream
      // demo/boot.js supplies), and the chip shows its live state. getInfo is main's own
      // selection for this machine (DEMO_DICTATION_INFO), so the Dictation tab lists the models
      // the desktop would. What the engine hears is the recorded utterance the dictation section
      // below replays.
      window.__mockDictationInfoOverrides = data.dictationInfo;

      // Quick Find answers from the sample install itself: a keyword match over the tasks, the
      // backlog, and each session's events, scoped the way the palette asks (this project or all
      // of them). The desktop runs FTS5 in main over the same rows; here the rows are the index,
      // so a visitor's query finds what the desktop's would, ranked title matches first.
      function searchSnippet(text, query) {
        var haystack = String(text || '');
        var at = haystack.toLowerCase().indexOf(query);
        if (at === -1) return null;
        var start = Math.max(0, at - 40);
        var snippet = (start > 0 ? '…' : '') + haystack.slice(start, Math.min(haystack.length, at + query.length + 60));
        var offset = at - start + (start > 0 ? 1 : 0);
        return { snippet: snippet, matchStart: offset, matchEnd: offset + query.length };
      }
      window.electronAPI.search.everything = function (request) {
        var query = String((request && request.query) || '').trim().toLowerCase();
        if (!query || !mockState) return Promise.resolve([]);
        var scopeProject = request && request.scope === 'all' ? null : (request && request.currentProjectId) || null;
        var inScope = function (projectId) { return !scopeProject || projectId === scopeProject; };
        var hits = [];
        var taskHit = function (task, archived) {
          if (!inScope(task.projectId)) return;
          var fromTitle = searchSnippet(task.title, query);
          var match = fromTitle || searchSnippet(task.description, query);
          if (!match) return;
          hits.push({
            kind: 'task', projectId: task.projectId, projectName: projectsById[task.projectId].name,
            snippet: match.snippet, matchStart: match.matchStart, matchEnd: match.matchEnd,
            taskId: task.id, displayId: task.display_id, taskTitle: task.title, archived: archived,
            snippetField: fromTitle ? 'title' : 'description',
          });
        };
        mockState.tasks.forEach(function (task) { taskHit(task, false); });
        mockState.archivedTasks.forEach(function (task) { taskHit(task, true); });
        mockState.backlogTasks.forEach(function (item) {
          if (!inScope(item.projectId)) return;
          var fromTitle = searchSnippet(item.title, query);
          var match = fromTitle || searchSnippet(item.description, query);
          if (!match) return;
          hits.push({
            kind: 'backlog', projectId: item.projectId, projectName: projectsById[item.projectId].name,
            snippet: match.snippet, matchStart: match.matchStart, matchEnd: match.matchEnd,
            backlogId: item.id, backlogTitle: item.title, snippetField: fromTitle ? 'title' : 'description',
          });
        });
        mockState.sessions.forEach(function (session) {
          if (!session.taskId || !inScope(session.projectId)) return;
          var task = tasksById[session.taskId];
          if (!task) return;
          (mockState.eventCache[session.id] || []).forEach(function (event) {
            var match = searchSnippet((event.tool || '') + ' ' + (event.detail || ''), query);
            if (!match) return;
            hits.push({
              kind: 'session_event', projectId: session.projectId, projectName: projectsById[session.projectId].name,
              snippet: match.snippet, matchStart: match.matchStart, matchEnd: match.matchEnd,
              taskId: task.id, taskTitle: task.title, sessionId: session.id, agentName: task.agent || projectsById[session.projectId].default_agent,
              eventTs: event.ts, eventKey: session.id + ':' + event.ts, eventType: event.type,
            });
          });
        });
        return Promise.resolve(hits);
      };

      // The Command Terminal's Earlier list, for a scene that opts in with the
      // __mockCommandTerminalEarlier seed (the sample install itself has no ended terminal
      // conversations, so every other frame's rail shows none). A scene's seeds land after this
      // script runs, so the flag is read on the first ask. The rows are timed from the page's own
      // clock like every other row here, never from the build, since the rail prints how long ago
      // each ended. The rows go into the mock's own store, so its rename and remove act on them as
      // main would. Search reads the conversations' text the way the corpus answers: every word
      // present, one hit per conversation with the passage around the first word, which the rail
      // shows under its name. Like main, it also answers for a row the name already matched, and
      // the rail drops that hit (useEarlierSearch), so only the text-only rows show under In
      // conversations.
      var earlierSeeded = false;
      function seedEarlier() {
        if (earlierSeeded || !window.__mockCommandTerminalEarlier) return;
        earlierSeeded = true;
        var entries = data.commandTerminalEarlier.map(function (conversation) {
          return {
            agentSessionId: conversation.agentSessionId, label: conversation.label, firstPrompt: conversation.firstPrompt,
            agentName: conversation.agentName, endedAt: minutesAgo(conversation.endedMinutesAgo),
          };
        });
        var history = window.__mockCommandTerminalHistory || {};
        history[data.currentProjectId] = entries;
        window.__mockCommandTerminalHistory = history;
      }
      // The passage the corpus answers with. Main's FTS5 snippet() keeps a window of 12 tokens
      // (retrieval-store.ts) with the match a few words in. A 40-character lead would push the
      // match off the end of the rail's narrow row. Ellipses mark a cut side, as main's do.
      var EARLIER_SNIPPET_WORDS = 12;
      var EARLIER_SNIPPET_LEAD_WORDS = 3;
      function earlierSnippet(text, word) {
        var words = text.split(/\\s+/);
        var matchWordIndex = 0;
        while (matchWordIndex < words.length && words[matchWordIndex].toLowerCase().indexOf(word) === -1) matchWordIndex += 1;
        var start = Math.max(0, Math.min(matchWordIndex - EARLIER_SNIPPET_LEAD_WORDS, words.length - EARLIER_SNIPPET_WORDS));
        var end = Math.min(words.length, start + EARLIER_SNIPPET_WORDS);
        var snippet = (start > 0 ? '…' : '') + words.slice(start, end).join(' ') + (end < words.length ? '…' : '');
        var matchStart = snippet.toLowerCase().indexOf(word);
        return { snippet: snippet, matchStart: matchStart, matchEnd: matchStart + word.length };
      }
      var listEarlier = window.electronAPI.sessions.listCommandTerminalHistory;
      window.electronAPI.sessions.listCommandTerminalHistory = function (projectId) {
        seedEarlier();
        return listEarlier(projectId);
      };
      window.electronAPI.sessions.searchCommandTerminalHistory = function (projectId, query) {
        seedEarlier();
        var words = String(query || '').trim().toLowerCase().split(/\\s+/).filter(function (word) { return word.length > 0; });
        var listed = ((window.__mockCommandTerminalHistory || {})[projectId] || []).map(function (entry) { return entry.agentSessionId; });
        var hits = [];
        if (earlierSeeded && words.length > 0) {
          data.commandTerminalEarlier.forEach(function (conversation) {
            if (listed.indexOf(conversation.agentSessionId) === -1) return;
            var lower = conversation.text.toLowerCase();
            if (!words.every(function (word) { return lower.indexOf(word) !== -1; })) return;
            var match = earlierSnippet(conversation.text, words[0]);
            hits.push({ agentSessionId: conversation.agentSessionId, snippet: match.snippet, matchStart: match.matchStart, matchEnd: match.matchEnd });
          });
        }
        return Promise.resolve({ indexingOff: false, hits: hits });
      };

      // Monitor rows are DERIVED from the sessions so the two views cannot disagree. The output
      // peek is the recording's own last lines as the terminal displays them (rendered at build
      // time by loadDemoPeeks), or for a working session the lines at the moment the frame opens
      // it; the authored peek covers only a session with no recording.
      function seededPeek(session) {
        var open = session.activity === 'thinking' ? openFrames[session.id] : null;
        if (open) return open.peek;
        return peeks[session.id] || session.peek;
      }
      // A session with no usage yet has no model and no context in main's snapshot
      // (monitor-aggregator.ts reads both from the usage cache, the model falling back to the one
      // it was started with, which the sample install never sets): one resuming, whose status line
      // has not painted, and one queued, which has not started at all.
      function hasUsageYet(session) {
        return !session.resuming && session.status !== 'queued';
      }
      window.__mockMonitorRows = (emptyInstall ? [] : data.sessions).map(function (session) {
        var project = projectsById[session.projectId];
        var task = session.taskId ? tasksById[session.taskId] : null;
        return {
          sessionId: session.id, projectId: session.projectId, projectName: project.name,
          taskId: session.taskId || session.id, taskTitle: task ? task.title : 'Command Terminal 1',
          // What a card that is not live shows (monitorSlotKind), as main's snapshot carries it.
          description: task && task.description ? task.description : null,
          outputPeek: seededPeek(session), displayId: task ? task.display_id : null,
          columnName: task ? laneName(task.projectId, task.lane) : '',
          commandTerminalBranch: session.commandTerminalBranch || null,
          priority: task ? task.priority || 0 : 0,
          labels: task ? task.labels : [], prUrl: task ? task.pr_url : null, prNumber: task ? task.pr_number : null,
          prState: task ? task.pr_state : null, prMergeReadiness: task ? task.pr_merge_readiness : null,
          agentName: session.agent, modelDisplayName: session.model && hasUsageYet(session) ? session.model.displayName : null,
          effort: session.effort, permissionMode: session.permissionMode,
          startedAt: minutesAgo(session.startedMinutesAgo), exitedAt: null,
          status: session.status, activity: session.activity,
          activityReason: session.activity === 'permission' ? waitReasonFor(session) : null,
          lastEvent: null, contextPercent: hasUsageYet(session) ? session.contextPercent : null, isolated: session.isolated || false,
          isCommandTerminal: session.transient || false,
          // The sample install holds no task with its automations off and starts no workflow (a
          // workflow is a scene seed, joined by a task patch after these rows are built, as a
          // patched card's column is), so every row is a plain task's, on its column's track.
          automationsDisabled: false, workflow: null,
          track: task ? data.monitorTracksByLane[task.swimlane_id] || null : null,
          modelReported: Boolean(session.model) && hasUsageYet(session),
          // Main reads this from its live Browser panes, and the sample install opens none.
          browserRunning: false,
        };
      });

      var usageBySession = {};
      // A resuming session's usage is held back until its first output, when the status line
      // would deliver it (fireFirstOutput), so getUsage has nothing for it before then.
      var heldUsageBySession = {};
      data.sessions.forEach(function (session) {
        // A queued session has not started, so it has no usage at all.
        if (!session.model || session.contextPercent === null || session.status === 'queued') return;
        var used = Math.round(session.contextWindowSize * session.contextPercent / 100);
        var usageMap = session.resuming ? heldUsageBySession : usageBySession;
        usageMap[session.id] = {
          model: session.model,
          contextWindow: {
            usedPercentage: session.contextPercent, usedTokens: used, cacheTokens: Math.round(used * 0.42),
            totalInputTokens: Math.round(used * 0.7), totalOutputTokens: Math.round(used * 0.3), contextWindowSize: session.contextWindowSize,
          },
          cost: { totalCostUsd: session.costUsd, totalDurationMs: session.durationMinutes * 60000 },
        };
        if (session.rateLimits) {
          usageMap[session.id].rateLimits = [
            { id: 'five-hour', label: '5h session', iconKind: 'session', usedPercentage: 20, resetsAt: Math.floor(now / 1000) + 3600, windowDurationSeconds: 5 * 60 * 60 },
            { id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 8, resetsAt: Math.floor(now / 1000) + 86400 * 5, windowDurationSeconds: 7 * 24 * 60 * 60 },
          ];
        }
      });
      window.electronAPI.sessions.getUsage = function () { return Promise.resolve(usageBySession); };

      // ---- terminal replay -------------------------------------------------------------
      // A still frame, and the marketing captures, paint each session's final terminal state
      // from the inline scrollback through the production mount-replay path. The live frame
      // replays a recording's timed byte stream instead: a session the app shows as working
      // streams its last stretch after the page opens, a spawn a visitor starts streams from its
      // first byte, and a new Command Terminal boots the way it does on the desktop. Recording
      // files are fetched from the same origin when a terminal mounts (window.__demoRecordings,
      // emitted by the build), and the bytes reach the mounted xterm through the mock's own
      // onData listeners, which is the path main's PTY output takes.
      var recordings = window.__demoRecordings || null;
      var stillFrame = !!(window.__demoBoot && window.__demoBoot.params && window.__demoBoot.params.still);
      var live = !!recordings && !stillFrame;
      var LIVE_TAIL_MS = data.liveTailMs;
      var replays = {};
      var recordingCache = {};
      var replayTimers = {};
      // An index entry names the recording file and the grid it was made at (demo/vite.config.mts);
      // the grid rides on the replay entry so a terminal's first resize can be answered before
      // the file is fetched.
      function gridOf(indexed) { return { cols: indexed.cols, rows: indexed.rows }; }
      function seededSession(sessionId) {
        for (var index = 0; index < data.sessions.length; index++) if (data.sessions[index].id === sessionId) return data.sessions[index];
        return null;
      }
      data.sessions.forEach(function (session) {
        if (!recordings || !recordings.sessions[session.id]) return;
        var indexed = recordings.sessions[session.id];
        // A session the manifest also recorded at the tiled width carries both layouts, the way
        // a Command Terminal boot does (spawnTransient below); the pane its window mounts in
        // picks the one that fills more of it (layoutFor).
        replays[session.id] = {
          file: indexed.file, grid: gridOf(indexed), startedAt: null,
          tail: session.activity === 'thinking' ? (session.liveTailMs || LIVE_TAIL_MS) : 0,
          projectId: session.projectId,
          layouts: indexed.tiled ? { single: indexed, tiled: indexed.tiled } : null,
        };
      });
      // A session the board shows finished (idle) whose conversation the matrix also recorded
      // receiving a note from the Browser pane (send-<sessionId>.json) rests where that recording's
      // Send starts: the conversation resumed, finished, and waiting at its prompt. A still paints
      // that frame and a live terminal holds it, frozen there as a paused session's is, so a Send
      // plays on from exactly what the visitor sees (playSend). A session the matrix recorded
      // receiving notes from the Artifacts view (manifest artifactSends, the one a scene plays)
      // rests the same way, and its send names the artifact (send.artifactId).
      var sendRests = {};
      data.sessions.forEach(function (session) {
        var send = recordings && recordings.sends ? recordings.sends[session.id] : null;
        if (!send && recordings && recordings.artifactSends) send = recordings.artifactSends[session.id] || null;
        if (!send || session.activity !== 'idle' || !replays[session.id] || !sendFrames[session.id]) return;
        scrollback[session.id] = sendFrames[session.id];
        replays[session.id] = { file: send.file, grid: gridOf(send), startedAt: null, tail: 0, projectId: session.projectId, frozenElapsedMs: send.atMs };
        sendRests[session.id] = { send: send, entry: replays[session.id] };
      });

      // ---- a floating terminal window sized to its recording --------------------------------
      // A floating window a scene marks with fitToRecording (a session id) opens exactly as wide
      // as that session's recording at THIS display's terminal cell, so the terminal fits the
      // recording's columns at the configured type and no hold engages. No fixed fraction of the
      // frame can do that. xterm's WebGL renderer floors the cell to device pixels
      // (WebglRenderer.ts), so the 12px Consolas cell is 6.0 CSS px at 100 percent and 6.5 at
      // 200, and a machine without Consolas draws Courier New or its metric clone Liberation Mono
      // at 7.0. A pane wider than the recording leaves an empty band on the right, since a held
      // grid never scales up; a narrower one holds the recording at a smaller type.
      //
      // The width is measured the way the renderer will measure it: the cell as xterm's
      // CharSizeService does (measureText of W at the configured font), floored to device pixels;
      // the scrollbar gutter as fit-addon.ts does (a scroller's offsetWidth minus its clientWidth:
      // the app's 8px on classic scrollbars, 0 on overlay or hidden ones); and the window frame's
      // border. It runs on the renderer's first config read, which comes after the stylesheet has
      // applied (a module script waits for it), so the probe sees the app's own scrollbar rule.
      // The fraction is taken against the 1600px frame the recordings are measured at, or the
      // frame itself when that is wider: a smaller embed keeps the stage's proportions, and a
      // larger one still fits exactly. The size is fixed at load; a zoom after it falls back to
      // the hold and layoutFor.
      var FIT_REFERENCE_FRAME_WIDTH = 1600;
      // The app rail (components/layout/app-chrome.ts). Both window layers start at its right
      // edge, so a window's fraction is of the frame less the rail, never of the whole frame.
      // Left out, a fitted window came out 6 columns short of its recording.
      var APP_RAIL_WIDTH_PX = ${APP_RAIL_WIDTH_PX};
      // WindowFrame's 1px border on each side, the only chrome between a window's width and its
      // terminal's parent: a task window and a Command Terminal both measure 1024px against a
      // 1022px parent. The terminal's own padding is inside that parent, and is measured with
      // the gutter (terminalPaddingWidth).
      var WINDOW_FRAME_BORDER_PX = 2;
      // The terminal's cell in DEVICE pixels at the configured font and this display's scale, as
      // xterm's WebGL renderer sizes it: the width floored and the height ceiled (WebglRenderer.ts
      // _updateDimensions), from the same measureText its CharSizeService reads. Cached per font
      // and scale, since a hold decision asks on every resize and a zoom changes the scale.
      var deviceCellCache = {};
      // useTerminal's own fallback, for a config that names none.
      function configuredFontSize(terminalConfig) {
        return (terminalConfig && terminalConfig.fontSize) || 14;
      }
      // xterm's own line height for a config that names one (it refuses anything under 1).
      function configuredLineHeight(terminalConfig) {
        var lineHeight = terminalConfig && terminalConfig.lineHeight;
        return typeof lineHeight === 'number' && lineHeight >= 1 ? lineHeight : 1;
      }
      function terminalDeviceCell(terminalConfig, fontSizeOverride, scaleOverride) {
        var fontSize = fontSizeOverride || configuredFontSize(terminalConfig);
        var fontFamily = (terminalConfig && terminalConfig.fontFamily) || 'Menlo, Consolas, "Courier New", monospace';
        var lineHeight = configuredLineHeight(terminalConfig);
        var scale = scaleOverride || window.devicePixelRatio || 1;
        var key = fontSize + '|' + fontFamily + '|' + lineHeight + '|' + scale;
        if (key in deviceCellCache) return deviceCellCache[key];
        var cell = null;
        var context = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(16, 16).getContext('2d');
        if (context) {
          context.font = fontSize + 'px ' + fontFamily;
          var metrics = context.measureText('W');
          var height = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
          // The row is the glyph box ceiled to device pixels, then times the line height, floored
          // (WebglRenderer.ts _updateDimensions).
          if (metrics.width > 0 && height > 0) cell = { width: Math.floor(metrics.width * scale), height: Math.floor(Math.ceil(height * scale) * lineHeight), scale: scale };
        }
        deviceCellCache[key] = cell;
        return cell;
      }
      // The cell's width in CSS px as the frame lays terminals out: the nominal cell where the web
      // build holds one grid at every ratio (below), else the cell this display floors to.
      function measuredTerminalCell(terminalConfig) {
        var cell = terminalDeviceCell(terminalConfig, null, holdsNominalCell ? 1 : null);
        return cell ? cell.width / cell.scale : null;
      }
      function scrollbarGutterWidth() {
        var probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;left:-1000px;top:-1000px;width:100px;height:100px;overflow-y:scroll;visibility:hidden';
        (document.body || document.documentElement).appendChild(probe);
        var gutter = Math.max(0, probe.offsetWidth - probe.clientWidth);
        probe.remove();
        return gutter;
      }
      // The terminal's own inset (index.css pads the .xterm element), which fit-addon.ts subtracts
      // before it picks the columns, read off a probe carrying the class the way the
      // gutter is.
      function terminalPadding() {
        var probe = document.createElement('div');
        probe.className = 'xterm';
        probe.style.cssText = 'position:absolute;left:-1000px;top:-1000px;width:100px;height:100px;visibility:hidden';
        (document.body || document.documentElement).appendChild(probe);
        var style = getComputedStyle(probe);
        var padding = {
          left: parseFloat(style.paddingLeft) || 0,
          right: parseFloat(style.paddingRight) || 0,
          top: parseFloat(style.paddingTop) || 0,
          bottom: parseFloat(style.paddingBottom) || 0,
        };
        probe.remove();
        return padding;
      }
      function terminalPaddingWidth() {
        var padding = terminalPadding();
        return padding.left + padding.right;
      }

      // ---- one grid at every pixel ratio ------------------------------------------------------
      // xterm floors its cell to whole device pixels, so Inconsolata's 12px cell is 6 by 14 CSS px
      // at 100, 150, 200 and 300 percent, and 5.6 by 13.6 at 125 (5.71 by 13.71 at 175). A poster is
      // shot at a whole ratio, so at a fractional one every terminal would fit more columns and rows
      // than the poster shows, and wrap and lay out differently from it. In the web build every
      // terminal is therefore held at the NOMINAL cell, the one a whole ratio gives: the element
      // xterm opens in is given the size that fits the nominal grid at the cell this display floors
      // to, then scaled so each cell lands where the poster has it. One rule does it for every
      // terminal, because the size is a calc() of its host's: fit-addon.ts reads that element's
      // computed size, which a transform does not change, and picks the nominal grid through every
      // resize. The translate keeps the first cell at the padding's own offset. The scale is a few
      // percent at most and per axis, so the text is a little soft there, which was accepted
      // (task #1079), and the pointer maps off by that much, which the inert embedded frames do not
      // notice. At a whole ratio the scale is 1 and the rule is empty. A page with no boot script
      // (the marketing captures) holds nothing.
      var holdsNominalCell = !!(window.__demoBoot && window.__demoBoot.fontsReady);
      var cellScaleStyle = null;
      var followedRatio = null;
      function applyTerminalCellScale() {
        if (!holdsNominalCell || !mockState) return;
        var terminalConfig = mockState.config.terminal;
        var nominal = terminalDeviceCell(terminalConfig, null, 1);
        var device = terminalDeviceCell(terminalConfig);
        if (!cellScaleStyle) {
          cellScaleStyle = document.createElement('style');
          cellScaleStyle.setAttribute('data-demo-style', '');
          cellScaleStyle.setAttribute('data-kangentic-harness', '');
          cellScaleStyle.setAttribute('data-demo-cell-scale', '');
          document.head.appendChild(cellScaleStyle);
        }
        var scaleX = nominal && device ? nominal.width / (device.width / device.scale) : 1;
        var scaleY = nominal && device ? nominal.height / (device.height / device.scale) : 1;
        window.__demoTerminalCellScale = { x: scaleX, y: scaleY, nominal: nominal ? { width: nominal.width, height: nominal.height } : null };
        if (Math.abs(scaleX - 1) < 1e-6 && Math.abs(scaleY - 1) < 1e-6) {
          cellScaleStyle.textContent = '';
        } else {
          var padding = terminalPadding();
          var chromeX = padding.left + padding.right + scrollbarGutterWidth();
          var chromeY = padding.top + padding.bottom;
          // fit-addon.ts reads this size with parseInt, so the plain division loses up to a
          // pixel, and a host with under a pixel of spare past its nominal grid lost a column:
          // the board's bottom panel beside the app rail was once 1236px for 206 columns of 6,
          // which is 1153.6 here, read as 1153, 205.9 cells of 5.6. Modelled over every host width,
          // the plain division picked another grid than a whole ratio for 8 percent of them.
          // So each size is held between the nominal grid's own size rounded up to a pixel and
          // just under one more cell, which picks the nominal grid at every host size and moves
          // an edge under a pixel. The plain division stays as the first declaration, for a
          // browser without round().
          var held = function (chrome, scale, nominalCell, deviceCell) {
            var available = '100% - ' + chrome + 'px';
            var grid = 'round(down, ' + available + ', ' + nominalCell + 'px) / ' + scale;
            return 'calc(clamp(round(up, ' + grid + ', 1px), (' + available + ') / ' + scale + ', ' + grid + ' + ' + (deviceCell - 0.6) + 'px) + ' + chrome + 'px)';
          };
          cellScaleStyle.textContent = '[data-terminal-host] > :has(> .xterm) {'
            + ' width: calc((100% - ' + chromeX + 'px) / ' + scaleX + ' + ' + chromeX + 'px) !important;'
            + ' height: calc((100% - ' + chromeY + 'px) / ' + scaleY + ' + ' + chromeY + 'px) !important;'
            + ' width: ' + held(chromeX, scaleX, nominal.width, device.width / device.scale) + ' !important;'
            + ' height: ' + held(chromeY, scaleY, nominal.height, device.height / device.scale) + ' !important;'
            + ' transform-origin: 0 0;'
            + ' transform: translate(' + (-padding.left * (scaleX - 1)) + 'px, ' + (-padding.top * (scaleY - 1)) + 'px) scale(' + scaleX + ', ' + scaleY + '); }';
        }
        // A zoom or a move to another display changes the ratio: follow it.
        var ratio = window.devicePixelRatio || 1;
        if (followedRatio === ratio || typeof window.matchMedia !== 'function') return;
        followedRatio = ratio;
        var query = window.matchMedia('(resolution: ' + ratio + 'dppx)');
        var onChange = function () {
          query.removeEventListener('change', onChange);
          applyTerminalCellScale();
        };
        query.addEventListener('change', onChange);
      }
      // One layout blob's windows, with each marked window's width set and its marker removed.
      // The blob is copied, not edited, because it is the scene registry's own object. A fitted
      // window is centred, or with fitAnchor 'right' keeps the right edge its geometry gives it,
      // for a window that sits beside the cards rather than over them.
      function fitLayoutBlob(blob, measure) {
        if (!blob || !Array.isArray(blob.windows)) return blob;
        var marked = false;
        var windows = blob.windows.map(function (managedWindow) {
          if (!managedWindow || typeof managedWindow.fitToRecording !== 'string') return managedWindow;
          marked = true;
          var fitted = Object.assign({}, managedWindow);
          var sessionId = fitted.fitToRecording;
          var anchorRight = fitted.fitAnchor === 'right';
          delete fitted.fitToRecording;
          delete fitted.fitAnchor;
          var indexed = recordings && recordings.sessions ? recordings.sessions[sessionId] : null;
          if (!indexed) {
            // A data error, not a browser limitation: say so, or the band comes back with nothing
            // to explain it.
            console.error('[demo] a window asks to fit the recording of "' + sessionId + '", which the recordings index does not carry');
            return fitted;
          }
          var cell = measure();
          if (!cell) return fitted;
          var layerWidth = Math.max(document.documentElement.clientWidth || 0, FIT_REFERENCE_FRAME_WIDTH) - APP_RAIL_WIDTH_PX;
          // Half a cell of slack, so the parent's rounded width still floors to the recording's columns.
          var width = Math.min(1, (WINDOW_FRAME_BORDER_PX + cell.gutter + cell.padding + (indexed.cols + 0.5) * cell.width) / layerWidth);
          var geometry = fitted.geometry || {};
          var rightEdge = typeof geometry.x === 'number' && typeof geometry.w === 'number' ? geometry.x + geometry.w : 1;
          var left = anchorRight ? Math.max(0, rightEdge - width) : (1 - width) / 2;
          fitted.geometry = Object.assign({}, fitted.geometry, { x: left, w: width });
          return fitted;
        });
        return marked ? Object.assign({}, blob, { windows: windows }) : blob;
      }
      // The Command Terminal panel's 1px border on each side and its rail: what sits beside a lone
      // terminal's window frame inside the panel (CommandTerminalPanel, CommandTerminalRail). The
      // rail is the width the frame's config gives it; this is the sample install's
      // (SAMPLE_INSTALL_RAIL_WIDTH_PX), for a config that carries none.
      var COMMAND_PANEL_BORDER_PX = 2;
      var COMMAND_RAIL_WIDTH_PX = ${SAMPLE_INSTALL_RAIL_WIDTH_PX};
      var COMMAND_RAIL_COLLAPSED_WIDTH_PX = ${COMMAND_RAIL_COLLAPSED_WIDTH_PX};
      /** The rail's width in a config: its strip when folded, its saved width when open. */
      function commandRailWidthOf(rail) {
        if (!rail) return COMMAND_RAIL_WIDTH_PX;
        if (rail.collapsed === true) return COMMAND_RAIL_COLLAPSED_WIDTH_PX;
        return typeof rail.width === 'number' ? rail.width : COMMAND_RAIL_WIDTH_PX;
      }
      // The Command Terminal panel a scene marks with fitToRecording, sized so its one terminal is
      // exactly as wide as that session's recording, the way fitLayoutBlob sizes a floating window.
      // The panel lays its terminal out itself, so the width goes on the panel: the rail, the
      // panel's border, the window frame's border and the scrollbar gutter, then the columns. The
      // panel is copied, not edited, for the same reason as a layout blob.
      function fitCommandTerminalPanel(panel, measure, railWidth) {
        if (!panel || typeof panel.fitToRecording !== 'string') return panel;
        var fitted = Object.assign({}, panel);
        var sessionId = fitted.fitToRecording;
        delete fitted.fitToRecording;
        var indexed = recordings && recordings.sessions ? recordings.sessions[sessionId] : null;
        if (!indexed) {
          console.error('[demo] the Command Terminal panel asks to fit the recording of "' + sessionId + '", which the recordings index does not carry');
          return fitted;
        }
        var cell = measure();
        if (!cell) return fitted;
        var layerWidth = Math.max(document.documentElement.clientWidth || 0, FIT_REFERENCE_FRAME_WIDTH) - APP_RAIL_WIDTH_PX;
        var rail = typeof railWidth === 'number' ? railWidth : COMMAND_RAIL_WIDTH_PX;
        var chrome = COMMAND_PANEL_BORDER_PX + rail + WINDOW_FRAME_BORDER_PX + cell.gutter + cell.padding;
        var width = Math.min(1, (chrome + (indexed.cols + 0.5) * cell.width) / layerWidth);
        fitted.x = (1 - width) / 2;
        fitted.w = width;
        return fitted;
      }
      // The panel keeps a place per grid shape; each marked place is fitted, the rest pass
      // through as they are. The map is copied, not edited, for the same reason as a layout blob.
      function fitCommandTerminalPanelPlaces(places, measure, railWidth) {
        if (!places || typeof places !== 'object') return places;
        var fitted = {};
        Object.keys(places).forEach(function (shape) {
          fitted[shape] = fitCommandTerminalPanel(places[shape], measure, railWidth);
        });
        return fitted;
      }
      var windowsFitted = false;
      function fitMarkedWindows() {
        if (windowsFitted || !mockState) return;
        windowsFitted = true;
        var config = mockState.config;
        var measured;
        var measure = function () {
          if (measured === undefined) {
            var width = measuredTerminalCell(config.terminal);
            measured = width ? { width: width, gutter: scrollbarGutterWidth(), padding: terminalPaddingWidth() } : null;
          }
          return measured;
        };
        if (config.workspaceByProject) {
          var workspaces = {};
          Object.keys(config.workspaceByProject).forEach(function (projectId) {
            workspaces[projectId] = fitLayoutBlob(config.workspaceByProject[projectId], measure);
          });
          config.workspaceByProject = workspaces;
        }
        // The Command Terminal's global blob and panel are read later, when the toggle opens the
        // layer; they are fitted here all the same, since this is the one config every later read
        // returns.
        if (config.commandTerminalWorkspace) config.commandTerminalWorkspace = fitLayoutBlob(config.commandTerminalWorkspace, measure);
        if (config.commandTerminalPanelByShape) {
          config.commandTerminalPanelByShape = fitCommandTerminalPanelPlaces(config.commandTerminalPanelByShape, measure, commandRailWidthOf(config.commandTerminalRail));
        }
      }
      // The web build's faces (demo/boot.js, fonts): the renderer reads config before it constructs
      // any terminal, so holding this read until they are in is what makes xterm measure its cell,
      // and the fit above measure the window, in Inconsolata rather than a fallback. Config is
      // answered whether or not they loaded: a face that failed is the boot's error card to report,
      // never an app left waiting. A page with no boot script (the marketing captures) has nothing
      // to wait for.
      var demoFontsReady = window.__demoBoot && window.__demoBoot.fontsReady;
      var cellScaleApplied = false;
      ['get', 'getGlobal'].forEach(function (method) {
        var original = window.electronAPI.config[method];
        window.electronAPI.config[method] = function () {
          var receiver = this;
          var args = arguments;
          var read = function () {
            // Before the first terminal is constructed, so its first fit is already on the
            // nominal grid (one grid at every pixel ratio, above).
            // Only once the mock's state exists, since applyTerminalCellScale reads it, so a read
            // that ever came first would not spend the one application.
            if (!cellScaleApplied && mockState) {
              cellScaleApplied = true;
              applyTerminalCellScale();
            }
            fitMarkedWindows();
            return original.apply(receiver, args);
          };
          return demoFontsReady ? demoFontsReady.then(read, read) : read();
        };
      });

      function fetchRecording(file) {
        if (!recordingCache[file]) {
          recordingCache[file] = fetch(recordings.base + file).then(function (response) {
            if (!response.ok) throw new Error('[demo] recording ' + file + ' returned ' + response.status);
            return response.json();
          });
        }
        return recordingCache[file];
      }
      // The rejection handler for a later then on a cached recording. The load that failed was
      // logged by the call that first fetched it, and a cached rejection would otherwise surface
      // again, unhandled, on every key, Enter and cycle that reads it. The terminal keeps what it shows.
      function recordingNotLoaded() {}
      function emitBytes(sessionId, bytes, projectId) {
        var listeners = (window.__mockDataListeners || []).slice();
        for (var index = 0; index < listeners.length; index++) listeners[index](sessionId, bytes, projectId);
      }
      function clearReplayTimers(sessionId) {
        (replayTimers[sessionId] || []).forEach(function (timer) { clearTimeout(timer); });
        replayTimers[sessionId] = [];
      }
      // A recording that ran to the agent's own end (the capture stopped on idle or exit) flips
      // its session to needs-you when the replay gets there, as main's activity engine does when
      // a turn completes. One cut short (stop-after, stop-when) stays working: its last frame is
      // a spinner and tool calls in flight.
      function endedOnItsOwn(recording) {
        return recording.stopReason === 'idle' || recording.stopReason === 'exited';
      }
      // What the activity engine records when a session's clock flips it, for the debug overlay's
      // snapshot (getActivityStats): the new state, the moment as its last signal, and the step in
      // its transition log, labelled as the engine labels a finished turn (event:idle) and a new
      // one (event:prompt). The seed's snapshot is otherwise the one it built at boot.
      function noteActivityTransition(sessionId, to) {
        var stats = mockState.activityStatsCache[sessionId];
        if (!stats || stats.activity === to) return;
        var at = Date.now();
        var finished = to === 'idle';
        mockState.activityStatsCache[sessionId] = Object.assign({}, stats, {
          activity: to,
          reason: finished ? { kind: 'idle', since: at } : { kind: 'tool', pendingCount: 1, currentTool: stats.reason && stats.reason.currentTool ? stats.reason.currentTool : null },
          pendingToolCount: finished ? 0 : 1,
          turnActive: !finished,
          lastSignalAt: at, lastPtyOutputAt: at, msSinceLastSignal: 0, msSincePtyOutput: 0,
          needsUserSince: finished ? at : null,
          recentTransitions: (stats.recentTransitions || []).concat([{
            ts: at, from: stats.activity, to: to, reasonKind: finished ? 'idle' : 'tool',
            trigger: finished ? 'event:idle' : 'event:prompt', counterDelta: finished ? 'turn no' : 'turn yes',
          }]).slice(-20),
        });
      }
      function finishSession(sessionId) {
        var row = sessionById(sessionId);
        if (!row || mockState.activityCache[sessionId] !== 'thinking') return;
        noteActivityTransition(sessionId, 'idle');
        mockState.activityCache[sessionId] = 'idle';
        if (window.__mockFireActivity) window.__mockFireActivity(sessionId, 'idle', null, row.projectId, row.taskId);
        var rows = (window.__mockMonitorRows || []).map(function (monitorRow) {
          return monitorRow.sessionId === sessionId ? Object.assign({}, monitorRow, { activity: 'idle' }) : monitorRow;
        });
        window.__mockMonitorRows = rows;
        if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(rows);
      }
      // The inverse, for loop=1: the session goes back to working and the Monitor says so, the
      // way it does on the desktop when the next turn starts.
      function startSession(sessionId) {
        var row = sessionById(sessionId);
        if (!row || mockState.activityCache[sessionId] === 'thinking') return;
        noteActivityTransition(sessionId, 'thinking');
        mockState.activityCache[sessionId] = 'thinking';
        if (window.__mockFireActivity) window.__mockFireActivity(sessionId, 'thinking', null, row.projectId, row.taskId);
        var rows = (window.__mockMonitorRows || []).map(function (monitorRow) {
          return monitorRow.sessionId === sessionId ? Object.assign({}, monitorRow, { activity: 'thinking' }) : monitorRow;
        });
        window.__mockMonitorRows = rows;
        if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(rows);
      }
      // The card's own text as the replay reaches each line, announced the way main announces it
      // (session:messageTrail). The cache is written too, so a re-sync agrees with the push.
      function setMessageTrail(sessionId, offsetMs) {
        var entries = trailAt(sessionId, offsetMs);
        // An EMPTY trail is set, not skipped. A recording shorter than the tail opens before its
        // first line, so a loop=1 restart has to take the card back to its description rather than
        // leave it on the summary the previous cycle ended with.
        if (entries.length === 0 && !(sessionId in messageTrails)) return;
        var row = sessionById(sessionId);
        if (mockState) mockState.messageTrailCache[sessionId] = entries;
        if (window.__mockFireMessageTrail) window.__mockFireMessageTrail(sessionId, entries, row ? row.projectId : undefined);
      }
      function setMonitorPeek(sessionId, peek) {
        var changed = false;
        var rows = (window.__mockMonitorRows || []).map(function (row) {
          if (row.sessionId !== sessionId || JSON.stringify(row.outputPeek) === JSON.stringify(peek)) return row;
          changed = true;
          return Object.assign({}, row, { outputPeek: peek });
        });
        if (!changed) return;
        window.__mockMonitorRows = rows;
        if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(rows);
      }
      // Everything a working session's clock does between now and its recording's end, in one
      // place: the Monitor peek changes on the way, the peek and the activity flip at the end,
      // and under loop=1 the next cycle. The two callers (the seed below, and a terminal
      // mounting) both clear the session's timers and then call this, so neither can schedule
      // half of it. The byte stream is separate because only a mounted terminal needs it: the
      // seed never fetches a recording, which is what keeps a Monitor-only frame off the wire.
      var LOOP_PAUSE_MS = 6000;
      var looping = !!(window.__demoBoot && window.__demoBoot.params && window.__demoBoot.params.loop);
      function scheduleSessionClock(sessionId, entry, clock) {
        if (!replayTimers[sessionId]) replayTimers[sessionId] = [];
        // A Send playing has its own clock: the note's recording, not the session's.
        if (entry.sending) { scheduleSendClock(sessionId, entry); return; }
        // So does a workflow agent waiting on its request: nothing ends until it is sent.
        if (entry.request) { scheduleRequestClock(sessionId, entry); return; }
        // Kept so the clock can be armed again when a held session is released at ready.
        entry.clock = clock;
        if (entry.clockHeld) return;
        (peekTimelines[sessionId] || []).forEach(function (change) {
          var delay = entry.startedAt + change.t - Date.now();
          if (delay < 0) return;
          replayTimers[sessionId].push(setTimeout(function () { setMonitorPeek(sessionId, change.lines); }, delay));
        });
        // The card's message trail rides the same clock, so the line a visitor reads changes at the
        // moment the terminal shows the answer land, whether or not a terminal is open.
        (messageTrails[sessionId] || []).forEach(function (line) {
          var delay = entry.startedAt + line.t - Date.now();
          if (delay < 0) return;
          replayTimers[sessionId].push(setTimeout(function () { setMessageTrail(sessionId, line.t); }, delay));
        });
        // When the replay reaches the recording's end: the Monitor's output peek becomes the
        // recording's own last displayed lines, and a session whose agent finished flips to
        // needs-you.
        replayTimers[sessionId].push(setTimeout(function () {
          if (clock.endPeek && clock.endPeek.length) setMonitorPeek(sessionId, clock.endPeek);
          if (clock.endedOnItsOwn) finishSession(sessionId);
          // What main does at this moment, from the scene's timeline (a recorded move landing).
          runSessionTimeline(sessionId, 'end');
          // Only a session the board seeds as WORKING has a stretch to replay: every other one
          // carries tail 0, so its recording is already at its end and its clock lands at once.
          // Looping those would flip an idle session to working and blank its terminal, since
          // there is no opening frame to repaint from and no chunk left to schedule. A working
          // session whose terminal cannot take the bytes still loops: its card and its Monitor
          // row are the part that moves, and restartSession emits nothing to it.
          if (!looping || entry.tail <= 0) return;
          replayTimers[sessionId].push(setTimeout(function () { restartSession(sessionId, entry, clock); }, LOOP_PAUSE_MS));
        }, Math.max(0, entry.startedAt + clock.durationMs - Date.now())));
      }
      // loop=1: the session goes back to working and replays the same stretch again, after a beat
      // long enough to read the state it finished in. Each session loops on its own clock, so the
      // Monitor keeps changing instead of going quiet until the longest recording comes round.
      // A mounted terminal is repainted from the opening frame rather than left to grow a
      // cycle's scrollback every time.
      function restartSession(sessionId, entry, clock) {
        clearReplayTimers(sessionId);
        // The board goes back to the moment the cycle opens on, as the terminal does below.
        revertSessionTimeline(sessionId);
        entry.startedAt = Date.now() - Math.max(0, clock.durationMs - entry.tail);
        startSession(sessionId);
        var open = openFrames[sessionId];
        setMonitorPeek(sessionId, open ? open.peek : []);
        // Back to the line the cycle opens on, so the card replays the same progression rather
        // than staying on the summary the last cycle ended with.
        setMessageTrail(sessionId, Math.max(0, clock.durationMs - entry.tail));
        if (entry.mounted && recordingCache[entry.file]) {
          recordingCache[entry.file].then(function (recording) {
            if (entry.frameOnly) {
              // This terminal is fed by the emulator: start it again at the moment the cycle
              // opens on, and paint that. A chunk that did not load (frameScrollback's fallback,
              // and the load is cached, so it fails here on every cycle) paints the recorded
              // frame the cycle opens on instead of leaving the rejection unhandled.
              var grid = mountedGeometry[sessionId];
              startEmulator(sessionId, entry, recording, grid).then(function (state) {
                if (state) emitBytes(sessionId, notePainted(sessionId, state.grid, emulatorPaint(state, true)), entry.projectId);
              }, function (error) {
                console.error('[demo] the replay emulator did not load, so ' + sessionId + ' restarts on its recorded frame', error);
                emitBytes(sessionId, notePainted(sessionId, grid, REPAINT + fitFrameToGrid(open ? open.serialized : recording.serialized, grid, recording)), entry.projectId);
              });
            } else {
              emitBytes(sessionId, REPAINT + (open ? open.serialized : ''), entry.projectId);
              scheduleStreamBytes(sessionId, entry, recording);
            }
            scheduleSessionClock(sessionId, entry, clock);
          }, recordingNotLoaded);
          return;
        }
        scheduleSessionClock(sessionId, entry, clock);
      }
      // A session's clock is its SINGLE recording's: the seed starts it at page open from
      // data.ends, and the card, the sidebar count, and the Monitor all end on it. A terminal that
      // mounted at the tiled width plays the session's tiled recording, a second run of the same
      // prompt with its own length, so that recording's bytes and frames are laid on the session
      // clock shifted to START where the session's clock does: the variant plays from its first
      // byte at the moment the session's clock began, the terminal shows however far that run has
      // got, and a variant shorter than the stretch already elapsed has finished, so the terminal
      // opens on its final frame and stays there while the session's clock runs on, exactly as
      // the still paints it (loadDemoTiledFrames). Without the shift the variant re-based the
      // clock on its own length, and a session the board showed as working flipped to needs-you
      // the moment a narrow window opened on it. A session the seed did not clock (a spawn, a
      // Command Terminal boot) has no data.ends entry and plays its own recording unshifted.
      function sessionDurationMs(sessionId, recording) {
        var end = data.ends[sessionId];
        if (end && typeof end.durationMs === 'number') return end.durationMs;
        var last = recording.stream[recording.stream.length - 1];
        return last ? last.t : 0;
      }
      function recordingEndMs(recording) {
        var last = recording.stream[recording.stream.length - 1];
        return last ? last.t : 0;
      }
      // The clock a session's replay runs on. A Send playing has its own: the note's recording,
      // which is not the session's (the dataset's recording of the work it did before). Kept apart
      // from sessionDurationMs, which demo-variant-clock.test.ts lifts out of the seed on its own.
      function clockMs(sessionId, recording) {
        var replay = replays[sessionId];
        return replay && replay.sending ? recordingEndMs(recording) : sessionDurationMs(sessionId, recording);
      }
      // Where a recording stops playing on its session's clock. A tiled sibling is a second run of
      // the prompt and can run longer than the session it stands in for, whose clock is the single
      // recording's, so it ends where the session does. Past that it replayed a working stretch
      // into a terminal whose card already read finished: a contoso Command Terminal tiled beside
      // a new one took a repaint every 110 ms for the 24 s its tiled run outlasted the single.
      function playedEndMs(sessionId, recording) {
        return Math.min(recordingEndMs(recording), clockMs(sessionId, recording));
      }
      /**
       * Queue the chunks still ahead of the session's clock, and return the ones already behind
       * it. A recording that has ENDED behind the clock (its last chunk is behind it, which is
       * where a tiled variant shorter than the session's elapsed stretch sits, or its session has,
       * playedEndMs) returns its final frame rather than the whole stream: the frame is the same
       * picture, at a tenth of the bytes. paintedThroughMs, from releaseHeldClocks, is how far
       * the terminal already shows: every chunk after it is queued, the ones already due at once,
       * so the moments between the held opening and now are written rather than skipped.
       */
      // A workflow agent resting on the question it asked (the workflow request, beside agentOpen)
      // plays its recording only up to its cap until the request's typed keys raise it, and Enter
      // lifts it. Every other session has no cap and plays its whole clock.
      function capOf(entry) { return typeof entry.capMs === 'number' ? entry.capMs : Infinity; }
      function shownElapsed(entry) { return Math.min(Date.now() - entry.startedAt, capOf(entry)); }
      function scheduleStreamBytes(sessionId, entry, recording, paintedThroughMs) {
        if (!replayTimers[sessionId]) replayTimers[sessionId] = [];
        var elapsed = shownElapsed(entry);
        var releasing = typeof paintedThroughMs === 'number';
        if (!releasing && playedEndMs(sessionId, recording) <= elapsed && typeof recording.serialized === 'string') return recording.serialized;
        var shownThrough = releasing ? paintedThroughMs : elapsed;
        var head = '';
        recording.stream.forEach(function (chunk) {
          if (chunk.t <= shownThrough) { head += chunk.data; return; }
          // A held clock queues nothing: releaseHeldClocks queues these at ready. A capped one
          // queues nothing past its cap: the typed request plays that part.
          if (entry.clockHeld || chunk.t > capOf(entry)) return;
          replayTimers[sessionId].push(setTimeout(function () {
            emitBytes(sessionId, chunk.data, entry.projectId);
            sendShown(sessionId, chunk.t);
          }, Math.max(0, entry.startedAt + chunk.t - Date.now())));
        });
        return head;
      }
      // A terminal on any other grid is fed by the page's OWN emulator: the recording's bytes, on
      // the session's clock, written into a terminal at the RECORDED grid (demo/replay-emulator.ts,
      // a chunk loaded on first use, over the renderer's own xterm and the physical-row serializer
      // the capture script uses), and after each write a repaint of what that terminal shows, as
      // physical rows fitted to the visitor's grid (fitFrameToGrid). It is main's answer for a PTY
      // whose grid the renderer does not share (a parsed-grid frame), at the stream's own pace:
      // a spinner turns and a reply streams as they do on the bytes path, where the recorded frame
      // timeline sampled four a second. Each frame carries the rows above the screen that a taller
      // grid shows, and the cursor shown or hidden as the CLI left it. A repaint replaces the
      // screen rather than appending, so the terminal never grows. It leaves the alternate screen
      // first: an alt frame enters it again itself, and a normal one must not land in the alt
      // buffer the previous repaint left.
      var REPAINT = '\\x1b[?1049l\\x1b[2J\\x1b[3J\\x1b[H';
      // Writes arrive in bursts; one repaint per this many milliseconds at most, the pace of a
      // display refresh or two.
      var REPAINT_INTERVAL_MS = 33;
      var emulatorModule = null;
      function loadEmulatorModule() {
        if (!emulatorModule) {
          emulatorModule = typeof window.__demoLoadReplayEmulator === 'function'
            ? window.__demoLoadReplayEmulator()
            : Promise.reject(new Error('[demo] this build carries no replay emulator (demo/replay-emulator-entry.ts)'));
        }
        return emulatorModule;
      }
      var emulators = {};
      var emulatorGenerations = {};
      // Which sessions a terminal shows, as the renderer publishes it (sessions.setMounted, a
      // whole-set replace). Null until it first does. A session no terminal shows skips the
      // repaint, and once it has gone unshown for EMULATOR_UNMOUNTED_MS its emulator is stopped,
      // since each holds a recording's worth of rows and a visitor may open every card. A
      // terminal mounted again starts it afresh from the session's clock (a head parse, 50 ms for
      // the largest stream); one back within the window keeps it (frameScrollback's reuse).
      var EMULATOR_UNMOUNTED_MS = 10000;
      var mountedSessions = null;
      var originalSetMounted = window.electronAPI.sessions.setMounted;
      window.electronAPI.sessions.setMounted = function (sessionIds) {
        mountedSessions = {};
        (sessionIds || []).forEach(function (id) { mountedSessions[id] = true; });
        Object.keys(emulators).forEach(function (id) {
          if (mountedSessions[id]) return;
          var state = emulators[id];
          setTimeout(function () {
            if (emulators[id] === state && mountedSessions && !mountedSessions[id]) stopEmulator(id);
          }, EMULATOR_UNMOUNTED_MS);
        });
        return originalSetMounted.apply(this, arguments);
      };
      function stopEmulator(sessionId) {
        emulatorGenerations[sessionId] = (emulatorGenerations[sessionId] || 0) + 1;
        var state = emulators[sessionId];
        if (!state) return;
        delete emulators[sessionId];
        if (state.pending) clearTimeout(state.pending);
        state.emulator.dispose();
      }
      // The last frame the seed painted into each session's terminal and the grid it was fitted
      // to, for the demo tier and demo/measure.mjs to read what a terminal SHOWS: a frame fills
      // its terminal's screen, so the pane around it can look full while rows inside it are blank.
      var paintedFrames = {};
      window.__demoPainted = paintedFrames;
      function notePainted(sessionId, grid, frame) {
        paintedFrames[sessionId] = { cols: grid.cols, rows: grid.rows, frame: frame };
        return frame;
      }
      // What a full repaint carries above the screen: the rows a visitor can scroll back through,
      // as the byte replay leaves them.
      var FULL_PAINT_ROWS_ABOVE = 500;
      // The bytes that bring a session's terminal to what its emulator shows now. A FULL paint
      // clears the terminal and writes the screen with the rows above it. Otherwise the paint
      // builds on the last one, the way a stream does: the rows that scrolled above the emulator's
      // screen since then are scrolled into the terminal's own scrollback (a line feed at the
      // bottom row each), and the screen is redrawn in place. A visitor scrolled up through the
      // history stays where they are, which a clear on every paint would take from them; on the
      // desktop, and on the byte replay, they can. A new grid, the alternate screen (which has no
      // history to keep), the CLI clearing its own history, or more rows scrolled than the screen
      // holds between two paints each take a full one.
      function emulatorPaint(state, full) {
        var grid = state.grid;
        var rowsAbove = Math.max(0, grid.rows - state.recording.rows);
        var last = state.painted;
        var snapshot = state.emulator.frame(full ? Math.max(rowsAbove, FULL_PAINT_ROWS_ABOVE) : rowsAbove);
        // How far THIS terminal has scrolled: its content is the emulator's rows above the screen
        // and the screen, and a terminal taller than the recording starts scrolling only once
        // that passes its own height.
        var overflow = function (scrolledRows) { return Math.max(0, scrolledRows + state.recording.rows - grid.rows); };
        var scrolled = last ? overflow(snapshot.scrolledRows) - overflow(last.scrolledRows) : 0;
        var incremental = !full && !!last && !snapshot.alternate && !last.alternate && !snapshot.historyCleared
          && last.cols === grid.cols && last.rows === grid.rows && scrolled >= 0 && scrolled <= grid.rows;
        if (!full && !incremental) snapshot = state.emulator.frame(Math.max(rowsAbove, FULL_PAINT_ROWS_ABOVE));
        state.painted = { cols: grid.cols, rows: grid.rows, alternate: snapshot.alternate, scrolledRows: snapshot.scrolledRows };
        var parts = fitFrameParts(snapshot.frame, grid, state.recording);
        var cursorShown = snapshot.cursorHidden ? '\\x1b[?25l' : '\\x1b[?25h';
        if (!incremental) {
          return REPAINT + (parts.alt ? ALT_PREFIX : '') + '\\x1b[?7l' + parts.rows.join('\\r\\n') + '\\x1b[?7h' + cursorPosition(parts) + cursorShown;
        }
        // The screen's rows: the last grid.rows of the frame, or all of them with blank rows below
        // when the CLI has not filled a screen yet.
        var screen = parts.rows.slice(Math.max(0, parts.rows.length - grid.rows));
        var bytes = '\\x1b[' + grid.rows + ';1H';
        for (var feed = 0; feed < scrolled; feed++) bytes += '\\n';
        bytes += '\\x1b[?7l';
        for (var row = 0; row < grid.rows; row++) bytes += '\\x1b[' + (row + 1) + ';1H\\x1b[0m\\x1b[2K' + (screen[row] || '');
        return bytes + '\\x1b[0m\\x1b[?7h' + cursorPosition(parts) + cursorShown;
      }
      function repaintSoon(sessionId, state) {
        if (state.pending) return;
        // No terminal shows the session, so there is no paint for a Send to wait for.
        if (mountedSessions && !mountedSessions[sessionId]) { sendShown(sessionId, state.writtenMs); return; }
        state.pending = setTimeout(function () {
          state.pending = null;
          if (emulators[sessionId] !== state) return;
          emitBytes(sessionId, notePainted(sessionId, state.grid, emulatorPaint(state, false)), state.projectId);
          sendShown(sessionId, state.writtenMs);
        }, REPAINT_INTERVAL_MS);
      }
      // Start a session's emulator on a recording, replacing any it had: the chunks behind the
      // clock are written at once, the rest at their times. Resolves with the emulator once the
      // chunks behind the clock are in, or null when a later start or a switch to the bytes path
      // replaced it first.
      function startEmulator(sessionId, entry, recording, grid) {
        stopEmulator(sessionId);
        var generation = emulatorGenerations[sessionId];
        return loadEmulatorModule().then(function (module) {
          if (emulatorGenerations[sessionId] !== generation) return null;
          var state = { emulator: module.createReplayEmulator(recording.cols, recording.rows), recording: recording, file: entry.file, grid: grid, projectId: entry.projectId, pending: null, writtenMs: 0 };
          emulators[sessionId] = state;
          var elapsed = shownElapsed(entry);
          var head = '';
          recording.stream.forEach(function (chunk) {
            if (chunk.t <= elapsed) head += chunk.data;
          });
          queueEmulatorChunks(sessionId, entry, state, elapsed);
          return state.emulator.write(head).then(function () { return emulators[sessionId] === state ? state : null; });
        });
      }
      // The chunks of an emulator's recording still ahead of the session's clock, each written at
      // its time. A held clock queues nothing: releaseHeldClocks calls this again at ready.
      function queueEmulatorChunks(sessionId, entry, state, elapsed) {
        if (entry.clockHeld) return;
        if (!replayTimers[sessionId]) replayTimers[sessionId] = [];
        state.recording.stream.forEach(function (chunk) {
          if (chunk.t <= elapsed || chunk.t > capOf(entry)) return;
          replayTimers[sessionId].push(setTimeout(function () {
            if (emulators[sessionId] !== state) return;
            state.emulator.write(chunk.data).then(function () {
              state.writtenMs = chunk.t;
              repaintSoon(sessionId, state);
            });
          }, Math.max(0, entry.startedAt + chunk.t - Date.now())));
        });
      }
      // Which way each mounted session's terminal is being fed, 'bytes' or 'frames', for the demo
      // tier to assert on: a terminal handed bytes must be on the recording's grid.
      var replayModes = {};
      window.__demoReplayMode = replayModes;
      function liveScrollback(sessionId, entry) {
        return fetchRecording(entry.file).then(function (recording) {
          var duration = clockMs(sessionId, recording);
          if (entry.startedAt === null) {
            // A pre-seeded working session has been running for a while: everything but its
            // last stretch is already scrollback, and that stretch streams from here.
            entry.startedAt = Date.now() - Math.max(0, duration - entry.tail);
          }
          entry.mounted = true;
          entry.frameOnly = false;
          replayModes[sessionId] = 'bytes';
          clearReplayTimers(sessionId);
          stopEmulator(sessionId);
          delete paintedFrames[sessionId];
          var head = scheduleStreamBytes(sessionId, entry, recording);
          scheduleSessionClock(sessionId, entry, { durationMs: duration, endPeek: recording.peek, endedOnItsOwn: endedOnItsOwn(recording) });
          return head;
        });
      }
      // liveScrollback's twin for a terminal whose grid the bytes do not fit: the same clock
      // (a working session keeps working, a spawn plays its boot from the moment it started, an
      // idle session lands on its end), played through the emulator and painted fitted to the
      // grid. Resolves with the frame for now; the emulator repaints the rest as it goes. A
      // recording already past its end paints its final frame, which is the same picture the
      // bytes would leave, with every row above it. The same recording on a new grid (a resize,
      // a terminal mounted again) keeps its emulator and repaints it for that grid.
      function frameScrollback(sessionId, entry, recording, grid) {
        var duration = clockMs(sessionId, recording);
        if (entry.startedAt === null) entry.startedAt = Date.now() - Math.max(0, duration - entry.tail);
        entry.mounted = true;
        entry.frameOnly = true;
        replayModes[sessionId] = 'frames';
        var running = emulators[sessionId];
        if (running && running.file === entry.file) {
          running.grid = grid;
          return Promise.resolve(notePainted(sessionId, grid, emulatorPaint(running, true)));
        }
        clearReplayTimers(sessionId);
        scheduleSessionClock(sessionId, entry, { durationMs: duration, endPeek: recording.peek, endedOnItsOwn: endedOnItsOwn(recording) });
        if (playedEndMs(sessionId, recording) <= shownElapsed(entry)) {
          stopEmulator(sessionId);
          return Promise.resolve(notePainted(sessionId, grid, REPAINT + fitFrameToGrid(recording.serialized, grid, recording)));
        }
        return startEmulator(sessionId, entry, recording, grid).then(function (state) {
          return state ? notePainted(sessionId, grid, emulatorPaint(state, true)) : '';
        }, function (error) {
          // A build without the emulator chunk, or one that failed to load: the terminal still
          // shows the session, as the recorded frame for the moment it opens at, and the page says
          // why (the demo tier fails on the console error).
          console.error('[demo] the replay emulator did not load, so ' + sessionId + ' shows its recorded frame', error);
          // No output follows a frame, so a Send playing here is taken now.
          sendShown(sessionId, Infinity);
          var open = openFrames[sessionId];
          return notePainted(sessionId, grid, REPAINT + fitFrameToGrid(open ? open.serialized : recording.serialized, grid, recording));
        });
      }
      // A working session's clock runs from page open whether or not its terminal is mounted,
      // as an agent's does on the desktop: the recording's end lands at the same moment on the
      // card, in the sidebar count, in the Monitor, and in a window opened later. Where no
      // stream plays (a still frame, the captures' seed) the terminal paints the moment the live
      // frame would open at, when the recording kept that frame. One that ran to the agent's own
      // end and is shorter than its tail opens at its first byte, so a still shows it working with
      // nothing on screen yet. Any other paints its end; the captures' seed, which has no
      // recordings index, paints the end too, where a recording that finished reads as finished.
      //
      // In the web build the clock does not run from page open: it is HELD at the moment it opens
      // on until the frame reports ready (demo/boot.js, onReady), and runs from there. A host shows
      // its poster, the still's frame, until that message, and lifts it onto the live frame, so the
      // two have to be the same moment: run from page open, the boot's few seconds had already
      // passed at the lift (a spinner read 40s where the poster read 37s). While held, the session's
      // elapsed time reads its opening moment, a terminal that mounts paints that moment, and
      // nothing is queued; releaseHeldClocks anchors the clock at ready and queues what the held
      // calls skipped. The marketing captures' seed has no boot script and runs as before.
      var ends = data.ends || {};
      var holdClocks = live && !!(window.__demoBoot && typeof window.__demoBoot.onReady === 'function');
      var heldClocks = [];
      function holdClockAtOpening(sessionId, entry, openingMs) {
        var anchoredAt = null;
        Object.defineProperty(entry, 'startedAt', {
          configurable: true,
          enumerable: true,
          get: function () { return anchoredAt === null ? Date.now() - openingMs : anchoredAt; },
          set: function (value) { anchoredAt = value; },
        });
        entry.clockHeld = true;
        heldClocks.push({ sessionId: sessionId, entry: entry, openingMs: openingMs });
      }
      function releaseHeldClocks(readyAt) {
        heldClocks.forEach(function (held) {
          var sessionId = held.sessionId;
          var entry = held.entry;
          entry.startedAt = readyAt - held.openingMs;
          entry.clockHeld = false;
          clearReplayTimers(sessionId);
          if (entry.clock) scheduleSessionClock(sessionId, entry, entry.clock);
          if (!entry.mounted || !recordingCache[entry.file]) return;
          recordingCache[entry.file].then(function (recording) {
            if (entry.clockHeld) return;
            // The mount painted the opening moment and no later. The clock has run since ready, and
            // this callback runs a moment after it, so a cutoff of now would skip the chunks in
            // between and leave the terminal out of step with its recording. Everything after the
            // opening is queued, the ones already due at once.
            if (entry.frameOnly) {
              var state = emulators[sessionId];
              if (state && state.file === entry.file) queueEmulatorChunks(sessionId, entry, state, held.openingMs);
            } else {
              scheduleStreamBytes(sessionId, entry, recording, held.openingMs);
            }
          }, recordingNotLoaded);
        });
        heldClocks = [];
      }
      if (holdClocks) window.__demoBoot.onReady(releaseHeldClocks);
      // A seeded working session's clock as the demo tier reads it: how far into its recording it
      // is, the moment it opens on, and whether it is still held for ready.
      window.__demoSessionClock = function (sessionId) {
        var entry = replays[sessionId];
        var end = ends[sessionId];
        if (!entry || !end || entry.startedAt === null) return null;
        return { elapsedMs: Date.now() - entry.startedAt, openingMs: Math.max(0, end.durationMs - entry.tail), held: !!entry.clockHeld };
      };
      data.sessions.forEach(function (session) {
        var end = ends[session.id];
        if (!end || session.activity !== 'thinking') return;
        var entry = replays[session.id];
        var openingMs = entry ? Math.max(0, end.durationMs - entry.tail) : 0;
        if (!live || !entry) {
          if (openFrames[session.id]) {
            scrollback[session.id] = openFrames[session.id].serialized;
          } else if (entry && recordings && openingMs === 0 && endedOnItsOwn(end)) {
            // A recording that ran to its agent's own end but is shorter than its tail opens at its
            // first byte, so the live frame reports ready with this session working and nothing in
            // its terminal yet. A still is that moment too, never the finished end: a poster that
            // showed it finished had the card, the sidebar count and the Monitor change at the lift
            // (kangentic.com #137). One cut mid-work keeps its end, which reads as working anyway.
            scrollback[session.id] = '';
            setMonitorPeek(session.id, []);
          } else if (endedOnItsOwn(end)) {
            finishSession(session.id);
          }
          return;
        }
        if (holdClocks) holdClockAtOpening(session.id, entry, openingMs);
        else entry.startedAt = Date.now() - openingMs;
        // A recording shorter than the tail plays from its first byte, so the Monitor row shows
        // no lines yet; the clock's changes and its end timer fill them in.
        if (!openFrames[session.id]) setMonitorPeek(session.id, []);
        clearReplayTimers(session.id);
        scheduleSessionClock(session.id, entry, { durationMs: end.durationMs, endPeek: peeks[session.id], endedOnItsOwn: endedOnItsOwn(end) });
      });
      window.__demoScrollback = scrollback;
      // The grid a terminal mounts with is the visitor's, not the recording's: the bottom panel
      // is about 14 rows tall, and a display scaled to 125 percent fits 144 by 36 in the task window
      // where the recordings hold 154 by 37. A recording's bytes address rows for its own grid
      // (Windows ConPTY re-emits Claude's classic renderer with absolute cursor positions), so
      // replayed into any other grid they land two frames' text on one row. Main routes such a
      // session to its parsed-grid frame instead of the byte replay; so does this. The frame
      // reflows in a different grid, and the session stays on it there: a live stream cannot be
      // re-laid out without the CLI.
      var mountedGeometry = {};
      // A frame is PHYSICAL rows (scripts/lib/demo-frame-serializer.js): one row per recorded
      // row, each self-contained, joined with \\r\\n, behind the alt-screen switch when the
      // recording was on the alternate screen, and ending in one absolute cursor position for
      // the recorded grid. Fitting it to the mounted grid is then row by row:
      //
      // - A row wider than the grid is CUT at the grid's edge, never left to wrap. A CLI would
      //   have re-laid its prose out at this width; a wrap mid-word is what nothing would draw.
      //   A right-aligned tail the CLI placed with a cursor-forward sized to its own width
      //   (Claude's "/rc" at the footer's edge, Copilot's timing beside its border) is pulled in
      //   first by shrinking that gap, so it ends at this edge as the CLI would align it.
      // - A grid WIDER than the recording gets what the CLI draws to its own edge drawn to this
      //   one (widenRow): a right-hand border or scrollbar moves to the new last column and the
      //   box before it widens, a background band (an erase) runs on, a horizontal rule runs on,
      //   a panel's styled padding runs on, and right-aligned text after a wide gap moves out
      //   with the gap. Each only for a row that reached the recorded edge; a row that stopped
      //   short of it is prose or a short rule, and stays as drawn. Never a vertical bar
      //   extended sideways (a stripe, which is what Copilot's border once became), and never a
      //   one-cell gap grown (a box border and a sentence would part).
      // - A TALLER grid on the alternate screen gets rows inserted where the TUI would grow:
      //   below the last of the rows that run down a right-hand scrollbar (Copilot), or below
      //   the last blank row in the lower half (OpenCode, above its input), so the input and the
      //   footer stay at the bottom. A normal-screen frame needs nothing: it carries the rows
      //   above its screen, and a taller grid shows more of them.
      // - Widths are counted in CELLS from the app's own table (cellWidths), so a wide glyph
      //   cuts where the terminal will put it. Autowrap is off while the rows are written, so a
      //   cell the two still disagree on overwrites the last column instead of wrapping.
      // - The cursor is recomputed for the mounted row count: a 37-row frame in a 15-row panel
      //   scrolls 22 rows up, and the cursor's row moves with them.
      var FRAME_SEQUENCE = /^\\x1b\\[[0-9;?]*[A-Za-z]/;
      var CURSOR_FORWARD = /^\\x1b\\[(\\d*)C$/;
      var ERASE_CHARS = /^\\x1b\\[(\\d*)X$/;
      var ALT_PREFIX = '\\x1b[?1049h\\x1b[H';
      var CURSOR_SUFFIX = /\\x1b\\[(\\d+);(\\d+)H$/;
      var HORIZONTAL_RULE_GLYPHS = '\\u2500\\u2501\\u2504\\u2505\\u2508\\u2509\\u254C\\u254D\\u2550\\u2574\\u2576\\u2578\\u257A\\u257C\\u257E\\u2580\\u2581\\u2582\\u2583\\u2584\\u2585\\u2586\\u2587\\u2588\\u2594';
      // What a CLI draws down its right edge: vertical box sides, the right-hand corners and tees
      // of a box, and a scrollbar track (Copilot's is U+2503).
      var VERTICAL_EDGE_GLYPHS = '\\u2502\\u2503\\u2506\\u2507\\u250A\\u250B\\u254E\\u254F\\u2551\\u2590\\u2595\\u2510\\u2513\\u2518\\u251B\\u2524\\u252B\\u2557\\u255D\\u2562\\u2563\\u256E\\u256F';
      function inRanges(ranges, codepoint) {
        var low = 0;
        var high = ranges.length / 2 - 1;
        while (low <= high) {
          var middle = (low + high) >> 1;
          if (codepoint < ranges[middle * 2]) high = middle - 1;
          else if (codepoint > ranges[middle * 2 + 1]) low = middle + 1;
          else return true;
        }
        return false;
      }
      function cellWidth(codepoint) {
        if (inRanges(cellWidths.zero, codepoint)) return 0;
        if (inRanges(cellWidths.wide, codepoint)) return 2;
        return 1;
      }
      function textWidth(text) {
        var width = 0;
        for (var index = 0; index < text.length; index++) {
          var codepoint = text.codePointAt(index);
          if (codepoint > 0xffff) index++;
          width += cellWidth(codepoint);
        }
        return width;
      }
      // The longest prefix of the text that is at most the given number of cells wide; a wide
      // glyph that would straddle the edge is left out.
      function clipText(text, cells) {
        var width = 0;
        var index = 0;
        while (index < text.length) {
          var codepoint = text.codePointAt(index);
          var advance = codepoint > 0xffff ? 2 : 1;
          var glyphWidth = cellWidth(codepoint);
          if (width + glyphWidth > cells) break;
          width += glyphWidth;
          index += advance;
        }
        return { text: text.slice(0, index), width: width };
      }
      function tokenizeRow(row) {
        var tokens = [];
        var index = 0;
        while (index < row.length) {
          if (row.charAt(index) === '\\x1b') {
            var match = FRAME_SEQUENCE.exec(row.slice(index));
            var sequence = match ? match[0] : row.charAt(index);
            var forward = CURSOR_FORWARD.exec(sequence);
            var erase = ERASE_CHARS.exec(sequence);
            if (forward) tokens.push({ forward: Math.max(1, parseInt(forward[1] || '1', 10)) });
            else if (erase) tokens.push({ erase: Math.max(1, parseInt(erase[1] || '1', 10)) });
            else tokens.push({ sequence: sequence });
            index += sequence.length;
          } else {
            var end = row.indexOf('\\x1b', index);
            if (end === -1) end = row.length;
            tokens.push({ text: row.slice(index, end) });
            index = end;
          }
        }
        return tokens;
      }
      function renderTokens(tokens) {
        return tokens.map(function (token) {
          if (token.text !== undefined) return token.text;
          if (token.forward !== undefined) return token.forward > 0 ? '\\x1b[' + token.forward + 'C' : '';
          if (token.erase !== undefined) return token.erase > 0 ? '\\x1b[' + token.erase + 'X' : '';
          return token.sequence;
        }).join('');
      }
      function rowWidth(tokens) {
        return tokens.reduce(function (sum, token) {
          if (token.text !== undefined) return sum + textWidth(token.text);
          if (token.forward !== undefined) return sum + token.forward;
          return sum;
        }, 0);
      }
      // An erase reaches from the cursor to its count, so one past the edge is clamped to the
      // cells left, wherever the row's width otherwise lands.
      function clampErases(tokens, cols) {
        var position = 0;
        var changed = false;
        tokens.forEach(function (token) {
          if (token.text !== undefined) position += textWidth(token.text);
          else if (token.forward !== undefined) position += token.forward;
          else if (token.erase !== undefined && token.erase > cols - position) {
            token.erase = Math.max(0, cols - position);
            changed = true;
          }
        });
        return changed;
      }
      // A row whose last painted glyph is a vertical edge glyph, split around it: the tokens before
      // it (the glyph taken off its text), the SGR that styles it, and the sequences after it.
      // Null when anything but a sequence follows the glyph, since it is then not the row's end.
      function trailingEdgeGlyph(tokens) {
        for (var last = tokens.length - 1; last >= 0; last--) {
          var token = tokens[last];
          if (token.sequence !== undefined) continue;
          if (token.text === undefined || token.text.length === 0) return null;
          var glyph = token.text.charAt(token.text.length - 1);
          if (VERTICAL_EDGE_GLYPHS.indexOf(glyph) === -1) return null;
          var before = tokens.slice(0, last);
          if (token.text.length > 1) before.push({ text: token.text.slice(0, -1) });
          var style = before.filter(function (candidate) {
            return candidate.sequence !== undefined && /m$/.test(candidate.sequence);
          }).map(function (candidate) { return candidate.sequence; }).join('');
          return { before: before, style: style, glyph: glyph, after: tokens.slice(last + 1) };
        }
        return null;
      }
      // How far short of the recorded edge a row may stop and still be one the CLI drew TO its
      // edge: Claude pads a diff line's background band to seven columns short of its width.
      var EDGE_SLACK = 8;
      // A gap at least this wide right before a row's last text is the CLI right-aligning that
      // text. Prose is one space, or Claude's one-cell cursor-forward, between words.
      var TAIL_GAP_MIN = 4;
      // How far short of the recorded edge the CLIs end right-aligned text: Claude keeps two cells
      // of padding and Copilot one. A row that runs to the edge itself is content the CLI cut or
      // wrapped there (Codex's search hits), never a label it placed.
      var TAIL_PADDING_MAX = 2;
      // The index of the last token that paints or moves (text, a gap, an erase) at or before
      // the given one, skipping style sequences; -1 when there is none.
      function paintingBefore(tokens, index) {
        for (var candidate = index; candidate >= 0; candidate--) {
          if (tokens[candidate].sequence === undefined) return candidate;
        }
        return -1;
      }
      // The cell a row's paint reaches: its width, or further when an erase paints ahead of the
      // cursor (a background band, which moves nothing).
      function paintedEnd(tokens) {
        var position = 0;
        var end = 0;
        tokens.forEach(function (token) {
          if (token.text !== undefined) { position += textWidth(token.text); end = Math.max(end, position); }
          else if (token.forward !== undefined) position += token.forward;
          else if (token.erase !== undefined) end = Math.max(end, position + token.erase);
        });
        return end;
      }
      // Whether a style other than the default is in force at a token: a panel's background runs
      // on only where it is painted.
      function styledAt(tokens, index) {
        for (var candidate = index - 1; candidate >= 0; candidate--) {
          var sequence = tokens[candidate].sequence;
          if (sequence === undefined || !/m$/.test(sequence)) continue;
          return sequence !== '\\x1b[0m' && sequence !== '\\x1b[m';
        }
        return false;
      }
      // A row as one item per character, gap, erase or style sequence, so a walk can cross token
      // boundaries; each item knows its token and, for a character, its offset in that text.
      function rowItems(tokens) {
        var items = [];
        tokens.forEach(function (token, index) {
          if (token.text === undefined) { items.push({ token: index, kind: token.sequence !== undefined ? 'sequence' : token.forward !== undefined ? 'forward' : 'erase' }); return; }
          for (var offset = 0; offset < token.text.length; offset++) items.push({ token: index, kind: 'character', offset: offset, character: token.text.charAt(offset) });
        });
        return items;
      }
      function paintingItemBefore(items, position) {
        for (var index = position - 1; index >= 0; index--) if (items[index].kind !== 'sequence') return index;
        return -1;
      }
      // A row that ends at the recorded edge in a right-hand border or scrollbar, widened: the
      // trailing CLUSTER (edge glyphs, and single spaces between them: a scrollbar, or a box's side
      // then a scrollbar) moves to the new edge, and the gap before it takes the extra cells. A
      // gap that is a background band grows its band, a cursor-forward grows, a rule glyph right
      // before the gap runs on (a box's top edge to its corner), and otherwise blank cells go in
      // at the gap's start, in the style in force there. The walk stops at a gap, so a box's
      // LEFT border is never part of the cluster.
      function widenAtEdge(tokens, extra, recordedCols) {
        var items = rowItems(tokens);
        var clusterStart = items.length;
        for (var index = items.length - 1; index >= 0; index--) {
          var item = items[index];
          if (item.kind === 'sequence') continue;
          if (item.kind !== 'character') break;
          if (VERTICAL_EDGE_GLYPHS.indexOf(item.character) !== -1) { clusterStart = index; continue; }
          var left = paintingItemBefore(items, index);
          if (item.character === ' ' && clusterStart < items.length && left !== -1 && items[left].kind === 'character' && VERTICAL_EDGE_GLYPHS.indexOf(items[left].character) !== -1) { clusterStart = index; continue; }
          break;
        }
        var gapStart = clusterStart;
        var gapWidth = 0;
        var bandErase = -1;
        var lastForward = -1;
        for (var gapIndex = clusterStart - 1; gapIndex >= 0; gapIndex--) {
          var gapItem = items[gapIndex];
          if (gapItem.kind === 'sequence') continue;
          if (gapItem.kind === 'character' && gapItem.character !== ' ') break;
          if (gapItem.kind === 'character') gapWidth += 1;
          if (gapItem.kind === 'forward') {
            gapWidth += tokens[gapItem.token].forward;
            if (lastForward === -1) lastForward = gapItem.token;
          }
          if (gapItem.kind === 'erase' && bandErase === -1) {
            var next = tokens[gapItem.token + 1];
            if (next && next.forward !== undefined) bandErase = gapItem.token;
          }
          gapStart = gapIndex;
        }
        var beforeGap = paintingItemBefore(items, gapStart);
        var ruleGlyph = beforeGap !== -1 && items[beforeGap].kind === 'character' && HORIZONTAL_RULE_GLYPHS.indexOf(items[beforeGap].character) !== -1
          ? items[beforeGap].character : '';
        // Text the CLI right-aligned against the border or scrollbar (Copilot's "10s ┃", a cell
        // from it): the tail's own gap takes the extra cells and the text stays against the edge.
        // Two cells or more before a border is a box's padding around content that stops there
        // (Gemini's truncated "old => new" edit line), which widens at the border as any box does.
        if (!ruleGlyph && bandErase === -1 && gapWidth <= 1) {
          var tail = tailGap(tokens, gapStart, recordedCols);
          if (tail) {
            widenTailGap(tokens, tail, extra);
            return renderTokens(tokens);
          }
        }
        if (!ruleGlyph && bandErase !== -1) {
          tokens[bandErase].erase += extra;
          tokens[bandErase + 1].forward += extra;
          return renderTokens(tokens);
        }
        if (!ruleGlyph && lastForward !== -1) {
          tokens[lastForward].forward += extra;
          return renderTokens(tokens);
        }
        var fill = [];
        if (ruleGlyph) {
          var run = '';
          while (run.length < extra) run += ruleGlyph;
          fill.push({ text: run });
        } else {
          fill.push({ erase: extra }, { forward: extra });
        }
        // Split the row at the gap's start and put the fill there.
        var at = items[gapStart];
        var before = tokens.slice(0, at ? at.token : tokens.length);
        var after = at ? tokens.slice(at.token + 1) : [];
        if (at && at.kind === 'character') {
          var text = tokens[at.token].text;
          if (at.offset > 0) before.push({ text: text.slice(0, at.offset) });
          after.unshift({ text: text.slice(at.offset) });
        } else if (at) {
          after.unshift(tokens[at.token]);
        }
        return renderTokens(before.concat(fill, after));
      }
      // Right-aligned text: walking left from the end of the row (or from before the item at end),
      // the tail's words and the one-cell steps between them, up to the first gap TAIL_GAP_MIN or
      // wider. Claude's footer tail is several styled words ("◐ medium · /effort"), so the gap is
      // not always right before the last one. The tail is a label, so it is at most half the
      // row: a Codex search hit's code, after the gap its indentation leaves, runs most of it.
      // A gap with nothing on its left is indentation unless the tail is one word ("/rc"). A tail
      // ending in an ellipsis is text the CLI cut to fit (Gemini's "old => new" edit line), so it
      // filled the space rather than being placed in it. Returns the gap to widen (a
      // cursor-forward in it, or a space in it), or null, and null at a vertical border, so a
      // table's cells never trade width with each other.
      function tailGap(tokens, end, recordedCols) {
        var items = rowItems(tokens);
        var run = 0;
        var seenTail = false;
        var tailWidth = 0;
        var tailWords = 1;
        var forwardToken = -1;
        var spaceItem = null;
        var found = function () {
          if (run < TAIL_GAP_MIN || tailWidth > recordedCols / 2) return null;
          return forwardToken !== -1 ? { forward: forwardToken } : { space: spaceItem };
        };
        for (var index = (end === undefined ? items.length : end) - 1; index >= 0; index--) {
          var item = items[index];
          if (item.kind === 'sequence') continue;
          if (item.kind === 'erase') return null;
          if (item.kind === 'forward' || item.character === ' ') {
            if (!seenTail) continue;
            if (item.kind === 'forward') {
              run += tokens[item.token].forward;
              if (forwardToken === -1) forwardToken = item.token;
            } else {
              run += 1;
              if (!spaceItem) spaceItem = item;
            }
            continue;
          }
          if (VERTICAL_EDGE_GLYPHS.indexOf(item.character) !== -1) return null;
          if (!seenTail && item.character === '\\u2026') return null;
          if (seenTail && run >= TAIL_GAP_MIN) return found();
          if (run > 0) tailWords += 1;
          tailWidth += run + 1;
          seenTail = true;
          run = 0;
          forwardToken = -1;
          spaceItem = null;
        }
        return tailWords === 1 ? found() : null;
      }
      // Widen a gap tailGap found by extra cells, in place.
      function widenTailGap(tokens, gap, extra) {
        if (gap.forward !== undefined) {
          tokens[gap.forward].forward += extra;
          return;
        }
        var spaces = '';
        while (spaces.length < extra) spaces += ' ';
        var text = tokens[gap.space.token].text;
        tokens[gap.space.token].text = text.slice(0, gap.space.offset) + spaces + text.slice(gap.space.offset);
      }
      // A row on a grid wider than the recording by extra columns, with what the CLI draws to its
      // edge drawn to the new one, or null when the row stays as it was drawn.
      function widenRow(tokens, extra, recordedCols) {
        var lastIndex = paintingBefore(tokens, tokens.length - 1);
        if (lastIndex === -1) return null;
        var last = tokens[lastIndex];
        var width = rowWidth(tokens);
        // The glyph a text token ends in; '' for anything else, which no glyph list contains
        // (indexOf('') would answer 0).
        var lastGlyph = last.text !== undefined && last.text.length > 0 ? last.text.charAt(last.text.length - 1) : '';
        // A right-hand border or scrollbar at the recorded edge, or inside the CLI's right padding
        // (Copilot draws its welcome box two cells short).
        if (lastGlyph && width >= recordedCols - TAIL_PADDING_MAX && VERTICAL_EDGE_GLYPHS.indexOf(lastGlyph) !== -1) {
          return widenAtEdge(tokens, extra, recordedCols);
        }
        // A background band reaching the edge: an erase, or an erase and the gap that steps over it.
        var bandIndex = lastIndex;
        if (last.forward !== undefined) {
          var beforeGap = paintingBefore(tokens, lastIndex - 1);
          if (beforeGap !== -1 && tokens[beforeGap].erase !== undefined) bandIndex = beforeGap;
        }
        if (tokens[bandIndex].erase !== undefined && paintedEnd(tokens) >= recordedCols - EDGE_SLACK) {
          tokens[bandIndex].erase += extra;
          if (bandIndex !== lastIndex) last.forward += extra;
          return renderTokens(tokens);
        }
        if (!lastGlyph) return null;
        if (width >= recordedCols - EDGE_SLACK && HORIZONTAL_RULE_GLYPHS.indexOf(lastGlyph) !== -1) {
          var rule = '';
          while (rule.length < extra) rule += lastGlyph;
          last.text += rule;
          return renderTokens(tokens);
        }
        if (width >= recordedCols - EDGE_SLACK && lastGlyph === ' ' && styledAt(tokens, lastIndex)) {
          var padding = '';
          while (padding.length < extra) padding += ' ';
          last.text += padding;
          return renderTokens(tokens);
        }
        if (width >= recordedCols - TAIL_PADDING_MAX && width < recordedCols) {
          var gap = tailGap(tokens, undefined, recordedCols);
          if (gap) {
            widenTailGap(tokens, gap, extra);
            return renderTokens(tokens);
          }
        }
        return null;
      }
      function fitRow(row, cols, recordedCols) {
        var tokens = tokenizeRow(row);
        var erasesClamped = clampErases(tokens, cols);
        var width = rowWidth(tokens);
        if (recordedCols && cols > recordedCols && width <= recordedCols) {
          var widened = widenRow(tokens, cols - recordedCols, recordedCols);
          if (widened !== null) return widened;
          return erasesClamped ? renderTokens(tokens) : row;
        }
        // NARROWER, and the row ends at a vertical edge (a box's right side or corner, Copilot's
        // scrollbar): the CLI drew that glyph at its own last column, so it stays at this one. A cut
        // would drop it from rows that run to the edge and keep it on rows a gap pulls in, which
        // breaks the line down the right side into segments. The rest of the row is fitted one
        // column narrower, then the glyph goes back in the style it was drawn in.
        if (width > cols && cols > 1) {
          var edge = trailingEdgeGlyph(tokens);
          if (edge) return fitRow(renderTokens(edge.before), cols - 1, recordedCols ? recordedCols - 1 : undefined) + edge.style + edge.glyph + renderTokens(edge.after);
        }
        if (width === cols) return erasesClamped ? renderTokens(tokens) : row;
        // A row that stops short of a grid no wider than its recording is drawn as it was.
        if (width < cols && recordedCols) return erasesClamped ? renderTokens(tokens) : row;
        if (width < cols) {
          // A frame with no recorded width to measure against (a caller from before widenRow):
          // only a row whose LAST painted thing is a horizontal rule glyph is stretched.
          for (var last = tokens.length - 1; last >= 0; last--) {
            var end = tokens[last];
            if (end.sequence !== undefined) continue;
            if (end.text === undefined || end.text.length === 0) break;
            var glyph = end.text.charAt(end.text.length - 1);
            if (HORIZONTAL_RULE_GLYPHS.indexOf(glyph) === -1) break;
            var run = '';
            while (run.length < cols - width) run += glyph;
            end.text += run;
            return renderTokens(tokens);
          }
          return erasesClamped ? renderTokens(tokens) : row;
        }
        // NARROWER. Pull a right-aligned tail in by shrinking the gaps before it, last gap first,
        // each down to one cell; then cut whatever still overruns at the edge.
        var excess = width - cols;
        for (var gap = tokens.length - 1; gap >= 0 && excess > 0; gap--) {
          if (tokens[gap].forward === undefined) continue;
          var shrink = Math.min(excess, tokens[gap].forward - 1);
          tokens[gap].forward -= shrink;
          excess -= shrink;
        }
        if (excess === 0) return renderTokens(tokens);
        var kept = [];
        var used = 0;
        var cut = false;
        for (var index = 0; index < tokens.length; index++) {
          var token = tokens[index];
          if (token.sequence !== undefined) { kept.push(token); continue; }
          var room = cols - used;
          if (token.erase !== undefined) {
            if (room > 0) kept.push({ erase: Math.min(token.erase, room) });
            continue;
          }
          if (room <= 0) { cut = true; break; }
          if (token.forward !== undefined) {
            var forward = Math.min(token.forward, room);
            kept.push({ forward: forward });
            used += forward;
            if (forward < token.forward) { cut = true; break; }
            continue;
          }
          var textCells = textWidth(token.text);
          if (textCells <= room) { kept.push(token); used += textCells; continue; }
          var clipped = clipText(token.text, room);
          kept.push({ text: clipped.text });
          used += clipped.width;
          cut = true;
          break;
        }
        // The dropped tail may have carried the row's reset; every clipped row gets one.
        if (cut) kept.push({ sequence: '\\x1b[0m' });
        return renderTokens(kept);
      }
      // Where an alternate-screen frame grows on a taller grid, and the row it grows by: below the
      // last of three or more rows that end in the same right-hand edge glyph at the recorded edge
      // (a scrollbar running down the content, Copilot), each new row that glyph alone in its
      // style; else below the last blank row in the lower half (the space above an input box,
      // OpenCode), a copy of that row. Null when neither is there, and the rows stay where they
      // start, top-aligned as they always were.
      function altRowsInsertion(rows, recordedCols) {
        var edges = rows.map(function (row) {
          var tokens = tokenizeRow(row);
          return rowWidth(tokens) >= recordedCols - 1 ? trailingEdgeGlyph(tokens) : null;
        });
        for (var index = edges.length - 1; index >= 0; index--) {
          var edge = edges[index];
          if (!edge) continue;
          var run = index >= 2 && edges[index - 1] && edges[index - 2]
            && edges[index - 1].glyph === edge.glyph && edges[index - 2].glyph === edge.glyph;
          if (run) return { at: index + 1, row: '\\x1b[' + (recordedCols - 1) + 'C' + edge.style + edge.glyph + '\\x1b[0m' };
          break;
        }
        for (var blank = rows.length - 2; blank >= Math.floor(rows.length / 2); blank--) {
          var text = tokenizeRow(rows[blank]).map(function (token) { return token.text || ''; }).join('');
          if (/^ *$/.test(text)) return { at: blank + 1, row: rows[blank] };
        }
        return null;
      }
      // A frame fitted to a grid, as parts: whether it is on the alternate screen, its rows, and
      // the cursor on the screen the grid shows (null when there is none or it scrolled off).
      function fitFrameParts(frame, grid, recorded) {
        // The grid the frame was recorded at, or only its row count from a caller that predates
        // widenRow (a frame fitted without it is never widened).
        var recordedRows = typeof recorded === 'number' ? recorded : (recorded ? recorded.rows : undefined);
        var recordedCols = recorded && typeof recorded === 'object' ? recorded.cols : undefined;
        var alt = frame.indexOf(ALT_PREFIX) === 0;
        var body = alt ? frame.slice(ALT_PREFIX.length) : frame;
        var cursor = CURSOR_SUFFIX.exec(body);
        var sourceRows = (cursor ? body.slice(0, cursor.index) : body).split('\\r\\n');
        // The suffix is screen-relative for the RECORDED row count; back to the frame's own row,
        // then to the screen row the mounted terminal shows it on. A cursor scrolled off the top
        // is left where the rows put it.
        var frameRow = cursor ? parseInt(cursor[1], 10) - 1 + Math.max(0, sourceRows.length - (recordedRows || sourceRows.length)) : -1;
        if (alt && recordedCols && grid.rows > sourceRows.length) {
          var insertion = altRowsInsertion(sourceRows, recordedCols);
          if (insertion) {
            var added = [];
            while (added.length < grid.rows - sourceRows.length) added.push(insertion.row);
            sourceRows = sourceRows.slice(0, insertion.at).concat(added, sourceRows.slice(insertion.at));
            if (frameRow >= insertion.at) frameRow += added.length;
          }
        }
        var rows = sourceRows.map(function (row) { return fitRow(row, grid.cols, recordedCols); });
        var screenRow = cursor ? frameRow - Math.max(0, rows.length - grid.rows) : -1;
        return {
          alt: alt,
          rows: rows,
          cursor: screenRow >= 0 ? { row: screenRow, col: Math.max(1, Math.min(grid.cols, parseInt(cursor[2], 10))) } : null,
        };
      }
      function cursorPosition(parts) {
        return parts.cursor ? '\\x1b[' + (parts.cursor.row + 1) + ';' + parts.cursor.col + 'H' : '';
      }
      function fitFrameToGrid(frame, grid, recorded) {
        if (!grid || !grid.cols || !grid.rows) return frame;
        var parts = fitFrameParts(frame, grid, recorded);
        return (parts.alt ? ALT_PREFIX : '') + '\\x1b[?7l' + parts.rows.join('\\r\\n') + '\\x1b[?7h' + cursorPosition(parts);
      }
      function geometryFits(sessionId, recording) {
        var geometry = mountedGeometry[sessionId];
        if (!geometry || !recording.cols || !recording.rows) return true;
        return geometry.cols === recording.cols && geometry.rows === recording.rows;
      }
      // A terminal FILLS its pane, whatever the pane's grid. The recording's bytes replay only
      // into its own grid, so a pane of exactly that grid gets them; every other pane plays the
      // recording through the page's own emulator (frameScrollback) at the pane's grid, which the
      // frame fitter widens, heightens, or cuts to (fitFrameToGrid). The terminal is never
      // letterboxed: a recording held at its own grid inside a bigger pane left the rest empty, and
      // that band was on nearly every surface at some display scale (56px beside and 23px below
      // every card window at 125 percent, 314px below the Browser scene's terminal at 100).
      //
      // The type stays the configured size unless the pane is narrower than the recording by more
      // than a column or two (NEAR_MISS_COLUMNS). Then the pane is HELD at a smaller type:
      // main's answer to the renderer's resize names a grid (SessionResizeResult.held), and the
      // terminal conforms to it (useTerminal's conformToHeldGrid, scaling its font down). The
      // held grid is the one the whole pane takes at the type that fits the recording's columns,
      // not the recording's own, so it fills the pane too. Below HOLD_MIN_SCALE the type would be
      // unreadable, and the pane keeps the configured type with the recording cut at its edge.
      var HOLD_MIN_SCALE = 0.6;
      // A pane short of its recording by this many columns or fewer keeps the configured type and
      // cuts them: smaller type is not worth a column or two, and the fitter keeps a right-hand
      // border on the new last column and pulls a right-aligned tail in (fitRow). More than that
      // and the cut takes the ends of the agent's sentences, so the type shrinks instead.
      var NEAR_MISS_COLUMNS = 2;
      // How a pane of cols by rows shows a recording laid out for layout.cols columns: the type
      // scale it shows it at (the held cell over the configured one, in device pixels), and the
      // grid it holds at, null at the configured type.
      //
      // The held grid is predicted from the rule the conform follows: it lands on the LARGEST
      // quarter-pixel font at which the held grid fits (useTerminal's conformToHeldGrid), and a
      // font's cell is what xterm's renderer rounds it to (terminalDeviceCell). So for each cell
      // width a smaller font can draw, largest first, the font that lands is the largest one
      // drawing that width, and the grid is what the pane holds at that font's cell; the first
      // width at which the grid carries the recording's columns, or all but a column or two of
      // them (a near miss at that size, as at the configured one), is the one. The pane is taken at
      // the least its natural grid allows (whole native cells), so the grid always fits; what is
      // left over is under a cell each way, as on the desktop.
      function displayFor(layout, cols, rows) {
        if (cols >= layout.cols - NEAR_MISS_COLUMNS) return { scale: 1, held: null, cut: Math.max(0, layout.cols - cols) };
        var terminalConfig = mockState && mockState.config ? mockState.config.terminal : null;
        var configured = configuredFontSize(terminalConfig);
        // Predicted at this display's cell, because the renderer's conform lands at this display's
        // cell: a hold predicted at the nominal cell kept one grid at every ratio but left the
        // pane an empty band at 125 and 200 percent. So a HELD terminal's grid still moves with the
        // display scale (the Changes scenes' terminal is 130 columns at 100 percent and 118 at 200),
        // which the poster gate reports (demo/README.md, The poster gate).
        var native = terminalDeviceCell(terminalConfig);
        if (!native || cols / layout.cols < HOLD_MIN_SCALE) return { scale: 1, held: null, cut: layout.cols - cols };
        var paneWidth = cols * native.width;
        var paneHeight = rows * native.height;
        var font = configured;
        for (var width = native.width - 1; width >= native.width * HOLD_MIN_SCALE; width--) {
          // The largest font at or below the configured one whose cell is this wide.
          var cell = terminalDeviceCell(terminalConfig, font);
          while (cell && cell.width > width && font > 4) {
            font -= 0.25;
            cell = terminalDeviceCell(terminalConfig, font);
          }
          if (!cell || cell.width !== width) continue;
          var heldCols = Math.floor(paneWidth / width);
          // A column or two short at this size is a near miss here too: the larger type wins.
          if (heldCols < layout.cols - NEAR_MISS_COLUMNS) continue;
          return {
            scale: width / native.width,
            held: { cols: heldCols, rows: Math.max(1, Math.floor(paneHeight / cell.height)) },
            cut: Math.max(0, layout.cols - heldCols),
          };
        }
        return { scale: 1, held: null, cut: layout.cols - cols };
      }
      // A recording made for each layout its window can open in (a Command Terminal boot, or a
      // session the manifest gives a tiled sibling): the one this pane shows best. Every choice now
      // fills the pane, so the question is how much of the pane the AGENT's own layout spans, at
      // the type it is shown in: a wider pane is filled by the fitter running the recording's
      // edges out (rules, bands, borders) while its text stays laid out for fewer columns, and a
      // narrower one by smaller type. So the score is the type scale times the share of the pane's
      // columns the recording was laid out for, squared: the fitter's fill is the part that is not
      // the agent's, and it is weighed as the weaker of the two. A tiled pair or a pane beside the
      // Browser or Changes panel (about 105 to 125 columns) takes the tiled recording, at the
      // configured type from 113 columns and held below that; a card window at 125 percent (143
      // columns) or on a Mac (132) takes the single one in smaller type, laid out edge to edge as
      // recorded. The crossover sits near 127 columns for recordings of 154 and 115.
      function layoutScore(layout, cols, rows) {
        var display = displayFor(layout, cols, rows);
        var paneCols = display.held ? display.held.cols : cols;
        // The recording's own columns over the pane's when it is widened; the pane's over the
        // recording's when it is cut.
        var share = Math.min(paneCols, layout.cols) / Math.max(paneCols, layout.cols);
        return display.scale * share * share;
      }
      function layoutFor(entry, cols, rows) {
        if (!entry.layouts || !entry.layouts.single || !entry.layouts.tiled) return null;
        var single = entry.layouts.single;
        var tiled = entry.layouts.tiled;
        return layoutScore(tiled, cols, rows) > layoutScore(single, cols, rows) ? tiled : single;
      }
      function applyLayout(entry, cols, rows) {
        var layout = layoutFor(entry, cols, rows);
        if (!layout) return;
        entry.file = layout.file;
        entry.grid = gridOf(layout);
      }
      // What a still paints for a session: the single recording's frame (scrollback, which the
      // seed set to a working session's opening frame above), or the tiled recording's when the
      // window's pane took the tiled layout (layoutFor) and the manifest recorded one. The tiled recording is
      // a second run of the same prompt, so its own opening frame is the moment its bytes
      // would open at; the session's clock, trail and diff stay the single recording's.
      function stillFrameFor(sessionId, entry) {
        var tiled = tiledFrames[sessionId];
        if (entry && entry.layouts && tiled && entry.file === entry.layouts.tiled.file) {
          var seeded = seededSession(sessionId);
          var working = !!seeded && seeded.activity === 'thinking' && !!data.ends[sessionId];
          return working && tiled.openFrame ? tiled.openFrame.serialized : tiled.serialized;
        }
        return scrollback[sessionId] || '';
      }
      window.electronAPI.sessions.getScrollback = function (sessionId) {
        var entry = replays[sessionId];
        if (live && entry && entry.frozenElapsedMs !== undefined) {
          var frozenNatural = naturalGeometry[sessionId] || mountedGeometry[sessionId];
          if (frozenNatural) applyLayout(entry, frozenNatural.cols, frozenNatural.rows);
          return frozenFrame(entry, mountedGeometry[sessionId]);
        }
        if (live && entry) {
          // The layout follows the window's natural grid, as the resize that held it did; the
          // mounted grid is the held one when there is a hold.
          var natural = naturalGeometry[sessionId] || mountedGeometry[sessionId];
          if (natural) applyLayout(entry, natural.cols, natural.rows);
          return fetchRecording(entry.file).then(function (recording) {
            if (geometryFits(sessionId, recording)) return liveScrollback(sessionId, entry);
            // The bytes cannot replay into this grid, so the terminal paints a parsed frame
            // instead, the way main routes a geometry-changed session on the desktop. That does
            // not END the session there: the agent goes on working and only the replay is
            // replaced. So a session the board shows as working keeps the clock the seed
            // started, which emits no bytes of its own, and its card, its sidebar count and its
            // Monitor peeks go on changing; the terminal holds the frame the live replay opens
            // at, since a stream cannot be re-laid out without the CLI. frameOnly means exactly
            // "never emit bytes to this session", nothing about whether it is finished. A spawn
            // plays its boot as frames from the moment it started, rather than jumping to the
            // boot's end, and a session already at its end paints the end (frameScrollback).
            return frameScrollback(sessionId, entry, recording, mountedGeometry[sessionId]);
          });
        }
        // A still paints its frame through the same applier the live frame uses: the renderer
        // resizes before it asks for the scrollback, so the mounted grid is known (the held one
        // when the pane is held), and the frame is fitted to it, widened, heightened or cut as the
        // grid asks. A still's frame carries every row above its screen, so a taller grid shows
        // them. Handed over raw, a row wider than the grid would wrap at its edge.
        var stillFrame = stillFrameFor(sessionId, entry);
        if (stillFrame) {
          var stillGrid = mountedGeometry[sessionId];
          return Promise.resolve(stillGrid ? notePainted(sessionId, stillGrid, fitFrameToGrid(stillFrame, stillGrid, entry && entry.grid ? entry.grid : undefined)) : stillFrame);
        }
        // A session the page started (a spawned Command Terminal, a workflow's agent) has no frame
        // in the seed, so a still reads its recording's final frame and fits it the same way.
        if (entry && recordings) {
          return fetchRecording(entry.file).then(function (recording) {
            var grid = mountedGeometry[sessionId];
            return grid ? notePainted(sessionId, grid, fitFrameToGrid(recording.serialized, grid, recording)) : recording.serialized;
          });
        }
        return Promise.resolve('');
      };

      // ---- the conversation viewer -----------------------------------------------------
      // The viewer reads the agent's transcript, which main parses out of the agent's own
      // history file on the desktop. The sample install commits one per session the manifest
      // marks (derived at record time by main's own parsers, never written by hand), and the
      // build emits it beside the recordings; it is fetched when a viewer opens, since a docs
      // figure of the viewer is the one thing that needs it. A session with no transcript falls
      // through to the mock's empty answer, which is what the desktop shows for a session whose
      // history file is gone.
      var TRANSCRIPT_REVISION = 1;
      var transcriptCache = {};
      function fetchTranscript(file) {
        if (!transcriptCache[file]) {
          transcriptCache[file] = fetch(recordings.transcriptsBase + file).then(function (response) {
            if (!response.ok) throw new Error('[demo] transcript ' + file + ' returned ' + response.status);
            return response.json();
          });
        }
        return transcriptCache[file];
      }
      function indexedTranscript(sessionId) {
        return recordings && recordings.transcripts ? recordings.transcripts[sessionId] || null : null;
      }
      function agentOf(row) {
        var seeded = seededSession(row.id);
        if (seeded) return seeded.agent;
        var task = row.taskId ? tasksById[row.taskId] : null;
        var project = projectsById[row.projectId];
        return (task && task.agent) || (project ? project.default_agent : 'claude');
      }
      function transcriptSessionMeta(row) {
        return { sessionId: row.id, agentName: agentOf(row), startedAt: row.startedAt, exitedAt: row.exitedAt || null, isolatedSwimlaneId: null, status: row.status };
      }
      var originalTranscriptGet = window.electronAPI.transcripts.get;
      window.electronAPI.transcripts.get = function (input) {
        var row = sessionById(input.sessionId);
        var indexed = row ? indexedTranscript(row.id) : null;
        if (!row || !indexed) return originalTranscriptGet.apply(this, arguments);
        // The viewer polls while the session runs; nothing here ever changes, so a caller that
        // has this revision gets the short answer main gives on an idle tick.
        if (input.knownRevision === TRANSCRIPT_REVISION) return Promise.resolve({ unchanged: true, revision: TRANSCRIPT_REVISION });
        return fetchTranscript(indexed.file).then(function (transcript) {
          var task = row.taskId ? mockState.tasks.find(function (candidate) { return candidate.id === row.taskId; }) : null;
          return {
            sessionId: row.id, taskId: row.taskId, taskTitle: task ? task.title : '', agentName: agentOf(row),
            startedAt: row.startedAt, sessionStatus: row.status, source: 'live', sourcePath: null,
            entries: transcript.entries, degraded: false, sessions: [transcriptSessionMeta(row)], revision: TRANSCRIPT_REVISION,
          };
        });
      };
      var originalTranscriptList = window.electronAPI.transcripts.listSessions;
      window.electronAPI.transcripts.listSessions = function (taskId) {
        var rows = mockState ? mockState.sessions.filter(function (row) { return row.taskId === taskId && !!indexedTranscript(row.id); }) : [];
        if (rows.length === 0) return originalTranscriptList.apply(this, arguments);
        return Promise.resolve(rows.map(transcriptSessionMeta));
      };

      // ---- the Knowledge Graph ---------------------------------------------------------
      // Only a frame that opens the graph reads the maps: its store asks for a project's snapshot
      // and for the Projects picker when the graph opens, and nothing on a board asks for either.
      // So the web build emits the maps as one file beside the recordings, fetched on that first
      // ask, and a seed with no recordings index carries them (data.knowledgeGraph). The
      // snapshots are built once, at the first ask, with the same clock as every other seeded time.
      // An empty install has no projects to draw, so its frame keeps the mock's empty answers.
      var knowledgeGraphSeeded = null;
      function seededKnowledgeGraph() {
        if (!knowledgeGraphSeeded) {
          var graphs;
          if (data.knowledgeGraph) {
            graphs = Promise.resolve(data.knowledgeGraph);
          } else if (recordings && recordings.knowledgeGraph) {
            graphs = fetch(recordings.knowledgeGraph).then(function (response) {
              if (!response.ok) throw new Error('[demo] the Knowledge Graph returned ' + response.status);
              return response.json();
            });
          } else {
            graphs = Promise.reject(new Error('[demo] the seed carries no Knowledge Graph and the recordings index names no file for it'));
          }
          // A failed read or build is not kept, so the next open asks again.
          knowledgeGraphSeeded = graphs.then(knowledgeGraphSeed).catch(function (error) {
            knowledgeGraphSeeded = null;
            throw error;
          });
        }
        return knowledgeGraphSeeded;
      }
      if (!emptyInstall) {
        var originalGraphSnapshot = window.electronAPI.knowledgeGraph.graphSnapshot;
        window.electronAPI.knowledgeGraph.graphSnapshot = function (projectId) {
          if (!projectId || !projectsById[projectId]) return originalGraphSnapshot.apply(this, arguments);
          var self = this;
          var callArguments = arguments;
          return seededKnowledgeGraph().then(function (seeded) {
            var snapshot = seeded.snapshots[projectId];
            // A copy per call, as the mock answers, so a reader that edits it edits nothing here.
            return snapshot ? JSON.parse(JSON.stringify(snapshot)) : originalGraphSnapshot.apply(self, callArguments);
          });
        };
        window.electronAPI.knowledgeGraph.graphProjects = function () {
          return seededKnowledgeGraph().then(function (seeded) { return JSON.parse(JSON.stringify(seeded.projects)); });
        };
      }

      // ---- what a drag or a click starts -----------------------------------------------
      // The transition engine lives in the main process; here the same outcome is produced
      // from the recordings: a card dragged into an auto-spawn column gets its agent started
      // in the lane's permission mode (the boot recorded for that task and mode), a paused
      // session resumes on its own transcript, and a new Command Terminal boots the project's
      // default agent. Each is announced through the same pushes main sends (session status,
      // activity, first output, usage, the Monitor snapshot), so the renderer treats it as it
      // would the real thing.
      function isoNow() { return new Date().toISOString(); }
      function laneById(laneId) {
        return mockState.swimlanes.find(function (lane) { return lane.id === laneId; }) || null;
      }
      function sessionById(sessionId) {
        return mockState.sessions.find(function (session) { return session.id === sessionId; }) || null;
      }
      // The model a session the visitor starts runs on: the one its boot recording ran on, which
      // for an agent on a host is the host's (DEMO_HOST_AGENT_MODELS), not the sample install's.
      function startModelOf(projectId, agent) {
        var project = projectsById[projectId];
        var onHost = project && project.remote ? data.hostAgentModels[agent] : null;
        if (onHost) return onHost;
        var model = data.modelByAgent[agent] || null;
        return { model: model, contextWindowSize: model && model.id.indexOf('opus') !== -1 ? 1000000 : 200000 };
      }
      function seedUsage(sessionId, agent, projectId) {
        var started = startModelOf(projectId, agent);
        var model = started.model;
        var contextWindowSize = started.contextWindowSize;
        usageBySession[sessionId] = {
          model: model,
          contextWindow: { usedPercentage: 1, usedTokens: Math.round(contextWindowSize / 100), cacheTokens: 0, totalInputTokens: Math.round(contextWindowSize / 140), totalOutputTokens: Math.round(contextWindowSize / 350), contextWindowSize: contextWindowSize },
          cost: { totalCostUsd: 0, totalDurationMs: 0 },
        };
      }
      // The renderer keeps a "Starting agent" veil over a new session's terminal until main
      // reports the PTY's first output, then mounts the terminal (which is what fetches the
      // recording). Main fires that when the first bytes arrive; here it fires when the
      // recording's first window would, or after a beat for a resumed transcript.
      var firstOutputFired = {};
      // Main's cache holds every session whose agent is already on screen, which is every
      // running session the sample install starts with, except one a scene marks as resuming:
      // that one boots when the frame reveals (below). The overlay lifts on this alone, never
      // on usage, so a running session missing here would sit behind it for good.
      data.sessions.forEach(function (session) {
        if (session.status === 'running' && !session.resuming) firstOutputFired[session.id] = true;
      });
      var originalGetFirstOutput = window.electronAPI.sessions.getFirstOutput;
      window.electronAPI.sessions.getFirstOutput = function () {
        return originalGetFirstOutput.apply(this, arguments).then(function (map) { return Object.assign({}, map, firstOutputFired); });
      };
      // The context bar's pills (model, context window, cost) replace its "Starting agent"
      // spinner once main pushes the session's first usage snapshot, which the CLI's status
      // line delivers a beat after it starts painting. Same order here, from the seeded usage.
      var USAGE_AFTER_FIRST_OUTPUT_MS = 1200;
      function patchMonitorRow(sessionId, fields) {
        var rows = (window.__mockMonitorRows || []).map(function (monitorRow) {
          return monitorRow.sessionId === sessionId ? Object.assign({}, monitorRow, fields) : monitorRow;
        });
        window.__mockMonitorRows = rows;
        if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(rows);
      }
      function fireFirstOutput(sessionId) {
        firstOutputFired[sessionId] = true;
        if (window.__mockFireFirstOutput) window.__mockFireFirstOutput(sessionId);
        // A resumed session keeps its resuming flag, as it does in main (consumeFirstOutput in
        // session-manager.ts): the card reads "Resuming agent..." until the usage below lands.
        var row = sessionById(sessionId);
        var held = heldUsageBySession[sessionId];
        var usage = usageBySession[sessionId] || held;
        if (!usage) return;
        var projectId = row ? row.projectId : (replays[sessionId] ? replays[sessionId].projectId : undefined);
        setTimeout(function () {
          if (held) {
            usageBySession[sessionId] = held;
            delete heldUsageBySession[sessionId];
            patchMonitorRow(sessionId, {
              modelDisplayName: held.model ? held.model.displayName : null,
              modelReported: Boolean(held.model && held.model.displayName),
              contextPercent: held.contextWindow ? held.contextWindow.usedPercentage : null,
            });
          }
          if (window.__mockFireUsage) window.__mockFireUsage(sessionId, usage, projectId);
        }, USAGE_AFTER_FIRST_OUTPUT_MS);
      }
      // A resumed agent reprints a transcript it already has rather than booting from a prompt,
      // and there is no recording of that, so its first output lands after this beat.
      var RESUMED_FIRST_OUTPUT_MS = 300;
      function scheduleFirstOutput(sessionId) {
        var entry = replays[sessionId];
        // A resumed session's entry is frozen on the paused frame: it has no boot to time.
        if (live && entry && entry.frozenElapsedMs === undefined) {
          fetchRecording(entry.file).then(function (recording) {
            var first = recording.stream[0];
            setTimeout(function () { fireFirstOutput(sessionId); }, Math.max(0, entry.startedAt + (first ? first.t : 0) - Date.now()));
          }).catch(function () { fireFirstOutput(sessionId); });
        } else {
          setTimeout(function () { fireFirstOutput(sessionId); }, RESUMED_FIRST_OUTPUT_MS);
        }
      }
      // The moment a visitor first sees the board: the frame stamps data-demo-ready on <html> when
      // it reveals (demo/boot.js, markReady). A seed with no boot script (the captures) never
      // gets here, since it is never live.
      function whenFrameRevealed(callback) {
        var root = document.documentElement;
        if (root.getAttribute('data-demo-ready') === '1') { callback(); return; }
        var observer = new MutationObserver(function () {
          if (root.getAttribute('data-demo-ready') !== '1') return;
          observer.disconnect();
          callback();
        });
        observer.observe(root, { attributes: true, attributeFilter: ['data-demo-ready'] });
      }
      // A session a scene marks as resuming is the board just after a relaunch. On the desktop
      // the window is up before auto-resume respawns its agents, so the resume starts when the
      // frame reveals, not at page open: started at page open, it resolved before the stage had
      // revealed the board, and a live visitor never saw "Resuming agent...". It then comes back
      // the way a visitor's Resume does: where its resume was recorded, its terminal plays that
      // boot and first output lands at the boot's first byte; otherwise first output lands a
      // beat later. Usage follows a beat after that, when the card trades "Resuming agent..."
      // for its model. A still arms no timer and holds the moment, and this has to check
      // \`live\` itself: a still stubs setInterval, not setTimeout.
      if (live) {
        data.sessions.forEach(function (session) {
          if (!session.resuming) return;
          whenFrameRevealed(function () {
            var resumeBoot = recordings.resumes ? recordings.resumes[session.id] : null;
            var seededEntry = replays[session.id];
            if (resumeBoot && seededEntry && pausedAtRecordingEnd(seededEntry, session.id)) {
              replays[session.id] = resumeBootEntry(resumeBoot, session.projectId);
              scheduleFirstOutput(session.id);
            } else {
              setTimeout(function () { fireFirstOutput(session.id); }, RESUMED_FIRST_OUTPUT_MS);
            }
          });
        });
      }
      function announceSession(row, activity) {
        mockState.activityCache[row.id] = activity;
        mockState.eventCache[row.id] = [];
        if (window.__mockFireStatus) window.__mockFireStatus(row.id, row, row.projectId);
        if (window.__mockFireActivity) window.__mockFireActivity(row.id, activity, null, row.projectId, row.taskId);
        scheduleFirstOutput(row.id);
      }
      function announceMonitorRow(row, mockTask, agent, permissionMode) {
        var project = projectsById[row.projectId];
        var lane = mockTask ? laneById(mockTask.swimlane_id) : null;
        var model = startModelOf(row.projectId, agent).model;
        var rows = (window.__mockMonitorRows || []).concat([{
          sessionId: row.id, projectId: row.projectId, projectName: project.name,
          taskId: mockTask ? mockTask.id : row.id, taskTitle: mockTask ? mockTask.title : 'Command Terminal',
          description: mockTask && mockTask.description ? mockTask.description : null,
          outputPeek: [], displayId: mockTask ? mockTask.display_id : null, columnName: lane ? lane.name : '',
          commandTerminalBranch: row.branch || null,
          priority: mockTask ? mockTask.priority || 0 : 0,
          labels: mockTask ? mockTask.labels : [], prUrl: mockTask ? mockTask.pr_url : null, prNumber: mockTask ? mockTask.pr_number : null,
          prState: mockTask ? mockTask.pr_state : null, prMergeReadiness: mockTask ? mockTask.pr_merge_readiness : null,
          agentName: agent, modelDisplayName: model ? model.displayName : null, effort: null, permissionMode: permissionMode,
          startedAt: row.startedAt, exitedAt: null, status: 'running', activity: mockState.activityCache[row.id], activityReason: null,
          lastEvent: null, contextPercent: 1, isolated: false, isCommandTerminal: !!row.transient,
          automationsDisabled: !!(mockTask && mockTask.automations_disabled), workflow: null,
          track: mockTask ? data.monitorTracksByLane[mockTask.swimlane_id] || null : null,
          modelReported: !!model, browserRunning: false,
        }]);
        window.__mockMonitorRows = rows;
        if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(rows);
      }
      function startTaskSession(mockTask, permissionMode) {
        var project = projectsById[mockTask.projectId];
        var targetLane = laneById(mockTask.swimlane_id);
        var agent = mockTask.agent || (targetLane && targetLane.agent_override) || project.default_agent;
        var id = 'sess-' + mockTask.id.replace(/^task-/, '') + '-' + Date.now().toString(36);
        var row = {
          id: id, taskId: mockTask.id, projectId: mockTask.projectId, pid: 30000 + mockState.sessions.length,
          status: 'running', shell: 'bash', cwd: sessionCwdOf(project, mockTask.worktree_path || project.path), startedAt: isoNow(), exitCode: null,
          resuming: false, transient: false, branch: null, isolatedSwimlaneId: null, agentSessionId: null,
        };
        mockState.sessions.push(row);
        mockTask.session_id = id;
        mockTask.updated_at = isoNow();
        seedUsage(id, agent, mockTask.projectId);
        // The boot recorded for this task in this mode. A task the visitor created has none and
        // gets the project's Command Terminal boot: the agent starting with nothing to do yet.
        var indexed = recordings ? (recordings.spawns[mockTask.id + ':' + permissionMode] || recordings.terminals[mockTask.projectId] || null) : null;
        if (indexed) replays[id] = { file: indexed.file, grid: gridOf(indexed), startedAt: Date.now(), tail: 0, projectId: mockTask.projectId };
        announceSession(row, 'thinking');
        announceMonitorRow(row, mockTask, agent, permissionMode);
        return row;
      }
      // Main clears task.session_id when it pauses a session and finds the paused record again
      // on Resume (SESSION_RESUME, then resumeSuspendedSession on the task's latest record), so
      // the task's pointer is not how a paused session is found. Reading only the pointer is
      // what made a Pause then Resume here start a fresh agent from its recorded boot.
      function suspendedSessionFor(mockTask) {
        var latest = null;
        mockState.sessions.forEach(function (session) {
          if (session.taskId !== mockTask.id || session.status !== 'suspended') return;
          if (!latest || (session.startedAt || '') > (latest.startedAt || '')) latest = session;
        });
        return latest;
      }
      // A paused agent stops: its replay clock stops with it, so the card's trail, the Monitor's
      // peek, and the finish all hold where they were, and the moment it stopped is kept, since
      // that is the view a resume brings back.
      var originalSuspend = window.electronAPI.sessions.suspend;
      window.electronAPI.sessions.suspend = function (taskId) {
        var mockTask = mockState ? mockState.tasks.find(function (task) { return task.id === taskId; }) : null;
        var row = mockTask && mockTask.session_id ? sessionById(mockTask.session_id) : null;
        var pausedAt = Date.now();
        return originalSuspend.apply(this, arguments).then(function (result) {
          if (row) {
            clearReplayTimers(row.id);
            if (replays[row.id]) replays[row.id].pausedAt = pausedAt;
            patchMonitorRow(row.id, { status: 'suspended' });
          }
          return result;
        });
      };
      // The frame a paused terminal was showing, which a resumed one opens on and keeps: a
      // resumed agent reprints its conversation and waits for the user, so nothing plays on.
      // Paused mid-recording, that is the recording's stream up to the pause, played through the
      // page's emulator with the rows above its screen, as frameScrollback paints it; paused at
      // or past its end, the final frame.
      function frozenFrame(entry, grid) {
        return fetchRecording(entry.file).then(function (recording) {
          var target = grid || { cols: recording.cols, rows: recording.rows };
          if (entry.frozenElapsedMs >= recordingEndMs(recording)) return fitFrameToGrid(recording.serialized, target, recording);
          return loadEmulatorModule().then(function (module) {
            var emulator = module.createReplayEmulator(recording.cols, recording.rows);
            var head = '';
            recording.stream.forEach(function (chunk) { if (chunk.t <= entry.frozenElapsedMs) head += chunk.data; });
            return emulator.write(head).then(function () {
              var snapshot = emulator.frame(Math.max(0, target.rows - recording.rows, FULL_PAINT_ROWS_ABOVE));
              emulator.dispose();
              return fitFrameToGrid(snapshot.frame, target, recording);
            });
          }, function (error) {
            console.error('[demo] the replay emulator did not load, so a resumed session shows its recorded frame', error);
            return fitFrameToGrid(recording.serialized, target, recording);
          });
        });
      }
      // A resumed session's id maps back to the dataset session it continues, which is what a
      // resume boot is recorded against (resume-<sessionId>.json).
      var recordedIdBySession = {};
      // How far into its recording a paused session had played. A session never mounted and never
      // clocked sits at its recording's end already.
      function elapsedAtPause(entry) {
        return entry.startedAt === null ? Infinity : (entry.pausedAt || Date.now()) - entry.startedAt;
      }
      // Had the paused session played its whole recording? Only then does a real resume's
      // reprint of the full recorded conversation match what the frame showed.
      function pausedAtRecordingEnd(entry, recordedId) {
        if (entry.frozenElapsedMs !== undefined) return entry.frozenElapsedMs === Infinity;
        var end = entry.endMs !== undefined ? entry.endMs : (data.ends[recordedId] ? data.ends[recordedId].durationMs : Infinity);
        return elapsedAtPause(entry) >= end;
      }
      // A resume boot replayed from its first byte. It is short and ends waiting for the user, so
      // it counts as at its end the moment it starts: pausing and resuming again replays it again.
      function resumeBootEntry(resumeBoot, projectId) {
        return { file: resumeBoot.file, grid: gridOf(resumeBoot), startedAt: Date.now(), tail: 0, projectId: projectId, endMs: 0 };
      }
      function resumeTaskSession(mockTask, suspended) {
        var project = projectsById[mockTask.projectId];
        var agent = mockTask.agent || project.default_agent;
        var id = 'sess-' + mockTask.id.replace(/^task-/, '') + '-resumed-' + Date.now().toString(36);
        var row = {
          id: id, taskId: mockTask.id, projectId: mockTask.projectId, pid: 30000 + mockState.sessions.length,
          status: 'running', shell: 'bash', cwd: sessionCwdOf(project, mockTask.worktree_path || project.path), startedAt: isoNow(), exitCode: null,
          resuming: true, transient: false, branch: null, isolatedSwimlaneId: null, agentSessionId: null,
        };
        // Main's respawn drops the task's old rows from its registry (session-spawn-flow.ts), so
        // the resumed session is the task's only one. Main sends no removal push for them: the
        // renderer drops its copy when the new row's status push lands (withSessionUpserted keeps
        // one row per task). The removal push below is the mock's own, not main's.
        var pausedIndex = mockState.sessions.indexOf(suspended);
        if (pausedIndex !== -1) mockState.sessions.splice(pausedIndex, 1);
        if (window.__mockFireRemoved) window.__mockFireRemoved(suspended.id, Object.assign({}, suspended), suspended.projectId);
        mockState.sessions.push(row);
        mockTask.session_id = id;
        mockTask.updated_at = isoNow();
        // Which recorded session this continues, through any number of pause and resume cycles:
        // the resume boot is recorded against the dataset's session.
        var recordedId = recordedIdBySession[suspended.id] || suspended.id;
        recordedIdBySession[id] = recordedId;
        var pausedEntry = replays[suspended.id];
        var resumeBoot = recordings && recordings.resumes ? recordings.resumes[recordedId] : null;
        if (pausedEntry && resumeBoot && pausedAtRecordingEnd(pausedEntry, recordedId)) {
          // The session had played its whole recording, so the conversation the real resume
          // reprints is exactly the one the frame showed: the terminal plays that recorded boot,
          // its first output lands when the recording's first byte did, and it ends waiting for
          // the user. A still paints the boot's last frame (fetched, as a visitor's spawn is).
          replays[id] = resumeBootEntry(resumeBoot, pausedEntry.projectId);
        } else if (pausedEntry) {
          // Paused mid-recording: a real resume would reprint the WHOLE recorded conversation,
          // including what this frame had not reached yet. The new terminal carries the paused
          // one's scroll history instead, as main carries the old scrollback over on a respawn:
          // the paused session's recording and grid, frozen at the moment of the pause, so it is
          // held at the grid it had and nothing streams on. A still paints that same frame.
          scrollback[id] = scrollback[suspended.id] || '';
          // A session already frozen by an earlier resume stays on its frame: its startedAt is the
          // original session's, so re-deriving from the new pause would jump the view ahead.
          var frozenElapsedMs = pausedEntry.frozenElapsedMs !== undefined ? pausedEntry.frozenElapsedMs : elapsedAtPause(pausedEntry);
          replays[id] = {
            file: pausedEntry.file, grid: pausedEntry.grid, startedAt: pausedEntry.startedAt, tail: 0,
            projectId: pausedEntry.projectId, layouts: pausedEntry.layouts,
            frozenElapsedMs: frozenElapsedMs,
          };
        } else {
          scrollback[id] = scrollback[suspended.id] || '';
        }
        // Main has no usage for the new PTY until its status line paints, so the paused
        // session's usage is held back until the resumed agent's first output.
        var previousUsage = usageBySession[suspended.id] || heldUsageBySession[suspended.id];
        if (!previousUsage) {
          seedUsage(id, agent, mockTask.projectId);
          previousUsage = usageBySession[id];
          delete usageBySession[id];
        }
        heldUsageBySession[id] = previousUsage;
        var previousMonitorRow = (window.__mockMonitorRows || []).filter(function (monitorRow) { return monitorRow.sessionId === suspended.id; })[0] || null;
        window.__mockMonitorRows = (window.__mockMonitorRows || []).filter(function (monitorRow) { return monitorRow.sessionId !== suspended.id; });
        announceSession(row, 'idle');
        // The card shows what the previous run said at once: main's trail tracker reads the
        // transcript's tail on the new session's first read (message-trail-tracker.ts), and a
        // resume continues the paused session's transcript. Without this the card fell back to
        // the task description until the agent spoke again.
        var previousTrail = mockState.messageTrailCache[suspended.id];
        if (previousTrail && previousTrail.length > 0) {
          mockState.messageTrailCache[id] = previousTrail.slice();
          if (window.__mockFireMessageTrail) window.__mockFireMessageTrail(id, previousTrail.slice(), row.projectId);
        }
        announceMonitorRow(row, mockTask, agent, previousMonitorRow ? previousMonitorRow.permissionMode : 'acceptEdits');
        patchMonitorRow(id, {
          outputPeek: previousMonitorRow ? previousMonitorRow.outputPeek : [],
          effort: previousMonitorRow ? previousMonitorRow.effort : null,
          modelDisplayName: null, modelReported: false, contextPercent: null,
        });
        return row;
      }
      var originalMove = window.electronAPI.tasks.move;
      window.electronAPI.tasks.move = function (input) {
        var moveArguments = arguments;
        return originalMove.apply(this, moveArguments).then(function (result) {
          var lane = laneById(input.targetSwimlaneId);
          var mockTask = mockState.tasks.find(function (task) { return task.id === input.taskId; });
          if (lane && lane.auto_spawn && mockTask) {
            // The engine's create_or_resume: a live session follows the card, a paused one
            // resumes, a card with none gets its agent started in the lane's permission mode.
            var current = mockTask.session_id ? sessionById(mockTask.session_id) : null;
            if (!current || current.status !== 'running') {
              var paused = suspendedSessionFor(mockTask);
              if (paused) resumeTaskSession(mockTask, paused);
              else startTaskSession(mockTask, lane.permission_mode || data.defaultPermissionMode);
            }
          }
          return result;
        });
      };

      // Main takes the activity snapshot when it is asked, so the time since a session's last signal
      // is measured then and counts up between the debug overlay's polls. A still keeps the
      // snapshot the seed built, which is what makes it the same frame every time.
      var originalGetActivityStats = window.electronAPI.sessions.getActivityStats;
      window.electronAPI.sessions.getActivityStats = function () {
        return originalGetActivityStats.apply(this, arguments).then(function (stats) {
          if (!live || !stats || stats.lastSignalAt === null || stats.lastSignalAt === undefined) return stats;
          var askedAt = Date.now();
          return Object.assign({}, stats, {
            msSinceLastSignal: askedAt - stats.lastSignalAt,
            msSincePtyOutput: stats.lastPtyOutputAt === null || stats.lastPtyOutputAt === undefined ? null : askedAt - stats.lastPtyOutputAt,
          });
        });
      };

      // ---- a scene's timeline ----------------------------------------------------------
      // What main does at a moment on a session's replay clock (a scene's \`timeline\`, which
      // demo/boot.js publishes before this runs): a recorded kangentic_move_task result landing
      // moves the card. Each action changes the mock's state the way main's handler would and
      // sends the push main sends for it, so the board, the window and the Monitor follow as they
      // do on the desktop. Live frames only: the clock that fires it never runs in a still. Under
      // loop=1 the session starts its stretch over, and each action is undone first, quietly, the
      // way the terminal repaints from its opening frame.
      var sceneTimeline = window.__demoSceneTimeline || [];
      var timelineUndos = {};
      function laneNameOf(laneId) {
        var lane = laneById(laneId);
        return lane ? lane.name : '';
      }
      // The push main sends for a move, by its origin (MOVE_PUSH_BY_ORIGIN in task-move.ts): an
      // agent's own move (kangentic_move_task) as TASK_UPDATED_BY_AGENT; a workflow's (a step the
      // Automation agent judged done, workflow-step.ts, or the engine's start of a task whose
      // blockers are done, workflow-engine-host.ts) as the quiet TASK_MOVED_BY_AUTOMATION, with the
      // workflow's own change for the view.
      function announceTimelineMove(origin, task, title, projectId) {
        if (origin === 'agent') {
          if (window.__mockFireTaskUpdatedByAgent) window.__mockFireTaskUpdatedByAgent(task.id, title, projectId);
          return;
        }
        if (window.__mockFireTaskMovedByAutomation) window.__mockFireTaskMovedByAutomation(projectId);
        if (window.__mockFireWorkflowChanged && task.workflow_id) window.__mockFireWorkflowChanged({ projectId: projectId, workflowId: task.workflow_id });
      }
      function setSessionStatus(sessionId, status) {
        var row = sessionById(sessionId);
        if (!row) return;
        row.status = status;
        if (window.__mockFireStatus) window.__mockFireStatus(row.id, Object.assign({}, row), row.projectId);
        patchMonitorRow(sessionId, { status: status });
      }
      // The move goes through the same tasks.move a visitor's drag does, so a live session follows
      // its card and a card started into a spawn column plays its recorded boot, as the engine's
      // create_or_resume has it. A move into Done archives the card, as main's does.
      function moveTaskOnTimeline(move) {
        var task = mockState ? mockState.tasks.find(function (candidate) { return candidate.id === move.task; }) : null;
        if (!task || !laneById(move.to)) {
          console.error('[demo] the timeline moves "' + move.task + '" to "' + move.to + '", which this install does not hold');
          return null;
        }
        var from = { laneId: task.swimlane_id, position: task.position };
        var title = task.title;
        var projectId = task.projectId;
        var sessionId = task.session_id;
        var toDone = (laneById(move.to) || {}).role === 'done';
        var targetPosition = mockState.tasks.filter(function (candidate) { return candidate.swimlane_id === move.to; }).length;
        window.electronAPI.tasks.move({ taskId: move.task, targetSwimlaneId: move.to, targetPosition: targetPosition }, projectId).then(function () {
          if (sessionId) patchMonitorRow(sessionId, { columnName: laneNameOf(move.to), track: data.monitorTracksByLane[move.to] || null });
          // Main suspends a task's session as it moves the task to Done, resumable on unarchive.
          // Only the row's status: the clock's own timers (the loop's restart) are left running.
          if (toDone && sessionId) setSessionStatus(sessionId, 'suspended');
          announceTimelineMove(move.origin, task, title, projectId);
        });
        // Undone quietly, the way the terminal repaints from its opening frame: a card main archived
        // into Done comes back where it was, and one moved between columns moves back.
        return function () {
          if (toDone && sessionId) setSessionStatus(sessionId, 'running');
          var moveBack = function () {
            return window.electronAPI.tasks.move({ taskId: move.task, targetSwimlaneId: from.laneId, targetPosition: from.position }, projectId);
          };
          var restore = toDone
            ? window.electronAPI.tasks.unarchive({ id: move.task, targetSwimlaneId: from.laneId }, projectId).then(moveBack)
            : moveBack();
          restore.then(function () {
            if (sessionId) patchMonitorRow(sessionId, { columnName: laneNameOf(from.laneId), track: data.monitorTracksByLane[from.laneId] || null });
            if (window.__mockFireTaskChangedInOtherWindow) window.__mockFireTaskChangedInOtherWindow(projectId);
            if (window.__mockFireWorkflowChanged && task.workflow_id) window.__mockFireWorkflowChanged({ projectId: projectId, workflowId: task.workflow_id });
          });
        };
      }
      // A workflow agent's recorded kangentic_save_workflow landing: main's savePlan replaces the
      // draft and title, moves the revision on and pushes the change, which the mock's own save
      // does. Nothing undoes it: the scene's cut deletes the whole workflow, as the visitor would.
      function savePlanOnTimeline(plan) {
        try {
          window.__mockSaveWorkflowPlan(plan.workflow, { title: plan.title, draft: plan.draft });
        } catch (error) {
          console.error('[demo] the timeline saves a plan to "' + plan.workflow + '", which this install does not hold', error);
        }
        return null;
      }
      function runTimelineAction(action) {
        if (action.move && (action.move.origin === 'agent' || action.move.origin === 'workflow')) return moveTaskOnTimeline(action.move);
        if (action.plan) return savePlanOnTimeline(action.plan);
        console.error('[demo] the timeline names an action this seed does not run', action);
        return null;
      }
      // A workflow agent's moments, keyed by its workflow, since its session id is new on every
      // start. Each runs once a cycle; the cut's reset opens the next.
      var workflowAgentMomentsRun = {};
      function runWorkflowAgentTimeline(workflowId, moment) {
        var run = workflowAgentMomentsRun[workflowId] = workflowAgentMomentsRun[workflowId] || {};
        if (run[moment]) return;
        run[moment] = true;
        sceneTimeline.forEach(function (event) {
          if (event.workflowAgent === workflowId && event.at === moment) runTimelineAction(event.do);
        });
      }
      // Each session's moments that have run this cycle. A terminal mounted after the session's end
      // schedules its clock again, and the end lands at once; main moved the card once, so the
      // moment runs once a cycle, and the loop's revert opens the next.
      var timelineMomentsRun = {};
      function runSessionTimeline(sessionId, moment) {
        var run = timelineMomentsRun[sessionId] = timelineMomentsRun[sessionId] || {};
        if (run[moment]) return;
        run[moment] = true;
        sceneTimeline.forEach(function (event) {
          if (event.session !== sessionId || event.at !== moment) return;
          var undo = runTimelineAction(event.do);
          if (undo) (timelineUndos[sessionId] = timelineUndos[sessionId] || []).push(undo);
        });
      }
      function revertSessionTimeline(sessionId) {
        var undos = timelineUndos[sessionId] || [];
        timelineUndos[sessionId] = [];
        timelineMomentsRun[sessionId] = {};
        undos.reverse().forEach(function (undo) { undo(); });
      }

      window.electronAPI.sessions.resume = function (taskId) {
        var mockTask = mockState.tasks.find(function (task) { return task.id === taskId; });
        if (!mockTask) return Promise.reject(new Error('Task not found: ' + taskId));
        // A task whose agent is still live gets that session back, as main's self-heal does.
        var current = mockTask.session_id ? sessionById(mockTask.session_id) : null;
        if (current && current.status === 'running') return Promise.resolve(current);
        var paused = suspendedSessionFor(mockTask);
        var lane = laneById(mockTask.swimlane_id);
        var row = paused
          ? resumeTaskSession(mockTask, paused)
          : startTaskSession(mockTask, (lane && lane.permission_mode) || data.defaultPermissionMode);
        return Promise.resolve(row);
      };
      var originalSpawnTransient = window.electronAPI.sessions.spawnTransient;
      window.electronAPI.sessions.spawnTransient = function (input) {
        return originalSpawnTransient.apply(this, arguments).then(function (result) {
          var project = projectsById[input.projectId];
          var agent = project ? project.default_agent : 'claude';
          // The new window opens alone or tiled beside the project's running terminal, and the
          // boot was recorded at both sizes; pick the one for the layout this spawn lands in.
          var tiled = mockState.sessions.some(function (session) {
            return session.transient && session.projectId === input.projectId && session.status === 'running' && session.id !== result.session.id;
          });
          var single = recordings ? recordings.terminals[input.projectId] || null : null;
          var tiledIndexed = recordings ? recordings.terminals[input.projectId + '-tiled'] || null : null;
          var indexed = (tiled && tiledIndexed) || single;
          if (indexed) replays[result.session.id] = { file: indexed.file, grid: gridOf(indexed), startedAt: Date.now(), tail: 0, projectId: input.projectId, layouts: single && tiledIndexed ? { single: single, tiled: tiledIndexed } : null };
          seedUsage(result.session.id, agent, input.projectId);
          announceSession(result.session, 'idle');
          announceMonitorRow(result.session, null, agent, data.defaultPermissionMode);
          return result;
        });
      };
      // Stop ends a Command Terminal for good (main's endCommandTerminal): its row goes, and with
      // it the Monitor's row, since main's snapshot reads the live sessions. Its replay ends too,
      // or a stopped terminal's clock would go on emitting into nothing, one more each time a
      // visitor (or the tiled scene's loop) starts and stops one.
      var originalKillTransient = window.electronAPI.sessions.killTransient;
      window.electronAPI.sessions.killTransient = function (sessionId) {
        return originalKillTransient.apply(this, arguments).then(function (result) {
          clearReplayTimers(sessionId);
          stopEmulator(sessionId);
          delete replays[sessionId];
          var rows = window.__mockMonitorRows || [];
          if (rows.some(function (monitorRow) { return monitorRow.sessionId === sessionId; })) {
            window.__mockMonitorRows = rows.filter(function (monitorRow) { return monitorRow.sessionId !== sessionId; });
            if (window.__mockFireMonitorChanged) window.__mockFireMonitorChanged(window.__mockMonitorRows);
          }
          return result;
        });
      };

      // ---- dictation -------------------------------------------------------------------
      // The silent microphone hears one recorded utterance (DEMO_DICTATION_RECORDING): the
      // desktop's own engine over a clip of someone saying a Dictation tab row's name. A press
      // replays it on its own clock, from the press. Each live partial goes out the way main
      // forwards one, and the renderer types it into the focused field. On release, stop sends
      // main's final push and answers the refined text after the decode time the recording
      // measured, as TranscriptionService.finalize does. A visitor who lets go before the last
      // partial gets what the live model had heard by then, which is what the desktop commits when
      // no refinement runs. The clock starts once the frame is revealed, so a key held in the
      // boot's pose does not spend the utterance behind the veil, and a still plays none of it.
      // The choreography's pacing divisor (a test's __demoChoreographyRate) divides this clock
      // too, so a divided cycle still lets go after the last word.
      var dictationRecording = data.dictationRecording;
      var dictationPlayback = null;
      function dictationRate() {
        var configured = Number(window.__demoChoreographyRate);
        return configured > 0 ? configured : 1;
      }
      function endDictationPlayback() {
        var playback = dictationPlayback;
        if (playback) playback.timers.forEach(function (timer) { clearTimeout(timer); });
        dictationPlayback = null;
        return playback;
      }
      var originalDictationStart = window.electronAPI.dictation.start;
      window.electronAPI.dictation.start = function () {
        return originalDictationStart.apply(this, arguments).then(function (result) {
          // Refused while another window dictates: no session, so nothing to play.
          if (result && result.refused) return result;
          endDictationPlayback();
          var playback = { dictationSessionId: result.dictationSessionId, timers: [], heard: -1 };
          dictationPlayback = playback;
          if (!live || !dictationRecording) return result;
          whenFrameRevealed(function () {
            if (dictationPlayback !== playback) return;
            dictationRecording.partials.forEach(function (partial, index) {
              playback.timers.push(setTimeout(function () {
                playback.heard = index;
                if (window.__emitDictationPartial) window.__emitDictationPartial(playback.dictationSessionId, partial.text);
              }, partial.t / dictationRate()));
            });
          });
          return result;
        });
      };
      window.electronAPI.dictation.stop = function (dictationSessionId) {
        var playback = endDictationPlayback();
        var heard = playback ? playback.heard : -1;
        // A release after the last partial commits the refinement, once its decode time has passed.
        // An earlier one commits what the live model had heard, at once. One before the first
        // partial commits nothing, and so does every release with no recording, which hears none.
        var heardAll = heard >= 0 && heard === dictationRecording.partials.length - 1;
        var text = '';
        var decodeMs = 0;
        if (heardAll) {
          text = dictationRecording.final.text;
          decodeMs = dictationRecording.final.decodeMs / dictationRate();
        } else if (heard >= 0) {
          text = dictationRecording.partials[heard].text;
        }
        return new Promise(function (resolve) {
          setTimeout(function () {
            if (window.__emitDictationFinal) window.__emitDictationFinal(dictationSessionId, text);
            resolve(text);
          }, decodeMs);
        });
      };
      var originalDictationCancel = window.electronAPI.dictation.cancel;
      window.electronAPI.dictation.cancel = function () {
        endDictationPlayback();
        return originalDictationCancel.apply(this, arguments);
      };

      // A workflow's own agent, which the Workflows view's pane opens (workflows.agentOpen). Where
      // the capture matrix recorded that workflow's agent planning it (workflow-<id>.json), the
      // agent read the board and the code, saved the plan, and ended its turn, so the pane opens
      // on that end: idle, its first output long past, its terminal the recording's final frame.
      // A workflow with no recording keeps the mock's empty session.
      var originalAgentOpen = window.electronAPI.workflows.agentOpen;
      window.electronAPI.workflows.agentOpen = function (projectId, workflowId) {
        return originalAgentOpen.apply(this, arguments).then(function (status) {
          var indexed = recordings && recordings.workflowAgents ? recordings.workflowAgents[workflowId] || null : null;
          var session = status ? status.session : null;
          if (!indexed || !session || replays[session.id]) return status;
          // Only the workflow the scene makes opens on its agent's question. A recorded second turn
          // on a plan the scene shows already saved is behind it, so that pane opens on the end.
          if (live && indexed.followUp && window.__mockNewWorkflowId === workflowId) {
            bootWorkflowRequest(session.id, indexed, projectId, workflowId);
            return status;
          }
          replays[session.id] = { file: indexed.file, grid: gridOf(indexed), startedAt: null, tail: 0, projectId: projectId };
          mockState.activityCache[session.id] = 'idle';
          if (window.__mockFireActivity) window.__mockFireActivity(session.id, 'idle', null, projectId, workflowId);
          fireFirstOutput(session.id);
          return status;
        });
      };

      // ---- a request typed to a workflow agent -----------------------------------------------
      // A workflow made with New workflow has no brief, so its agent's first turn asks what to
      // build, and the user's answer is the brief (workflow-agent-prompt.ts). The matrix records
      // exactly that: the question, the request typed at a fixed key gap, and the planning turn
      // (the recording's followUp). Here the agent starts from its first byte, as main's start
      // does, and rests once its question is out. Each key the scene types that matches the
      // recorded request plays the recording's echo up to that key, the Enter plays the rest on
      // the recording's own clock, and the plan it saved lands at its end (the scene's timeline).
      // Anything else typed goes to the mock alone: what the agent would answer it was never
      // recorded. The cut's reset forgets the replay, and the cut deletes the workflow, which
      // ends its agent.
      function setWorkflowAgentActivity(sessionId, entry, activity) {
        mockState.activityCache[sessionId] = activity;
        if (window.__mockFireActivity) window.__mockFireActivity(sessionId, activity, null, entry.projectId, entry.request.workflowId);
      }
      function bootWorkflowRequest(sessionId, indexed, projectId, workflowId) {
        var followUp = indexed.followUp;
        var entry = {
          file: indexed.file, grid: gridOf(indexed), startedAt: Date.now(), tail: 0, projectId: projectId,
          capMs: followUp.atMs,
          request: { workflowId: workflowId, followUp: followUp, typed: 0, sent: false, timers: [] },
        };
        replays[sessionId] = entry;
        setWorkflowAgentActivity(sessionId, entry, 'thinking');
        scheduleFirstOutput(sessionId);
        // The question ends the agent's first turn: it waits for the user from its last byte.
        fetchRecording(entry.file).then(function (recording) {
          if (replays[sessionId] !== entry) return;
          var asked = recording.stream.filter(function (chunk) { return chunk.t <= followUp.atMs; }).pop();
          entry.request.timers.push(setTimeout(function () {
            if (replays[sessionId] === entry && !entry.request.sent) setWorkflowAgentActivity(sessionId, entry, 'idle');
          }, Math.max(0, entry.startedAt + (asked ? asked.t : 0) - Date.now())));
        }, function (error) {
          console.error('[demo] the workflow agent recording for ' + workflowId + ' did not load', error);
        });
      }
      // The recording's output between two moments, into the terminal the way it is being fed:
      // the bytes, or the emulator that repaints it for another grid.
      function playRecordingBetween(sessionId, entry, fromMs, toMs) {
        var cached = recordingCache[entry.file];
        if (!cached || !entry.mounted) return;
        cached.then(function (recording) {
          if (replays[sessionId] !== entry) return;
          var bytes = recording.stream.filter(function (chunk) { return chunk.t > fromMs && chunk.t <= toMs; })
            .map(function (chunk) { return chunk.data; }).join('');
          if (!bytes) return;
          if (!entry.frameOnly) { emitBytes(sessionId, bytes, entry.projectId); return; }
          var state = emulators[sessionId];
          if (state) state.emulator.write(bytes).then(function () { repaintSoon(sessionId, state); });
        }, recordingNotLoaded);
      }
      function raiseRequestCap(sessionId, entry, throughMs) {
        var from = capOf(entry);
        if (throughMs <= from) return;
        entry.capMs = throughMs;
        playRecordingBetween(sessionId, entry, from, throughMs);
      }
      function takeRequestKeys(sessionId, entry, data) {
        var request = entry.request;
        var text = request.followUp.text;
        // A sequence the terminal reports (focus, a mouse report) is not a typed key.
        if (data.charAt(0) === '\\x1b') return;
        for (var index = 0; index < data.length; index++) {
          var key = data.charAt(index);
          if (key === '\\r') {
            if (request.typed === text.length) { sendWorkflowRequest(sessionId, entry); return; }
            continue;
          }
          if (request.typed < text.length && key === text.charAt(request.typed)) request.typed += 1;
        }
        var followUp = request.followUp;
        raiseRequestCap(sessionId, entry, Math.min(followUp.enterAtMs, followUp.atMs + followUp.keyMs * request.typed));
      }
      // Enter, once the whole request is typed: the agent takes it and works on the recording's
      // clock from where the capture pressed Enter.
      function sendWorkflowRequest(sessionId, entry) {
        var request = entry.request;
        var followUp = request.followUp;
        request.sent = true;
        raiseRequestCap(sessionId, entry, followUp.enterAtMs);
        entry.capMs = null;
        entry.startedAt = Date.now() - followUp.enterAtMs;
        setWorkflowAgentActivity(sessionId, entry, 'thinking');
        var cached = recordingCache[entry.file];
        if (!cached) return;
        cached.then(function (recording) {
          if (replays[sessionId] !== entry) return;
          clearReplayTimers(sessionId);
          if (entry.frameOnly) {
            var state = emulators[sessionId];
            if (state) queueEmulatorChunks(sessionId, entry, state, followUp.enterAtMs);
          } else if (entry.mounted) {
            scheduleStreamBytes(sessionId, entry, recording, followUp.enterAtMs);
          }
          scheduleRequestClock(sessionId, entry);
        }, recordingNotLoaded);
      }
      // The request's own clock, armed by a mount, a resize, or the Enter: nothing ends before the
      // request is sent, and after it the turn ends where the recording does.
      function scheduleRequestClock(sessionId, entry) {
        if (!entry.request.sent) return;
        var cached = recordingCache[entry.file];
        if (!cached) return;
        cached.then(function (recording) {
          if (replays[sessionId] !== entry) return;
          if (!replayTimers[sessionId]) replayTimers[sessionId] = [];
          replayTimers[sessionId].push(setTimeout(function () {
            if (replays[sessionId] !== entry) return;
            if (endedOnItsOwn(recording)) setWorkflowAgentActivity(sessionId, entry, 'idle');
            runWorkflowAgentTimeline(entry.request.workflowId, 'end');
          }, Math.max(0, entry.startedAt + recordingEndMs(recording) - Date.now())));
        }, recordingNotLoaded);
      }
      var originalSessionWrite = window.electronAPI.sessions.write;
      window.electronAPI.sessions.write = function (sessionId, data) {
        var entry = replays[sessionId];
        if (live && entry && entry.request && !entry.request.sent && typeof data === 'string') takeRequestKeys(sessionId, entry, data);
        return originalSessionWrite.apply(this, arguments);
      };
      function rewindWorkflowRequests() {
        Object.keys(replays).forEach(function (sessionId) {
          var entry = replays[sessionId];
          if (!entry || !entry.request) return;
          entry.request.timers.forEach(function (timer) { clearTimeout(timer); });
          clearReplayTimers(sessionId);
          stopEmulator(sessionId);
          delete replays[sessionId];
          delete workflowAgentMomentsRun[entry.request.workflowId];
        });
      }

      // A Command Terminal window that tiles beside a new one, or stands alone again when that
      // one stops, changes width, and the desktop's PTY resize has the CLI repaint at the new
      // size. A replay cannot repaint, but a boot recorded at both sizes can be swapped: a
      // resize across the single-window width switches the session to the other recording and
      // repaints it from a cleared screen at the same point in the boot.
      // The hold itself, when the pane shows its recording in smaller type (displayFor, beside
      // layoutFor above): the grid the whole pane takes at that type.
      function heldGridFor(entry, cols, rows) {
        if (!entry || !entry.grid || !entry.grid.cols || !entry.grid.rows) return null;
        return displayFor(entry.grid, cols, rows).held;
      }
      // The last grid the RENDERER named for each session, before any hold. A held session's
      // mountedGeometry is the recording's grid, which can stay identical across a real window
      // resize, so it cannot be what decides whether the window moved. It is kept apart rather
      // than folded into mountedGeometry because the frame fitter and geometryFits both need the
      // grid the terminal actually has, which is the held one.
      var naturalGeometry = {};
      // Read by demo/measure.mjs --geometry: the grid each surface fits at the frame, which is
      // what the capture matrix records at. __resizeCalls cannot serve, since it also logs the
      // held grid a conformed terminal echoes back.
      window.__demoNaturalGeometry = naturalGeometry;
      // The grid each session was last ANSWERED with a hold at. A held terminal resizes its own
      // xterm to that grid and reports it back, so the seed sees two kinds of resize for one
      // session: the window's natural grid, and the terminal echoing the grid it was just held
      // at. Only the first describes the window.
      var heldAnswer = {};
      // Read by the demo tier: whether the seed held a session at a smaller type (and at which
      // grid), or left it at the configured type on its own grid (displayFor).
      window.__demoHeldGrid = heldAnswer;
      var originalResize = window.electronAPI.sessions.resize;
      window.electronAPI.sessions.resize = function (sessionId, cols, rows) {
        // The renderer resizes before it asks for the scrollback, so a mount's grid is known when
        // getScrollback decides between the byte replay and the frame. A later resize of a mounted
        // terminal (a window tiling beside a new one, the panel's terminal handed to a task window)
        // brings no new getScrollback: the desktop's PTY resize has the CLI repaint for the new
        // grid, and here the session repaints from a cleared screen with whichever of its bytes or
        // its frame fits that grid, switching boot recordings by layout on the way. The grid the
        // renderer names is its NATURAL one, at the configured font, whether or not it is held;
        // the boot is chosen by that width, and the held grid, when there is one, is the grid the
        // terminal will actually have.
        var previous = mountedGeometry[sessionId];
        var previousNatural = naturalGeometry[sessionId];
        var previousHeld = heldAnswer[sessionId];
        var entry = replays[sessionId];
        // The terminal reporting exactly the grid it was last held at is the conform LANDING,
        // not the window moving. It must change nothing: treating it as a natural resize fires a
        // repaint on every conform, which reached a session whose replay is already at its end
        // and pushed a whole frame into a terminal that should have received nothing.
        var conformEcho = !!previousHeld && cols === previousHeld.cols && rows === previousHeld.rows;
        var fileBefore = entry ? entry.file : null;
        if (entry && !conformEcho) applyLayout(entry, cols, rows);
        var held = conformEcho ? previousHeld : (recordings ? heldGridFor(entry, cols, rows) : null);
        // A natural grid whose hold the terminal already declined is not offered it again.
        if (!conformEcho && held && sameGrid(conformDeclined[sessionId], { cols: cols, rows: rows })) held = null;
        var effective = held || { cols: cols, rows: rows };
        mountedGeometry[sessionId] = effective;
        heldAnswer[sessionId] = held;
        if (!conformEcho) naturalGeometry[sessionId] = { cols: cols, rows: rows };
        // A repaint follows a real WINDOW resize, so the natural grid decides, not the held one.
        // While a session is held the held grid can be identical either side of a resize (a
        // Command Terminal that tiles still fits its recording's grid), and keying off it alone
        // skipped the repaint entirely. Whether it skipped depended on where the natural width
        // fell against the layout crossover (layoutFor), which moves with the platform's font metrics:
        // Windows crossed it and Linux CI did not, so the tiling case passed locally and failed
        // on every CI run.
        var changed = !conformEcho
          && ((!!previousNatural && (previousNatural.cols !== cols || previousNatural.rows !== rows))
            || (!!previous && (previous.cols !== effective.cols || previous.rows !== effective.rows)));
        var answer = originalResize.apply(this, arguments);
        if (held) answer = answer.then(function (base) { return Object.assign({}, base, { colsChanged: false, refused: true, held: held }); });
        if (conformEcho) conformLanded[sessionId] = held;
        else if (held && !sameGrid(previousHeld, held)) awaitConform(sessionId, entry, held);
        if (live && entry && changed) repaintSession(sessionId, entry, effective);
        else if (!live && entry && changed && entry.file !== fileBefore) repaintStill(sessionId, entry, effective);
        return answer;
      };
      // A still has no clock to repaint from, but which picture it paints is still chosen by
      // layout. A window that tiles beside a new one after it painted takes the tiled
      // recording's frame, as the live repaint takes its bytes. That happens in a still whenever
      // the tiling is played rather than restored: command-terminal-tiled's pose opens the first
      // window, which paints at its single width, and then docks the second beside it. Only a
      // layout swap repaints here, so a still's terminal is otherwise painted once, at mount.
      function repaintStill(sessionId, entry, grid) {
        var frame = stillFrameFor(sessionId, entry);
        if (frame) {
          emitBytes(sessionId, REPAINT + notePainted(sessionId, grid, fitFrameToGrid(frame, grid, entry.grid)), entry.projectId);
          return;
        }
        if (!recordings) return;
        fetchRecording(entry.file).then(function (recording) {
          emitBytes(sessionId, REPAINT + notePainted(sessionId, grid, fitFrameToGrid(recording.serialized, grid, recording)), entry.projectId);
        }, function (error) {
          console.error('[demo] the recording for ' + sessionId + ' at its new layout did not load', error);
        });
      }
      function sameGrid(one, other) {
        return !!one && !!other && one.cols === other.cols && one.rows === other.rows;
      }
      // A session repainted for its terminal's grid now, as a mount would get it: the bytes when
      // the grid is the recording's, the emulator's frame otherwise, on the session's own clock
      // (a resize is not the session ending, so the card and the Monitor keep moving). A session
      // resumed in place keeps the frame it was paused on, refitted to the new grid.
      function repaintSession(sessionId, entry, grid) {
        if (entry.frozenElapsedMs !== undefined) {
          frozenFrame(entry, grid).then(function (frame) { emitBytes(sessionId, REPAINT + frame, entry.projectId); });
          return;
        }
        fetchRecording(entry.file).then(function (recording) {
          if (geometryFits(sessionId, recording)) {
            return liveScrollback(sessionId, entry).then(function (head) { emitBytes(sessionId, REPAINT + head, entry.projectId); });
          }
          return frameScrollback(sessionId, entry, recording, grid).then(function (bytes) {
            if (bytes) emitBytes(sessionId, bytes, entry.projectId);
          });
        });
      }
      // ---- a note sent from the Browser pane --------------------------------------------------
      // Send, as main runs it (browser.ts captureAndSend): the screenshot written, the payload
      // pasted into the agent's terminal, Enter once the TUI settles, and the call resolving once
      // the agent shows it took the Enter. Here the recording of exactly that plays on from the
      // frame the session rests on (sendRests), for the note it was recorded with. Any other note
      // goes to the mock alone, which keeps nothing: what the agent would answer it was never
      // recorded.
      var sendPlays = {};
      function sameNote(typed, recorded) {
        return typeof typed === 'string' && typed.trim() === recorded.trim();
      }
      var originalCaptureAndSend = window.electronAPI.browser.captureAndSend;
      window.electronAPI.browser.captureAndSend = function (input) {
        var answer = originalCaptureAndSend.apply(this, arguments);
        var rest = input ? sendRests[input.sessionId] : null;
        if (!live || !rest || rest.send.artifactId || replays[input.sessionId] !== rest.entry || !sameNote(input.note, rest.send.note)) return answer;
        return answer.then(function (result) {
          return playSend(input.sessionId, rest).then(function () { return result; });
        });
      };
      // ---- notes sent from the Artifacts view ------------------------------------------------
      // Send, as main runs it (artifact-delivery.ts): the notes pasted into the task's running
      // agent, answered 'sent' once it took them, and the view showing the build. Here the
      // recording of exactly that plays on from the frame the session rests on, for the notes it
      // was recorded with: the visitor's notes put through main's own checks and formatter must
      // come out as the note block the recording pasted (demo/artifact-send.ts). Any other notes
      // are refused with the reason, since no agent here could answer them, and the view keeps
      // them. A Send on a task with no recorded one is refused the same way, where the mock would
      // answer that a next agent holds it. A frame that plays nothing (a still, the capture rig) goes to the
      // mock, which keeps what was sent for the rig to read.
      var NO_AGENT_FOR_NOTE = 'The demo has no agent to answer this note.';
      function artifactSendRestOf(taskId) {
        var session = data.sessions.find(function (candidate) {
          var rest = sendRests[candidate.id];
          return candidate.taskId === taskId && !!rest && !!rest.send.artifactId;
        });
        return session ? session.id : null;
      }
      var originalArtifactSend = window.electronAPI.localArtifacts.send;
      window.electronAPI.localArtifacts.send = function (taskId) {
        if (!live) return originalArtifactSend.apply(this, arguments);
        var sessionId = artifactSendRestOf(taskId);
        if (!sessionId) return Promise.reject(new Error(NO_AGENT_FOR_NOTE));
        var input = arguments[1];
        var rest = sendRests[sessionId];
        var matches = window.__demoSendsRecordedNotes;
        // A Send already playing has an agent at work on it, which is not the recording's agent at rest.
        if (replays[sessionId] !== rest.entry || typeof matches !== 'function') return Promise.reject(new Error(NO_AGENT_FOR_NOTE));
        return matches(input, rest.send).then(function (recorded) {
          if (!recorded || replays[sessionId] !== rest.entry) throw new Error(NO_AGENT_FOR_NOTE);
          return playSend(sessionId, rest).then(function () { return { outcome: 'sent', sessionId: sessionId }; });
        });
      };
      function monitorPeekOf(sessionId) {
        var row = (window.__mockMonitorRows || []).find(function (monitorRow) { return monitorRow.sessionId === sessionId; });
        return row ? row.outputPeek : [];
      }
      function terminalShows(sessionId) {
        return !!mountedGeometry[sessionId] && (!mountedSessions || !!mountedSessions[sessionId]);
      }
      // Resolves when main's call would: at the agent's first output after the Enter, or at the
      // cut that takes the Send back.
      function playSend(sessionId, rest) {
        var send = rest.send;
        clearReplayTimers(sessionId);
        var entry = { file: send.file, grid: rest.entry.grid, startedAt: Date.now() - send.atMs, tail: 0, projectId: rest.entry.projectId, sending: rest, recording: null };
        replays[sessionId] = entry;
        var play = {
          entry: entry,
          trailBefore: (mockState.messageTrailCache[sessionId] || []).slice(),
          peekBefore: monitorPeekOf(sessionId),
          resolve: null,
          evidenceAtMs: Infinity,
          taken: false,
        };
        sendPlays[sessionId] = play;
        return new Promise(function (resolve) {
          play.resolve = resolve;
          fetchRecording(send.file).then(function (recording) {
            if (sendPlays[sessionId] !== play) return;
            entry.recording = recording;
            var evidence = recording.stream.find(function (chunk) { return chunk.t > send.enterAtMs; });
            play.evidenceAtMs = evidence ? evidence.t : send.enterAtMs;
            // The terminal plays the bytes or the emulator's frames from here, as a mount would,
            // and that schedules the clock; a session no terminal shows runs the clock alone.
            if (terminalShows(sessionId)) repaintSession(sessionId, entry, mountedGeometry[sessionId]);
            else scheduleSessionClock(sessionId, entry, {});
          }, function (error) {
            console.error('[demo] the send recording for ' + sessionId + ' did not load', error);
            settleSendCall(play);
          });
        });
      }
      function settleSendCall(play) {
        if (play.resolve) play.resolve();
        play.resolve = null;
      }
      // The agent takes the Enter with its first output after it: main's activity engine goes to
      // working on the prompt it submitted, and Send resolves. Both follow that output into the
      // terminal instead of running on a timer of their own. A frames paint lands a write and a
      // repaint after its chunk's time, so a timer turned the card to working first, and on a
      // loaded machine the choreography's cut, which waits on the card, took the Send back before
      // the payload was painted. throughMs is how far into the recording the terminal has been
      // brought.
      function sendShown(sessionId, throughMs) {
        var play = sendPlays[sessionId];
        if (!play || play.taken || throughMs < play.evidenceAtMs) return;
        play.taken = true;
        startSession(sessionId);
        settleSendCall(play);
      }
      // The note's own clock: the Monitor's peek and the card's newest message follow the reply,
      // and the session goes back to needs-you where the agent finished. Only what is still ahead
      // is scheduled, since a resize schedules it again.
      function scheduleSendClock(sessionId, entry) {
        var recording = entry.recording;
        var send = entry.sending.send;
        var play = sendPlays[sessionId];
        if (!recording || !play || play.entry !== entry) return;
        function at(offsetMs, action) {
          var delay = entry.startedAt + offsetMs - Date.now();
          if (delay >= 0) replayTimers[sessionId].push(setTimeout(action, delay));
        }
        // A session no terminal shows has no output to wait for, so its Enter is taken on time.
        if (!terminalShows(sessionId)) {
          replayTimers[sessionId].push(setTimeout(function () { sendShown(sessionId, play.evidenceAtMs); }, Math.max(0, entry.startedAt + play.evidenceAtMs - Date.now())));
        }
        (recording.peekTimeline || []).forEach(function (change) {
          if (change.t > send.atMs) at(change.t, function () { setMonitorPeek(sessionId, change.lines); });
        });
        (recording.messageTrail || []).forEach(function (line) {
          at(line.t, function () {
            var said = (recording.messageTrail || []).filter(function (other) { return other.t <= line.t; })
              .map(function (other) { return { uuid: other.uuid, ts: other.ts, text: other.text }; });
            var entries = play.trailBefore.concat(said).slice(-messageTrailMaxEntries);
            mockState.messageTrailCache[sessionId] = entries;
            if (window.__mockFireMessageTrail) window.__mockFireMessageTrail(sessionId, entries, entry.projectId);
          });
        });
        at(recordingEndMs(recording), function () {
          if (recording.peek && recording.peek.length) setMonitorPeek(sessionId, recording.peek);
          // An artifact send's recording was cut on its reply's save, so the version lands here, as
          // main announces it. The turn's end was never recorded, so the build stays shown and the
          // session working: no build-ended is sent for a moment nobody saw.
          if (send.lands && window.__mockAgentSavesVersion) window.__mockAgentSavesVersion(entry.projectId, send.lands);
          if (endedOnItsOwn(recording)) finishSession(sessionId);
        });
      }
      // The choreography's cut takes a Send back behind its veil: the terminal repaints the frame
      // the session rested on, the session is needs-you again, and the card and the Monitor say
      // what they said before. It runs as the reset starts, so the frame fades back in on the
      // rest. A Send the visitor made themselves stops the choreography, so no cut reaches it.
      function rewindSends() {
        Object.keys(sendPlays).forEach(function (sessionId) {
          var play = sendPlays[sessionId];
          delete sendPlays[sessionId];
          clearReplayTimers(sessionId);
          stopEmulator(sessionId);
          var rest = play.entry.sending;
          replays[sessionId] = rest.entry;
          var grid = mountedGeometry[sessionId];
          if (terminalShows(sessionId)) emitBytes(sessionId, REPAINT + notePainted(sessionId, grid, fitFrameToGrid(sendFrames[sessionId], grid, rest.entry.grid)), rest.entry.projectId);
          finishSession(sessionId);
          mockState.messageTrailCache[sessionId] = play.trailBefore;
          if (window.__mockFireMessageTrail) window.__mockFireMessageTrail(sessionId, play.trailBefore.slice(), rest.entry.projectId);
          setMonitorPeek(sessionId, play.peekBefore);
          // An artifact send also takes back the version its reply saved, and the build it started:
          // the turn that read the notes is gone, as when main sees it end.
          var sent = rest.send;
          if (sent.rests && window.__mockRestoreArtifact) window.__mockRestoreArtifact(rest.entry.projectId, sent.rests);
          if (sent.rests && window.__mockEndArtifactBuild) window.__mockEndArtifactBuild({ projectId: rest.entry.projectId, taskId: sent.rests.taskId, artifactId: sent.artifactId, sessionId: sessionId });
          settleSendCall(play);
        });
      }
      if (live) {
        new MutationObserver(function () {
          if (document.documentElement.getAttribute('data-demo-cut') !== 'reset') return;
          rewindSends();
          rewindWorkflowRequests();
        }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-demo-cut'] });
      }

      // The held grid each session's terminal last reported back: the conform landing. And the
      // natural grid a session's terminal declined a hold at, so the next resize at that grid
      // does not offer it again.
      var conformLanded = {};
      var conformDeclined = {};
      // A held terminal that never reports the held grid back declined it (the pane measured
      // other than the natural grid said, or its font could not get there), and kept its own
      // grid. The session is then shown at the configured type on that grid instead, as a pane a
      // column or two short is: frames fitted to a grid the terminal does not have would be cut at
      // its edge. The conform lands within a resize debounce, well inside this wait.
      var CONFORM_WAIT_MS = 2000;
      function awaitConform(sessionId, entry, held) {
        conformLanded[sessionId] = null;
        setTimeout(function () {
          if (!sameGrid(heldAnswer[sessionId], held) || sameGrid(conformLanded[sessionId], held)) return;
          var natural = naturalGeometry[sessionId];
          if (!natural) return;
          conformDeclined[sessionId] = { cols: natural.cols, rows: natural.rows };
          heldAnswer[sessionId] = null;
          mountedGeometry[sessionId] = { cols: natural.cols, rows: natural.rows };
          if (live && entry) {
            repaintSession(sessionId, entry, mountedGeometry[sessionId]);
            return;
          }
          var stillFrame = stillFrameFor(sessionId, entry);
          if (stillFrame) emitBytes(sessionId, REPAINT + notePainted(sessionId, mountedGeometry[sessionId], fitFrameToGrid(stillFrame, mountedGeometry[sessionId], entry ? entry.grid : undefined)), entry ? entry.projectId : undefined);
        }, CONFORM_WAIT_MS);
      }

      // The working tree each recorded session left behind, keyed by its task's worktree folder,
      // so a task's Changes panel shows what its agent changed, in three scopes. The Branch scope is everything the branch
      // changes against its base, which with nothing committed is the whole recorded diff. The
      // split between Working and Staged follows what an agent does with a NEW file: it stages
      // it (git add) so the file is tracked and shows in git diff --cached, while its edits
      // to existing files stay unstaged. So added files are the staged set and modified files
      // the working set, derived from the recorded statuses rather than authored per task; a
      // session that only edited existing files has an empty Staged tab, as it would.
      function scopeOf(diff, keep) {
        var files = diff.files.filter(keep);
        return {
          files: files,
          totalInsertions: files.reduce(function (sum, file) { return sum + (file.insertions || 0); }, 0),
          totalDeletions: files.reduce(function (sum, file) { return sum + (file.deletions || 0); }, 0),
        };
      }
      var diffByWorktree = {};
      data.tasks.forEach(function (task) {
        var diff = task.session_id && changes[task.session_id];
        if (!diff || !task.worktree_folder) return;
        diffByWorktree[task.worktree_folder] = {
          working: scopeOf(diff, function (file) { return file.status !== 'A'; }),
          staged: scopeOf(diff, function (file) { return file.status === 'A'; }),
          branch: diff,
        };
      });
      window.__mockGitDiffByWorktree = diffByWorktree;

      // A scaffolded project's real history (loadDemoHistory), served per worktree the way the
      // desktop's git reads it: the History pane's graph, the diff a selected commit introduces,
      // the header's branch summary, each file's history, and the blame gutter over the working
      // tree the session left. A task branch has no commits of its own, so its tip IS the base
      // and the graph's three anchors coincide, which is what a fresh worktree shows.
      var commitGraphByWorktree = {};
      var branchSummaryByWorktree = {};
      var blameByWorktree = {};
      var fileHistoryByWorktree = {};
      var diffByCommit = {};
      data.tasks.forEach(function (task) {
        var project = projectsById[task.projectId];
        var projectHistory = project && history[project.name];
        if (!projectHistory || !task.worktree_folder) return;
        var tip = projectHistory.commits[0];
        commitGraphByWorktree[task.worktree_folder] = {
          commits: projectHistory.commits, tipHash: projectHistory.tipHash, baseHash: projectHistory.tipHash,
          mergeBaseHash: projectHistory.tipHash, currentBranch: task.branch_name, truncated: false,
        };
        branchSummaryByWorktree[task.worktree_folder] = {
          currentBranch: task.branch_name, ahead: 0, behind: 0, addsNothing: false,
          lastCommit: { hash: tip.shortHash, subject: tip.subject, timestamp: tip.authorTimestamp },
        };
        var byPath = {};
        projectHistory.commits.forEach(function (commit) {
          var diff = projectHistory.diffs[commit.hash];
          (diff ? diff.files : []).forEach(function (file) {
            if (!byPath[file.path]) byPath[file.path] = { commits: [] };
            byPath[file.path].commits.push({ hash: commit.hash, shortHash: commit.shortHash, authorName: commit.authorName, authorTimestamp: commit.authorTimestamp, subject: commit.subject });
          });
        });
        fileHistoryByWorktree[task.worktree_folder] = byPath;
        if (task.session_id && projectHistory.blame[task.session_id]) blameByWorktree[task.worktree_folder] = projectHistory.blame[task.session_id];
        Object.keys(projectHistory.diffs).forEach(function (hash) { diffByCommit[hash] = projectHistory.diffs[hash]; });
      });
      window.__mockCommitGraphByWorktree = commitGraphByWorktree;
      window.__mockBranchSummaryByWorktree = branchSummaryByWorktree;
      window.__mockBlameByWorktree = blameByWorktree;
      window.__mockFileHistoryByWorktree = fileHistoryByWorktree;
      window.__mockGitDiffByCommit = diffByCommit;

      // A deterministic usage dashboard: ninety days of sessions per project, seeded so every
      // boot draws the same charts, scaled by the project's share of the sample install.
      function seeded(seed) { var value = seed; return function () { value = (value * 1664525 + 1013904223) % 4294967296; return value / 4294967296; }; }
      window.electronAPI.usage.__dashboardStatsFixture = function (scope, period, drill, customWindow) {
        var hourMs = 3600000;
        var dayMs = 24 * hourMs;
        var halfHourMs = 30 * 60000;
        var fiveMinutesMs = 5 * 60000;
        var random = seeded(scope.kind === 'all' ? 7 : (String(scope.projectId || '').length + 11));
        var scale = scope.kind === 'all' ? 1 : 0.42;
        var nowDate = new Date(now);
        // Local calendar days and hours, as main buckets them (src/main/usage-stats/bucketing.ts).
        function dayStartFromToday(offset) { return new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + offset).getTime(); }
        function hourStartToday(hour) { return new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hour).getTime(); }
        // Per-turn capture starts later than the cost ledger (earliestTurnMs below), so the token
        // series is empty before it, as a real install's is.
        var turnLedgerStartMs = now - 30 * dayMs;

        // The stacked cost chart keys its series off the model ids the byModel breakdown returns,
        // and that breakdown is derived from the sessions the boards actually show. So the daily
        // split has to come from the SAME set: a hardcoded model list drew an empty chart, because
        // none of its ids appeared in the legend the breakdown had already built.
        var chartSessions = data.sessions.filter(function (session) {
          return session.model && session.contextPercent !== null && (scope.kind === 'all' || session.projectId === scope.projectId);
        });
        var modelWeights = [];
        chartSessions.forEach(function (session) {
          var existing = modelWeights.filter(function (entry) { return entry.modelId === session.model.id; })[0];
          var weight = session.contextWindowSize * session.contextPercent / 100;
          if (existing) existing.weight += weight;
          else modelWeights.push({ modelId: session.model.id, weight: weight });
        });
        var weightTotal = modelWeights.reduce(function (sum, entry) { return sum + entry.weight; }, 0) || 1;
        modelWeights.sort(function (left, right) { return right.weight - left.weight; });

        function sum(records, startMs) {
          return records.reduce(function (total, record) {
            total.costUsd += record.costUsd; total.inputTokens += record.inputTokens;
            total.outputTokens += record.outputTokens; total.sessionCount += record.sessionCount;
            return total;
          }, { startMs: startMs, costUsd: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 });
        }
        // A record cut into parts by shares, its whole counts handed out by running total so the
        // parts add back to the record.
        function split(record, shares, startOf) {
          var total = shares.reduce(function (running, share) { return running + share; }, 0);
          var before = 0;
          return shares.map(function (share, index) {
            var after = before + share / total;
            var from = before;
            before = after;
            function whole(value) { return Math.round(value * after) - Math.round(value * from); }
            return {
              startMs: startOf(index), costUsd: record.costUsd * share / total,
              inputTokens: whole(record.inputTokens), outputTokens: whole(record.outputTokens), sessionCount: whole(record.sessionCount),
            };
          });
        }

        // One history for every period: ninety local days ending today, drawn once in day order, so
        // each period reads a slice of the same days. Today's tiles are This Week's last bar, and a
        // day two periods both hold reads the same in each, as it does over main's one ledger.
        var historyDays = 90;
        var history = [];
        for (var day = 0; day < historyDays; day++) {
          var dayStartMs = dayStartFromToday(day - (historyDays - 1));
          var isToday = day === historyDays - 1;
          // Today is a working day whatever the calendar says: the board's sessions are working now.
          var weekend = !isToday && new Date(dayStartMs).getDay() % 6 === 0;
          // Real histories have gaps and bursts rather than a smooth band, which is what the
          // /preview seeder reproduces and what makes a 90-day chart worth looking at: roughly one
          // day in eight is idle, and one in twelve is a push at three times the volume.
          var dayRoll = random();
          var idle = !isToday && dayRoll < 0.12;
          var spike = dayRoll > 0.92 ? 3 : 1;
          var input = idle ? 0 : Math.round((weekend ? 40000 : 180000 + random() * 120000) * scale * spike);
          history.push({
            startMs: dayStartMs,
            costUsd: idle ? 0 : (weekend ? 1.2 : 6.5 + random() * 5) * scale * spike,
            inputTokens: input, outputTokens: Math.round(input * 0.28),
            sessionCount: idle ? 0 : Math.max(1, Math.round((weekend ? 1 : 3 + random() * 4) * spike)),
          });
        }
        // Today by the hour, from a generator of its own so no period draws more of the shared one.
        // The working day carries the volume and the last three hours the most, since the board's
        // sessions are working now. Only the hours so far have happened, so today in the history is
        // their sum.
        var hourRandom = seeded(scope.kind === 'all' ? 97 : 98);
        var currentHour = nowDate.getHours();
        var hourShares = [];
        for (var hour = 0; hour < 24; hour++) {
          var recent = hour <= currentHour && currentHour - hour < 3;
          hourShares.push((recent ? 3 : hour >= 9 && hour < 19 ? 1 : 0.1) * (0.6 + hourRandom() * 0.8));
        }
        var todayHours = split(history[historyDays - 1], hourShares, hourStartToday).slice(0, currentHour + 1);
        // The ledger holds the running sessions too, each under the hour or day it started: main's
        // metrics timer upserts their readings, and the renderer's live overlay subtracts what the
        // window's ledger holds for them (liveLedgerBaseline below). These are the sessions that
        // overlay layers on, picked as selectLiveSessionIds picks them, with the cost the mock
        // reports for each (usageBySession). Cost and the session count are what the overlay
        // corrects; their tokens stay with the history's own draw, since the token tiles read the
        // turn ledger and a session's context snapshot is on another scale from it.
        var liveSessions = data.sessions.filter(function (session) {
          return session.status === 'running' && !(session.transient && !session.workflowId)
            && (scope.kind === 'all' || session.projectId === scope.projectId)
            && session.model && session.contextPercent !== null;
        }).map(function (session) {
          return { startMs: now - session.startedMinutesAgo * 60000, costUsd: session.costUsd };
        });
        liveSessions.forEach(function (live) {
          var record = live.startMs >= dayStartFromToday(0)
            ? todayHours[new Date(live.startMs).getHours()]
            : history.filter(function (dayRecord) { return dayRecord.startMs <= live.startMs; }).pop();
          if (!record) return;
          record.costUsd += live.costUsd;
          record.sessionCount += 1;
        });
        history[historyDays - 1] = sum(todayHours, dayStartFromToday(0));

        // Live's five-minute grid: each slice a twelfth of its hour, give or take, today's hours and
        // before midnight a twenty-fourth of yesterday.
        function fiveMinuteRecords(fromMs, toMs) {
          var yesterday = history[historyDays - 2];
          var records = [];
          for (var start = fromMs; start < toMs; start += fiveMinutesMs) {
            var source = start >= dayStartFromToday(0) ? todayHours[new Date(start).getHours()] : null;
            var jitter = (0.5 + hourRandom()) / 12;
            records.push({
              startMs: start,
              costUsd: (source ? source.costUsd : yesterday.costUsd / 24) * jitter,
              inputTokens: Math.round((source ? source.inputTokens : yesterday.inputTokens / 24) * jitter),
              outputTokens: Math.round((source ? source.outputTokens : yesterday.outputTokens / 24) * jitter),
              sessionCount: (source ? source.sessionCount : yesterday.sessionCount / 24) * jitter,
            });
          }
          return records;
        }
        function dayStartContaining(epochMs) {
          var date = new Date(epochMs);
          return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
        }
        function localMondayOf(epochMs) {
          var date = new Date(epochMs);
          return new Date(date.getFullYear(), date.getMonth(), date.getDate() - (date.getDay() + 6) % 7).getTime();
        }
        // Every local day from one start to an end: the history's record, or an empty one before the
        // history began, so a window's buckets are dense as buildBucketStarts makes them.
        var historyByStart = {};
        history.forEach(function (record) { historyByStart[record.startMs] = record; });
        function dayRecords(fromMs, toMs) {
          var records = [];
          for (var start = dayStartContaining(fromMs); start < toMs; start = dayStartContaining(start + 36 * hourMs)) {
            records.push(historyByStart[start] || { startMs: start, costUsd: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 });
          }
          return records;
        }
        function group(records, startOf) {
          var groups = [];
          records.forEach(function (record) {
            var startMs = startOf(record.startMs);
            if (groups.length === 0 || groups[groups.length - 1].startMs !== startMs) groups.push({ startMs: startMs, records: [] });
            groups[groups.length - 1].records.push(record);
          });
          return groups.map(function (entry) { return sum(entry.records, entry.startMs); });
        }
        // A day by the hour, for a drill: today as it happened, a past day with the working day
        // carrying the volume.
        function hoursOf(dayRecord) {
          if (dayRecord.startMs === dayStartFromToday(0)) return todayHours;
          var shares = [];
          for (var dayHour = 0; dayHour < 24; dayHour++) shares.push((dayHour >= 9 && dayHour < 19 ? 1 : 0.1) * (0.6 + hourRandom() * 0.8));
          var date = new Date(dayRecord.startMs);
          return split(dayRecord, shares, function (index) { return new Date(date.getFullYear(), date.getMonth(), date.getDate(), index).getTime(); });
        }
        // Today's token chart is on main's half-hour grid: each hour in two, or whole in its first
        // half while the second has not begun.
        function halves(hours) {
          var parts = [];
          hours.forEach(function (hourRecord) {
            var shares = hourRecord.startMs + halfHourMs < now ? [1, 1] : [1];
            parts.push.apply(parts, split(hourRecord, shares, function (index) { return hourRecord.startMs + index * halfHourMs; }));
          });
          return parts;
        }

        // The window, chart grid and comparison window, as getDashboardStats, resolveBucketing and
        // resolvePreviousWindow draw them. A drill is one local day by the hour and wins over a
        // custom window, which reads by the day, and by the week past ninety days. Otherwise Live
        // is the trailing two hours, Today from local midnight by the hour, This Week from Monday
        // and This Month from the 1st by the day, and All Time every day there is.
        var windowStartMs, rangeEndMs = now, tokenBucketMs, costBucketMs, costRecords, tokenRecords, previousRecords, previousSpanMs;
        if (drill) {
          windowStartMs = dayStartContaining(drill.dayStartMs);
          var drillEndMs = dayStartContaining(windowStartMs + 36 * hourMs);
          var dayBeforeMs = dayStartContaining(windowStartMs - 12 * hourMs);
          rangeEndMs = Math.min(drillEndMs, now);
          costRecords = hoursOf(dayRecords(windowStartMs, drillEndMs)[0]);
          tokenRecords = halves(costRecords);
          previousRecords = dayRecords(dayBeforeMs, windowStartMs);
          previousSpanMs = windowStartMs - dayBeforeMs;
          tokenBucketMs = halfHourMs;
          costBucketMs = hourMs;
        } else if (customWindow) {
          windowStartMs = customWindow.sinceMs;
          rangeEndMs = Math.min(customWindow.untilMs, now);
          var spanMs = customWindow.untilMs - customWindow.sinceMs;
          var weekly = (rangeEndMs - windowStartMs) / dayMs > 90;
          costRecords = dayRecords(windowStartMs, rangeEndMs);
          if (weekly) costRecords = group(costRecords, localMondayOf);
          tokenRecords = costRecords;
          previousRecords = dayRecords(windowStartMs - spanMs, windowStartMs);
          previousSpanMs = spanMs;
          tokenBucketMs = weekly ? 7 * dayMs : dayMs;
          costBucketMs = tokenBucketMs;
        } else if (period === 'live') {
          windowStartMs = Math.floor((now - 2 * hourMs) / fiveMinutesMs) * fiveMinutesMs;
          tokenRecords = fiveMinuteRecords(windowStartMs, now);
          costRecords = tokenRecords;
          previousRecords = fiveMinuteRecords(windowStartMs - 2 * hourMs, windowStartMs);
          previousSpanMs = 2 * hourMs;
          tokenBucketMs = fiveMinutesMs;
          costBucketMs = dayMs;
        } else if (period === 'today') {
          windowStartMs = dayStartFromToday(0);
          costRecords = todayHours;
          tokenRecords = halves(todayHours);
          previousRecords = [history[historyDays - 2]];
          previousSpanMs = windowStartMs - dayStartFromToday(-1);
          tokenBucketMs = halfHourMs;
          costBucketMs = hourMs;
        } else {
          var mondayOffset = (nowDate.getDay() + 6) % 7;
          windowStartMs = period === 'week' ? dayStartFromToday(-mondayOffset)
            : period === 'month' ? new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime()
            : history[0].startMs;
          var previousStartMs = period === 'week' ? dayStartFromToday(-mondayOffset - 7)
            : period === 'month' ? new Date(nowDate.getFullYear(), nowDate.getMonth() - 1, 1).getTime()
            : null;
          costRecords = dayRecords(windowStartMs, now);
          tokenRecords = costRecords;
          previousRecords = previousStartMs === null ? null : dayRecords(previousStartMs, windowStartMs);
          previousSpanMs = previousStartMs === null ? 0 : windowStartMs - previousStartMs;
          tokenBucketMs = dayMs;
          costBucketMs = dayMs;
        }
        // The range the payload reports is bucket-aligned, as main's is: it starts at the first token
        // bucket, and the burn rates divide by it.
        var rangeStartMs = tokenRecords.length > 0 ? tokenRecords[0].startMs : windowStartMs;
        // What the window's ledger holds of the overlay's sessions (sumSessionsRepresented): those
        // that started inside it. A drill or a custom window is pure ledger accounting, so main
        // passes no live sessions for one and the renderer layers none.
        var liveLedgerBaselineCostUsd = drill || customWindow ? 0 : liveSessions
          .filter(function (live) { return live.startMs >= windowStartMs && live.startMs < rangeEndMs; })
          .reduce(function (total, live) { return total + live.costUsd; }, 0);

        function costPointOf(record) {
          return {
            bucketStartMs: record.startMs, costUsd: record.costUsd, inputTokens: record.inputTokens, outputTokens: record.outputTokens,
            sessionCount: Math.round(record.sessionCount),
            byModel: modelWeights.map(function (entry) {
              var share = entry.weight / weightTotal;
              return {
                modelId: entry.modelId, costUsd: record.costUsd * share,
                inputTokens: Math.round(record.inputTokens * share), outputTokens: Math.round(record.outputTokens * share),
              };
            }),
          };
        }
        // The turn ledger's view of the same work: about a third of the session ledger's fresh
        // input and half its output, with the cache a long agent run reads. Nothing before the turn
        // ledger began.
        function tokenPointOf(record) {
          var counted = record.startMs >= turnLedgerStartMs;
          var turnInput = counted ? Math.round(record.inputTokens * 0.35) : 0;
          return {
            bucketStartMs: record.startMs, inputTokens: turnInput, outputTokens: counted ? Math.round(record.outputTokens * 0.5) : 0,
            cacheCreationTokens: Math.round(turnInput * 0.57), cacheReadTokens: Math.round(turnInput * 15.7),
            allocatedCostUsd: counted ? record.costUsd : 0, turnCount: Math.round(turnInput / 7000),
          };
        }
        // The tiles over a window: the session ledger's totals from its records, the turn fields
        // and cache from its token points, and both burn rates over the same elapsed hours, each
        // numerator the field its own tile shows (computeKpis).
        function kpisOf(records, points, spanMs) {
          var totals = sum(records, 0);
          var sessions = Math.round(totals.sessionCount);
          var turnInput = 0, turnOutput = 0, cacheCreation = 0, cacheRead = 0;
          points.forEach(function (point) {
            turnInput += point.inputTokens; turnOutput += point.outputTokens;
            cacheCreation += point.cacheCreationTokens; cacheRead += point.cacheReadTokens;
          });
          var elapsedHours = Math.max(spanMs, 60000) / hourMs;
          return {
            totalCostUsd: totals.costUsd, costKnown: true, totalInputTokens: totals.inputTokens, totalOutputTokens: totals.outputTokens,
            totalTokens: totals.inputTokens + totals.outputTokens, sessionCount: sessions, toolCallCount: Math.round(sessions * 41),
            linesAdded: Math.round(sessions * 160), linesRemoved: Math.round(sessions * 55), filesChanged: Math.round(sessions * 7),
            compactionCount: Math.round(sessions / 6), totalDurationMs: sessions * 38 * 60000,
            turnInputTokens: turnInput, turnOutputTokens: turnOutput, cacheCreationTokens: cacheCreation, cacheReadTokens: cacheRead,
            burnRateTokensPerHour: sessions > 0 ? (turnInput + turnOutput) / elapsedHours : null,
            burnRateUsdPerHour: sessions > 0 ? totals.costUsd / elapsedHours : null,
            // Active (agent-working) time, and the sessions the interval ledger
            // reaches. Deliberately BOTH lower than their wall-clock/sessionCount
            // neighbours above: active time runs well under session duration, and
            // per-interval recording covers fewer sessions than the usage ledger,
            // which is exactly what the Avg Active tile's caveat describes.
            activeMs: Math.round(sessions * 38 * 60000 * 0.39),
            // Time waiting on you, a little under half the active time (0.17 against 0.39 of the session duration).
            waitingMs: Math.round(sessions * 38 * 60000 * 0.17),
            activeSessionsCovered: sessions > 0 ? Math.max(1, Math.round(sessions * 0.72)) : 0,
          };
        }
        // Live's session-ledger series is empty, as main sends it: a cost bar per day means nothing
        // inside a two-hour window. A drill or a custom window bounds its own, so those keep theirs.
        var costSeries = period === 'live' && !drill && !customWindow ? [] : costRecords.map(costPointOf);
        var tokenSeries = tokenRecords.map(tokenPointOf);
        var kpis = kpisOf(costRecords, tokenSeries, rangeEndMs - rangeStartMs);
        var previous = previousRecords === null ? null : kpisOf(previousRecords, previousRecords.map(tokenPointOf), previousSpanMs);
        var totalCost = kpis.totalCostUsd, totalInput = kpis.totalInputTokens, totalOutput = kpis.totalOutputTokens, sessionCount = kpis.sessionCount;
        // The model, agent, and effort breakdowns come from the sessions the boards actually show,
        // weighted by the tokens each has used, so the dashboard names the same models the
        // terminals do.
        var scopedSessions = chartSessions;
        function breakdown(keyOf, labelOf) {
          var groups = {};
          var totalWeight = 0;
          scopedSessions.forEach(function (session) {
            var key = keyOf(session);
            if (key === null || key === undefined) return;
            var weight = session.contextWindowSize * session.contextPercent / 100;
            if (!groups[key]) groups[key] = { key: key, label: labelOf ? labelOf(session) : key, weight: 0, cost: 0, count: 0 };
            groups[key].weight += weight;
            groups[key].cost += session.costUsd;
            groups[key].count += 1;
            totalWeight += weight;
          });
          var totalGroupCost = Object.keys(groups).reduce(function (sum, key) { return sum + groups[key].cost; }, 0);
          return Object.keys(groups).map(function (key) {
            var group = groups[key];
            var share = totalWeight ? group.weight / totalWeight : 0;
            var costShare = totalGroupCost ? group.cost / totalGroupCost : share;
            return {
              key: key, label: group.label,
              inputTokens: Math.round(totalInput * share), outputTokens: Math.round(totalOutput * share),
              costUsd: totalCost * costShare, sessionCount: Math.max(1, Math.round(sessionCount * share)),
            };
          }).sort(function (left, right) { return right.inputTokens - left.inputTokens; });
        }
        // The Tokens view's by-model bars: each hour of the token series split across the same
        // models as the cost chart, so a bucket's slices sum to its tokens.
        var tokenModelSeries = tokenSeries.map(function (point) {
          return {
            bucketStartMs: point.bucketStartMs, costUsd: 0, inputTokens: point.inputTokens, outputTokens: point.outputTokens, sessionCount: 0,
            byModel: modelWeights.map(function (entry) {
              var share = entry.weight / weightTotal;
              return { modelId: entry.modelId, costUsd: 0, inputTokens: Math.round(point.inputTokens * share), outputTokens: Math.round(point.outputTokens * share) };
            }),
          };
        });
        // Background calls, the headless calls Kangentic makes for the user, kept apart from the
        // session figures. Each job's per-call figures follow what the real calls report: a
        // Haiku 5.5 condition check is about 2.1k fresh input, 1k cache read and 45 output for
        // $0.0026 in 1.9s, and a title is about 8k tokens. The ledger is new on this install, so
        // it reaches back six days. Drawn after every other random value, so adding it moved none.
        var backgroundJobShapes = [
          { job: 'condition_check', modelId: 'claude-haiku-5-5', perDay: 14, input: 2100, write: 120, read: 1000, output: 45, cost: 0.0026, ms: 1900 },
          { job: 'workflow_step', modelId: 'claude-haiku-5-5', perDay: 4, input: 2300, write: 120, read: 1000, output: 48, cost: 0.0028, ms: 2100 },
          { job: 'task_summary', modelId: 'claude-sonnet-5-5', perDay: 1, input: 16000, write: 2000, read: 5000, output: 1500, cost: 0.074, ms: 14200 },
          { job: 'task_title', modelId: 'claude-haiku-5-5', perDay: 3, input: 800, write: 1000, read: 6000, output: 16, cost: 0.0025, ms: 2400 },
          { job: 'terminal_name', modelId: 'claude-haiku-5-5', perDay: 1, input: 800, write: 1000, read: 6000, output: 16, cost: 0.0025, ms: 2200 },
        ];
        var backgroundDays = [];
        for (var dayOffset = 0; dayOffset < 6; dayOffset++) {
          var backgroundDayStart = dayStartFromToday(-dayOffset);
          backgroundJobShapes.forEach(function (shape) {
            var calls = Math.round(shape.perDay * (scope.kind === 'all' ? 1.6 : 1) * (0.6 + random() * 0.8));
            if (calls === 0) return;
            backgroundDays.push({
              dayStartMs: backgroundDayStart, job: shape.job, models: [{ agent: 'claude', modelId: shape.modelId, calls: calls }],
              calls: calls, failedCalls: shape.job === 'condition_check' && random() > 0.8 ? 1 : 0, reportedCalls: calls,
              inputTokens: calls * shape.input, cacheCreationInputTokens: calls * shape.write, cacheReadInputTokens: calls * shape.read,
              outputTokens: calls * shape.output, costUsd: calls * shape.cost, durationMs: calls * shape.ms,
            });
          });
        }
        // Every day is drawn whatever the window, so a day reads the same in each; the window keeps
        // the days inside it.
        backgroundDays = backgroundDays.filter(function (row) { return row.dayStartMs >= dayStartContaining(windowStartMs) && row.dayStartMs < rangeEndMs; });
        // The fold foldBackgroundUsage (src/main/usage-stats/background-usage.ts) does, copied
        // here as the UI mock copies it. Keep the totals' fields in step with BackgroundCallTotals.
        function emptyBackgroundTotals() {
          return { calls: 0, failedCalls: 0, reportedCalls: 0, inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, costUsd: null, durationMs: 0 };
        }
        function addBackgroundTotals(totals, row) {
          totals.calls += row.calls; totals.failedCalls += row.failedCalls; totals.reportedCalls += row.reportedCalls;
          totals.inputTokens += row.inputTokens; totals.cacheCreationInputTokens += row.cacheCreationInputTokens;
          totals.cacheReadInputTokens += row.cacheReadInputTokens; totals.outputTokens += row.outputTokens;
          if (row.costUsd !== null) totals.costUsd = (totals.costUsd || 0) + row.costUsd;
          totals.durationMs += row.durationMs;
        }
        var backgroundTotals = emptyBackgroundTotals();
        backgroundDays.forEach(function (row) { addBackgroundTotals(backgroundTotals, row); });
        var background = {
          totals: backgroundTotals,
          byJob: backgroundJobShapes.map(function (shape) {
            var jobTotals = emptyBackgroundTotals();
            var jobRows = backgroundDays.filter(function (row) { return row.job === shape.job; });
            jobRows.forEach(function (row) { addBackgroundTotals(jobTotals, row); });
            return Object.assign({ job: shape.job, models: jobTotals.calls > 0 ? [{ agent: 'claude', modelId: shape.modelId, calls: jobTotals.calls }] : [] }, jobTotals);
          }),
          byDay: backgroundDays,
        };
        return {
          scope: scope, period: period, rangeStartMs: rangeStartMs, rangeEndMs: rangeEndMs, bucketSizeMs: tokenBucketMs, costBucketSizeMs: costBucketMs, generatedAtMs: now,
          kpis: kpis, previousKpis: previous, tokenSeries: tokenSeries, costSeries: costSeries,
          tokenModelSeries: tokenModelSeries, background: background,
          byModel: breakdown(function (session) { return session.model ? session.model.id : null; }, function (session) { return session.model.displayName; }).map(function (row) {
            return { modelId: row.key, modelDisplayName: row.label, inputTokens: row.inputTokens, outputTokens: row.outputTokens, costUsd: row.costUsd, sessionCount: row.sessionCount };
          }),
          byAgent: breakdown(function (session) { return session.agent; }).map(function (row) {
            return { agent: row.key, inputTokens: row.inputTokens, outputTokens: row.outputTokens, costUsd: row.costUsd, sessionCount: row.sessionCount };
          }),
          byEffort: breakdown(function (session) { return session.effort || '(default)'; }).map(function (row) {
            return { effort: row.key === '(default)' ? null : row.key, inputTokens: row.inputTokens, outputTokens: row.outputTokens, costUsd: row.costUsd, sessionCount: row.sessionCount };
          }),
          perProject: scope.kind === 'all'
            ? data.projects.map(function (project, index) {
                // The install's three projects split the totals whole. A frame that adds a project
                // gives it a tenth and scales every share back to a whole, so the rows still add
                // up to the totals; the three-project frames keep their numbers exactly.
                var shares = data.projects.map(function (unused, position) { return [0.55, 0.27, 0.18][position] || 0.1; });
                var shareTotal = shares.reduce(function (sum, value) { return sum + value; }, 0);
                var share = shareTotal > 1 + 1e-9 ? shares[index] / shareTotal : shares[index];
                return {
                  projectId: project.id, projectName: project.name, inputTokens: Math.round(totalInput * share), outputTokens: Math.round(totalOutput * share),
                  cacheReadTokens: Math.round(kpis.cacheReadTokens * share),
                  costUsd: totalCost * share, sessionCount: Math.round(sessionCount * share), toolCallCount: Math.round(sessionCount * 41 * share),
                  linesAdded: Math.round(sessionCount * 160 * share), linesRemoved: Math.round(sessionCount * 55 * share), filesChanged: Math.round(sessionCount * 7 * share),
                  totalDurationMs: Math.round(sessionCount * 38 * 60000 * share), lastActiveMs: now - project.lastOpenedMinutesAgo * 60000, topAgent: project.default_agent,
                  activeMs: Math.round(sessionCount * 38 * 60000 * share * 0.39),
                  waitingMs: Math.round(sessionCount * 38 * 60000 * share * 0.17),
                  activeSessionsCovered: Math.max(1, Math.round(sessionCount * share * 0.72)),
                };
              })
            : undefined,
          // The renderer layers the running sessions' readings on the Cost tile
          // and takes this off first, so a session the ledger holds counts once.
          liveLedgerBaseline: { costUsd: liveLedgerBaselineCostUsd },
          // Per-turn capture starts later than the cost ledger, so a long range
          // shows the Tokens tile's partial-coverage note, as a real install does.
          earliestTurnMs: turnLedgerStartMs,
        };
      };
    })();
  `;
}
