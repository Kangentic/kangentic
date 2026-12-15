import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cliRun = vi.hoisted(() => ({ runClaudeCli: vi.fn(async (..._runArguments: unknown[]): Promise<string> => '') }));
// Only the plan-check cases below run the CLI; every other case here reads and writes files.
vi.mock('../../src/main/agent/adapters/claude/cli-run', () => ({ runClaudeCli: cliRun.runClaudeCli }));

import {
  CLAUDE_ACCOUNT_SUPPORT,
  claudePlanDisplayName,
  claudeSettingsParts,
  claudeUserConfigParts,
  deriveClaudeAccountState,
  deriveClaudeSettings,
  parseClaudeAuthStatus,
  parseClaudePlanCheck,
  parseSettingsText,
} from '../../src/main/agent/adapters/claude/accounts';
import { openReadBlockingRename } from '../../src/main/open-reads';
import { provisionAccountFolder } from '../../src/main/accounts/account-folder';
import { PlanCheckError, type PlanCheck } from '../../src/main/accounts/account-support';
import { parseKeyFileText } from '../../src/main/accounts/key-file';

type ClaudeState = Record<string, unknown> & {
  mcpServers: Record<string, Record<string, unknown>>;
  projects: Record<string, Record<string, unknown> & { mcpServers: Record<string, unknown>; allowedTools: string[] }>;
};

/** A state file in the shape Claude writes, every personal value replaced. */
function realisticState(): ClaudeState {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'claude-json-realistic.json'), 'utf8')) as ClaudeState;
}

const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'claude-settings-realistic.json');

/** A settings file in the shape Claude writes, every personal value replaced. */
function realisticSettingsText(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
}

const SITE = 'C:/Users/dev/Documents/GitHub/site';
const OTHER_APP = 'C:/Users/dev/Documents/GitHub/other-app';

describe('deriveClaudeAccountState', () => {
  it('shares onboarding, trust and MCP servers but never the login, caches or the boot canary', () => {
    const source = {
      hasCompletedOnboarding: true,
      oauthAccount: { emailAddress: 'one@example.com' },
      userID: 'default-user',
      cachedUsageUtilization: { five: 1 },
      fullscreenBootPending: { 1234: true },
      projects: { 'C:/repo': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } },
      mcpServers: { shared: { command: 'npx' } },
    };
    const current = {
      oauthAccount: { emailAddress: 'two@example.com' },
      userID: 'account-user',
      projects: { 'C:/own': { hasTrustDialogAccepted: true }, 'C:/repo': { hasTrustDialogAccepted: true } },
      mcpServers: { mine: { command: 'node' } },
    };
    const next = deriveClaudeAccountState(source, current);
    expect(next.oauthAccount).toEqual({ emailAddress: 'two@example.com' });
    expect(next.userID).toBe('account-user');
    expect(next.cachedUsageUtilization).toBeUndefined();
    expect(next.fullscreenBootPending).toBeUndefined();
    expect(next.hasCompletedOnboarding).toBe(true);
    expect(next.projects).toEqual({
      'C:/own': { hasTrustDialogAccepted: true },
      'C:/repo': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] },
    });
    expect(next.mcpServers).toEqual({ mine: { command: 'node' }, shared: { command: 'npx' } });
  });

  it('keeps a folder trusted in the account even when the default home has not trusted it', () => {
    const next = deriveClaudeAccountState(
      { projects: { 'C:/repo': { hasTrustDialogAccepted: false } } },
      { projects: { 'C:/repo': { hasTrustDialogAccepted: true } } },
    );
    expect(next.projects).toEqual({ 'C:/repo': { hasTrustDialogAccepted: true } });
  });

  // `{ ...own, ...home }` alone kept a server the home removed in every account for good.
  it('drops a user-scope server the home removed, its last one included, and keeps the account\'s own', () => {
    const current = { mcpServers: { shared: { command: 'npx' }, mine: { command: 'node' } } };
    const removedFromHome = new Set(Object.keys(claudeUserConfigParts({ mcpServers: { shared: { command: 'npx' } } })));

    const stillHasOthers = deriveClaudeAccountState({ mcpServers: { other: { command: 'uvx' } } }, current, { removedFromHome });
    expect(stillHasOthers.mcpServers).toEqual({ mine: { command: 'node' }, other: { command: 'uvx' } });

    // The home's last server: its file has no `mcpServers` left for the merge to visit.
    const hasNoneLeft = deriveClaudeAccountState({ numStartups: 3 }, current, { removedFromHome });
    expect(hasNoneLeft.mcpServers).toEqual({ mine: { command: 'node' } });
    expect(current.mcpServers).toEqual({ shared: { command: 'npx' }, mine: { command: 'node' } });
  });

  // The guard is "the home holds this key", not "the account trusted it": the re-add loop only
  // restores a folder whose account copy is trusted, so a folder both files hold and the account
  // never trusted survives only through the guard.
  it('keeps a Kangentic-made folder both files hold, whether or not the account trusted it, and names nothing discarded', () => {
    const worktree = 'C:/Users/dev/site/.kangentic/worktrees/task-1';
    const discardedParts = new Set<string>();
    const next = deriveClaudeAccountState(
      { projects: { [worktree]: { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } } },
      { projects: { [worktree]: { allowedTools: ['Bash(npm test)'] } } },
      { removedFromHome: new Set(), discardedParts },
    );
    expect(Object.keys(next.projects as Record<string, unknown>)).toEqual([worktree]);
    expect(discardedParts.size).toBe(0);
  });

  it('names the parts of a Kangentic-made folder it drops because the home no longer holds it', () => {
    const worktree = 'C:/Users/dev/site/.kangentic/worktrees/task-1';
    const discardedParts = new Set<string>();
    const next = deriveClaudeAccountState(
      { projects: { 'C:/Users/dev/site': { hasTrustDialogAccepted: true } } },
      { projects: { [worktree]: { allowedTools: ['Bash(npm test)'] } } },
      { removedFromHome: new Set(), discardedParts },
    );
    expect(Object.keys(next.projects as Record<string, unknown>)).toEqual(['C:/Users/dev/site']);
    expect(discardedParts.size).toBeGreaterThan(0);
  });
});

