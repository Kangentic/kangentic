/**
 * Settings tab metadata, decoupled from icon components so this module has no
 * JSX/lucide dependency and can be imported directly by tests/unit (node
 * environment), the same way settings-registry.ts already is.
 *
 * `category` is the source of truth for the PROJECT/SYSTEM split, replacing
 * the old positional `separator: true` marker. Tabs above the separator
 * ('project') save to the project's override file when a project is open;
 * tabs below it ('system') are shared settings that apply across all
 * projects and MUST remain fully functional with no project open (see
 * .claude/rules/settings-tab-scope.md).
 */
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';

/**
 * `tier` further groups `category: 'system'` tabs in the sidebar (Project
 * tabs and any tab without a tier render with no extra grouping). Tiers must
 * appear as a contiguous run in SETTINGS_TABS - the sidebar prints a header
 * at the first tab of each new tier, so an interleaved tier would print the
 * same header twice. Enforced by settings-tab-scope-parity.test.ts.
 */
export type SettingsTabTier = 'core' | 'advanced' | 'other';

/** Sidebar header text for each tier. 'core' is intentionally absent: it is
 *  the first, unlabeled group directly under the System header. Privacy and
 *  Developer share the 'other' tier rather than each getting a single-tab
 *  tier of their own: a tier header that just repeats its lone tab's name
 *  reads as redundant. 'other' also avoids implying Privacy is a power-user
 *  concern the way a "Developer" header over both tabs would. */
export const TIER_LABELS: Record<Exclude<SettingsTabTier, 'core'>, MessageDescriptor> = {
  advanced: msg({ message: 'Advanced', context: 'settings group' }),
  other: msg({ message: 'Other', context: 'settings group' }),
};

export interface SettingsTabMeta {
  id: string;
  /** Resolved where it renders (`translateText`). */
  label: MessageDescriptor;
  category: 'project' | 'system';
  /** Sidebar sub-grouping within the System group. See SettingsTabTier. */
  tier?: SettingsTabTier;
}

/**
 * Order within each group (Project; each System tier) is curated, not
 * alphabetical: General/Core-tier tabs lead with the most-landed-on and
 * most-frequently-touched tabs, and related tabs stay adjacent (e.g. Board /
 * Task / Changes / Terminal as the "display" cluster). Alphabetizing would
 * scatter those groupings, bump General out of the landing slot, and couple
 * sidebar position to label spelling - a tab rename would silently reorder
 * the sidebar. The settings search bar already covers fast lookup-by-name, so
 * this list is free to optimize for browsing and muscle memory instead.
 */
export const SETTINGS_TABS: SettingsTabMeta[] = [
  // -- Per-project settings --
  { id: 'general', label: msg`General`, category: 'project' },
  { id: 'theme', label: msg`Theme`, category: 'project' },
  { id: 'agent', label: msg`Agent`, category: 'project' },
  { id: 'git', label: msg`Git`, category: 'project' },
  { id: 'browser', label: msg`Browser`, category: 'project' },
  { id: 'shortcuts', label: msg`Shortcuts`, category: 'project' },
  { id: 'boardPrompts', label: msg`Prompts`, category: 'project' },
  // -- Shared settings: Core tier --
  // Which login each agent's sessions run on. Global: an account is a login on this machine,
  // shared by every project (task #1057). First under System, as its design placed it.
  { id: 'accounts', label: msg`Accounts`, category: 'system', tier: 'core' },
  { id: 'board', label: msg`Board`, category: 'system', tier: 'core' },
  { id: 'task', label: msg`Task`, category: 'system', tier: 'core' },
  { id: 'changes', label: msg`Changes`, category: 'system', tier: 'core' },
  // Terminal is global-only: shell/font/scrollback/cursor are cosmetic
  // per-machine preferences (nobody wants per-project fonts), and shell in
  // particular was never reliably project-scoped at the PTY-spawn level -
  // SessionManager caches a single configuredShell keyed to whichever project
  // is currently focused (src/main/pty/session-manager.ts), so a background
  // project's spawn/resume could silently pick up the wrong shell.
  { id: 'terminal', label: msg`Terminal`, category: 'system', tier: 'core' },
  { id: 'behavior', label: msg`Behavior`, category: 'system', tier: 'core' },
  // Chromium rendering and app-wide motion. Neither had an honest home:
  // Animations lived under Board > Window despite toggling .no-motion on
  // <html>, and graphics acceleration (Sentry DESKTOP-18/DESKTOP-W) had
  // nowhere at all. Core rather than Advanced because Advanced is opt-in
  // subsystems (Dictation, Knowledge Graph, MCP Server, Browser automation, Mobile), and
  // because a recovery toast sends users straight here.
  { id: 'performance', label: msg`Performance`, category: 'system', tier: 'core' },
  { id: 'hotkeys', label: msg`Hotkeys`, category: 'system', tier: 'core' },
  { id: 'notifications', label: msg`Notifications`, category: 'system', tier: 'core' },
  // Last in the Core group (task #1064, the owner's call): a setting people change once. Its
  // Languages icon is the one a reader who cannot read the rest still finds at the group's foot.
  { id: 'language', label: msg`Language`, category: 'system', tier: 'core' },
  // -- Shared settings: Advanced tier --
  // First in the tier: the opt-in subsystem most likely to be opened. Its
  // Automation agent answers every automation's Condition, so a user setting up
  // a Code Review loop lands here before any workflow exists.
  { id: 'workflows', label: msg`Workflows`, category: 'system', tier: 'advanced' },
  { id: 'dictation', label: msg`Dictation`, category: 'system', tier: 'advanced' },
  // Every card here serves the Knowledge Graph; the index also feeds Quick Find
  // and `kangentic_search`.
  { id: 'knowledgeGraph', label: msg`Knowledge Graph`, category: 'system', tier: 'advanced' },
  { id: 'mcpServer', label: msg`MCP Server`, category: 'system', tier: 'advanced' },
  { id: 'browserAutomation', label: msg`Browser automation`, category: 'system', tier: 'advanced' },
  // What agents save to the project (#1370): global, a choice about this computer's disk.
  { id: 'artifacts', label: msg`Artifacts`, category: 'system', tier: 'advanced' },
  { id: 'mobile', label: msg`Mobile Devices`, category: 'system', tier: 'advanced' },
  // A host serves every project and must be addable with no project open, so this is a system tab (#913).
  { id: 'ssh', label: msg`SSH`, category: 'system', tier: 'advanced' },
  // -- Shared settings: Other tier --
  { id: 'privacy', label: msg`Privacy`, category: 'system', tier: 'other' },
  { id: 'developer', label: msg`Developer`, category: 'system', tier: 'other' },
];
