---
type: Reference
title: Agent accounts
description: How one agent runs on several logins, an ordered list of accounts per agent, the account folder whose history links back to the agent's own home, the adapter contract, usage per account, and the continuation at a usage limit.
tags: [accounts, agents, subscriptions, rate-limits, adapters]
sources:
  - resource: src/shared/agent/agent-accounts.ts
  - resource: src/main/accounts/
  - resource: src/main/accounts/account-report.ts
  - resource: src/main/accounts/account-continuation.ts
  - resource: src/main/accounts/account-identity.ts
  - resource: src/main/accounts/account-login-watch.ts
  - resource: src/main/accounts/limit-wait.ts
  - resource: src/main/accounts/inherited-home-env.ts
  - resource: src/main/pty/spawn/account-home-env.ts
  - resource: src/main/shell-env.ts
  - resource: src/main/agent/adapters/claude/accounts.ts
  - resource: src/main/agent/adapters/claude/command-builder.ts
  - resource: src/main/agent/adapters/claude/startup-failure.ts
  - resource: src/main/agent/adapters/claude/plan-carry.ts
  - resource: src/main/agent/adapters/claude/transcript-carry.ts
  - resource: src/main/agent/adapters/claude/home-transcript.ts
    title: where one Claude home holds a conversation's transcript
  - resource: src/main/agent/adapters/claude/tool-results-written.ts
  - resource: src/main/agent/adapters/claude/auto-memory-folder.ts
  - resource: src/main/agent/adapters/codex/accounts.ts
  - resource: src/main/agent/adapters/codex/rate-limits.ts
  - resource: src/main/agent/adapters/gemini/accounts.ts
  - resource: src/main/agent/adapters/grok/accounts.ts
  - resource: src/main/db/repositories/agent-account-repository.ts
  - resource: src/main/ipc/handlers/accounts.ts
  - resource: src/main/ipc/handlers/sessions.ts
    title: the idle pause skipping a session that waits at its limit
  - resource: src/renderer/components/settings/tabs/AccountsTab.tsx
  - resource: src/renderer/components/settings/accounts/
  - resource: src/renderer/stores/accounts-store.ts
  - resource: src/renderer/utils/account-cards.ts
---
# Agent accounts

A user with more than one subscription for an agent signs in to each once, in Settings > Accounts,
and Kangentic picks an account per session. Each agent has one ordered list. A new session starts on
the first account in it with room. A user with one account sees no change anywhere: the list holds
the login they already have, and a spawn sets no extra variable.

## The model

| Kind | What it is | What a spawn sets |
|---|---|---|
| `default` | The agent's own home (`~/.claude`), account #1. Kangentic never moves, renames or overwrites what is in it. Remove hides its row instead of deleting it ("Removing the own login" below). | Nothing. |
| `folder` | A folder of Kangentic's, `<configDir>/accounts/<agent>/<n>`, holding only that account's login. | The CLI's home variable (`CLAUDE_CONFIG_DIR`), or for Grok the variable naming its login file. |
| `key-file` | An API key in a file the user owns. Kangentic stores the path and the variable names, never a key. | The file's keys the agent reads. |