// What decides whether a replaced change is reported. Too little and a lost `claude mcp add` goes
// unsaid; too much and every spawn reports, since Claude rewrites this file on every run.
describe('claudeUserConfigParts', () => {
  const baseline = JSON.stringify(claudeUserConfigParts(realisticState()));

  function changesParts(change: (state: ClaudeState) => void): boolean {
    const state = realisticState();
    change(state);
    return JSON.stringify(claudeUserConfigParts(state)) !== baseline;
  }

  it('names what a user configures: servers at both scopes, each folder\'s approvals, the global config keys', () => {
    expect(changesParts((state) => { state.mcpServers.context7.command = 'uvx'; })).toBe(true);
    expect(changesParts((state) => { state.mcpServers.docs = { type: 'stdio', command: 'npx' }; })).toBe(true);
    expect(changesParts((state) => { state.projects[SITE].mcpServers['e2e-browser'] = { type: 'stdio', command: 'bunx' }; })).toBe(true);
    expect(changesParts((state) => { state.projects[OTHER_APP].mcpServers.docs = { type: 'stdio', command: 'npx' }; })).toBe(true);
    expect(changesParts((state) => { state.projects[SITE].allowedTools.push('Bash(npm test)'); })).toBe(true);
    expect(changesParts((state) => { state.projects[OTHER_APP].enabledMcpjsonServers = ['docs']; })).toBe(true);
    expect(changesParts((state) => { state.projects[OTHER_APP].disabledMcpjsonServers = ['docs']; })).toBe(true);
    expect(changesParts((state) => { state.projects[OTHER_APP].disabledMcpServers = ['docs']; })).toBe(true);
    // Keys Claude's settings reference lists as stored in this file.
    expect(changesParts((state) => { state.autoConnectIde = true; })).toBe(true);
    expect(changesParts((state) => { state.diffTool = 'terminal'; })).toBe(true);
  });

  // Each of these differed between an account folder and the home after one session on
  // Claude Code 2.1.328, with nothing changed by hand.
  it('names nothing Claude writes by itself in a session', () => {
    for (const key of ['numStartups', 'tipsHistory', 'tipLifetimeShownCounts', 'closedIssuesLastChecked', 'githubRepoPaths', 'lastReleaseNotesSeen', 'lastClawdEntranceVersion', 'groveChoiceSeenAt']) {
      expect(changesParts((state) => { state[key] = 'changed in a session'; }), key).toBe(false);
    }
    expect(changesParts((state) => {
      Object.assign(state.projects[SITE], { lastCost: 9.87, lastSessionId: 'another', lastGracefulShutdown: true, lastVersionBase: '2.1.328', history: [], projectOnboardingSeenCount: 2 });
    })).toBe(false);
    // Trust is merged by the derive itself, and a folder only the account has is never replaced.
    expect(changesParts((state) => { state.projects[OTHER_APP].hasTrustDialogAccepted = false; })).toBe(false);
  });

  // Kangentic's trust step approves its own server in every folder it spawns in. On the machine
  // this was measured on that was 6,146 of 6,643 folders, and it made the record 1.4 MB.
  it('leaves out the server Kangentic itself approves in every folder, and keeps one a user approved beside it', () => {
    expect(claudeUserConfigParts({ projects: { [SITE]: { enabledMcpjsonServers: ['kangentic'] } } })).toEqual({});
    const withApproval = claudeUserConfigParts({ projects: { [SITE]: { enabledMcpjsonServers: ['kangentic', 'docs'] } } });
    expect(Object.values(withApproval)).toEqual([['docs']]);
    // Turning that server off in a folder is a person's choice, and stays a part.
    expect(Object.values(claudeUserConfigParts({ projects: { [SITE]: { disabledMcpjsonServers: ['kangentic'] } } }))).toEqual([['kangentic']]);
  });

  it('reads a list in another order as the same list, and an empty list or map as nothing', () => {
    const inOrder = claudeUserConfigParts({ projects: { [SITE]: { allowedTools: ['Bash(npm test)', 'Bash(npm run build)'] } } });
    const reversed = claudeUserConfigParts({ projects: { [SITE]: { allowedTools: ['Bash(npm run build)', 'Bash(npm test)'] } } });
    expect(reversed).toEqual(inOrder);
    // Thousands of folders nobody configured cost the record nothing.
    expect(claudeUserConfigParts({ mcpServers: {}, projects: { [SITE]: { allowedTools: [], mcpServers: {}, enabledMcpjsonServers: [], history: [{ display: 'x' }] } } })).toEqual({});
  });
});

describe('claudeSettingsParts and deriveClaudeSettings', () => {
  it('makes each variable, plugin and permission rule its own part, and an empty map one part', () => {
    expect(claudeSettingsParts({
      model: 'opus',
      env: { FIRST: '1' },
      enabledPlugins: {},
      permissions: { allow: ['Bash(ls)', 'Read(//c/x/**)'], deny: [], defaultMode: 'auto' },
    })).toEqual({
      model: 'opus',
      'env/FIRST': '1',
      enabledPlugins: {},
      'permissions/allow/Bash(ls)': true,
      'permissions/allow/Read(//c/x/**)': true,
      'permissions/deny': [],
      'permissions/defaultMode': 'auto',
    });
  });

  it('keeps a rule list that holds something other than a rule whole, so nothing in it is rewritten as text', () => {
    expect(claudeSettingsParts({ permissions: { allow: ['Bash(ls)', 3] } })).toEqual({
      'permissions/allow': ['Bash(ls)', 3],
    });
  });

  it('builds the home\'s settings when nothing is the account\'s own', () => {
    const source = { model: 'opus', permissions: { allow: ['Bash(ls)'] } };
    expect(deriveClaudeSettings(source, { model: 'sonnet' }, { removedFromHome: new Set() })).toEqual(source);
  });

  it('keeps the account\'s own parts over the home\'s, rules after the home\'s', () => {
    const source = { model: 'opus', permissions: { allow: ['Bash(ls)'], defaultMode: 'default' }, theme: 'dark' };
    const current = { model: 'sonnet', permissions: { allow: ['Bash(ls)', 'Read(//c/x/**)'], defaultMode: 'default' } };
    const accountOwnParts = new Set(['model', 'permissions/allow/Read(//c/x/**)', 'theme']);

    expect(deriveClaudeSettings(source, current, { removedFromHome: new Set(), accountOwnParts })).toEqual({
      model: 'sonnet',
      permissions: { allow: ['Bash(ls)', 'Read(//c/x/**)'], defaultMode: 'default' },
    });
  });

  it('keeps an account-changed defaultMode beside the rules the home added', () => {
    const source = { permissions: { allow: ['Bash(ls)', 'Bash(git status)'], defaultMode: 'default' } };
    const current = { permissions: { allow: ['Bash(ls)'], defaultMode: 'auto' } };
    const accountOwnParts = new Set(['permissions/defaultMode']);

    expect(deriveClaudeSettings(source, current, { removedFromHome: new Set(), accountOwnParts })).toEqual({
      permissions: { allow: ['Bash(ls)', 'Bash(git status)'], defaultMode: 'auto' },
    });
  });

  it('drops a rule the account removed, even the only one of its list', () => {
    const source = { permissions: { allow: ['Bash(ls)'], defaultMode: 'default' } };
    const current = { permissions: { defaultMode: 'default' } };
    const accountOwnParts = new Set(['permissions/allow/Bash(ls)']);

    expect(deriveClaudeSettings(source, current, { removedFromHome: new Set(), accountOwnParts })).toEqual({
      permissions: { defaultMode: 'default' },
    });
  });

  it('round trips a plugin whose id holds a slash as one key', () => {
    const source = { enabledPlugins: { 'docs@market': true } };
    const current = { enabledPlugins: { 'docs@market': true, 'tool@market/sub': true } };
    const accountOwnParts = new Set(['enabledPlugins/tool@market/sub']);

    expect(deriveClaudeSettings(source, current, { removedFromHome: new Set(), accountOwnParts })).toEqual({
      enabledPlugins: { 'docs@market': true, 'tool@market/sub': true },
    });
  });

  it('writes a rule the source lists twice once when the account has parts of its own', () => {
    const source = { permissions: { allow: ['Bash(ls)', 'Bash(ls)', 'Bash(git status)'] } };
    const current = { model: 'sonnet' };
    const accountOwnParts = new Set(['model']);

    expect(deriveClaudeSettings(source, current, { removedFromHome: new Set(), accountOwnParts })).toEqual({
      permissions: { allow: ['Bash(ls)', 'Bash(git status)'] },
      model: 'sonnet',
    });
  });

  it('reads a settings file of a realistic shape into parts, whole where a value is not a list of rules or a map of entries', () => {
    const parts = claudeSettingsParts(realisticSettingsText());
    const names = Object.keys(parts);

    expect(parts['permissions/additionalDirectories']).toEqual(['../shared-docs/']);
    expect(parts['permissions/defaultMode']).toBe('auto');
    expect(parts).toHaveProperty('hooks');
    expect(parts).toHaveProperty('modelSettings');
    expect(parts).toHaveProperty('statusLine');
    expect(parts).toHaveProperty('autoMode');
    expect(names.filter((name) => name.startsWith('permissions/allow/'))).toHaveLength(6);
    expect(parts).toHaveProperty(['permissions/deny/Read(./.env)'], true);
    expect(parts).toHaveProperty(['permissions/ask/Bash(git push:*)'], true);
    expect(parts['env/EXAMPLE_FLAG']).toBe('1');
    expect(parts['env/EXAMPLE_PATH']).toBe('/opt/example/bin');
    expect(parts['enabledPlugins/docs-helper@example-market']).toBe(true);
    expect(parts['enabledPlugins/lint-helper@example-market']).toBe(false);
    for (const whole of ['permissions', 'env', 'enabledPlugins', 'permissions/allow', 'hooks/Stop', 'modelSettings/claude-haiku-4-5']) {
      expect(names).not.toContain(whole);
    }
  });
});