Accounts live in the global database, table `agent_accounts`: one row per account with its agent,
kind, folder or key file path, the email, organization (`org_id`) and plan the CLI reports, a status
(`ok`, `signed-out`, `no-subscription`, `not-found`, `link-failed`, `replaced`), its position, and its
last usage windows. A session records the account whose home it started in, in `sessions.account_id`.
Two more columns hold a refusal mark (task #1278, "A plan that ran out" below): `refused_at`, the UTC
time the provider first refused a turn on the account, and `refused_text`, the provider's first
sentence. While `refused_at` is set, a row whose stored status is `ok` reads `no-subscription`
(`effectiveStatus` in the repository), so a sign-in read cannot clear it by writing `ok`.
`picked_at` (task #1279) is the UTC time Switch to picked the account under Automatic order, set on at
most one row per agent (see "Order"). The repository reads it through its own query
(`pickedFor`), and it is not a field of `AgentAccount`.
`hidden_at` (task #1347) is the UTC time the user removed the agent's own login, set only on a
`default` row (`AgentAccount.hiddenAt`, see "Removing the own login").
The two settings are global, under `agent.accounts`: `orderMode` (`automatic` or `manual`) and
`autoSwitchAtLimit`.

## The account folder

A second login needs its own folder, because the CLI keeps one login per home. Nearly everything
else in that folder points back at the agent's own home, so every conversation stays in one place
whichever account wrote it. Claude's `plans` is the exception: each account keeps its own, so a
plan file stays in the folder of the account that wrote it, until a resume on another home carries
a copy there (see below).

| Entry | How it is shared |
|---|---|
| Conversation folders (`projects`, `file-history`, `session-env`, `shell-snapshots`, `todos`, `tasks`, `paste-cache`, `transcripts`) | A folder link: a junction on Windows, a directory symlink elsewhere. |
| `plans` | The account's own folder. A resume carries the conversation's plan file into the home it runs on. |
| Auto memory (`projects/<project>/memory/`) | The home's own folder, by its real path. An account session's `--settings` sets `autoMemoryDirectory` to it, so its Writes do not go through the `projects` link. |
| Setup folders (`skills`, `agents`, `commands`, `plugins`, `rules`, `themes`, `workflows`, `output-styles`) | A folder link. One the home lacks is made empty there first. |
| `history.jsonl` | A hard link, on the same drive only. |
| `settings.json` | Rebuilt from the home's file part by part before each spawn (each top-level key, environment variable, enabled plugin, permission rule and other permission key). A part the account changed or removed stays that way on that account until the home changes the same part. Then the home's replaces it, and that is reported. |
| `keybindings.json` | A copy, refreshed before each spawn, since the CLI saves it by replacing the file. A change made on the account stays while the home has no such file. Once it has one, the change is replaced, and reported. |
| `CLAUDE.md` | One line importing the home's file. Text the account's own file held is moved aside first. |
| `.claude.json` | Rebuilt from the home's file with the login, the install ids and the caches left out, and each folder's trust merged. A server or approval changed on the account is replaced, and reported. A folder Kangentic made (a task worktree, a dev preview project) that the home no longer holds is dropped from the account too. Kangentic trusts such a folder in the home before any account spawns there, so its absence means its removal dropped it ([Claude Code](agents/claude-code.md#removed-worktree-entries)). Before this, every account kept its own copy of thousands of them, and a sweep of one file was refilled from the other. |
| The login, `sessions/`, caches and logs | The account's own. Never shared. |

`provisionAccountFolder` (`account-folder.ts`) makes and refreshes it, before every spawn on that
account. The rules it holds:

- The agent's home is a parameter, never computed inside. Under test it refuses the real home.
- It never moves, renames or overwrites anything in the agent's home. Entries an account folder
  already holds merge into the home, and a name that exists in both is kept aside under
  `.kangentic-kept-<time>` rather than dropped.
- A folder it links is made empty in the home when the home has none, a setup folder included.
  A folder an agent keeps beside its home (`~/.agents`, which Gemini reads) is made the same way.
- A conversation folder it cannot link sets the account `link-failed`, and the account takes no
  session until the link is made. A conversation never lands where Kangentic cannot read it.
- A link Kangentic made under another default home is made again to this one, never blocked. The
  link must point at the same entry in the CLI's built-in home (`~/.claude`), at the same entry
  of another account folder (`<configDir>/accounts/<agent>/<id>/projects` for `projects`, and
  nothing deeper), or at the same entry in the home the folder's links were last made to. That
  home is recorded as `linkedHome` in the folder's `.kangentic-home-record.json`, a local path
  that is never sent. Only the link is replaced, and what it pointed at stays where it is. A link
  anywhere else is the user's, and still blocks the account. This is Sentry DESKTOP-4S. Kangentic
  started once with an inherited `CLAUDE_CONFIG_DIR` and once without sees two default homes, and
  each run's links point at its own.
- A `history.jsonl` it cannot hard link (another drive) leaves that account's prompt history its
  own, and the row says so.
- Nothing made from an account session is copied back into the home. See the next section.
- Removing an account deletes its row and nothing on disk.

### What a session on an account writes

A link writes into the home, so a conversation, a skill or a plugin made from an account session
is everyone's. A copy and a rebuilt file run one way, home to account, so a change made there
lasts until that account's next spawn. `settings.json` is the exception: a part the account
changed lasts until the home changes the same part. Kangentic does not copy a change back: the home's files are
the user's, and a write into them from another account's session is not Kangentic's to make. What
it does instead is keep a person's text, keep a setting the account changed until the home changes
it too, and say when a change was replaced.

| A session on an account | Lands in | At that account's next spawn |
|---|---|---|
| Makes an agent, command, rule, output style, theme or workflow | The home, through the link | Stays. Before task #1118 a folder the home lacked was not linked, so it stayed in that account alone. |
| Edits user memory while the home has no `CLAUDE.md` | The account's own `CLAUDE.md` | Stays. Once the home has one, the account's file is moved aside as `CLAUDE.md.kangentic-kept-<time>` and the import line is written. |
| Changes a `/config` option kept in user settings, `/model`, the effort or the theme | The account's `settings.json` | Stays on that account. Replaced by the home's, and reported, once the home changes the same key. |
| Enables or disables a plugin at user scope (`enabledPlugins`) | The account's `settings.json` | Stays, until the home changes that plugin. The plugin's files are in the linked `plugins` folder and stay. |
| Saves a permission rule to user settings | The account's `settings.json` | Stays. Each rule is its own part, so a rule added in the home and one added on the account are both kept. |
| Runs `/statusline` | The setting in the account's `settings.json`. A longer command's script in `~/.claude`, the home. | The setting stays, until the home changes its own. The script stays. |
| Starts, on a Claude Code release that migrates a setting (no person involved) | The account's `settings.json` | Stays. Before task #1243 it was replaced, reported, and written again at the next start. |
| Edits key bindings | The account's `keybindings.json` | Stays while the home has none. Replaced, and reported, once it does. |
| Runs `claude mcp add` at the default local scope | The folder's entry in the account's `.claude.json` | Replaced, and reported, when the home's file has that folder. Stays when only the account has it. |
| Runs `claude mcp add --scope user` | `mcpServers` in the account's `.claude.json` | Stays, on that account only. Replaced, and reported, when the home has a server of that name. |
| Sets a global config key (`autoConnectIde`, `diffTool`) | The account's `.claude.json` | Replaced, and reported, when the home's file has the key. |

Where each lands is from Claude's docs (Settings, MCP, Plugins, Status line) and from the home's
own `settings.json` on Claude Code 2.1.328, which holds the theme, the model, the effort and the
permission rules. The `/statusline` row is from the instructions 2.1.328 gives its setup agent:
update `settings.json` in the config folder the session runs on, and save a longer command as a
script under `~/.claude`. None of the person rows was run on a second account.

The migration row is measured. On Claude Code 2.1.332, one signed-out start with
`CLAUDE_CONFIG_DIR` on a temp folder rewrote that folder's `settings.json` by itself. It changed
a legacy `model` id (`claude-opus-4-1`) to `opus`, and added `skipDangerousModePermissionPrompt`,
moved out of `.claude.json`. The binary holds more such migrations: other `model` rewrites, an
auto mode opt-in reset, and a `fastMode` clear when the organization turns it off. Some run once
per folder. Others run whenever the folder still holds the old value, and the home migrates only
when a session runs on it. Sentry DESKTOP-65, the first `folder-change-replaced` from a user, is
consistent with either a migration or the overlapping refreshes described below. Nothing in it
shows a person's setting lost. A report latches once per run, so one event does not say how
often it happened.

A user-scope MCP server the home held and then removed goes from each account at its next spawn.
One removed before the first spawn after task #1118 stays, since nothing recorded that the home
ever held it.

**How a refresh tells whose change it is.** The account's file is no baseline. Claude rewrites
its state file between refreshes: measured on 2.1.328, one session changed eight shared top-level
keys by itself (`numStartups`, `tipsHistory`, `lastReleaseNotesSeen`, `githubRepoPaths` and
others) and each folder's `last*` fields. So each refresh records what the home held, as hashes,
in `.kangentic-home-record.json` in the account folder (`home-record.ts`):

- **The account's own**: a part the account holds differently from what the home held at the last
  refresh.
- **Replaced**: the account's own, and the refresh writes something else over it. Only this is
  reported, as `folder-change-replaced`, once the write has landed.

`settings.json` keeps the account's own parts instead of replacing them (`keepAccountParts`).
A part the account changed, or removed, while the home's stayed as recorded is written back as
the account has it. Only a part the home changed too is replaced, and reported. The record keeps
the home's side, so a kept part stays kept at every later refresh. A part is a top-level key, or
one environment variable (`env/<name>`), one enabled plugin (`enabledPlugins/<id>`), one
permission rule (`permissions/allow/<rule>`, and the same for `deny` and `ask`) or another
permission key (`permissions/<key>`) (`claudeSettingsParts`). While the home's `settings.json` is
missing, empty or caught half written, the account's file is left as it is. A leading byte order
mark is read past. A link at the account's `settings.json` is the user's: it is left in place and
reported as `folder-entry-user-owned`, as for a copy. The first refresh
after task #1243 reads the whole-file record the copy left: when the home's file is still the
one recorded, every part the account holds differently is its own.

Refreshes of one account folder run one at a time (`provisionAccountFolder`). A refresh reads
the record at its start and saves it at its end, and waits on the `.claude.json` lock in
between. Two that overlapped, while the home's `settings.json` changed between them, judged the
copy the first one wrote against a record it had not saved yet, and reported a change nobody
made. Several resumes after a restart refresh one folder at once. Other folders do not wait.

A copied file is one part, compared as parsed JSON, so a file the CLI wrote again in another
layout is unchanged. The state file's parts are what a user configures in it
(`claudeUserConfigParts`): each user-scope MCP server, each folder's local-scope servers and
approval lists (`allowedTools`, `enabledMcpjsonServers`, `disabledMcpjsonServers`,
`disabledMcpServers`), and the keys Claude's settings reference scopes to "Global config". That
last list is copied from the reference, so a key Claude adds later is not watched until it is
added here. The `kangentic` server is left out of `enabledMcpjsonServers`: Kangentic's own trust
step approves it in every folder it spawns in, so no user put it there.

Measured on copies of the dogfooding machine's files (a 1.4 MB home state file with 6,643
folders): the record is 1.2 KB and holds seven parts for the state file, a refresh after one
session's own writes reports nothing, a local-scope server added on the account is reported once,
and the three passes that find the parts add about 5 ms to a 40 to 60 ms refresh. Counting
Kangentic's own server, the record was 1.4 MB with 6,153 parts.

A copied or rebuilt file with nothing recorded is recorded and not judged, which is each of them
on the first refresh of a folder made before the record existed. `CLAUDE.md` is the exception:
nothing is recorded for it while the home has none, so with nothing recorded the home is taken to
have held nothing, and text that is not the import line is moved aside. A home file that is
missing, empty or unreadable is no answer: it removes nothing from the account. A missing
`settings.json` or `keybindings.json` is recorded as holding nothing, once, when nothing was
recorded for it. Otherwise the record stays as it was. An
account's state file that is missing or empty holds no change to replace, so nothing is reported
for it. The record is written only when it changed, and never into the home.

Measured on Claude Code 2.1.319 with three real accounts: a second login in its own folder left the
first signed in, a session wrote its transcript through the link into the home, a conversation with
a signed thinking block started on one account resumed on another, two accounts writing at once left
both transcripts whole, and deleting an account folder removed no transcript. Since 2.1.339 a resume on
another account opens a prompt first, which Kangentic turns off (see
[Claude's account prompt](#claudes-account-prompt)).

A Write through a link is a different case. Claude checks the path it was asked to write and the
path it lands at. Measured on 2.1.322 with `scripts/probe-claude-plan-tool-approval.js --layouts`
(a sandboxed home and a local API stand-in, so no account is used):

| Write | Through a link into `~/.claude` | Through a link elsewhere | Into a real folder |
|---|---|---|---|
| The plan file, plan mode | Prompts: "Do you want to create ...md?" | Refused: "Cannot write ... while in plan mode." | Runs, no prompt |
| Auto memory, default and acceptEdits | Prompts: "a sensitive file" | Prompts | Runs, no prompt |

That is why v0.57.0's `plans` junction stopped every plan Write on a second account until someone
answered it. An allow rule cannot help: Claude's docs say allow rules "do not pre-approve
protected-path writes". `plansDirectory` cannot either, since Claude ignores a path outside the
project root. So:

- **`plans` is the account's own folder** (`own-dir`). Provisioning removes an old junction there
  as a link only, never what it points at, and makes an empty folder. The plans already in the
  home stay there. A link that names anything but the home's `plans` is the user's and stays,
  including one whose target is offline.
- **A resume carries the plan file** (`carryConversation`, `plan-carry.ts`). Claude names a plan
  file after the conversation's slug, which a resume keeps, and looks for it only in the home it
  runs on. Resumed on an account without the file, ExitPlanMode opened a bare "Exit plan mode?"
  with no plan. With the file copied in, it opened the plan as usual. On every resume the account
  service hands the conversation to the adapter, which reads the slug from the last message line
  of the transcript and copies the newest `plans/<slug>.md` and its subagents'
  `plans/<slug>-agent-<id>.md` from any home, keeping their modified time. Into an account folder a
  copy replaces an older one. Into the agent's own home it only adds a missing file. A failed copy
  is logged and never stops the spawn.
- **A resume carries a conversation left in `~/.claude`** (`transcript-carry.ts`, ahead of the plan
  file). Every account's `projects` links to the agent's own home, which is an inherited
  `CLAUDE_CONFIG_DIR` when there is one. A conversation written before that variable was set is in
  `~/.claude`, and Claude answers "No conversation found" (GitHub #1269). Measured on 2.1.347
  (`scripts/probe-claude-plan-tool-approval.js --carry-transcript`): with the transcript copied
  under the same project folder name, the resume sent its history. So when the running home holds no
  transcript for the conversation and `~/.claude` does, the conversation's folder is copied, then
  its transcript by a rename. It only adds files and leaves the source as it is. A user with one
  account gets this too.
- **Auto memory stays shared.** An account session's `--settings` sets `autoMemoryDirectory` to
  the home's own memory folder for the project, by its real path, and that Write ran with no
  prompt (`auto-memory-folder.ts`). Claude names the folder after the main checkout, measured for
  a worktree, a folder inside a repository and a checkout whose git directory sits apart, and
  after the session's folder outside git. An `autoMemoryDirectory` the user or the project set is
  left alone. A linked worktree of a repository whose git directory sits apart gets none, since
  that layout was not measured, so its memory writes still prompt.

With every conversation folder linked (`--target tools`), a Write, Read and Edit in the project and
a Bash `echo` ran with no prompt, the transcript landed in the home through the `projects` link,
and a conversation resumed through it. A real session on a second account (task #1070's own, on
2.1.322) wrote its edit backups into `file-history`, its `session-env` folder and its Bash
snapshots into `shell-snapshots`, all through the links into the home, with no prompt. Nothing has
been seen writing into `todos`, `tasks` or `paste-cache` from an account (TodoWrite and TaskCreate
are off in a session against the stand-in), so those three are not measured. macOS and Linux were
not measured either. Claude's docs say the same two-path check applies to directory symlinks there.

A read out of `projects` is not covered by the real-path fix, and the one an agent makes is a
copy of a screenshot (task #1136). Claude saves every MCP image block it is handed under
`projects/<project>/<session>/tool-results/`, whatever its size, and names that file to the agent.
An agent that publishes the image copies it from there. Measured on 2.1.329 with
`--target tool-results`: the probe's tool returns a 1x1 PNG inline, then the stand-in runs a Bash
`cp` of it, with `Bash(cp:*)` allowed. The stand-in quotes each path and writes its backslashes as
forward slashes, the form Git Bash takes. An agent that passes a Windows path in another form was
not measured.

| `cp` from | `control` (no account) | `real` (account, real folder) | `protected-junction` (account) |
|---|---|---|---|
| The `tool-results` file Claude names | Prompts: "a sensitive file" | Prompts: "needs approval" | Prompts: "a sensitive file", naming the path in `~/.claude` |
| The tool's own copy inside the cwd | Runs, no prompt | Runs, no prompt | Runs, no prompt |

So the prompt is not an account's. With no account the file is in `~/.claude`, and with a real
folder it is outside the working directory. `projects` has to stay a link, since transcripts must
land in the home, and the fix is the second row. On a project on this computer, every Kangentic
screenshot tool also writes its image into a `copies/` folder in the caller's capture folder and
names it as `filePath`. The tool descriptions say to copy that, and the browser instructions add
`saveToFile` for a result that names none. A project on an SSH host gets no copy, and its
`saveToFile` still delivers there (see "A screenshot is also written to a copies folder" in
[browser-actions.md](mcp-server/browser-actions.md)).

A user who already runs Claude with `CLAUDE_CONFIG_DIR` keeps that folder as account #1, and
Kangentic's own writes follow it: trust, the diff-panel key and project relocation go to the
`.claude.json` inside that folder (`claudeJsonPath`, `claudeHomeDir` in `claude-json-lock.ts`).
They used to go to `~/.claude.json` whatever the variable said, a file that user's Claude never
read.

An inherited home variable that names one of Kangentic's own account folders is not the agent's
home. A session on a folder account runs with the CLI's home variable naming that folder, and its
terminal keeps it, so Kangentic started from that terminal (`npx kangentic`, `npm start`) inherited
it. Account #1 then read the folder account's login, and its Sign in, its sessions and every CLI run
with no env of its own went to that folder (Sentry DESKTOP-4R). So at boot, before anything starts a
child, `dropInheritedAccountHomes` (`inherited-home-env.ts`) removes each folder adapter's
`homeEnvVars` whose absolute value is inside `<configDir>/accounts/`, by real path or as written,
and logs the variable's name. Codex's `CODEX_HOME` is covered the same way. Only the instance's own
`configDir` is checked, so a `/preview` started from an account session's terminal, whose data
folder is elsewhere, keeps the variable as before.

The two shapes of an inherited home send different reports, so the reports say which one a user
hit. One that names an account folder sends `identity-changed` for account #1 and no folder
problem: each folder's `projects` link and that account's own link both resolve to the built-in
home. One that names any other folder (an XDG-style `~/.config/claude`) moves the default home
between launches. Each launch then finds the links the other made, which the relink rule above
now remakes, and sends `identity-changed` too when that home holds a listed login. This was read
from the code and run in temp-folder unit tests, not by relaunching a real account in WSL.

A shell's startup files can replace the variable a session's terminal was given. Measured on Ubuntu
24.04 in WSL2: a login shell started with `CLAUDE_CONFIG_DIR` set, and a `~/.bashrc`, `~/.zshrc` or
`config.fish` that exports another value, ran its command with the file's value in bash, zsh and
fish alike. An account session would then run in that folder, and a `/login` there could land a
folder account's login in another home. So the typed line sets each of the adapter's `homeEnvVars`
again after the clear (`buildEnvReassertPrelude` in `typed-launch.ts`): `export` for bash, zsh, sh,
dash and ksh, `set -gx` for fish, and nothing on Windows or for any other shell, none of which was
measured.

Account #1's sessions set no home variable, so an rc file that exports `CLAUDE_CONFIG_DIR` moves
them to its folder. Kangentic started from a desktop launcher used to read `~/.claude` all the
same, so their conversations landed where it did not look, and a launch from a terminal saw the
other home. So on macOS and Linux the login shell probe that restores `PATH` (`restoreShellEnv`)
also reads the folder adapters' `homeEnvVars`, and `adoptShellHomeVariables` sets one Kangentic
was not started with, unless it is relative or names a Kangentic account folder. The agent's own
home is then the folder its sessions use, however Kangentic was started. A value Kangentic was
started with still wins.

A CLI installed in a WSL distro keeps the one login it has. A Windows junction cannot point into a
distro, so its card says so and a spawn there sets no account.

## The adapter contract

An adapter declares `accounts` (`account-support.ts`), and the generic layer in `src/main/accounts/`
reads only that. Nothing outside `adapters/` branches on an agent's name. An adapter that declares
nothing gets no card.

- **Folder** (`FolderAccountSupport`): `accountEnv(accountFolder, defaultHome)` (the variables
  that put a run on the folder), `homeEnvVars` (those of them that name a place inside the folder,
  held to `accountEnv` by `inherited-home-env.test.ts`), `defaultHome()`, `loginArgs` (the arguments that run the CLI's own sign-in), the shared entries,
  `identify(cliPath, home)`, and optionally `builtinHome()` (the home with no variable set, whose
  links an account folder may hold), `readHomeIdentity` and `loginFiles` (the cheap reads
  that notice a replaced login), `loginEmailArgs`, `readIdleUsage`, `isUsageLimitFailure`,
  `carryConversation` (copies a resumed conversation's own files into the home it runs on),
  `accountDataSubfolder`, `loginIsInteractive`, `homeLoginsKeptApart` (no account's process can
  write another home's login; see "A login replaced inside a session"), `conversationsStayOnAccount`, `unproven` (built
  with no second account to run it on, so its sign-in and session failures are reported),
  `isConversationRefusal` (the provider's words for a conversation tied to another account) and
  `checkPlan(cliPath, home)` (one short check turn that returns a `PlanCheck`, `answered` or
  `refused` with the provider's first sentence, or throws `PlanCheckError` when the run gave no
  answer; see "A plan that ran out").
  Both kinds may declare `isPlanRefusal(detail)`: whether a failed turn's words are the provider
  refusing the account itself for its plan, the only signal that sets the refusal mark. An adapter
  that declares it on a folder agent declares `checkPlan` too, or nothing could clear the mark.
  Claude Code declares it. Codex, Gemini CLI and Grok Build have one built and not enabled (see Per agent).
  A shared entry says what a user configures in it when a replaced change should be reported:
  `reportReplaced` on a copied file, `userParts` on a derived one, whose `derive` is also told
  which parts the home dropped (`removedFromHome`). A `derive` that drops an account's parts by
  its own rule names them in `discardedParts`, and the refresh does not report them as replaced:
  no copy of the home's wrote over them. Claude's derive names a removed worktree's parts there.
  A derived entry with `keepAccountParts` is told the parts the account changed while the home's
  stayed as recorded (`accountOwnParts`) and keeps them. Claude's `settings.json` does. A derived
  entry's `writeSource` names the `safeWriteJson` source its account file is written under, since
  a write that lands clears its source's failure latch: `agent_account_state` by default, and
  `agent_account_settings` for Claude's `settings.json`. An
  account file that is missing, empty, `{}` or unreadable has no parts of its own and gets the
  home's file. Claude's `settings.json`, `keybindings.json` and `.claude.json` declare what a user
  configures in them. The copies Codex and Gemini declare do not: nobody has watched those CLIs
  write them, and a file a CLI rewrites by itself would be reported at every spawn.
- **Key file** (`KeyFileAccountSupport`): the variable names a key file may set (a name ending
  in `*` is a prefix). Aider, Cursor, Droid and Warp declare it. Their own login is one per
  machine and stays account #1. Qwen Code has one built and not enabled.
  Optionally `envFileVar`, a variable naming a file the CLI loads after its own `.env` files. Aider
  loads `~/.env` and the project's `.env` over the environment, so a session on an Aider key-file
  account also sets `AIDER_ENV_FILE` to the key file, which Aider loads last.

`overridingCredentialEnvVars` names the variables a CLI uses ahead of any stored login. Kangentic
never removes one from a session's environment. When one is set where Kangentic started, the
agent's card shows one line naming it.

`usageWindows`, on either kind, names the usage windows the CLI's plans have, shortest first, as an
id, label, icon and duration. Each row in the tab draws a line per declared window the account has.
A window the account has but has not opened reads Not started: Claude reports a 5h window in its
status line only once the account has run in it. A window the account does not have at all draws
no line. Not every Claude plan has a 5h limit, and Claude's own cached usage says so with
`five_hour: null`, so the idle read names it absent (`IdleUsageReading.absentWindowIds`) and the
row keeps it in `absent_windows_json` (`AgentAccount.absentWindowIds`). Rows of one agent can then
differ in height. Only the idle read sets that list, since a status line that leaves a window out
says nothing about the plan. A live report of a window the list holds takes it off again, which is
a plan that gained the window. Claude declares its 5h and 7d windows from `RATE_LIMIT_WINDOWS`
(`status-parser.ts`), the table its status line is parsed with.

## Which account a session runs on

Every spawn asks `resolveSpawnAccount` (`account-service.ts`) and merges the answer's variables over
the adapter's own (`buildSessionEnv`): the two task chokepoints, the Command Terminal and the
workflow agent. It runs after the adapter's `ensureTrust`, because the account folder takes its
trust entries from the home (`tests/unit/account-spawn-order.test.ts`).

Each candidate account is tried once, in order. One whose folder cannot be prepared is passed
over, and a refresh that throws does not stop the rest. When an agent has accounts and none can be
prepared, the spawn runs on the agent's own login and `spawn-account-unresolved` is reported. The
same holds for an account a continuation or a Switch to named: it is taken only while its status
is `ok`. Before that fallback, when the agent's own row is `replaced`, its home is checked once
(`recoverOwnRow`) and the list ranked again, because the first spawn after a launch can come before
the first sign-in read. Switch to refuses an account that is not, and one at its usage limit (task #1247), since
each moved session's next turn would hit the limit and move away again. `kangentic_switch_account`
refuses a full account the same way.

Automatic order (`automaticOrder`) puts accounts with room first. Among them it sorts by the longest
window each account reports, soonest reset first, so an allowance is used before it resets. When an
account's longest window has reset since its last reading, a shorter window does not stand in. For a
Claude account, the 5h reset is hours away, but a week that just rolled over resets in about 7 days.
That account orders with the accounts that have no reading until the next read. Accounts at their
limit come next, the one that frees first on top. An account frees when its last full window resets
(`accountFreesAt`, `src/shared/agent/agent-accounts.ts`), so one with both windows full frees at the later
reset. Accounts that cannot run go last. While any account has room, the top row is the Active one.
The Order row says it in one line: "Soonest reset first, full accounts last."

A drag sets Manual, which keeps the saved order. Switch to leaves the order mode alone (task
#1279). Under Automatic it stores the account as the agent's pick
(`picked_at`) and leaves the saved positions alone, so a later Manual order is still the user's
own. `ordered()` puts the pick first while it has room, so the follower, the spawn chooser, the
continuation, background runs and the tab's Active row all keep it. Once it has none (at its limit,
refused, signed out, or hidden as a removed own login) `ordered()` drops the pick rather than skip it, so the account does
not jump back to the top when its window resets: Automatic order resumes. The pick is kept across a
restart, and a drag, another Switch to and a save that sets Order to Manual drop it. Manual holds
no pick, so a trip through Manual and back to Automatic sorts afresh. A drag on an agent that
follows the order mode drops every agent's pick, since the Manual it sets is global. A drag on an
agent that reports no usage sets no mode and drops only its own pick. Under Manual,
Switch to moves the account to the top of the saved order, as before. The Order row draws nothing
for a pick: the account shows as the Active top row.
Saving the accounts settings (Order or the auto-switch switch) pushes `accounts:changed` from
`CONFIG_SET` (`accounts-config-changed.ts`), so the tab lists again once the write has landed. Lists overlap, because each one detects every
agent's CLI, so the store applies only the answer to its latest request.
That holds for an agent that reports usage. One that reports none has no reset to sort by, so its
list is always the saved order (`followsOrderMode` in `account-service.ts`), and a drag or Switch
to on it leaves the order mode alone.
A drag only reorders, for new sessions. Switch to is a deliberate switch: the account goes to the top
and the agent's running sessions move to it, task sessions, Command Terminals and workflow agents
alike, each at its first safe point (below). For an agent whose conversations stay on their account
(Codex), Switch to moves no running session, and its tip says so. The call answers once each
session has been looked at once, and the renderer raises one toast from it
(`describeAccountSwitchResult`): how many running sessions moved, how many working ones move at
their next pause, that new sessions start on the account when none was running, or that some could
not move. A task session that could not move stays on its account; a Command Terminal or workflow
agent whose start failed after its stop is ended or paused, with its conversation kept.
A spawn or a continuation skips an account that is signed out or `replaced`, has no plan, or has a
window at 100%. A window at 100% stays there until its reset, whatever a running session reports.
Only an idle read can lower it sooner (see "Usage").

No spawn chooses from a reading that has run out, in either order mode. Manual skips a full
account, so the read below runs in both modes and an old reading is refreshed before it ranks.
Before a spawn that is not named to an account, for an agent with two or more accounts whose usage
can be read idle (`readIdleUsage`),
`resolveForSpawn` asks the refresher to read every `ok` account with no reading, a reading older
than a scheduled pass should leave (`USAGE_STALE_FOR_RANKING_MS`, 20 minutes), or a window whose
reset has passed since (`needsReadBeforeRanking`). The spawn waits up to 10 seconds for those
accounts' reads, never for reads of other accounts, then ranks on whatever is stored, and logs
when the wait ran out. An account is asked this way at most once a minute, so a read that keeps
failing costs one CLI run, not one per spawn, and a spawn that finds the read already queued or
running waits on it too. This also covers sessions spawned at boot, before the first scheduled
read. A ranking on an expired reading put the account last: an account with no live window sorts
after every account with one.

A resume follows the list like any other spawn. The shared folders, and the carry of what each home
keeps on its own (Claude's plan file, `carryConversation`), let any account resume any
conversation. The exception is an agent that declares `conversationsStayOnAccount`: both task
spawn chokepoints hand `resolveSpawnAccount` the account on the conversation's session record
(`conversationAccountOf`), and the resume runs there while that account is signed in.

### Running sessions follow the order

Under Automatic order, the agent's running sessions follow its top account with room (task #1200).
Automatic puts first the account whose week resets soonest, so its allowance is used before it
resets. Once that reset passes, another account leads, and a session left on the old one spends a
new week while the new leader's last days run out unused. On 2026-11-24 two task sessions did that
for 8 and 11 minutes, until they were paused, and an app that stays up for days had nothing else to
move them.

`AutomaticOrderFollower` (`account-order-follow.ts`) compares the agent's top account with room
(`topAccountWithRoom`, never the first row, so a full account is never the target) with the one it
last saw. It looks after each usage read and each pass of the refresher (`onReadSettled`), the pass
its reset timer starts 30 seconds after a window resets included, and after the accounts settings
are saved. It never looks on an `accounts:changed` push: a dogfood app sent about 2,000 of those in
one day. When the top changed, every running session of the agent on another account waits to move
there, and one toast says so (`accounts:following`). A reading that leaves the top where it was
moves nothing, so sessions do not flip back and forth: a resume on another account starts with a
cold prompt cache, one full prefill of the conversation charged to the new account, and the order
changes only at resets, a few times a week. The first look at an agent, at a launch or on a switch
back to Automatic, asks too; startup recovery already put its sessions on the top account, so that
is normally a no-op. Manual moves nothing. An agent that reports no usage, or whose conversations
stay on their account, moves nothing.

`SessionAccountMover` (`account-session-move.ts`) moves each waiting session at its first safe
point, one at a time, for the follower and Switch to alike. A newer target replaces the one a
session waited for, and a session found on its target, or on another row of the same login, no
longer waits. A session the usage-limit continuation holds is left to it. A safe point is:

- no tool call in flight and no permission prompt or question open (`automatedKeysBlocker`);
- no background shell or subagent of the session alive (`getOpenWork`, and the engine's subagent
  depth, which counts a background subagent from its start), since each dies with the restart. A
  shell the agent marked as a service is not one, as for the idle pause;
- nothing typed into its input box, which the restart would throw away (read again from the pty
  host just before the restart);
- and, mid-turn, the transcript holds the result of every tool call in the message whose call just
  ended (`transcriptToolResultsWritten`, read in the retrieval worker as
  `transcript.toolResultsWritten`).

The last point is measured. On Claude Code 2.1.331 a call's result is not in the transcript when its
PostToolUse hook fires: Claude appends a message's results when its next call starts, or 130 to
170 ms after the last one ends (15 of 15 tool ends, 128 ms to 2.4 s after the hook). Between two
parallel calls nothing open shows in the ledger while the first call's result is still unwritten. A
restart there would lose it. So after a tool end that leaves nothing open, the mover looks again at
150, 300, 600, 1,200 and 2,500 ms, and the next tool start cancels what is left. A restart in that
window cuts the reply the model is writing, which `Continue.` asks for again. An agent without the
capability, or one tracked from its PTY output alone, moves only when idle.

A between-tools point holds only for `BETWEEN_TOOLS_SAFE_FOR_MS` (3 s) after the call ended (task
#1248). Claude sends its next model request as soon as a result is written, so a session still
"between tools" much later is generating. On 2026-11-29 a session whose last call ended 12.8 s
earlier was restarted with its next request still running, and the resumed conversation opened on
Claude's "No response requested." The handler stamps each tool end with the time
(`lastToolEnd`), and `safePoint` and `stillAt` refuse a point past the bound, the results-written
answer it already cached included. The bound sits a margin past the last recheck at 2.5 s, which
fires late and queues behind the mover's other looks. A session past it waits for its next tool end
or its turn end.

A session at its turn's end, or idle at its prompt, moves at once and resumes idle with nothing sent
to it. One caught between two tools resumes with `Continue.`. One that never reaches an in-turn safe
point moves at its turn end, which fires only once background work has drained. There is no forced
bound: a long-running background job holds the move until it ends. The safe point is asked again
under the task's lock, or just before the stop, and a session that left it waits for the next one.

Each kind restarts in place its own way: a task session through `restartTaskOn`
(`restartSessionForSettingsChange`), a workflow's agent through `restartWorkflowAgentOn`
(suspended, then started again on its conversation with the account named), and a Command Terminal
through `restartCommandTerminalOn`. The terminal's end is marked a respawn
(`Session.commandTerminalRespawn`): its window stays and adopts the slot's next terminal, and its
Browser pane stays. The leftover reaper waits while the slot's next start is in flight, then leaves
what the old agent left running alone when a terminal runs under its tag again, and reaps it, after
the background-session stop, when none does. The conversation is claimed in the same tick as the
end, so an Earlier resume cannot take it while the old agent exits. It starts again in the same
slot, with its tag, grid and name, on the account named, only once its old agent has exited, so two
agents never hold one conversation, and the slot stays reserved meanwhile. A move that gives up
after the end releases the slot and the claim, so the conversation is back in Earlier. A Stop
pressed on the window in that gap names the ended session, and the move then starts nothing.
Everything that can refuse is checked before the end: a terminal whose agent cannot resume a
conversation by id, or whose conversation has no history row, stays where it is, and one nobody has
used yet waits for its first turn, since its row is deleted when it ends. A window whose next
terminal never arrives closes after 60 seconds, as an end would. A workflow's agent with no
conversation id recorded yet waits too, since a restart would begin a new conversation.

A switch to Manual cancels the moves Automatic order asked for that still wait, and keeps the ones
Switch to asked for. Switch to's own request replaces the target of every session still waiting on
a follow move, and forgets the ones already on its account, so a follow move to another account
never outlives it. The handler then hands the follower the switched account as the top it has seen
(`AutomaticOrderFollower.noteTop`), so the next read asks no second move there. That second request
would raise another Following notice and take the waiting moves over as follow moves, which a later
switch to Manual would cancel. A newer target that lands while a session's restart runs moves the
replacement session there too.

### A moved session is told its account

Every move tells the agent which account it now runs on (task #1248): the mover's, the usage-limit
continuation's and the per-task switch's, idle moves included for an agent that can be told as it
starts (the one gap is below). Before this, a session heard only
`Continue.`, or nothing when idle, and one found out from failed Artifact publishes against a canvas
its old account held. `accountMoveNotice` (`account-move-notice.ts`) names the account as Settings >
Accounts does, says that artifacts and connectors made under the previous account cannot be reached,
and names `kangentic_switch_account` as the way back.

The notice must not spend a turn, and Claude keeps a resumed conversation's original system prompt,
so `--append-system-prompt` cannot carry it. It rides `CommandOptions.sessionStartContext` instead.
An adapter that declares `deliversSessionStartContext` hands it to the model as the session starts:
Claude's SessionStart hook prints it as `hookSpecificOutput.additionalContext` through the event
bridge's `replyJson` directive. Probed headless (`-p --resume`) on Claude Code 2.1.332: the hook runs with
`source: "resume"` and the resumed conversation reads the text. It lives only in the session's
settings file. The task restart (`restartTaskInLock`), `restartCommandTerminalOn` and
`restartWorkflowAgentOn` each pass it.

A Claude in WSL or on an SSH host runs its hooks through the transport (`wsl-hook-transport.ts`),
whose event command prints nothing. Its SessionStart gets a second entry instead, a reply request of
kind `session-start-context` that carries the reply in its spec, and Kangentic's half of the
transport (`WslHookInbox`) answers it with that reply.

One gap stays. An agent without the capability gets the notice in front of the prompt the move
sends anyway (between tools), and nothing on an idle move, since a prompt of its own would spend a
turn and no other agent's start channel was measured. That copy says "another agent account" and
names none (`ACCOUNT_MOVE_PROMPT_NOTICE`), so the notice puts no email into a prompt a session row
stores. The per-task switch's own message still names the account it was asked for.

### Claude's account prompt

Since Claude Code 2.1.339, a conversation resumed on another account than the one it ran on opens
"This session belongs to another account". Its focused choice is **Exit Claude Code**, and nothing
runs until someone answers, so every session Kangentic moved stopped there. Kangentic sets
`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` on every Claude session (`accountDialogEnvironment` in the
Claude command builder), local, in WSL and on an SSH host. Every session has it because any spawn can
be the one that crosses accounts. The cost is that someone who runs `/login` in a session is not asked
before its conversation goes to the new account.

A user's own value wins, so `0` should bring the prompt back. It can be exported where Kangentic
starts, or set under `env` in Claude's `settings.json`, which Claude applies over its environment. A
Claude in a WSL distro or on an SSH host does not read this computer's exported value, so there it
goes in that machine's `settings.json`. A Kangentic started from inside a Claude session ignores an
exported value, which may be that session's. Neither form has been run against the prompt yet.

With the prompt back on, Kangentic's own keys wait while it is on screen (`promptHoldingKeys`, see
[the automated keystrokes guard](../architecture/automations/command-injection.md#the-automated-keystrokes-guard)).
No hook reports it: SessionStart fires before it is answered.

Claude also drops a conversation's earlier thinking when it resumes in another organization
(anthropics/claude-code#116006). It has no setting for that.

### A removed account keeps its name

`AgentAccountRepository.delete` records the removed account's name by its id in
`removed_agent_accounts` (global database) in the same transaction. A task's artifact links store
the account id they were published from (`TaskArtifact.account_id`, [artifacts](artifacts.md)), and
the login can still open them after its row is gone, so the artifacts menu keeps naming it. The
list Settings > Accounts receives carries the names as `AgentAccountsList.removedNames`. A hidden
own login keeps its name there the same way (`hide`), and drops it when it is listed again (`reveal`).

### Removing the own login

The agent's own login (`default`) is the CLI's own home and what a spawn falls back on, so Remove
never deletes its row (task #1347). `AccountService.remove` sets `hidden_at` (a UTC time, global
database) instead, and only while another account is listed; with none it returns false. Nothing
in `~/.claude` changes, and the login stays signed in for the user's own terminal.

A hidden row is left out of `ordered()`, so the tab, the order follower, the continuation, Switch
to and `kangentic_switch_account` never offer it, and `switchTo` refuses its id. A spawn takes a
listed account, and runs on the own login only when none can be prepared, as before. A resume of
a conversation that stays on its account (`conversationsStayOnAccount`) still finds the hidden row
that wrote it. A session already running on the hidden row still moves at its limit: the
continuation and the switch tool look its account up by id (`accountById`), and a session on it
is not counted against the accounts it can move to. The row gets no check turn (`checkPlan`
answers from its mark), no usage read and no read before ranking. Each scheduled pass runs only
the cheap home check on it (`checkHomeIdentity`, no CLI run unless the home's record names another
login), first, ahead of the refused branch. The login watch and the home check still count the
hidden row, so the home stays watched.

It is listed again, with no UI of its own, when:

- its home takes a login no row lists (`applyIdentity`'s `to-new` or `merged`, or any read whose
  login differs from the stored one). The removed login is kept on no row: `to-new` adds no
  set-aside row, and in `merged` the row that named the new login is left with no login.
- another row takes the hidden row's login because the hidden row cannot run (`merged` naming it).
  The hidden row is handed that row's old login, which the user never removed.
- another row's home takes its login (`already-listed` or `to-listed` naming the hidden row). That
  home's sessions now run as the hidden row, so it is listed again.
- Add account signs in its login while its own home is signed in too. The duplicate check lists the
  hidden row again and removes the new one, and the dialog names it. With the home signed out, the
  new row keeps the login and the hidden row stays hidden, naming none, until its home takes another.
- it is the agent's only account again (`revealOwnLoginWhenAlone`): after a Remove of another
  row, or a sign-in that did not finish and removed the row Add account made.

When the hidden row's own home takes a login that another row lists and is signed in to, it stays
hidden (`to-listed`).

## Usage

Each rate-limit window carries the account it was read for (`RateLimitWindow.accountId`). Main's
ledger and the renderer's snapshot key a window by account and id (`rateLimitWindowKey`), so two
accounts' weekly windows never overwrite each other, and a session's context bar draws its own
account's.

An account with no session running is read through the CLI (`readIdleUsage`). For Claude that is
`claude -p /usage --no-session-persistence --safe-mode`, then the account's own cached usage.
Measured: about 1.2 seconds, no model turn, no cost, and nothing added to the shared prompt history
or the conversations. Typing `/usage` into a hidden terminal added both, so that route was dropped.
`AccountUsageRefresher` reads one account at a time: when the app opens, when the tab opens, when a
window's reset passes, every 15 minutes, before a switch, and before a spawn ranks an account
whose reading ran out. Nothing is read on a schedule for an agent with one account.

The read when the app opens waits for the launch to settle
([Crash recovery](../architecture/sessions/crash-recovery.md#when-a-launch-has-settled)), and
never runs sooner than 20 s after registration. It runs a CLI per account, and on the old fixed
20 s timer those runs landed while the resumed agents were still starting. A read a spawn asks for
(`readBeforeRanking`) and the tab's own read do not wait.

Building the cards (`AccountService.cards`) runs no account CLI. Every field of a card is a row in
`agent_accounts`, and the one thing it waits for is whether each agent's CLI is installed. The
tab's answer (`accounts:list`, `AccountService.listForTab`) does not wait for that, as below. The
build asks for all of them at once through `listCliPath`, which takes a remembered
detection ([Shells and paths](../platforms/shells-and-paths.md)) where nothing has started the
agent this launch, so drawing a card never starts a CLI nobody is using. Everything that runs a
CLI (a sign-in read, a usage read, a spawn) detects it through `resolveCliPath`, which always
probes.

The tab still waited for that check, though. After a restart the first two lists took 12.3 s and
the next two 4.3 s, while the startup detection ran, and Settings > Accounts drew nothing all that
time (task #1202). So the tab lists through `AccountService.listForTab`, and `accounts:list` answers
`{ cards, checked }`. Until a check has landed in this run, it answers at once from the agents the
last checked list held (`<configDir>/accounts-listed.json`, `listed-agents-file.ts`, each with its `unsupportedTarget`) and
their saved rows and usage, with `checked: false`. It writes no row and starts no CLI. It also starts
one check, and when that lands it saves the listed agents (only when they changed, and again on the next check when the write failed) and pushes
`accounts:changed`, so the tab lists again, checked. A saved agent with no rows, or whose adapter no
longer declares accounts, is left out. A check that fails is reported (`stage: tab_list_check`), and
the tab keeps the saved cards until its next open checks again. With nothing saved, which is the
first launch or the first after this file was added, the first answer is empty and unchecked.

A read that gives no windows keeps the last values and its read time, and is logged and reported
(`usage-read-empty`) with why: the run failed, the state file was missing or unreadable
(`state-unreadable`), it was not a record (`state-not-record`), it held no usage cache
(`no-cache`), the installed CLI is too old for the read (`cli-too-old`), the cache was older than 10 minutes, it held no window, or the adapter returned no
answer at all (`no-answer`). An empty list counts too, since storing it would wipe the windows and
still mark the reading fresh. The local log says it again only when the reason changes.

`no-cache` is also how a home looks before the CLI's first usage fetch there, as with an API-key
login or a Claude that has not shown its usage yet. So an account that never stored a reading
logs it and sends nothing. Once an account has had a reading, losing the cache is reported (Sentry
DESKTOP-4E: one install sent the earlier word `cache-missing`, now `no-cache`, on every launch).
A running session's report stores a reading too, so a stored reading does not prove the home ever
kept a cache. The row records where its readings came from (`usage_source`), and the report carries
it as `reading_source` with `agent_cli_version`. `idle` means an idle read once found a cache in the
home, so the cache went. `live` means every reading came from sessions' reports, and no idle read had
found one yet. `unknown` means the row held a reading before the column and no idle read has stored
one since: a live report on such a row records no source. DESKTOP-4E's 0.73.1 event was a
`no-cache` report that could say none of this. A `live` home is still reported. Measured on Claude
Code 2.1.352 in a Linux container (task #1494), a subscription home signed in fresh had no cache,
and held one after the first `claude -p /usage --no-session-persistence --safe-mode` run. The idle
read is itself the first usage fetch on a subscription login, so a run that exited 0 and left no
cache is a fault whatever the home's readings were. Not measured on Windows or macOS.
An account whose sign-in read says it has no subscription (`no-subscription`) is not read for idle usage at all, because such a login
has no plan windows. A Claude cache whose
windows are all null is `no-windows`. A cache with some null windows is a reading, and names the
null ones absent (`absentWindowIds`): the plan does not have them (see "The adapter contract"). One whose `utilization` names none
of the windows the reader knows is `usage-read-unreadable` instead, with its keys, and so is one
with no `utilization` record at all, with the cache's keys. Either is a Claude Code release renaming
the fields, which would empty every Claude account's reading.

A failed run (`run-failed`) is reported from the second read in a row that fails for the same
account. One failed run during a network drop is not a defect. A good read, or any read whose run
worked, starts the count again. The adapter hands on
the error it caught and how the run ended (`EmptyUsageReadError`'s `cause` and `runFailure`, from
`execRunFailureOf`), and the report carries that as tags with the CLI's version, so a timeout,
an exit and a CLI that would not start no longer read the same.

Claude Code before 2.1.169 does not know `--safe-mode`. In a Linux container 2.1.138 and 2.1.168
answer `unknown option` and exit 1, and 2.1.169 takes it. Through 0.74.0 every read there failed and
one report was filed, Sentry DESKTOP-4E on 2.1.138. Now `safe-mode.ts` in the Claude adapter holds
that version, and the runs that pass the flag ask it first: this read, the plan check below, and the
model list (its handshake and the `/model` picker). On an older CLI none of them runs. They are not
run without the flag, since that would start the user's hooks and MCP servers in the background.
The read says `cli-too-old`, which is counted in usage analytics once per streak (`cli_too_old`)
and never reported. A CLI whose version nothing could read still gets the flag. Such an account
shows its last usage, as it did before, and Kangentic shows no notice to update.

The CLI runs in the pty host, so a timeout can be the OS not running the host (a hidden Mac with
no agent working holds no App Nap activity). The service marks the host's `process not scheduled`
lines before each run and reads them `HOST_STDERR_SETTLE_MS` after a timeout, as `host_gap`. When
every failed run in the streak timed out with `host_gap: yes`, the streak is counted once in
usage analytics (`run_timed_out_host_not_scheduled`) and never reported. A streak with any other ending,
or a gap whose line landed after the settle, reports as above. The watchdog writes a line for every
late check (through 0.69.0 it wrote at most one a minute).

A stale cache (`cache-stale`) is reported from the second read in a row that gives one, for the same
reason. The run exited 0 and its own usage fetch refreshed nothing. A network drop, a refused fetch
and a sign-in that needs renewing all look like that, and the read cannot tell them apart. Failed
runs and stale caches are counted apart, and any other answer between two starts the count again.
The report carries the CLI's version and `cache_age`, so a cache that never refreshes reads apart
from one that missed a pass. It also says what the plan check below did (`plan_check`), because
Sentry DESKTOP-4E could not tell a check that answered from one that was skipped or still running.
A stale streak whose account a check has marked refused by then is counted once in usage analytics
(`cache_stale_plan_refused`) and not reported: a plan that ran out is the state the check exists to
find.

The refresh on `claude -p /usage` was measured on 2.1.319 only. Every release after 2.1.112 ships as
a compiled binary with no readable source, and 2.1.112 has no usage cache, so no other version's
behavior is known. `agent_cli_version` tells such reports apart. DESKTOP-4E's stale reports came
from 2.1.312 and from 2.1.345, which is newer than 2.1.319, so an old CLI does not explain them all.

Two calls to `accounts:refreshUsage` that overlap, as a tab that mounts twice sends, share one
in-flight batch of sign-in and usage reads instead of running each CLI twice.

**A full window holds until its reset** (`keepFullWindows`, `account-order.ts`). Both writers of a
row apply it: a live report (`recordUsage`), and an idle read (`refreshUsage`) with the one
exception below. A report that would
lower a stored 100 is dropped while that window's reset is ahead, unless the report names a later
reset, which is the next window. The two may round the reset apart by up to 10 minutes
(`SAME_WINDOW_SLACK_SECONDS`) and still be one window. A window with no reset time is never held.
Measured on Claude Code 2.1.330 (task #1147): with a weekly allowance spent, the status line of a
session on that account kept reporting 99, while Claude's own cache read 100. The continuation's
read stored 100 and moved the session. Another session still on the account wrote 99 over it
within 72 seconds, and the next column move spawned on the spent account again.

**An idle read can find an early reset** (`keepFullWindowsOfIdleRead`, task #1541). The provider can
reset an account before its time. Its usage goes to 0% and its reset time stays as it was, so the
hold above kept a freed account at 100, and no session at a limit moved to it. An idle read now
lowers a stored 100 when both of these hold:

- It reads under 95% (`NEAR_FULL_PERCENT`), since a 99 can be a spent window.
- It was fetched after the stored reading was written. Claude's cache can be up to 10 minutes old,
  and an 80 from before the account filled is not a reset. The adapter says when with `fetchedAtMs`;
  a reading without it is held.

A live report still never lowers a stored 100. If an old session on the account repeats 100 after
the reset, the account reads full again until the next idle read. Because live reports keep a row's
time recent and cannot free it, the refresher skips a full account only when a read of its own
settled within the last minute. So an early reset is found by the next 15-minute pass, or when a
session reaches a limit, if that is sooner.

Claude's cache also says outright when a window is spent: `cachedUsageUtilization.limits[]` holds
entries with a `kind`, a `percent`, a `severity` and `is_active`. `readClaudeCachedUsage` reads an
active entry at `percent` 100 or more with no `scope` as a full window. An active entry under 100 was never
measured, so it leaves the window at its own percentage. Only `weekly_all` (the 7d window) is mapped, since it
is the only kind measured spent. A scoped entry (`weekly_scoped`, one model's allowance) leaves the
account usable for other models and is ignored.

Who is signed in is read by `refreshIdentity`, which sets an account's status. The tab reads every
account's sign-in when it opens. For an agent with two or more accounts, the startup pass reads
every account's sign-in, and each scheduled pass reads the sign-in of any account that is not `ok`
before its usage. `refreshUsage` skips an account that is signed out, so without those passes
nothing but the tab set one back. A sign-in read that gives no answer (a timeout, a CLI
mid-update, JSON with no `loggedIn`) throws `IdentityReadError` from the adapter: the account keeps
the status it had. An answer the adapter cannot read (`unreadable`) is reported as
`identity-read-failed` on the first read, since it means the CLI changed what it prints. The report
says the answer's shape and a size range (`describeUnreadableCliOutput`) and the CLI's version, never
any of the answer, which holds an email. A failed
run (`run-failed`) is reported from the second in a row for the account, as a usage read's failed
run is, because one timeout on a host out of memory is not a defect (Sentry DESKTOP-60). Two reads
of one account that run at once count as one: the tab reads outside the scheduler's queue, and
both fail at the same moment. The count is in memory and starts again at each launch.

An `ok` account's sign-in runs the CLI when the tab opens, on the startup pass for an agent with
two or more accounts, after a sign-in, and when its home's own files name another login. So a
failed `auth status` that runs once per launch is never reported. For Claude with two or more
accounts, a CLI that cannot run at all also fails the idle usage read on each scheduled pass, and
that read reports it. Codex has no idle usage read.

Only the CLI's own signed-out answer marks an account signed out. The one other writer of a
set-aside status is the reconcile in "A login replaced inside a session", which sets `replaced`.
Before this, a failed or unreadable sign-in read marked a working account signed out, its usage
was never read again, and Automatic put it last until the Accounts tab was opened. Any other
failure of a sign-in or usage read is a defect, reported through the `accounts` reporter (stage
`sign_in_read` or `usage_read`).

Codex reports its plan's windows in its own session files: each rollout `token_count` record
carries a `rate_limits` snapshot (`primary` and `secondary`, each `used_percent`,
`window_minutes` and `resets_at`, per `RateLimitSnapshot` in Codex's protocol). The Codex history
parser reads it (`adapters/codex/rate-limits.ts`), and usage from a history file is stamped with
the session's agent and account like usage from a status line. A session on an API key writes a
null snapshot, so it shows no windows.

## A login replaced inside a session

A home holds one login, so a `/login` in any session on it, or `claude auth login` in a terminal,
replaces the login of that home. No hook fires and the status line names no account, so Kangentic
notices it itself. Before task #1113 the next sign-in read rewrote the row's email: a `/login` in a
session on the agent's own home, to a login folder account 3 held, left the tab listing that login
twice and the login the home held before listed nowhere.

**One login is its email and organization.** `claude auth status` reports `email` and `orgId`, and
the home's state file records `oauthAccount.emailAddress` and `organizationUuid`. Two identities name
one login when the emails match ignoring case and the org ids match where both are known
(`sameLogin`, `account-identity.ts`), so one email in two organizations is two accounts, and a row
stored before org ids still matches its own login.

**A row never silently becomes another login.** Every sign-in read goes through `decideIdentity`,
which is pure and idempotent, and the service applies its answer:

| The home now holds | The home's row | The list |
|---|---|---|
| Its own login | Unchanged; a `replaced` row runs again | |
| A login another row names | Keeps its email, `replaced`, usage dropped | The other row is the login's only row |
| A login that runs there, named by a row that is `signed-out`, `link-failed` or `not-found` | Takes the new login, usage dropped | That row takes the old login instead, `replaced` |
| A login no row names | Takes the new login, usage dropped | The old login moves to a new folder row, `replaced` |
| A login only a `replaced` row names | Takes the new login | That row takes the old login instead |

A `replaced` row reads as signed out in the tab, with its email and Sign in, and takes no session
and no usage. The new folder row in the fourth case is there so its Sign in lands in a folder of its
own and never replaces the login the home holds now. Nothing on disk is moved or deleted. A user
with one account is the exception: their row is whatever their CLI is signed in to, as before
accounts, so a new login there adds no row.

**The login goes to the row that can run.** The third case of the table is there because of Sentry
DESKTOP-8D. The agent's own home took a login that a signed-out folder row listed. The own row was set
aside for that row, which could not run, and later reads changed nothing. Every account read Not
signed in while the own home was signed in. Now the home that holds the login takes it, whichever
happened first: the folder signing out or the own home taking its login. A list stored in that state
settles at the next read. Five limits apply:

- The found login has to run (`ok`). A login with no plan moves nothing, so two rows that both cannot
  run never trade a login back and forth.
- A listed row that is signed in keeps the login, on a plan or not.
- A folder row with no email yet is set aside as before (`already-listed`): it can be in the middle
  of its sign-in. Once it is set aside and its sign-in has ended it takes the login like any other
  row, and so does the agent's own row with no email.
- A row that Add account made takes no listed login while its sign-in is open, with or without an
  email. The read at the end of that sign-in decides (`rowsBeingSignedIn`).
- A `replaced` row whose links fail stays `replaced`, so it is not reconciled again on every pass.

A refusal mark on the login moves with it, so a lapsed plan is still checked on its new row. Live
sessions in both homes run as the row that took the login. When the folder signs back in to the same
login, its row stays set aside and the login keeps one row. A session's stored record keeps naming
the home it ran in.

A list that already names one login twice (written
before this) is settled on the next read: the agent's own home yields, else the newer row, set aside
with no email since the login it held before cannot be known.

A read with no answer, or a signed-in answer with no email, is never a change. Each change is
logged and reported as `identity-changed` with how it was reconciled (`to-listed`, `to-new`,
`merged`, `already-listed`, `duplicate`) and never the email. It also carries `previous_status`,
the row's status before the read. An `already-listed` on a row that was `signed-out` is a home
signed in later to a login another row holds, which is expected. One on a row that was `ok` is a
list that kept the login twice.

A `to-listed`, `merged` or `to-new` report also says where the new login could have come from,
because Sentry DESKTOP-4R's `to-listed` events on a Mac could not tell a user's `/login` from a
folder account's own Claude process writing into the default home (probe P5 below):

- `kangentic_sign_in: yes` means a Kangentic Sign in or Add account terminal for this agent ended
  since the row's last read found its own login. It points at that sign-in landing in the wrong
  home. It counts a sign-in that read back signed out too, since that is how one landing elsewhere
  looks from its own folder. With `since_own_read: unknown` no read in this run found the row's
  own login, so it counts every sign-in since the app started.
- `moved_sessions` counts the sessions live on that home at the read. `0` rules out a live
  Kangentic session there, not one that ran `/login` and ended before the read. `unknown` means
  the move of those sessions failed or no handler was wired.
- `kangentic_sign_in: no` with `moved_sessions: 0` leaves a terminal outside Kangentic, a session
  that already ended, or a folder account's own process.
- `listed_home_holds: yes` says the home of the row that named the login still records it, so one
  login is live in two homes: a copy. `no` is a move. `unknown` means that home's login could not
  be read. For `merged` that row is the one that could not run, which takes the replaced login in
  the same step.
- `since_own_read` says how long before the change the row last read its own login.

Route (b), a folder account's own Claude process writing the default home's login, cannot happen:
Claude keys each config folder's login apart, on macOS too by its code and docs (probe P5). The
Claude adapter says so with `homeLoginsKeptApart`, and only an adapter that sets it gets the count
below. For such an agent, a `to-listed` change with `kangentic_sign_in: no` and
`listed_home_holds: yes` is a sign-in outside Kangentic when no Kangentic window held the focus from
15 minutes before the row last read its own login until the change. It is counted once per agent per
run in usage analytics (`outside_sign_in_while_away`) and not reported; the home is reconciled the
same way. The count needs no window focused at the report, and a last blur at or before the start of
that window (an app that never held the focus this run qualifies); a focus that cannot be read
reports. A `/login`
typed in a Kangentic session blurs the app for its browser step, and a read during that step still
finds the old login, which is why the window opens 15 minutes before the read. A browser step left
open longer than that, with a read inside it, is counted. No focus rules out only a `/login` typed
at this computer. One sent into a session from a paired phone or by an agent's message is counted
too, which is right: it is a person's or an agent's action, not a Kangentic defect. With no read of
the row's own login this run there is no window to judge, and it reports.

**Sessions follow the login, not the home.** A live session keeps two accounts: `homeAccountId`, the
home it was spawned in, which never changes, and `accountId`, the login it runs as. When a home's
login changes, every live session spawned there is re-pointed to the row that names the login the
home now holds (`SessionManager.repointAccount`), and pushed so its context bar follows. Its usage
reports, the continuation at a limit, and Switch to read `accountId`. A background-session stop, a
Command Terminal's reap and the session's record keep the home, which is where the CLI keeps what
they reach. Every session on the home follows, which assumes a running session reads the new login;
probe P2 below decides that.

**Usage never lands on the wrong row.** `refreshUsage` skips a `replaced` row, and after an idle read
it compares the home's state file with the row: a home holding another login is reconciled instead
of stored. `recordUsage` drops a live report stamped with a `replaced` row.

**Detection.** The adapter declares two cheap reads on its account support: `readHomeIdentity` (the
state file, no CLI run) and `loginFiles` (`<home>/.credentials.json` on Windows and Linux, nothing on
macOS, where the login is in the Keychain). For an agent with two or more accounts, Kangentic
watches each home's login file (`account-login-watch.ts`, debounced two seconds, started 20 s
after registration by the usage refresher, since registration reads no database), and checks a
session's home at each turn end and when the session ends. Every scheduled pass checks every `ok`
row the same way. A check runs `claude auth status` only when the state file names another login
than the row. A `replaced` row whose home names a login listed on a row that cannot run is asked at
most once a minute while the answer leaves it set aside (`checkSetAsideRow`), and spawns that
overlap share the run. A new login in the home or a new status on the listed row asks at once.
Signing in again to the same login inside that minute is noticed at the next check after it.
Startup and the tab opening read every row through the CLI, as before. The state file
is parsed again only when its size or time changed. A CLI in a WSL distro keeps its login in the
distro, so its homes get no cheap check and its own home no Sign in from this side.

**Sign in beyond a folder row.** `loginCommand` covers the agent's own home too, run with no home variable as
the user's own terminal does, and `loginEmailArgs` fills in the row's email (`claude auth login
--email`). The browser still signs in whatever claude.ai login it holds. A Sign in that lands
another listed login leaves the row set aside and the dialog names the row that login belongs to.
An Add account that signs in the login of a row that is set aside, signed out or without its links
hands that row the new folder, so it runs and keeps its place. Sessions still
running in a set-aside row's old folder keep following the login that folder holds. The agent's own
home cannot move. The CLI is asked about it again first, since it may have been signed in since; if
it still cannot run the login, the new folder keeps the login, with any refusal mark and live
sessions, and the home's row is set aside with no email. The tab offers
Sign in on a signed-out or set-aside folder row, and on the agent's own row while it reads Not
signed in (task #1347), except where the CLI runs in WSL (`unsupportedTarget`).

**An agent switches with a tool, not `/login`.** `kangentic_switch_account` restarts the calling
task's own session on a listed account once its turn ends. Its description, which every agent with
the MCP server reads, says to use it instead of suggesting `/login`
([session tools](mcp-server/session-tools.md#kangentic_switch_account)). The server's instructions
carry no line for it: they are capped at 4,096 characters and the worst case is already at the cap.

Kangentic never refuses or delays a `/login` or `/logout`: no setting, hook or wrapper makes one
fail. Every guard above acts after the command lands. Claude's `forceLoginOrgUUID` would refuse a
`/login` to another organization, so it is not used.

### Probes

The design rests on what Claude does, and some of it is not documented. These run in sandbox homes
only, each swap a real `claude auth login`, never a copied `.credentials.json`, and need the owner's
browser sign-ins, so none has been run yet:

| Probe | Question | Decides |
|---|---|---|
| P2 | Does a running session pick up a login another process wrote to its home? | Whether every session on a home follows a swap, as built, or only the one that ran `/login` |
| P2b | Does a session's token refresh write its old login back over a new one? | Whether a home's identity can flip back, which the reconcile above follows either way |
| P6 | What does a `/login` write, in what order? | That the watched file and the state file change together |
| P7 | What does `/logout` inside a session leave? | That it reads as signed out, never as a change of login |
| P8 | Which login lands with `--email` when the browser holds another? | The Sign in dialog's warning |
| P3, P4 | Does `/login` revoke the replaced login, and does a superseded refresh token revoke its family? | Whether Phase 3 can be built. Destructive: a throwaway login only |
| P5 | Where does `/login` write on macOS for a non-default `CLAUDE_CONFIG_DIR`? | Answered from Claude's code and docs, no Mac: in a Keychain item of that folder's own. See below |

**P5, read 2026-12-11 (Sentry DESKTOP-4R).** The published `@anthropic-ai/claude-code` packages
were unpacked, not run. 1.0.128, 2.0.77 and 2.1.112, the last release that ships `cli.js`, build the
Keychain service name in one function: `Claude Code` + the OAuth suffix + `-credentials`, then, only
when `CLAUDE_CONFIG_DIR` is set, `-` and the first 8 hex digits of the SHA-256 of the config folder.
The default home reads `Claude Code-credentials` and each account folder an item of its own. Every
`security find-generic-password`, `add-generic-password` and `delete-generic-password` goes through
that name, with no fallback to the default home's item. From 2.1.113 the package ships a compiled
binary with no readable source. 2.1.346's (darwin-arm64) still holds the same `security` command
strings. Claude's authentication docs (code.claude.com/docs/en/authentication, "Credential
management", read 2026-12-11) say the same for current versions: with `CLAUDE_CONFIG_DIR` set, the
`.credentials.json` fallback lives in that folder and the Keychain entry is keyed to it. The one
exception they name is a Console sign-in without an API key, which is kept outside the folder and
has no plan to track. So no folder account's process can write the default home's login, on any
platform.

`node scripts/probe-agent-accounts.mjs logins --agent claude --label <name>` records each sandbox
home's login by the CLI and by its state file, and when its `.credentials.json` last changed, never
a token. Run it before and after each swap.

**Keeping a replaced login signed in is not built.** Doing it means keeping a copy of each home's
login and moving the replaced one into a folder of its own after a swap. Claude rotates its refresh
token, and user reports on its issue tracker say presenting a superseded one can revoke the whole
token family. Until P3 and P4 show a moved login survives with one live holder, a replaced login
stays listed one Sign in away. On macOS each home's login is a Keychain item of its own (P5), so a
move there would rename an item rather than a file, which nothing has measured.

## At a usage limit

With `autoSwitchAtLimit` on, a task's session that reaches its account's limit continues on the
next account (`account-continuation.ts`). A failed turn triggers it when two facts hold together:

1. The turn failed, and the adapter reads the failure as a usage limit.
2. A read of that account, at most a minute old, shows it has no room.

A percentage alone never moves a session. The value moves while a turn runs, and a CLI reports a
momentary rate limit with the same error as a spent plan and retries those by itself. The next
account is read before it is chosen. The session then restarts in place on it, resuming the same
conversation with the prompt `Continue.`, and a toast names where it continues. A resume that
starts on a full account is the second trigger, described below, and carries its own opening
prompt instead.

**Full accounts are read before the session waits** (task #1541). When no account has room by its
stored reading, each signed-in account that reads full is read too, in list order after the
session's own, and the first with room takes the session. Sessions that reach a limit together share
one read per account (`AccountUsageRefresher.readShared`). A read that is queued, running, or settled
within the last minute counts, a failed one included, so 16 sessions never queue 16 timeouts.

When every account is full, the session waits where it is, one toast names the first reset, and it
continues once a later read shows room, on another account or on its own. `recheck` runs after every
read and every change to the accounts or their settings. It decides a waiting session only when an
account has room by its stored reading. That decision can read full accounts, and each read runs
`recheck` again. That ends, because a session being decided is not decided twice and an account is
read at most once a minute.

**A wait with no way on ends.** `recheck` drops a session waiting at its limit when Automatically
switch is turned off, when its own account is removed, or when no other account is listed and its own
is still full. Usage is read on a schedule only for an agent with two or more accounts, so nothing
would notice the last one's reset. The session then stays where it is until someone prompts it, and
the idle timeout and workflow recovery treat it as any other.

**A waiting session keeps running.** The idle timeout does not pause it, workflow recovery sends
it no step check and no nudge, a resume's step check waits for it, and the hang check does not take
it for a hung turn (`isWaitingAtLimit`, `limit-wait.ts`). Before this, the idle pause
ended the session, the continuation dropped it, and nothing resumed it. The cost is that each
waiting agent keeps its process and its place under `agent.maxConcurrentSessions` until an account
frees, which for a weekly limit can be days. Pausing it by hand still works. A session waiting
because its account was refused (below) is paused as usual, since no reset ends that wait. A waiting
session that starts a tool or finishes a turn by itself, because someone prompted it after a reset,
stops waiting and is not restarted (`noteAnswered`), even when a decision was already reading
accounts for it. A subagent's tool does not count, since the provider may have answered it before the
limit.

**An account that still reads near full is decided at its next read.** The read at the limit can
fail and leave a session's live 99 stored, or find a spent window at 99. The percentage alone still
moves nothing. The session is remembered, and moves once a later read finds the account full. It is
dropped when a read finds the account under 95%, the agent is answered, or the session ends. Until
then nothing shows it is at its limit, so the idle timeout and workflow recovery treat it as any
other session.

With one account listed, no session moves or waits. A session at its limit stays there until someone
prompts it.

**Each outcome is logged** in the task's project log, with row ids and never an email:
`[ACCOUNTS] session <id> on account <id> waits: ...` or `left alone: ...`, with the reason. A
session waits because no other account can take it (with the first reset), or because its account was
refused and no other has room. It is left alone because Automatically switch is off, no other account
is listed, its account was removed, or its own account has room or reads near full (with the
percentages and when they were read). A move or a failed restart has its own line. A session that
goes on waiting is logged once.

A Command Terminal or a workflow's own agent is not
continued: at its limit it waits as before. A session the continuation is deciding, or holds
waiting, is left to it by a move that follows the order (`isHandling`).

The read that proved an account full is the stored 100, which holds until the window resets or an
idle read finds it was reset early (see "Usage"). So every later spawn, a column move included, passes over that account.

**A resume that starts on a full account is continued too.** A resume Claude refuses at a spent
limit can end with no hook but its start. Measured in task #1147 on 2.1.330: the resumed session's
`events.jsonl` held `SessionStart` (source `resume`), then nothing until the owner restarted it 9
minutes later. No prompt, no `StopFailure`, so no failed turn ever reached the continuation, and
the opening prompt (the Testing column's handoff) never reached the conversation.

A task session's first `SessionStart` now calls `onSessionStarted`. It acts only on a resumed
session (`resuming`). A fresh session at a limit fails its turn, which fires, and a move at its
start could cut it short before its conversation was written. A later `SessionStart` in the same
session, after a compact or a clear, is not a start. When the row of the account it started on
shows no room, or a window at 95% or more (`NEAR_FULL_PERCENT`, since a spent account reads 99),
the session is decided as a limit would be. Its account is read, and only a read that finds it full
moves it, or leaves it waiting with every account full. The percentage decides whether to read,
never whether to move. The move restarts the session with its own opening prompt, read from its
session record, never `Continue.`, since that prompt was never answered. A session that started
with none resumes idle. A failed turn on a session already waiting this way keeps its opening
prompt. An account under 95% costs nothing, and no read runs. The check catches three starts: a
spawn named to a full account, a spawn made while every account was full, and a spawn on an account
whose stored 99 came from a live report before any read stored its 100. The call runs off the event's stack and is
never awaited, since the spawn may still hold the task's lock that a restart takes.

A session moved during its return recap keeps the column's message waiting on that recap: the
restart carries the recap mark to the session that replaces it (`carryRecapAcross`), so the
message goes there once the replacement's recap turn ends, never dropped with the old session. A
restart that resumes idle, with no prompt, takes no recap turn, so the message goes at once. While
the session waits with every account full, the recap's 20-minute bound is paused.

## A plan that ran out

On 2026-12-01 account #1's Ultra plan expired and Claude refused every turn on it, while Kangentic
kept it Active and kept sending sessions to it (task #1278). Nothing Kangentic reads while idle
tells a lapsed plan from a working one: `claude auth status` kept answering `loggedIn: true` with
the old plan from a cached profile, the state file kept the old plan name, and `claude -p /usage`
exited 0 with the old figures (its cache simply went stale, which a network drop also does). A
refused turn is the only proof. A stale usage read is the hint that asks for one (task #1279): after
#1278 shipped, the same lapsed login read `cache-stale` for hours with no turn run on it, and
Automatic then ranked it first on the 7d reset it kept and moved running sessions onto it.

**A stale usage read checks the plan.** A read that comes back `cache-stale` runs a check turn on an
unmarked account before it returns (`checkPlanWhenInDoubt` from `noteEmptyUsageRead`), at most once
per account per 15 minutes. That covers the startup pass, the 15-minute pass, the tab's refresh and a
spawn's read before ranking. The read waits for the check, up to 10 seconds
(`STALE_READ_CHECK_WAIT_MS`). The refresher reads one account at a time and the follower evaluates
after each read, so whatever ranks next sees a refused account already marked. A refused or
answered turn returns within that time. With no network every account reads stale and a check can
run to its own 60 s bound, so past 10 seconds the read returns and the check finishes on its own; a
mark it sets then re-places the running sessions through `onRefused`. Such a pass takes up to 10
seconds per stale account, once per account per 15 minutes, and a spawn still waits no longer than
its own read-before-ranking bound. A check with no answer changes nothing. After the wait the read
looks at the row again: a check that marked it refused turns the read's report into a count. The
report of any other stale read carries `plan_check`: `answered_ok`, `refused` (a check that refused
with no mark, as a sign-in read alone can), `no_answer`, `failed` (a defect, reported apart),
`pending` (past the 10 seconds), `skipped_recent` (a check ran in the last 15 minutes) or
`skipped_marked` (a key-file row, or one no longer listed: a marked row is counted). The usage pass
and the check share the 15-minute interval and the check is stamped after the read's CLI run, so a
scheduled second read often lands just inside it and reads `skipped_recent`. The stale reading
itself does not change how the account ranks. It writes nothing to the row, a working plan's reset
time is still true, and demoting a stale account would let one stale read move the top and the
running sessions with it.
Only a fresh read ends a stale streak, so a demotion would outlast an answered check.

**The signal.** Claude's StopFailure hook names the refusal in its `error` field:
`oauth_org_not_allowed` for the lapsed plan (measured on 2.1.333). The hooks reference also lists
`account_on_hold` and `billing_error`, with no meanings given; each refuses the account rather than
one turn, so `isPlanRefusal` on the adapter reads all three. None of them is a retry word, so the
event stays `turn_failed`. No refusal string is matched outside the adapter.

**The mark.** A refused turn calls `AccountService.notePlanRefused`, which sets `refused_at` once,
logs it, and reports `plan-refused` (see "What is reported"). The row then reads `no-subscription`,
which every check that keys on `status === 'ok'` already passes over: `hasRoom`, Automatic order
(the row sorts last), `topAccountWithRoom`, the spawn chooser, Switch to, and
`kangentic_switch_account`, which refuses it with its own reason. Under Automatic the follower then
moves the agent's other running sessions off it by itself. A marked account is not read for idle
usage. A sign-in read cannot clear the mark, since it writes only `status`; a sign-in that lands
another login in the home (`to-new`, `merged`, or a one-account home's first read) clears it, since
the refusal was the old login's. In `merged`, a mark on the row that named the new login moves with
that login. A row set aside (`replaced`) loses its mark too, so the next login
its home takes starts unmarked, and the row that keeps a replaced login starts unmarked.

**The continuation.** A refused task session is moved on its own branch (`decideRefused`): its
account is not read first, since a read finds room and `decide()` would leave the session alone.
Each candidate is read before it is chosen, as at a limit, and the session restarts on the first
with room with `Continue.`. The toast is titled No subscription. This branch ignores
`autoSwitchAtLimit`, which is about usage limits: nothing runs on a refused account at all. With no
account to take it the session waits where it is, one toast per session says so, and `recheck`
moves it once an account has room, its own included once the mark clears. A resumed session that
starts on a marked account takes the same branch from its SessionStart, so its toast names the
refusal, not a limit.

**The way back.** `checkPlan` runs one short turn on the account (`claude -p hi --output-format
json --no-session-persistence --safe-mode`). Measured on 2.1.333 against the lapsed plan: exit 1,
`is_error: true`, `api_error_status` 403, `api_error_type` `permission_error`, `api_error_code`
`oauth_not_allowed_for_organization`, and Claude's message in `result`. A refused turn costs
nothing; an answered one is one short turn and writes no conversation. The adapter reads the JSON,
and only the measured `api_error_code` values count as a refusal: another 403 (a model the
organization has not enabled) is no answer. Answered clears the mark and the sign-in is read
again, unless a refused turn marked the account while the check ran; refused keeps the mark and
stores Claude's first sentence as `refused_text`; a run with no answer (a timeout, no network)
throws `PlanCheckError`, an expected failure, and changes nothing. Checks that overlap for one
account share one turn, whoever asked. An adapter that recognizes a refusal also runs `checkPlan`,
since an answered check is the only thing that clears the mark. It runs:

- Once just after the mark is set, for Claude's words.
- On every startup and scheduled pass while the mark is set, a one-account agent's too, in place of
  the sign-in read that cannot clear it.
- On the row's Try again, through `accounts:checkPlan`. A refusal raises the Still no subscription
  toast, which names the agent by its display name; an answer shows on the row, with no toast. A
  check with no answer raises Couldn't check account, with the reason main gave.
- After a background run on the account failed, or after a usage read on it came back
  `cache-stale`, at most once per account per 15 minutes for both together
  (`checkPlanWhenInDoubt`). A run's own error text is not the hook's code, and a stale cache is how a
  lapsed plan's read looks. A run that was stopped (an abort) asks for nothing. A report from either
  carries the stage `plan_check_after_failed_run` or `plan_check_after_stale_usage`.

**Background runs follow the list.** The Automation agent's runs (terminal and task names,
condition checks, commit and pull request drafts) and the Knowledge Graph's answers and summaries
start on the top account with room, through `resolveBackgroundRunAccount`, for an agent with folder
accounts. It ranks on the readings already held, so a run never waits on a usage read the way a
spawn does. The account's home variable reaches the adapter as `accountEnv` on `SummarizeOptions`,
`AnswerFromContextOptions` and `AnswerSessionInput`; a warm answer session is keyed by its account
too. A key-file agent's runs stay on its own login, since a key file's variables are keys, and a
CLI in WSL keeps its one login.

**The row.** Settings > Accounts draws a `no-subscription` row with its warning pill, whose tip is
`refused_text` and when the refusal started, with the name, plan and bars stepped back
(`opacity-45`, as a full row) and the plan pill hidden. Its action slot holds Try again, on a
one-account agent too, ahead of the `reorderable` branch as Limit reached is. While the check runs it
reads Checking with the spinner the tab uses for a usage read, and takes no click.

**Move log lines.** Each move request writes one `[ACCOUNTS]` line naming who asked (`switch` or
`follow`), the agent, the target row id and how many moved now, wait or failed, and each restarted
session writes one more (`move ...` or `continuation ...`). Row ids only, never an email. A line
written about a session goes to that session's project log (`runWithProjectLogContext` carries the
project's folder, which the log mirror prefers over the open project's).

## The tab

Settings > Accounts lays out its agents with the pure helpers in `utils/account-cards.ts`. An agent
gets a card of its own when it has two accounts, reports usage, has a variable that outranks its
accounts, or runs in WSL. Every other installed agent is one line on the More agents card, whose
one Add account opens a menu of those agents. The Account switching card holds Order and the
switch, and shows once an agent that reports usage has two accounts. Both settings act through
usage, so its description names those agents.

Rows carry no number. The list's order is the position, and the Active pill marks where new
sessions start. A row shows its drag grip only while the list is in the user's order: Manual, or an
agent that reports no usage, which Automatic cannot sort. Usage lines come from
`accountUsageLines` (`utils/rate-limit-window.ts`), one per declared window the account has and
then any other window the CLI reported. A declared window the account does not have draws no line,
so two rows of one agent can differ in height. A reset reads as a countdown (`41m`, `3h 14m`, `1d 4h`) and its tip gives
the moment. The percent beside the bar is what is used. The bar's tip says how much of the window
has passed, which is what the tick on the bar marks.

An account at its limit (signed in, a window at 100%) has no Switch to (task #1247). A "Limit
reached" label takes that slot, drawn like Active in the row's neutral tone with a warning icon,
since the red bar already says why. Its tip names when the account frees, and it has no tip when no reset time is known. It is the one slot that
grows to fit its words, ending on the same right edge as Active and Switch to. The rest of the row
mutes, whichever window is full, while the label and the menu stay at full strength.

Each row's menu sits after its action slot. A folder row offers Sign in while it reads Not signed in,
then Remove, in every state. The own row (task #1347) offers Sign in on the same terms where
Kangentic can run its CLI's sign-in (a folder agent not in WSL), and Remove only while
`isOwnLoginRemovable` holds: another account is listed, and the agent keeps its own card without
the row. An agent that reports no usage would otherwise drop to a More agents line, which
draws no rows. A one-account card's signed-in own row has no menu. Remove asks first, with one
confirm for every row: "Remove account?" over "<name> will be removed from the account list.", or
"This account" for an own login whose email is not read yet.

While it waits, the tab never goes blank (task #1202). An empty, unchecked list draws one skeleton
card: its icon and name are still bars (`SettingsCard`'s `placeholder`), the header has an empty
outline the size of Add account, and one `AccountRowSkeleton` row is built on `AccountRow`'s own
layout. That row is 104 px, the same as a real row with two usage lines, so a first account lands
in its place. "No agents with accounts" shows only once a checked list is empty. The tab's own usage
read takes 13 to 35 s, and while it runs each card whose agent reports usage has a spinner after its
name, with the tip "Reading usage" (`usageReads` in the accounts store). The bars meanwhile show the
last saved read, and a window whose reset has passed draws as Not started. None of these swaps
animates, so a restore replays nothing.

## Signing in

Add account runs the CLI's own sign-in (`claude auth login`) in a terminal of its own
(`account-login.ts`), pointed at a new account folder. It is a raw PTY in the pty host and not an
agent session, so it has no registry row, no hooks and no task tag. Kangentic reads nothing from
that screen. When the terminal ends, `identify` asks the CLI who signed in. A login already in the
list (the same email and, when both report one, the same organization) adds no row. The dialog
names the existing account, or that account takes the new folder when its own is not signed in. A sign-in that did not finish removes the row it made, and so does one
whose terminal could not start. The folder stays. The dialog opens on the click, with the
terminal's box empty, because main may first have to find the CLI. Closing it before main answers
cancels the sign-in that then starts.

Add account also finds the login the agent's own home holds while account #1 names no email yet.
The service finds it in the home's state file, then asks the CLI. Only a login the CLI confirms
there removes the new row, and account #1 takes that login. A CLI that gives no answer, or finds
the home signed out, keeps the new row.

A Sign in on account #1 while it is set aside with no email can land a login another account
already holds. The row then stays set aside, and the dialog names that account.

## Per agent

What ships is what was run on real accounts, or cannot touch a conversation:

| Agent | Accounts | Why |
|---|---|---|
| Claude Code | Enabled, a folder per account | Run with three real accounts: sign-in, shared history, resume across accounts, usage, switching |
| Aider, Cursor, Droid, Warp | Enabled, a key file per account | A key file only adds a variable to a session's env, so no conversation can move. None was run with a real second key. |
| Codex, Gemini CLI, Grok Build | Built, not enabled | Written from each CLI's source and docs. No second account was available to run them on. |
| Qwen Code | Built, not enabled | A key file per account, from the bundle's source. Nothing was run. |
| Kimi Code, Copilot, OpenCode, Goose, Antigravity, Ollama | Not built | See the end of this section. |

**Built, not enabled** means the declaration, its tests and its docs are in the tree
(`adapters/<agent>/accounts.ts`) and the adapter does not declare `accounts`, so the agent has no
card. Enabling one is two lines: `readonly accounts = <AGENT>_ACCOUNT_SUPPORT` on the adapter, and
the agent's name in `tests/unit/agent-accounts-enabled.test.ts`, which pins the enabled set over
the real registry. Each `accounts.ts` header names the run that has to pass first. The order they
are closest to ready: Grok (one real sign-in and a session on a current version), Qwen (one
session seen using a key file), Codex (two ChatGPT logins, `scripts/probe-agent-accounts.mjs`),
then Gemini, which has the most parts and the only failure modes that touch stored chats.

The rest of this section describes the four as built. Each adapter's `accounts.ts` header says
what was measured and what was not.

| Agent | An account is | Shared with the user's home | Sign-in | Usage | Not proven |
|---|---|---|---|---|---|
| Claude Code | A `CLAUDE_CONFIG_DIR` folder | Conversation and setup folders linked, prompt history hard linked, settings built part by part, key bindings copied, state file derived | `claude auth login` | Live and idle | Nothing: measured with three accounts |
| Codex | A `CODEX_HOME` folder | `sessions`, `archived_sessions`, `generated_images`, `attachments` and `thread-writer-locks` linked; `history.jsonl` and `session_index.jsonl` hard linked; `config.toml` copied | `codex login` | Live only, from the rollout | A signed-in run, and a resume under another account |
| Gemini CLI | A `GEMINI_CLI_HOME` folder, data in its `.gemini` | `tmp` and `history` linked, the project registry copied, settings derived | Gemini's own screen | None | The sign-in screen, and a resume under another account |
| Grok Build | A login file, `GROK_AUTH_PATH` | Everything: `GROK_HOME` does not move | `grok login` | Idle, from Grok's billing answer | `grok login` writing the file, two accounts at once, and a resume under another account |

What each one adds to the shared shape:

- **Codex keeps its databases per account.** Codex finds a conversation by its id in the rollout
  file's name when its SQLite index has no row, so the index is not shared. Sharing it was
  measured to break: a shared row holds a path through the account folder, and with that folder
  gone the user's own home could not resume the conversation. An account spawn sets
  `CODEX_SQLITE_HOME` to its folder, and the `config.toml` copy drops a top-level `sqlite_home`.
- **A Codex conversation stays on its account** (`conversationsStayOnAccount`). Rollouts hold
  encrypted reasoning, and OpenAI's backend has refused a resume across logins. So a resume runs on
  the account its session record names while that account is signed in, even when the list has
  moved it or it is full, and Switch to leaves Codex's running sessions where they are. Codex also
  declares no `isUsageLimitFailure`, so it is never continued on another account at a limit.
- **Gemini's project registry is copied before every spawn** (`required`). With an empty registry
  a second home claimed the storage slot of a project folder that had no ownership marker, and the
  owner's chats were then filed under another project (measured). A copy that cannot be made
  blocks the account.
- **Gemini's settings are derived, and required.** `settings.json` holds the sign-in method, which
  is the account's own, beside `general.sessionRetention`, which decides when Gemini deletes old
  chats from the shared folder. The account gets every setting but the sign-in method. If the
  user's file cannot be read, the account is blocked instead of run on default retention.
- **Gemini account sessions share one trust file and keep their login in a file.** The account's
  env points `GEMINI_CLI_TRUSTED_FOLDERS_PATH` at the file Kangentic's trust step writes, and
  sets `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=false`: set to `true`, Gemini keeps the Google login in
  one keychain entry every home shares and deletes the folder's own file. On macOS the seatbelt
  sandbox's runtime folder (`<home>/.cache/.gemini`) is linked whole, since that sandbox keeps the
  chats there. A Gemini account is always a Google sign-in: an API key typed into Gemini's dialog
  goes to one keychain entry.
- **Gemini has no sign-in command** (`loginIsInteractive`). Add account starts Gemini itself in
  the account folder, the user signs in on its screen and exits, and the dialog says so.
- **Grok reads its plan usage with no session** (`readGrokIdleUsage`): `initialize`, then the
  `_x.ai/billing` request, over `grok agent --no-leader stdio`. Measured on 1.0.0: about half a
  second, no model turn, no session folder. The share used is `config.creditUsagePercent`, which
  xAI's backend leaves out at zero, so a missing value reads 0. With usage known, a Grok session
  whose turn fails with a limit and whose account then reads full continues on the next account,
  as Claude's does. Neither the percent on a used account nor a resume under another account has
  been seen, so both are best guesses and both are reported when they go wrong.
- **Grok moves only its login file.** Nothing is linked, so no conversation can land anywhere new.
  An account's sessions run standalone (`--no-leader`): a leader process is one per `GROK_HOME`
  and reloads that home's `auth.json`. Two things stay shared by the home: the models cache, which
  the account that wrote last decides, and a team's managed configuration, which would apply to
  every account's sessions.

Researched and not built as folder accounts:

- **Qwen Code** has key-file accounts built instead (not enabled). Its login is an API key under the variable its
  chosen provider names, and Qwen reads a variable from the process env before any `.env` or
  settings value, so a key file is the account. A `QWEN_HOME` folder was not built: it still reads
  the user's own `~/.qwen/.env`, Qwen removes a linked `file-history` folder daily on Windows and
  refuses one elsewhere, and Qwen names no signed-in user.
- **Kimi Code** has no accounts yet. Its `config.toml` mixes the login's own provider entries
  with the user's settings and has no JSON form to derive, its session index stores absolute
  paths, and its locks and local database have not been run through a folder link. No Kimi Code
  2.x was installed to measure, and its brief says not to ship it unmeasured.
- **Copilot, OpenCode 2, Droid, Goose, Antigravity** keep the login somewhere a folder cannot
  split: an OS keychain entry shared by every home, or the same database as the sessions.

## What is reported

Most of these declarations could not be run on a real second account, so a wrong guess first
shows on a user's machine. `account-report.ts` sends each of these to error reporting once per
run, tagged with the agent and the problem, and grouped as one issue per agent and problem. The one
exception is `spawn-account-unresolved`, whose `all-signed-out` reason has its own issue and level:

| Problem | When |
|---|---|
| `folder-link-failed`, `folder-entry-user-owned`, `folder-entries-kept-aside` | An account folder's link or copy could not be made, an entry there was not Kangentic's to replace, or what the folder held was the account's own and was kept aside (a clashing entry, a `CLAUDE.md` a person wrote). With the entry's name, `blocksAccount` and `default_home`. A `folder-entry-user-owned` also carries `shape` (`link-elsewhere`, `file`, `link` or `not-a-file`, sent as its `reason` too) and, for a link, `link_target`: where the link points by the path it names, as `builtin-home`, `kangentic-account`, `recorded-home` or `other`. |
| `folder-change-replaced` | A setting, server or approval changed from a session on an account was replaced by the home's at that account's next spawn. For `settings.json`, only a part the home changed too. With the entry's name (`settings.json`, `keybindings.json`, `.claude.json`), never what changed. |
| `spawn-account-unresolved` | An agent had accounts and none could be prepared, so the spawn ran on the agent's own login. With `accounts` (the listed ones), `named`, and how many of the agent's rows read each status (`status_ok`, `status_signed_out`, `status_no_subscription`, `status_not_found`, `status_link_failed`, `status_replaced`). When every row is signed out or has no plan, its reason is `all-signed-out` and it is a `warning` in an issue of its own: the agent starts and says so itself, and nothing of ours failed. Any other mix is an `error`. A report for a step that threw carries `threw` in place of the counts, and a `reason` of its own (`folder-refresh-threw`, `own-home-check-threw`, `resolve-threw`), so it never uses up the report with the counts. |
| `sign-in-not-recognized` | A sign-in's terminal ended by itself and no login read back. Unproven agents only. |
| `session-not-signed-in` | A session on an account read as signed in started signed out. Unproven agents only. |
| `turn-failed-after-move` | A turn failed within ten minutes of its session being moved to another account. |
| `conversation-refused` | A turn failed with the adapter's words for a conversation tied to another account (`isConversationRefusal`). |
| `plan-refused` | The provider refused a turn on the account itself (`isPlanRefusal`: a plan that ran out, an organization that no longer allows it, an account on hold), so it was marked. Sent once per agent and code per run, with the hook's code as the `error_code` tag (`oauth_org_not_allowed`) and as the `reason`. Never the provider's words, which the row shows and nothing sends. A marked account is not read for idle usage, so it stops sending `usage-read-empty`. |
| `usage-read-unreadable` | The CLI answered a usage read in a shape the adapter does not know, with the answer's field names (`keys`). For Claude, a fresh cache whose `utilization` names none of the known windows, or is missing or not a record. |
| `usage-read-empty` | A usage read gave no windows, with the account's kind and a fixed reason (`run-failed`, `state-unreadable`, `state-not-record`, `no-cache`, `cache-stale`, `cli-too-old`, `no-windows`, `no-answer`). `cli-too-old` is never sent: it is counted in usage analytics once per streak (`cli_too_old`). `no-cache` is not sent for an account that never stored a reading, and carries `reading_source` (`idle`, `live` or `unknown`) and `agent_cli_version`. `run-failed` is sent from the second failed run in a row, with the tags `run_failure`, `run_exit` and `agent_cli_version`, and for a `timeout` `host_gap` (`yes`, `no`, `unknown`): whether the pty host, which runs the CLI, wrote a `process not scheduled` line during the run. When every failed run in the streak timed out with `host_gap: yes`, it is counted once in usage analytics (`reason: run_timed_out_host_not_scheduled`) and not sent: the OS did not run the host, as on a hidden Mac with no agent working (Sentry DESKTOP-4E). `cache-stale` is sent from the second stale read in a row, with `cache_age` (`under_1h`, `1h_to_1d`, `over_1d` or `unknown`), `plan_check` (what the plan check after the read did: `answered_ok`, `refused`, `no_answer`, `failed`, `pending`, `skipped_recent`, `skipped_marked`) and `agent_cli_version`. A stale streak whose account a check has marked refused by then is counted once (`cache_stale_plan_refused`) and not sent. `no-windows` carries `agent_cli_version`. |
| `identity-read-failed` | A sign-in read gave no answer, with the account's kind and a fixed reason (`run-failed`, `unreadable`). The account kept its status. `unreadable` is sent on the first read, with the tags `agent_cli_version`, `output_shape` and `output_length` (the answer's shape and a size range, never its text). `run-failed` is sent from the second failed run in a row, counted apart from usage reads, with the tags `run_failure`, `run_exit`, `agent_cli_version` and, for a `timeout`, `host_gap`. A streak whose every failed run timed out with `host_gap: yes` is counted once in usage analytics (`run_timed_out_host_not_scheduled`) and not sent, as for a usage read. |
| `identity-changed` | A home's login was replaced, with the account's kind, how it was reconciled (`to-listed`, `to-new`, `merged`, `already-listed`, `duplicate`), `default_home` and `previous_status` (the row's status before the read), or `stage: repoint` and `reason: repoint` when its sessions could not be moved. A `to-listed`, `merged` or `to-new` report adds `moved_sessions` (`0`, `1`, `2+`, `unknown`), `kangentic_sign_in` (`yes`, `no`) and `since_own_read` (`<5m`, `5-60m`, `1-6h`, `6h+`, `unknown`), and, when a row named the login the home now holds, `listed_kind` (that row's kind) and `listed_home_holds` (`yes`, `no`, `unknown`). For an agent whose adapter sets `homeLoginsKeptApart`, a `to-listed` change with `kangentic_sign_in: no` and `listed_home_holds: yes`, while no Kangentic window held the focus from 15 minutes before the row last read its own login, is counted once per agent per run (`outside_sign_in_while_away`) and not sent. How to read them is under [A login replaced inside a session](#a-login-replaced-inside-a-session). |

Only fixed facts are sent: the agent, the problem, an entry's name, a count. Never a folder path,
an email or a key. `default_home` says where the agent's own home came from, never the home
itself. It is one of four words:

- `builtin`: no home variable was set.
- `inherited`: a home variable the app was started with.
- `login-shell`: one the login shell exports, taken at startup.
- `inherited-ignored`: one that named a Kangentic account folder and was dropped at boot.

`shape`, `link_target`, `cache_age`, `plan_check` and the `identity-changed` facts above are fixed words of the
same kind, about the app's own state. None adds a data class, so Settings > Privacy is unchanged.

A provider's own error text is never sent, because its words can name the
user's organization: a `detail` fact goes as its class (`classifyFailureDetail`: `usage_limit`,
`auth`, `network`, `server`, `refused`, `empty` or `other`) and its length. A caller's error goes
as its class and errno only. A caller's tag is kept only when its value is one short token (a
fixed word, a number, a version), so no path or sentence can ride one. Each problem reports once
per agent and fixed `reason` per run, whatever its other facts, fingerprinted
`['agent-accounts', problem, agent]`. An adapter marks itself `unproven` while its declaration
has not been run with real accounts: Codex, Gemini CLI and Grok Build do, so the two sign-in
reports are in place for the day each is enabled.

A session that starts signed out on an account also marks that account signed out, for every
agent, so the next spawn passes over it and its row offers Sign in.

## Limits

- Folder accounts are enabled for Claude Code only. Codex, Gemini CLI, Grok Build and Qwen Code
  are built and switched off until each is run with real accounts (see Per agent).
  `scripts/probe-agent-accounts.mjs` runs the proof for Claude and Codex once two logins exist.
- As built, Claude Code and Grok Build read usage with no session running and are continued on
  another account at a limit. Codex shows usage only while a session runs: a read with none would start
  its app-server, and each start that is stopped early leaves a plugin clone behind in the home's
  `.tmp`. Gemini has no usage read.
- `isUsageLimitFailure` for Claude reads the documented `rate_limit` error. A capture of a real
  spent plan has not been taken, so the read of the account's usage is what tells it from a
  momentary limit.
- Non-task sessions are not continued at a limit.
- A change made from a session on an account to `keybindings.json`, once the home has one, or to
  a part of `.claude.json` a user configures (its servers, approvals and global config keys), is
  reported, not kept: the home's copy replaces it at that account's next spawn. A change to any
  other `.claude.json` key is replaced without a report. A change to `settings.json` is kept on
  that account until the home changes the same part, and then it is replaced and reported.
  Copying a change back into the home is not built.
- A folder an account filled before it was linked moves into the home by rename. With the account
  folder on another drive, or a file in it held open on Windows, what cannot move is kept aside
  under `.kangentic-kept-<time>` and reported, and the account reads the home's folder from then
  on. Both folders sit under the user's profile unless the config folder was moved.
- A lock on an account's `.claude.json` that outlasts its budget fails that refresh, and the spawn
  passes the account over. Problems found earlier in that one refresh are not reported.