describe('parseSettingsText', () => {
  it.each(['[]', '3', '"x"', 'null', '{"model": "op', 'not json'])('gives nothing for %s', (text) => {
    expect(parseSettingsText(text)).toBeNull();
  });

  it('reads an empty object, and one saved with a byte order mark', () => {
    // Built from its code: an invisible character typed into the source is one an editor can drop.
    const byteOrderMark = String.fromCharCode(0xfeff);
    expect(parseSettingsText('{}')).toEqual({});
    expect(parseSettingsText(`${byteOrderMark}{"theme":"dark"}`)).toEqual({ theme: 'dark' });
  });
});

// The same rules through the real entries Claude declares, in a temp home.
describe('a Claude account folder refreshed from the home', () => {
  let root: string;
  let home: string;
  let account: string;

  const provision = () => provisionAccountFolder({ accountFolder: account, defaultHome: home, entries: CLAUDE_ACCOUNT_SUPPORT.sharedEntries });
  const readAccountState = (): ClaudeState => JSON.parse(fs.readFileSync(path.join(account, '.claude.json'), 'utf8')) as ClaudeState;
  const writeAccountState = (state: ClaudeState): void => fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify(state, null, 2));
  const writeHomeState = (state: Record<string, unknown>): void => fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(state, null, 2));
  const problemsOf = async (): Promise<Array<{ entry: string; code: string }>> => (await provision()).problems.map(({ entry, code }) => ({ entry, code }));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-claude-account-'));
    home = path.join(root, 'home');
    account = path.join(root, 'accounts', 'claude', '2');
    fs.mkdirSync(home, { recursive: true });
    writeHomeState(realisticState());
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports a local-scope server added from the account in a folder both files have, and not a session\'s own writes', async () => {
    expect(await problemsOf()).toEqual([]);
    // One session on the account: Claude bumps its counters and the folder's last-run numbers.
    const afterSession = readAccountState();
    Object.assign(afterSession, { numStartups: 213, lastReleaseNotesSeen: '2.1.328' });
    Object.assign(afterSession.projects[SITE], { lastCost: 3.21, lastSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    writeAccountState(afterSession);
    expect(await problemsOf()).toEqual([]);

    // `claude mcp add`, at its default local scope, from a session on the account.
    const withServer = readAccountState();
    withServer.projects[SITE].mcpServers.docs = { type: 'stdio', command: 'npx', args: ['docs-mcp'] };
    writeAccountState(withServer);

    expect(await problemsOf()).toEqual([{ entry: '.claude.json', code: 'change-replaced' }]);
    expect(readAccountState().projects[SITE].mcpServers).toEqual(realisticState().projects[SITE].mcpServers);
    expect(await problemsOf()).toEqual([]);
  });

  it('takes a user-scope server out of the account once the home removes it, and keeps one added on the account', async () => {
    await provision();
    const withOwn = readAccountState();
    withOwn.mcpServers.mine = { type: 'stdio', command: 'node' };
    writeAccountState(withOwn);
    expect(readAccountState().mcpServers).toHaveProperty('context7');
    const withoutServers: Record<string, unknown> = realisticState();
    delete withoutServers.mcpServers;
    writeHomeState(withoutServers);

    expect(await problemsOf()).toEqual([]);
    expect(readAccountState().mcpServers).toEqual({ mine: { type: 'stdio', command: 'node' } });
  });

  // Kangentic trusts every worktree in the home first, and each refresh merged the home's folders
  // into the account's own. An entry dropped from one file came back from the other: a sweep of
  // 6,456 dead worktree entries was undone ten minutes later (task #1190).
  it('drops a worktree entry the home no longer holds, and keeps a folder that is not Kangentic\'s', async () => {
    const worktree = 'C:/Users/dev/Documents/GitHub/site/.kangentic/worktrees/task-1';
    const preview = 'C:/Users/dev/kangentic/.kangentic/data/preview-projects/project-1';
    const userOnAccount = 'C:/Users/dev/scratch';
    const withWorktrees = realisticState();
    for (const folder of [worktree, preview]) {
      withWorktrees.projects[folder] = { hasTrustDialogAccepted: true, mcpServers: {}, allowedTools: [] };
    }
    writeHomeState(withWorktrees);
    await provision();
    const onAccount = readAccountState();
    onAccount.projects[userOnAccount] = { hasTrustDialogAccepted: true, mcpServers: {}, allowedTools: [] };
    writeAccountState(onAccount);
    expect(Object.keys(readAccountState().projects)).toEqual(expect.arrayContaining([worktree, preview]));

    // The worktree went on Done, so its entry left the home. The preview is still open.
    delete withWorktrees.projects[worktree];
    writeHomeState(withWorktrees);
    await provision();
    await provision();

    const folders = Object.keys(readAccountState().projects);
    expect(folders).not.toContain(worktree);
    expect(folders).toEqual(expect.arrayContaining([preview, userOnAccount, SITE, OTHER_APP]));
  });

  // A worktree's entry inherits its project's approved `.mcp.json` servers (`applyFolderTrust`),
  // which are user parts. Dropping a dead folder's entry is no change of the account's replaced.
  it('reports nothing when it drops a worktree entry that carries approved servers', async () => {
    const shared = 'C:/Users/dev/Documents/GitHub/site/.kangentic/worktrees/shared';
    const accountOnly = 'C:/Users/dev/Documents/GitHub/site/.kangentic/worktrees/account-only';
    const withServers = { hasTrustDialogAccepted: true, mcpServers: {}, allowedTools: ['Bash(npm test)'], enabledMcpjsonServers: ['kangentic', 'docs'] };
    const withWorktree = realisticState();
    withWorktree.projects[shared] = { ...withServers };
    writeHomeState(withWorktree);
    expect(await problemsOf()).toEqual([]);
    // The home's copy of this one went before this change shipped; the account kept its own.
    const onAccount = readAccountState();
    onAccount.projects[accountOnly] = { ...withServers };
    writeAccountState(onAccount);

    delete withWorktree.projects[shared];
    writeHomeState(withWorktree);

    expect(await problemsOf()).toEqual([]);
    const folders = Object.keys(readAccountState().projects);
    expect(folders).not.toContain(shared);
    expect(folders).not.toContain(accountOnly);
    expect(await problemsOf()).toEqual([]);
  });

  it('keeps every worktree entry when the home file holds no folders to judge by', async () => {
    const worktree = 'C:/Users/dev/Documents/GitHub/site/.kangentic/worktrees/task-1';
    const withWorktree = realisticState();
    withWorktree.projects[worktree] = { hasTrustDialogAccepted: true, mcpServers: {}, allowedTools: [] };
    writeHomeState(withWorktree);
    await provision();

    // Caught mid-write, then rewritten with no `projects` at all.
    fs.writeFileSync(path.join(home, '.claude.json'), '{"numStartups": 3');
    await provision();
    writeHomeState({ numStartups: 3 });
    await provision();

    expect(Object.keys(readAccountState().projects)).toContain(worktree);
  });

  const readAccountSettings = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(account, 'settings.json'), 'utf8')) as Record<string, unknown>;
  const writeSettings = (folder: string, settings: Record<string, unknown>): void => {
    fs.writeFileSync(path.join(folder, 'settings.json'), JSON.stringify(settings, null, 2));
  };

  it('keeps a setting changed on the account until the home changes it too, then reports it', async () => {
    writeSettings(home, { theme: 'dark' });
    await provision();
    // A status line saved from a session on the account.
    writeSettings(account, { theme: 'dark', statusLine: { type: 'command', command: 'status.sh' } });

    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings().statusLine).toEqual({ type: 'command', command: 'status.sh' });

    writeSettings(home, { theme: 'dark', statusLine: { type: 'command', command: 'home-status.sh' } });

    expect(await problemsOf()).toEqual([{ entry: 'settings.json', code: 'change-replaced' }]);
    expect(readAccountSettings().statusLine).toEqual({ type: 'command', command: 'home-status.sh' });
  });

  // Measured on Claude Code 2.1.332: a start on a config folder rewrote these two by itself.
  it('keeps what Claude migrates in the account\'s settings at start, and reports nothing', async () => {
    writeSettings(home, { model: 'claude-opus-4-1', theme: 'dark' });
    await provision();
    writeSettings(account, { model: 'opus', skipDangerousModePermissionPrompt: true, theme: 'dark' });

    expect(await problemsOf()).toEqual([]);
    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({ model: 'opus', skipDangerousModePermissionPrompt: true, theme: 'dark' });
  });

  it('keeps a permission rule, a plugin and a variable added on each side', async () => {
    writeSettings(home, { permissions: { allow: ['Bash(npm test)'] }, enabledPlugins: { 'docs@market': true }, env: { HOME_VAR: '1' } });
    await provision();
    writeSettings(account, {
      permissions: { allow: ['Bash(npm test)', 'Read(//c/notes/**)'] },
      enabledPlugins: { 'docs@market': true, 'lint@market': true },
      env: { HOME_VAR: '1', ACCOUNT_VAR: '2' },
    });
    writeSettings(home, {
      permissions: { allow: ['Bash(npm test)', 'Bash(git status)'] },
      enabledPlugins: { 'docs@market': true, 'deploy@market': false },
      env: { HOME_VAR: '1', SHARED: '3' },
    });

    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({
      permissions: { allow: ['Bash(npm test)', 'Bash(git status)', 'Read(//c/notes/**)'] },
      enabledPlugins: { 'docs@market': true, 'deploy@market': false, 'lint@market': true },
      env: { HOME_VAR: '1', SHARED: '3', ACCOUNT_VAR: '2' },
    });
  });

  it('reads a home settings file saved with a byte order mark', async () => {
    // Built from its code: an invisible character typed into the source is one an editor can drop.
    const byteOrderMark = String.fromCharCode(0xfeff);
    fs.writeFileSync(path.join(home, 'settings.json'), `${byteOrderMark}{"theme":"dark"}`);
    await provision();
    fs.writeFileSync(path.join(home, 'settings.json'), `${byteOrderMark}{"theme":"light"}`);

    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({ theme: 'light' });
  });

  it('leaves a link at the account\'s settings file in place and says so', async (context) => {
    writeSettings(home, { theme: 'dark' });
    const elsewhere = path.join(root, 'elsewhere-settings.json');
    fs.writeFileSync(elsewhere, '{"theme":"mine"}');
    fs.mkdirSync(account, { recursive: true });
    try {
      fs.symlinkSync(elsewhere, path.join(account, 'settings.json'), 'file');
    } catch (error) {
      // A Windows run without the symlink right cannot make a file link; Linux CI covers this.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      context.skip('no symlink right on this run');
    }

    expect(await problemsOf()).toContainEqual({ entry: 'settings.json', code: 'user-owned' });
    expect(fs.lstatSync(path.join(account, 'settings.json')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('{"theme":"mine"}');
  });

  it('round trips a settings file of a realistic shape, and keeps a theme the account changed', async () => {
    const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');
    fs.writeFileSync(path.join(home, 'settings.json'), fixtureText);
    expect(await problemsOf()).toEqual([]);
    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual(realisticSettingsText());

    writeSettings(account, { ...realisticSettingsText(), theme: 'light' });

    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({ ...realisticSettingsText(), theme: 'light' });
    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({ ...realisticSettingsText(), theme: 'light' });
  });

  it.each([
    ['gone', (): void => fs.rmSync(path.join(account, 'settings.json'))],
    ['emptied to an empty object', (): void => fs.writeFileSync(path.join(account, 'settings.json'), '{}')],
    ['corrupted', (): void => fs.writeFileSync(path.join(account, 'settings.json'), '{"theme": "li')],
  ])('writes the home\'s settings back, reporting nothing, when the account\'s file is %s', async (_name, damage) => {
    writeSettings(home, { theme: 'dark', model: 'opus' });
    await provision();
    writeSettings(account, { theme: 'light', model: 'opus' });
    expect(await problemsOf()).toEqual([]);
    damage();

    expect(await problemsOf()).toEqual([]);
    expect(readAccountSettings()).toEqual({ theme: 'dark', model: 'opus' });
  });

  it('keeps key bindings a whole copy, replaced and reported', async () => {
    fs.writeFileSync(path.join(home, 'keybindings.json'), '{"bindings":[]}');
    await provision();
    fs.writeFileSync(path.join(account, 'keybindings.json'), '{"bindings":[{"key":"ctrl+k"}]}');

    expect(await problemsOf()).toEqual([{ entry: 'keybindings.json', code: 'change-replaced' }]);
    expect(fs.readFileSync(path.join(account, 'keybindings.json'), 'utf8')).toBe('{"bindings":[]}');
  });

  it('keeps a CLAUDE.md the account wrote aside when the home gains one', async () => {
    await provision();
    fs.writeFileSync(path.join(account, 'CLAUDE.md'), 'a memory saved from the account\n');
    expect(await problemsOf()).toEqual([]);
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'the memory in the home\n');

    expect(await problemsOf()).toEqual([{ entry: 'CLAUDE.md', code: 'kept-aside' }]);
    const aside = fs.readdirSync(account).filter((name) => name.startsWith('CLAUDE.md.kangentic-kept'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(account, aside[0]), 'utf8')).toBe('a memory saved from the account\n');
  });
});

describe('parseClaudeAuthStatus', () => {
  it('reads the signed-in email and plan, never a token', () => {
    const identity = parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com', subscriptionType: 'max' }));
    expect(identity).toEqual({ signedIn: true, email: 'dev@example.com', orgId: null, plan: 'Max', hasSubscription: true });
  });

  // With the email the org id names one login, so one email in two organizations is two accounts.
  it('reads the org id the CLI reports with the email', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email: 'dev@example.com', orgId: 'org-a', subscriptionType: 'max' }))?.orgId).toBe('org-a');
  });

  it('prefers the plan tier when the CLI reports one', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email: 'dev@example.com', subscriptionType: 'max', planTier: 'ultra' }))?.plan).toBe('Ultra');
  });

  it('writes a plan tier with a multiplier as words', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email: 'dev@example.com', planTier: 'max_20x' }))?.plan).toBe('Max 20x');
  });

  it('reads a signed-out answer as signed out', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false }))?.signedIn).toBe(false);
  });

  // No answer is not a signed-out answer: reading it as one parked a working account at the
  // bottom of Automatic until the Accounts tab was opened.
  it.each(['not json', '', '[]', 'null', '{}', '{"error":"x"}', '{"loggedIn":"false"}'])('gives no identity for output that is not the CLI answer (%j)', (output) => {
    expect(parseClaudeAuthStatus(output)).toBeNull();
  });

  // Captured from `claude auth status` on 2.1.327 with every personal value replaced: a signed-in
  // home, and an empty home that exits 1 and still prints its answer.
  it('reads both real-shape answers', () => {
    const captured = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'claude-auth-status.json'), 'utf8')) as { signedIn: unknown; signedOut: unknown };
    expect(parseClaudeAuthStatus(JSON.stringify(captured.signedIn))).toEqual({
      signedIn: true, email: 'dev@example.com', orgId: '00000000-0000-4000-8000-000000000000', plan: 'Max 20x', hasSubscription: true,
    });
    expect(parseClaudeAuthStatus(JSON.stringify(captured.signedOut))).toEqual({ signedIn: false, email: null, orgId: null, plan: null, hasSubscription: null });
  });

  it('reports a signed-in account with no plan as having no subscription', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com' }))?.hasSubscription).toBe(false);
  });
});

describe('claudePlanDisplayName', () => {
  it('reads the plan name Claude keeps for the account, and nothing from a file without one', () => {
    expect(claudePlanDisplayName({ oauthAccount: { planDisplayName: 'Ultra', organizationRateLimitTier: 'default_claude_max_20x' } })).toBe('Ultra');
    expect(claudePlanDisplayName({ oauthAccount: { planDisplayName: '' } })).toBeNull();
    expect(claudePlanDisplayName({ oauthAccount: {} })).toBeNull();
    expect(claudePlanDisplayName({})).toBeNull();
    expect(claudePlanDisplayName('not an object')).toBeNull();
  });
});

describe('parseKeyFileText', () => {
  it('keeps the allowed names in file order and ignores comments, blanks and other names', () => {
    const contents = parseKeyFileText("# work account\nexport OPENAI_API_KEY='sk-1'\nOTHER=2\n\nANTHROPIC_API_KEY=\"sk-2\"\nOPENAI_API_KEY=\n", ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
    expect(contents.names).toEqual(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
    expect(contents.values).toEqual({ OPENAI_API_KEY: 'sk-1', ANTHROPIC_API_KEY: 'sk-2' });
  });

  it('takes every name under an allowed prefix, and no other', () => {
    const contents = parseKeyFileText('QWEN_CUSTOM_API_KEY_OPENAI_HOST_1a2b=sk-3\nQWEN_HOME=/elsewhere\nOTHER=1\n', ['OPENAI_API_KEY', 'QWEN_CUSTOM_API_KEY_*']);
    expect(contents.values).toEqual({ QWEN_CUSTOM_API_KEY_OPENAI_HOST_1a2b: 'sk-3' });
  });
});

/** A refused check turn's JSON as `claude -p --output-format json` prints it (the measured shape, one field changed per case). */
function refusedResult(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'result',
    is_error: true,
    api_error_status: 403,
    api_error_code: 'oauth_not_allowed_for_organization',
    api_error_type: 'permission_error',
    result: 'Claude Code can\'t use your Claude subscription, usually because a payment is past due.',
    ...overrides,
  });
}

describe('parseClaudePlanCheck corners', () => {
  it('gives no answer for a 403 permission error that carries no refusal code', () => {
    const withoutCode = JSON.parse(refusedResult()) as Record<string, unknown>;
    delete withoutCode.api_error_code;
    expect(parseClaudePlanCheck(JSON.stringify(withoutCode))).toBeNull();
    // A code that is not one of the measured two is no refusal either.
    expect(parseClaudePlanCheck(refusedResult({ api_error_code: 'model_not_enabled' }))).toBeNull();
  });

  it('cuts a refusal text over 300 characters to 297 plus three dots', () => {
    const check = parseClaudePlanCheck(refusedResult({ result: 'A'.repeat(400) }));
    expect(check).toEqual({ outcome: 'refused', text: `${'A'.repeat(297)}...` });
    expect((check as { text: string }).text).toHaveLength(300);
  });

  it('keeps a refusal text of exactly 300 characters whole', () => {
    const sentence = `${'B'.repeat(299)}.`;
    expect(parseClaudePlanCheck(refusedResult({ result: sentence }))).toEqual({ outcome: 'refused', text: sentence });
  });

  it('ends a first sentence that has no final stop with one', () => {
    expect(parseClaudePlanCheck(refusedResult({ result: 'Your plan has lapsed' }))).toEqual({ outcome: 'refused', text: 'Your plan has lapsed.' });
  });

  it('drops the advice and the link after the separator', () => {
    expect(parseClaudePlanCheck(refusedResult({ result: 'Your plan has lapsed · Renew at https://example.com/billing' }))).toEqual({
      outcome: 'refused',
      text: 'Your plan has lapsed.',
    });
  });

  it('refuses with no text when the result holds no words', () => {
    expect(parseClaudePlanCheck(refusedResult({ result: '   ' }))).toEqual({ outcome: 'refused', text: null });
    expect(parseClaudePlanCheck(refusedResult({ result: 42 }))).toEqual({ outcome: 'refused', text: null });
  });
});

describe('Claude\'s plan check turn', () => {
  const ACCOUNT_FOLDER = '/mock/accounts/claude/2';
  const CLI_PATH = '/mock/bin/claude';

  function checkPlan(home: string | null): Promise<PlanCheck> {
    const check = CLAUDE_ACCOUNT_SUPPORT.kind === 'folder' ? CLAUDE_ACCOUNT_SUPPORT.checkPlan : undefined;
    if (!check) throw new Error('Claude declares no plan check');
    return check(CLI_PATH, home);
  }

  beforeEach(() => {
    cliRun.runClaudeCli.mockReset();
  });

  it('runs one short json turn that keeps no session, on the account\'s home', async () => {
    cliRun.runClaudeCli.mockResolvedValue(JSON.stringify({ type: 'result', is_error: false, result: 'Hello' }));

    await expect(checkPlan(ACCOUNT_FOLDER)).resolves.toEqual({ outcome: 'answered' });

    expect(cliRun.runClaudeCli).toHaveBeenCalledTimes(1);
    expect(cliRun.runClaudeCli).toHaveBeenCalledWith(
      CLI_PATH,
      ['-p', 'hi', '--output-format', 'json', '--no-session-persistence', '--safe-mode'],
      60_000,
      { CLAUDE_CONFIG_DIR: ACCOUNT_FOLDER },
    );
  });

  it('runs on the CLI\'s own home when the account has no folder', async () => {
    cliRun.runClaudeCli.mockResolvedValue(JSON.stringify({ type: 'result', is_error: false, result: 'Hello' }));
    await checkPlan(null);
    expect(cliRun.runClaudeCli.mock.calls[0][3]).toBeUndefined();
  });

  it('reads the refusal a non-zero exit printed on stdout as refused', async () => {
    cliRun.runClaudeCli.mockRejectedValue(Object.assign(new Error('Command failed: exit 1'), { stdout: refusedResult() }));

    await expect(checkPlan(ACCOUNT_FOLDER)).resolves.toEqual({
      outcome: 'refused',
      text: 'Claude Code can\'t use your Claude subscription, usually because a payment is past due.',
    });
  });

  it('throws a plan check error, not a refusal, when the run was killed even though its stdout reads refused', async () => {
    cliRun.runClaudeCli.mockRejectedValue(Object.assign(new Error('timed out'), { killed: true, stdout: refusedResult() }));

    await expect(checkPlan(ACCOUNT_FOLDER)).rejects.toBeInstanceOf(PlanCheckError);
  });

  it('throws a plan check error for a failed run that printed no result', async () => {
    cliRun.runClaudeCli.mockRejectedValue(Object.assign(new Error('spawn failed'), { stdout: '' }));
    await expect(checkPlan(ACCOUNT_FOLDER)).rejects.toBeInstanceOf(PlanCheckError);

    cliRun.runClaudeCli.mockResolvedValue('not json');
    await expect(checkPlan(ACCOUNT_FOLDER)).rejects.toBeInstanceOf(PlanCheckError);
  });
});

// On Windows the account folder writer cannot rename onto an account's state file while this
// process has it open, and its blocking retry would never let the read close. So each read of
// that file must go through `readFileTracked`, and the writer waits on `openReadBlockingRename`.
describe('reads of an account folder\'s state file are tracked for its writer', () => {
  const originalPlatform = process.platform;
  const CLI_PATH = '/mock/bin/claude';
  let accountFolder: string;
  let statePath: string;
  let finishHeldRead: () => void;
  let heldReadStarted: boolean;

  function folderSupport(): Extract<typeof CLAUDE_ACCOUNT_SUPPORT, { kind: 'folder' }> {
    if (CLAUDE_ACCOUNT_SUPPORT.kind !== 'folder') throw new Error('Claude is a folder account');
    return CLAUDE_ACCOUNT_SUPPORT;
  }

  /** Holds `fs.promises.readFile` of the state file open until `finishHeldRead` is called. */
  function holdStateFileRead(): void {
    const originalReadFile = fs.promises.readFile.bind(fs.promises) as (file: unknown, ...rest: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (file !== statePath) return originalReadFile(file, ...rest);
      heldReadStarted = true;
      return new Promise<string>((resolve) => {
        finishHeldRead = () => resolve(fs.readFileSync(statePath, 'utf8'));
      });
    }) as unknown as typeof fs.promises.readFile);
  }

  /** Runs `read` while the state file's read is held, and checks the writer would wait on it. */
  async function expectWriterWaitsWhileRead<Result>(read: () => Promise<Result>): Promise<Result> {
    holdStateFileRead();
    const pending = read();
    await vi.waitFor(() => expect(heldReadStarted).toBe(true));
    expect(openReadBlockingRename(statePath)).not.toBeNull();
    const waiting = openReadBlockingRename(statePath);
    finishHeldRead();
    const result = await pending;
    await waiting;
    expect(openReadBlockingRename(statePath)).toBeNull();
    return result;
  }

  beforeEach(() => {
    cliRun.runClaudeCli.mockReset();
    heldReadStarted = false;
    // Win32 for the whole test: the open-read record is keyed per platform, lower-cased on win32.
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    accountFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-claude-account-reads-'));
    statePath = path.join(accountFolder, '.claude.json');
    fs.writeFileSync(statePath, JSON.stringify({
      oauthAccount: { emailAddress: 'dev@example.com', organizationUuid: 'org-a', planDisplayName: 'Ultra' },
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    fs.rmSync(accountFolder, { recursive: true, force: true });
  });

  it('the sign-in read of the state file', async () => {
    const readHomeIdentity = folderSupport().readHomeIdentity;
    if (!readHomeIdentity) throw new Error('Claude reads its home identity');

    const login = await expectWriterWaitsWhileRead(() => readHomeIdentity(accountFolder));

    expect(login).toEqual({ email: 'dev@example.com', orgId: 'org-a' });
  });

  it('the idle usage read of the state file', async () => {
    const readIdleUsage = folderSupport().readIdleUsage;
    if (!readIdleUsage) throw new Error('Claude reads idle usage');
    cliRun.runClaudeCli.mockResolvedValue('');

    // The file holds no usage cache, so the read ends in the named empty reading. It still read it.
    const outcome = await expectWriterWaitsWhileRead(() => readIdleUsage(CLI_PATH, accountFolder).then(
      () => 'read',
      (error: unknown) => (error instanceof Error ? error.constructor.name : 'unknown'),
    ));

    expect(outcome).toBe('EmptyUsageReadError');
  });

  it('the plan name read of the state file after a sign-in check', async () => {
    cliRun.runClaudeCli.mockResolvedValue(JSON.stringify({ loggedIn: true, email: 'dev@example.com', subscriptionType: 'max' }));

    const identity = await expectWriterWaitsWhileRead(() => folderSupport().identify(CLI_PATH, accountFolder));

    expect(identity).toMatchObject({ signedIn: true, plan: 'Ultra' });
  });
});
