---
type: Reference
title: Board config files
description: How kangentic.json and kangentic.local.json define the shared board, which way each sync runs, how a hand edit ghosts or deletes a column, the file schema with its boards, onEnter, onTurnEnd and onExit arrays and a column's firstMessage, the file format version and what an older build does with a newer file, which bad rows are skipped or keep their column, and where Shortcuts, saved Prompts and Board Profiles are stored.
tags: [board, kangentic-json, sync, profiles, shortcuts, prompts]
sources:
  - resource: src/main/config/board-config/
  - resource: src/main/config/board-config-manager.ts
  - resource: src/shared/types.ts
    title: BoardConfig, BoardColumnConfig, BoardFirstMessageConfig, BoardAutomationFilter, TaskFilterList, BoardProfile
  - resource: src/renderer/utils/template-vars.ts
    title: ShortcutContext, resolveShortcutCommand, SHORTCUT_TEMPLATE_VARS
  - resource: src/shared/board/board-prompts.ts
    title: BoardPromptEntry, PROMPT_STARTERS, resolveBoardPrompts, applyBoardPromptChange
  - resource: src/shared/board/board-prompts-legacy.ts
  - resource: src/main/board-prompts/prompt-store.ts
---
# Board config files

## Shortcuts

Shortcuts are custom command buttons displayed in the task detail dialog header and kebab menu. They are configured in the Shortcuts settings tab (not stored in `AppConfig`). Shortcut definitions are saved in the board config files:

- **Team shortcuts** in `kangentic.json` (committed, shared)
- **Personal shortcuts** in `kangentic.local.json` (gitignored, local-only)

Each shortcut has a label, Lucide icon name and shell command. Every shortcut with a command shows in both the task window's header and its menu. Format 5 retired the per-shortcut `display` key: a save no longer writes it, a read of an older file drops it, and a format 5 file that has one gets a warning.

A new shortcut is saved once it has both a label and a command, and an edit that blanks either one is not saved. A file with no shortcuts has no `shortcuts` key.

Template variables available in shortcut commands (defined in `src/renderer/utils/template-vars.ts`):

| Variable | Value |
|----------|-------|
| `{{cwd}}` | Working directory (worktree path or project path) |
| `{{branchName}}` | Git branch name, or the terminals' branch in a Command Terminal (shell-sanitized: git allows `;`, `$`, `&` and backticks in a ref name) |
| `{{taskTitle}}` | Task title, empty in a Command Terminal (shell-sanitized to prevent injection) |
| `{{projectPath}}` | Project root directory path |

IPC channels for shortcuts are in the Board Config group: `boardConfig:getShortcuts` and `boardConfig:setShortcuts`. A change to `kangentic.local.json` is applied to the open board, and `boardConfig:localApplied` tells the renderer to reload the board and its shortcuts. A remote project sends it after its open-time apply too, which waits for the host.

## Prompts

Saved prompts sit under a top-level `prompts` list in the same two files, as Shortcuts do: a team
prompt in `kangentic.json` and a personal one in `kangentic.local.json`. Settings > Prompts and the
[prompt tools](../integrations/mcp-server/prompt-tools.md) write them through
`applyBoardPromptChange` (`src/shared/board/board-prompts.ts`), and `prompt-store.ts` writes only the
files a change touched.

Kangentic ships four starters (`PROMPT_STARTERS`): Review my board, Right-size models, Review my
backlog and Suggest prompts to save. A starter no file names is listed at its shipped place, in the
UI language, tagged Built in. An entry is one of two shapes:

```json
"prompts": [
  { "id": "6f3d9c21-...", "name": "Review this PR", "icon": "git-pull-request", "message": "Review {{branchName}} against {{baseBranch}}." },
  { "starter": "right-size-models", "message": "Check the model of every column against its work." },
  { "starter": "review-backlog", "removed": true }
]
```

- **Your own prompt** carries an `id`, a `name`, a `message` and an optional `icon`.
- **A starter entry** names its starter and holds only the fields that differ from the shipped
  text. A bare `{ "starter" }` holds its place in a reordered list. `removed: true` hides it, and
  Settings > Prompts > Presets deletes that entry to bring it back.

An untouched starter sits at its shipped place among the team file's starter entries, ahead of the
first prompt of your own. The team file's entries follow in file order, then the local file's. A
starter named in both files takes the local entry. A list that is not an array reads as
none, and an entry with an unknown starter, a duplicate id or invalid text is dropped.

A message may use the task template variables. They are filled in when the prompt reaches a task's
agent, at claim time for one held for the task's next agent, and dropped for a Command Terminal,
which has no task.

**Prompts saved before format 5** lived in `.kangentic/config.json` (`boardPrompts`). While the
local file has no `prompts` key, the read converts them (`board-prompts-legacy.ts`): each custom
prompt becomes a personal prompt, a customized Plan a workflow becomes one too, and the four
starters are listed as removed, so the menu looks as it did. Nothing is written on read. The next
prompt write saves that local list and clears the old key. An emptied personal list stays in the
file as `prompts: []`, so the old key is never read again.

IPC channels are in the Board Config group: `boardConfig:getPrompts`,
`boardConfig:applyPromptChange`, and the `boardConfig:promptsChanged` push.

## Board Profiles

A **Board Profile** is a named alternate set of per-column strategy settings (agent, model, effort,
permission mode, auto-command, auto-command mode, auto-spawn, handoff context, session target,
session spawn strategy, plan-exit target). A task selects one and rides its ladder as it moves - so one task can run Planning
in Opus xhigh and Merge in Sonnet high while another runs the same board more cheaply. Column
*identity* (which columns exist, their name, order, role, color, icon, description) is singular across profiles;
only strategy is profile-scoped. Plan approval is not part of a profile either: it is the column's
own, every profile shares it, and the Column Manager disables it while a profile is selected. The
same goes for a column's agent limit. With a profile selected, the Column Manager's **All columns**
table shows each column with the profile applied. A chip marks each agent, model, effort, permission
and session value the profile sets; a switch the profile sets shows its value with no chip. The
column list beside it shows the profile's agent and Isolated marks the same way.

Profiles are authored in the Column Manager and stored under a `profiles` key in
`kangentic.json`. Unlike shortcuts they are **team-only** - never `kangentic.local.json` - because
`tasks.profile_id` is resolved on every machine that opens the board, so a personal-only profile
would leave teammates with tasks pointing at an id they cannot resolve. Boards with no profiles omit
the key entirely. A profile may also carry an optional `description` string.

A project with several boards still has one `profiles` list. An entry is keyed by column id, so one
profile holds the settings of columns on any of the project's boards. Duplicating a board copies the
entries of its columns to the new ones, and deleting a board removes them.

```json
"profiles": [
  {
    "id": "6f3d9c21-...",
    "name": "Heavy",
    "description": "Opus for planning, Sonnet for review",
    "columns": {
      "<swimlane-uuid>": { "modelOverride": "opus", "effortOverride": "xhigh" },
      "<swimlane-uuid>": { "modelOverride": null }
    }
  }
]
```

Entries are keyed by **swimlane uuid** (a rename must not detach in-flight tasks) and are **sparse**,
with three distinct states per setting:

| Form | Meaning |
|------|---------|
| key omitted | Inherit the column's own setting |
| key set to `null` | Clear to the agent default, overriding the column's own pin |
| key set to a value | Use that value in this column |

That third state is why the resolver (`src/main/transition-engine/column-strategy.ts`) branches on
key *presence* and never `??`: under `??`, "run the agent default here even though the column pins
one" is indistinguishable from "inherit", and a profile could only ever add pins, never remove them.

A task's assignment lives in the per-project database (`tasks.profile_id`), not in config: the
profile *definition* is team-shared, the *assignment* is per-task local runtime state. A task
pointing at a profile a teammate deleted degrades to the columns' own settings and logs once. The
same is true of `tasks.run_mode`, which records which of the dialog's two branches the task is on
(see [tasks table](../database/board-tables.md#tasks-table)).

Profiles are mutually exclusive with the task's Advanced agent/model/effort/permission pins and with
`run_mode: 'agent_override'`, enforced at write time in `TaskRepository`.

IPC channels are in the Board Config group: `boardConfig:getBoardProfiles`,
`boardConfig:setBoardProfiles`, `boardConfig:boardProfilesChanged`. Agents can read and edit
profiles (including across projects) via the `kangentic_*_board_profile` MCP tools - see
[Board Profiles](../integrations/mcp-server/profile-tools.md#board-profiles).

## Board Configuration

Kangentic supports shareable board configuration via JSON files in the project root. This lets teams commit their column layout, colors, icons, and automations to version control so everyone works with the same board structure.

### Two-File System

- **`kangentic.json`** -- the team file. Committed to git and shared with all collaborators. Contains the canonical board layout.
- **`kangentic.local.json`** -- the personal overrides file. Kept out of git through the clone's `.git/info/exclude`, never the tracked `.gitignore`. Contains per-user customizations (colors, icons, extra columns) that merge on top of the team file.

When both files exist, `kangentic.local.json` is merged over `kangentic.json` by matching columns by ID. An unmatched local entry with a `name` is inserted before the Done column; an unmatched entry with no `name` is ignored. A column's automations merge as a WHOLE list, not row by row: a local column that declares `automations` replaces the team file's list for that column outright, because an ordered list has no stable key to merge a row against once names can change.

The database holds the merged board, so the write-back sends each value back to the file it came
from (`board-config/split-config.ts`). Nothing in `kangentic.local.json` reaches `kangentic.json`:

- **A key a local column entry sets** keeps the team file's value in `kangentic.json`. An edit to
  that field, from the Column Manager or `kangentic_update_column`, is saved to
  `kangentic.local.json`. A cleared value is written there explicitly (`null` or `false`), so the
  merge does not fall back to the team value. A `null` you write by hand clears the field the same
  way: it goes back to its default. Every other field is saved to `kangentic.json`.
- **A local entry for a column the team file no longer has** is ignored when it has no `name`,
  so a teammate removing a column you override leaves your board as it was.
- **Automations** belong to the local file for a column whose local entry declares them, whether
  as `automations` or as the legacy `autoCommand` or `autoCommandMode`
  (`AUTOMATION_OWNERSHIP_KEYS`).
- **A local-only column** (an entry with no team column) lives entirely in `kangentic.local.json`:
  its edits, and its delete. If the entry has no `id`, the first write-back adds the id the board
  gave it, so the next open finds the same column instead of creating another one.
- **A team column that points at a local-only column** (`planExitTarget`, or a Move to column
  row's `targetColumn`) keeps the team file's value, since teammates do not have that column. The
  new pointer goes into the column's local entry instead, and for a row that means the column's
  whole automations list.
- **Deleting a column** also removes its entry from `kangentic.local.json`.

**Known gap.** The position of a local-only column is not saved. The merge always puts local-only
columns just before the Done column, so if you drag one somewhere else, it goes back there on the
next open.

### Board Config Sync (kangentic.json)

**The sync is bidirectional, and the two directions do not fire on the same events.** Getting
this backwards is the single easiest mistake to make here, so it is spelled out before the
mechanics: editing `kangentic.json` by hand IS a real way to change the board, and it is a
*different* removal path from the UI or MCP with *different* rules.

**Database -> file (export).** Unconditional and automatic. Every swimlane, action, and
transition mutation triggers a debounced write-back, and opening a project writes one too, so the
team always has a current file to commit. If the file already matches the DB state, no write
occurs.

**File -> database (apply).** Gated, but it happens more often than the banner suggests:

1. **On project open**, if `kangentic.json` exists, Kangentic applies it to the database
   **before** the export above. On a conflict the file wins. There is no banner and no prompt on
   this path.
2. **On an external edit to `kangentic.json` while the project is open**, the file watcher applies
   the change at once, or raises a reconciliation banner when `skipBoardConfigConfirm` is off. An edit to
   `kangentic.local.json` applies at once, as File Watching and Reconciliation below describes. That
   section also says how a project on an SSH host learns of an edit.
3. **On `kangentic_register_project`**, when the new project's folder has a `kangentic.json`,
   Kangentic applies it at registration, before any task moves in. A project on an SSH host reads
   the host's copy and then keeps it in step the same way a local project does: later host edits
   apply while the project is open, and board edits write back to the host. Personal overrides
   stay in this computer's `kangentic.local.json`. See [Project tools](../integrations/mcp-server/project-tools.md#kangentic_register_project).
   A board edit that cannot reach the host is kept while the app runs and goes to the host once
   it answers again, as long as nobody changed the file there meanwhile. When a teammate did,
   their file wins and is offered as a change, and settings only the file holds, such as a
   shortcut or the Stop script, go with it ([SSH remote](../platforms/ssh-remote.md)).
4. **Before a board is added, changed or deleted in a project that is not open** (`catchUpWithFiles`),
   so the export after the change does not write over a pull made since it was last open.

The open-time apply is why a hand-edited `kangentic.json` sticks: the app is not merely writing
to the file, it reads it back as the source of truth for column identity every time the project
loads. It is also why a column deleted through the UI or `kangentic_delete_column` must update
the file in the same operation. If it did not, the next open would re-create the column from the
stale file entry, reusing its original UUID, with nothing logged.

**Removing a column by editing the file is softer than deleting it.** The DB, MCP, and UI paths
all *refuse* to delete a column that still holds tasks. The file path does not: it **ghosts** a
non-empty column instead (see Reconciliation below) and hard-deletes an empty one. Pick the file
path when you want a column retired without first emptying it.

**But the file path does not clean up Board Profiles.** Deleting a column through the UI or
`kangentic_delete_column` also prunes that column out of every profile: the uuid-keyed entry in
`profiles[].columns`, and any `planExitTarget` naming it on the same board. (If `kangentic.json` cannot be read, the
delete still succeeds and the prune is skipped and logged, so the entries stay until the file is
fixed. A prune whose write fails on disk is reported, and the delete succeeds too.) Removing the column by hand-editing the
file (or letting an emptied ghost be reaped) does not - those entries are left pointing at a
column that no longer exists. They are inert rather than harmful - strategy resolution looks an
entry up by the *live* column's uuid, so a key no column has is simply never read - but they
accumulate, and a hand-editor reading the file will wonder. The asymmetry is
deliberate: the serializer cannot tell a *deleted* column apart from one a teammate has and you
do not, and it preserves the latter on purpose. If you retire a column by editing the file, drop
its `profiles[].columns` entries in the same edit.

**Two gotchas worth knowing:**

- A hand-written config whose columns carry **no `id` fields is additive only** - it can add and
  update columns but never removes one. Removal requires at least one config column with an `id`.
  Write-back then serializes the real UUIDs for future reconciliation.
- If `kangentic.json` is **unparseable or invalid**, the apply is skipped and the file is **left as
  it is**. The board loads from the database, a warning says why, and every write to the file is
  skipped or refused until it is fixed (see the unreadable-file rules at the end of [File Structure](#file-structure) below). Fixing the file and
  saving it applies it over whatever the database picked up meanwhile. Two exceptions write over
  a file that holds no board: an empty file, and the `"columns": []` stub a settings save creates
  on a project that had no `kangentic.json`.

### Several boards

A project with one board writes the file it always wrote. From the second board on, the file names
them:

```json
{
  "version": 7,
  "columns": [{ "id": "uuid", "name": "To Do", "role": "todo" }],
  "board": { "id": "uuid", "name": "Default" },
  "boards": [
    { "id": "uuid", "name": "Bugfix", "columns": [{ "id": "uuid", "name": "To Do", "role": "todo" }] }
  ]
}
```

- The top-level `columns` are the home board's, and `board` is its id and name. Its `position` is
  written only when it is not first.
- `boards` lists the others, in order, each with its own `columns` in the same shape. Column names
  only have to be unique within a board, and `planExitTarget` and a move row's `targetColumn` name a
  column of the same board.
- The home board matches one in the database by `id`, then by the columns it shares, then by `name`.
  The others match by `id`, then by `name`. A teammate whose single board has no name takes the
  file's id and name for it.
- A file with no `boards` key says nothing about them, so checking out an older branch deletes no
  board, and opening it writes none into it. `"boards": []` says there are none, which is how a
  delete reaches a teammate. A board that still holds tasks is kept, as a column is.
- A file with neither `board` nor `boards`, whose column ids match no board here, is from before a
  board was deleted. In a project that has had a second board, Kangentic neither applies it nor
  writes to it, and the board says so. A file with no column ids still goes to the home board.
- `kangentic.local.json` takes a `boards` list too, with only the id and the columns it overrides.
  A duplicated board's local values are copied there, never into the team file. When the file drops
  the home board and another takes its place, the dropped board's local columns move under its id in
  that list, so they are not applied to the new home board.

A build from before version 7 applies the home board and never writes the file. Its database drops
the other boards' empty columns and keeps a column that holds a task as a ghost. They come back
from the file the next time a current build opens the project.

### File Watching and Reconciliation

Kangentic watches both `kangentic.json` and `kangentic.local.json` for changes while the project is
open, and treats them differently.

A project on an SSH host keeps `kangentic.json` on the host. Kangentic does not watch it. It reads
the host's copy every 2 seconds while the project is open, and the open-time apply waits for the
first read. A host that cannot answer is not a missing file, and a file of 1 MB or more is not
read. `kangentic.local.json` stays on this computer and is watched as usual. See
[SSH remote](../platforms/ssh-remote.md) for how writes and conflicts work.

- **`kangentic.json`.** A change from outside the app (a teammate's commit you pulled) applies at
  once, because `skipBoardConfigConfirm` (Auto-apply changes, on Settings > Board's kangentic.json card) is on by default. With it
  off, the change raises a reconciliation banner, and you can apply the change or dismiss the banner.
  The switch is per machine, so a teammate who wants to review each change turns it off for
  themselves.
- **`kangentic.local.json`.** A change applies at once, with no banner, because the file is yours
  and gitignored, so there is no teammate's edit to review. If you remove a key from a column's
  entry, or delete the file, that field goes back to the team file's value, or to the default
  when the team file does not set it.

**Known gap.** The app can only notice a removed local key while it is running. It compares the
file with the version it last applied, and it keeps that version in memory. So if you remove a key
while the app is closed, and `kangentic.json` does not set that field, the old personal value stays
on the board. The next write-back then saves it to `kangentic.json`, because no local entry claims
it any more. Check `git diff kangentic.json` after that kind of edit, or make it while the app is
open.

**Known gap.** Until the app applies a changed `kangentic.local.json`, a write-back routes each
value by the version it last applied and leaves the local file as it is, so nothing personal
reaches `kangentic.json`. Only the open project's file is applied as you save it. For another
project, an agent's edit to a field its local file sets, made after you edited that file by hand,
is not saved and is undone when you next open the project.

The same matching rules below also run unprompted on project open, per the sync section above.
A project an agent adds with `kangentic_register_project` has them run once at registration, so
its seeded columns are replaced before any task is moved in
([Project tools](../integrations/mcp-server/project-tools.md#kangentic_register_project)).

Reconciliation matches columns by `id`:
- **Matched columns** are updated with the new properties (name, color, icon, etc.)
- **New columns** (present in file but not in DB) are created
- **Removed columns** (present in DB but absent from the config file and the file has at least one column with an `id`) are handled as follows:
  - If the column has tasks, it becomes a **ghost column** (marked `is_ghost: true`, hidden from the board but preserved so tasks are not lost)
  - If the column is empty, it is deleted

The apply corrects a few shapes and warns for each: a missing To Do or Done column is added, a To
Do that is not first or a Done that is not last has its position corrected, a column with an
unknown `role` is treated as a custom column, a legacy transition that names an unknown column or
action is skipped, and a `planExitTarget` that names an unknown column is cleared.

Ghost columns are invisible on the board but still exist in the database. Once all tasks are moved out of a ghost column, it is automatically deleted. This prevents data loss when a teammate removes a column that still holds your in-progress work.

### File Structure

```json
{
  "version": 1,
  "columns": [
    {
      "id": "uuid",
      "name": "To Do",
      "role": "todo",
      "icon": "inbox",
      "color": "#6b7280",
      "autoSpawn": false
    },
    {
      "id": "uuid",
      "name": "Executing",
      "description": "Agents actively work tasks here.",
      "icon": "square-terminal",
      "color": "#10b981",
      "autoSpawn": true,
      "permissionMode": "default",
      "planExitTarget": null,
      "agentOverride": null,
      "modelOverride": null,
      "effortOverride": null,
      "handoffContext": false,
      "maxAgents": 1,
      "sessionTarget": "main",
      "sessionSpawnStrategy": "create_or_resume",
      "archived": false,
      "automations": {
        "onEnter": [
          { "name": "Review", "type": "send_message", "message": "/code-review {{baseBranch}}" },
          { "name": "Ping the channel", "type": "webhook", "url": "https://hooks.example.com/abc" }
        ],
        "onTurnEnd": [
          {
            "name": "Back for revisions",
            "type": "move_to_column",
            "targetColumn": "Executing",
            "message": "Back from {{column}}. What the review found:\n{{agentReply}}",
            "condition": { "text": "Verdict: Blocked" },
            "maxRuns": 3
          },
          { "name": "Clean", "type": "move_to_column", "condition": { "agent": "The review is clean" } },
          {
            "name": "Apply findings",
            "type": "send_message",
            "condition": { "text": ["!Design: waiting on you", "!Design: shelved"] },
            "message": "Apply your findings."
          }
        ],
        "onExit": [
          { "name": "Archive the log", "type": "run_script", "enabled": false, "script": "scripts/archive.sh" }
        ]
      }
    }
  ],
  "defaultBaseBranch": "main",
  "stopScript": "npm run stop",
  "serve": { "command": "npm run dev -- --port {{port}}", "url": "http://127.0.0.1:{{port}}/" },
  "shortcuts": [
    { "id": "uuid", "label": "Open editor", "icon": "code", "command": "code \"{{cwd}}\"" }
  ],
  "prompts": [],
  "profiles": [
    {
      "id": "uuid",
      "name": "Heavy",
      "columns": {
        "<swimlane-uuid>": { "modelOverride": "opus", "effortOverride": "xhigh" }
      }
    }
  ],
  "_modifiedBy": "device-id"
}
```

**A `modelOverride` is the value the agent CLI receives.** A floating alias (`"opus"`) runs the
latest release of that family, so a committed column moves to each new version with no edit; a
full id (`"claude-opus-5-5"`) stays pinned for a column that needs a fixed model. A value is
stored exactly as written, because the file does not know which agent a column runs. A
hand-written friendly Claude name (`"Opus"`, `"Opus 5.5"`) still works: the Claude adapter
converts it to Claude's spelling (`opus`, `claude-opus-5-5`) when it builds `--model`, and no
other agent ever sees that conversion. A single word converts only when Claude's own model
list has that alias, so a gateway model named `"Workhorse"` reaches the CLI as written; before
the first read of that list on a machine, write the alias in lowercase. What an alias means is
decided by the CLI on each machine: the provider and variables such as
`ANTHROPIC_DEFAULT_OPUS_MODEL` can point it at a different version.

**`maxAgents` is written only when a column has a limit.** An absent key is no limit, not "keep
what is here", so a teammate turning the limit off reaches every machine. To Do and Done never carry
one, and a value under 1 reads as no limit.

**`planApproval` is written only when it is `"automatic"`** (`"planApproval": "automatic"` on a
column whose `permissionMode` is `"plan"`). The export omits it at `"manual"`, and
the apply reads an absent key as Manual rather than keeping the database's value. That is
deliberate: a teammate who turns Automatic off removes the key, and keeping the old value would
leave plans approving on every other machine. To Do and Done always apply as Manual. A Board Profile
cannot change it.

**Automations nest under the column that owns them, as three named arrays** (`onEnter`,
`onTurnEnd`, `onExit`). Array order IS the run order within its group, an empty group is an absent
key, and the type's own fields sit flat on the row beside `name`, `type`, `enabled`, `condition`,
`finalLine`, `filter` and `maxRuns` rather than under a `with` object. Those seven keys are reserved:
`automation-manifest-reserved-keys.test.ts` fails an adapter that declares a field colliding with
one, which is what keeps the flat shape safe as the reserved set grows. `finalLine` is only read
now (below), and stays reserved so an adapter field can never take the name.

`enabled` is omitted when true, so a switched-off row is the only one that carries it; `condition`,
`filter` and `maxRuns` are omitted when off. There is no `on` key, because the array a row sits
in already says which trigger it runs on. A `move_to_column` row names its column by name, as
`planExitTarget` does, and renaming that column rewrites the row.

**A row's Condition is a list of lines, and every line must hold (#872).** The Task lines sit
under `filter`: `{ "priorities": ["High", "Urgent"], "labels": ["openspec"] }`, priority levels by
the project's own level names (any case) and task labels, each list matching any of its values and
either left out when empty. A kind may instead be `{ "with": [...], "without": [...] }` (#1303):
`with` matches a task that has one of its values, `without` a task that has none of them, and either
may be left out. `{ "labels": { "with": ["bug"], "without": ["blocked"] } }` runs for bugs that are
not blocked. The export writes a kind with no `without` list as the bare list, so a board that uses
no Without keeps its bytes, and the reader takes a bare list as `with`. They are checked in code
before anything else, and a task they do not match leaves no run behind. A level name the project's priority list does not have is a guard the
reader cannot read: it warns and keeps the column. The database stores levels by number, so a
renamed level keeps matching and a deleted or reordered one is remapped with the tasks' own.

The text lines sit inside `condition`, as the Edit automation dialog's Evaluation and Reply or
Prompt lines hold them, one or both: `{ "text": ..., "agent": ... }` checks the Text match first,
so a miss never pays for the agent call. `{ "agent": "..." }` is plain words the Automation agent judges in a
headless call. `{ "text": ... }` is a Text match: one pattern as a string, several as a list. It is
checked in code against the last line of the agent's final message that has a word in it (a
closing code fence or rule is skipped), with no call: a pattern must cover the whole line, `*`
matches any text, and case, punctuation (markdown marks included), invisible characters such as a
zero-width space, and extra spaces are ignored, so `"Verdict: Ready"` matches
`**Verdict: Ready.**`. A `!` at the very start of a pattern means not. The row runs when the line
matches any plain pattern and no `!` pattern, in any order; with only `!` patterns it runs on any
line but those. A `!` is safe to read as syntax because punctuation never reaches the comparison,
so no line can contain one. A Text match needs a final message, so it works in `onTurnEnd` only,
and a turn with no message runs none, `!` included.

**A Text match can read the user's message instead (#1078).** Its long form names the source:
`{ "text": { "from": "user", "patterns": ["signed off*", "!*not signed off*"] } }`. It matches the
same patterns against the user's messages in the turn, messages typed while the agent was
mid-turn included, read from the agent's own transcript at the turn end. The newest message that
matches any pattern decides, so a sign-off followed by a question still runs the row. Start the plain
pattern with the phrase, because `*signed off*` also matches a question that mentions it. Text
Kangentic itself typed into the session (a column message, a nudge, a move's message, a resume's prompt) never
counts: Kangentic records a hash of each one it sends (`session_typed_messages`) and drops a
matching message. A message the phone sent counts; one the phone held for a task with no running
agent is typed in later as Kangentic's and does not. A fresh spawn's first turn is read from the
start of its conversation when the launch named that conversation before the agent ran, and the
conversation's first prompt, Kangentic's opening, never counts, even when a `.cmd` shim launch
flattened its text. The read fails closed: a turn with no anchor (Run again, or a first turn of an
agent that names its conversation only once it runs), a turn larger than 32 MB, a session whose
record could not be written, or any read error runs no such row. Only an agent that can report the turn's messages,
queued input included, runs one (Claude Code today); elsewhere the row is shown off with the
reason. `"from": "agent"` is the short form's meaning, and the export writes the short form for
it. A forward row of this kind makes its column a person's gate for a workflow: the agent's line
never moves the card out, the person's message or drag does. An unknown `from`, an extra key, or
`patterns` that are not text or a list of text is a guard the reader cannot read: it warns and
keeps the column's current automations, as any malformed condition does.

A build from before #1078 reads the long form as a condition that is not text, and runs the row
without one, so a Move to column row on the user's message moves the card at every turn end there.
The database has the same split: an older build reads a stored `text_match_source` of `user` as the
agent's line, and its next save of the column clears it.

#### First message

A column's built-in Send first message row sits under its `automations` as `firstMessage`, which
the export writes ahead of the three trigger arrays. It is not a trigger group and holds no rows:

```json
"automations": {
  "firstMessage": {
    "message": "/opsx-apply {{title}}",
    "filter": { "labels": { "without": ["bug"] } },
    "condition": "The task asks for new behavior"
  }
}
```

The export writes only what differs from the default (`serializeFirstMessage`): `enabled` only as
`false`, `message` only when reworded, and the row's Condition only when it has one. `filter` is the
Task lines in the shape a row's `filter` takes, priority levels by name. `condition` is the Agent
evaluation as a string. An absent key is the default, on with
`{{task_xml}}{{workflow_xml}}{{attachments}}` and no Condition, not "keep what is here", so a
teammate who resets the row reaches every machine. A message equal to the default is stored as no
message. The reader (`readFirstMessageConfig`) takes `enabled`, `message`, `filter` and
`condition`: anything but `false` is on, and a message that is not non-blank text is the default. A
`filter` it cannot read, a priority level the project does not have, or a `condition` that is not
text warns and keeps the column's current Condition (a new column has none, so its first message is off), and the write-back leaves the file alone until
it reads (`fileHoldsUnreadableAutomations`). To Do and Done never carry it, and the apply resets theirs to the default.
The database holds the value, so the export never carries the file's own `firstMessage` across as
an unknown key. See [The column's first message](../architecture/automations/transition-engine.md#the-columns-first-message).

#### File format version

`version` is the file's format, `CURRENT_VERSION` in `config-helpers.ts`. It is bumped on any change
to what the export can write, and `tests/unit/board-config-format-version.test.ts` fails a change to
the written shape that does not bump it. The test serializes a board with every key set and
compares it to the signature recorded for each version.

The export stamps the oldest version that holds what the file uses (`fileFormatVersionFor`).
Version 2 (#872) added a row's `filter` and a `condition` holding both `text` and `agent`, so a
board that uses neither stays version 1 and a teammate on an older build keeps saving it. The
first row with a `filter` or both kinds moves the file to 2. Version 3 (#965) added a column's
`automations.firstMessage`, and the export stamps it only when some column changed its first
message from the default, so a board that never touched the row keeps its older version. Version 4
(#1303) added the first message's `filter` and `condition`, and a filter kind's
`{ "with", "without" }` form. The export stamps it only when some first message has a Condition or
some row's `filter` uses the object form. A version 3 build would send that first message to every
task, and reads an object-form kind as a guard it does not know. Version 5 (#1403) added the
top-level `prompts` list and stopped writing a shortcut's `display`. The export stamps it only when
the file holds a prompt. A version 4 build reads a shortcut with no `display` as shown in both
places, which is what every shortcut now does. Version 6 (#1495) added the top-level `serve`
command. The export stamps it only when the file names one, and a version 5 build carries no serve
command, so its Design agent captures no served page. Version 7 (#1075) added `board` and `boards`,
and the export stamps it only when the project has, or has had, a second board
([Several boards](#several-boards)).

A build that opens a file of a newer version than it reads:

- Applies what it can read. The board shows a warning saying so, and that board edits are not saved
  to the file until Kangentic is updated.
- Never writes `kangentic.json`. The write-back skips it, and every settings save to it (Shortcuts
  saved for the team, Board Profiles, the default base branch, the team Stop script) refuses with an
  update message. Saves to `kangentic.local.json` still work. An MCP column or automation tool
  (`kangentic_create_column`, `kangentic_update_column`, `kangentic_delete_column`,
  `kangentic_set_automations`) still succeeds, because its change reached the database, and its
  reply adds that the change was not saved to `kangentic.json` and why.
- Keeps a column's current automations when one of its rows carries a key it does not know. In a
  newer file such a key may be a guard, and running the row without it is the failure this exists to
  prevent. In a file of its own version the export carries an unknown key back as it found it.

This protects every format change from the build that ships it onward. Builds up to v0.58 only warn
about a newer version and still write the file back. On 2026-11-12, one of them read every
`condition.text` as a condition that is not text and ran guarded moves unguarded for four days. **A
team that shares `kangentic.json` should still update Kangentic together.**

**Legacy keys are tied to the version, and a file is migrated on update.** Each key an older format
wrote and a newer one replaced is listed in `LEGACY_FILE_KEYS` with the last version that could
carry it: `finalLine`, a string `condition`, the `send_command` type and its `command` key,
`autoCommand` (its `autoCommandMode` has no entry of its own and is read as the converted
message's mode), `permissionStrategy` and the old `permissionMode` values, and
the top-level `actions` and `transitions`. All are version 1, except a shortcut's `display`, which
is version 4 and is dropped with no conversion. In a file at or below that version the
key is converted: a plain string under `condition` is an Agent evaluation, and a `finalLine` is a
Text match of one pattern whose leading `!` is taken off. An `autoCommand` on To Do or Done is the
exception: neither column can run a message, so it is skipped with no warning. The export writes none of them and stamps
the version its keys need, and the open-time export runs right after the apply. So the first open by an
updated build rewrites the file in the newest format, a one-time diff in a tracked file. In a file
of a later version, a legacy key is retired and is never silently ignored. A retired guard or
message keeps the column's current automations, a retired permission key keeps the column's
current permission mode, and retired `actions` and `transitions` are skipped. Each case warns.
`kangentic.local.json` carries no version, so its legacy keys still convert. This repo's own
`kangentic.json` carries no `finalLine` since #1078, and `board-turn-end-contracts.test.ts` keeps it
that way.

**Keys this build does not know are kept.** When the export rebuilds a column's `automations`, it
carries over any automation list, row type, or row key it does not recognize from the file it last
read (a row is matched by name and type). So a field or trigger that a NEWER build added survives a
save by this one, when that build did not bump the version.

**The top-level `actions` and `transitions` arrays are gone, along with `columns[].autoCommand`
and `columns[].autoCommandMode`.** All four are still READ, and converted on apply by the same
rules the one-time migration used, so an older file still opens. None of them is written any
more. The first save after upgrading therefore rewrites `kangentic.json` and drops them, which
is a real diff in a tracked file: see the release notes.

A bad automation never fails the whole file. Nothing validates automations before apply; the
reader in `apply-automations.ts` reports each problem as a warning and applies the rest of the
board:

- A row that is not an object, has no name, or has a `type` outside the registry is skipped.
- A RETIRED type (`kill_session`, `create_worktree`, `cleanup_worktree`) is skipped, matching
  what the migration did to the same row in the database.
- A row filed under a trigger its type does not run on (a `move_to_column` row in `onEnter` or
  `onExit`) is skipped: it would run inside the move that fired it.
- A row To Do or Done can never run (any `onTurnEnd` row there, a type other than Notify and
  Webhook in To Do's `onEnter`, or other than those and Run script in Done's) is skipped with no
  warning, and the open's write-back drops it from the file. Neither the Column Manager nor
  `kangentic_set_automations` adds such a row, so one in the file is a hand edit or a row an
  older build saved.
- A `maxRuns` below 1 reads as off, and a fraction is rounded down. Each one warns, since the MCP
  writer refuses both. A blank `condition`, `condition.text` or `finalLine` reads as off with no
  warning.
- A guard the reader cannot read keeps the column's current automations, warns, and stops the
  write-back (below). That covers a `maxRuns` that is not a number, a `condition` that is neither
  text nor an object, an object with no kind or another key, a `filter` that is not
  `{ "priorities", "labels" }`, each a list of text or `{ "with", "without" }` lists of text, a `filter` priority this project has no level for, a `condition.agent` that
  is not text, a `condition.text` that is not text or a list of text (or a long form that is not
  `{ "from", "patterns" }`), a `finalLine` that is not text, and a Text match on a row in `onEnter`
  or `onExit`. A row is never planned without a guard the file gave it, and one unreadable row
  keeps its whole column, because the order of the rows is their run order.
- A row with both a usable `condition` object and a `finalLine` keeps the `condition`; one with a
  string `condition` and a `finalLine` keeps the `finalLine`. Either warns. A blank object leaves
  the `finalLine` in charge.
- A Text match whose patterns can never match (no letter, number or `*`) is kept, with a warning:
  dropping it would run the row at every turn end. A list with one such pattern among others names
  that pattern.
- A second row with a name already used in the same column is renamed (`Notify 2`).
- An `automations` value that is not an object, or an `onEnter` / `onTurnEnd` / `onExit` that is not a list
  (`{}`, or a single row written without brackets), keeps that column's current automations
  untouched. Treating it as empty would delete the column's rows, and on project open the export
  that follows would write the deletion into the file. A malformed value also does not count as
  the file knowing the `automations` key, so it cannot clear the columns the file is silent about.

Whenever a column keeps its current automations for one of these reasons, the write-back leaves
both files as they are until the file reads. It rebuilds a column's automations from the database,
so writing would replace what the file says with what this machine had, and the commit after that
would take it from the team. The check runs on the files on disk at each write
(`fileHoldsUnreadableAutomations`), so a hand edit that landed since the last apply counts too. The
board's warning banner says board edits are not saved to the file until it is fixed, so a fix made
in the Column Manager meanwhile is not mistaken for one that reached the file.

On project open these warnings appear in the board's warning banner (`boardConfig:warnings`). When a
`kangentic.json` change is applied while the app is running, each one is shown as a toast, and an
apply that fails outright shows one error toast instead of an unhandled rejection.

A file that exists but is not valid JSON, such as one holding git merge conflict markers, is never
overwritten. The board loads from the local database with a warning, and nothing writes to the
file until it is fixed. The open-time export and the write-back after a board edit are skipped and
logged. A profile, shortcut, or base branch save is refused with an error the user sees (a toast,
or an MCP command's error), so a save refused for an unreadable file is never reported as saved. A
write that fails on disk is a different case: a profile or Stop script save rethrows it to the
caller, and a shortcut or base branch save only logs it (`console.warn`). Board edits made meanwhile
stay in the local database, and the fixed file applies over them when it changes on disk. An
unreadable `kangentic.local.json` is reported the same way and the team file applies without it.

Three cases are not a broken file. An empty file reads as missing and the next write re-creates
it. A leading UTF-8 byte order mark, which Windows editors save, is ignored. A read that a Windows
lock refuses (`EBUSY`, `EPERM`, `EAGAIN`) is retried by the write-back a few times before it gives up. The
export also skips a valid file the validator rejects, except a stub with no columns, which a
settings save writes on a project that had no `kangentic.json`.

The file's own lists are stricter. A `columns`, `actions`, or `transitions` value that is not a
list, an entry in one that is not an object, a column with no name, or a transition whose
`actions` is not a list rejects the whole file, and the board loads from the local database. So does
a `board` that is not an object, a `boards` that is not a list of objects, a listed board with no
name, a name or id that is not text, two boards with one name or id, and one column id on two
boards. In
`kangentic.local.json`, any of those values that is not a list is ignored instead, and so is any
entry that is not an object. A `shortcuts` or `profiles` value that is not a list reads as none.

The `defaultBaseBranch` field sets the team-shared default base branch for worktree creation. When present, it takes precedence over the per-user `git.defaultBaseBranch` in `AppConfig`. Individual users can override it via `kangentic.local.json`.

## stopScript

The `stopScript` field names a project's Stop script: a shell command Kangentic runs in a task's worktree, or the project folder for a task with none, after an idle pause and before every reap, when the task left something running. It runs through the platform shell, `cmd.exe` on Windows and `sh` elsewhere, not the shell set for terminals. [Suspend and cleanup](../architecture/sessions/suspend-and-cleanup.md#a-projects-stop-script) has which events run it and why.

```json
{
  "stopScript": "npm run stop"
}
```

It lives here, and only here, because how to stop a stack is a fact about the repository, and teammates want it without setting it on each machine. Settings > Git > Leftover processes writes it for the project the panel is editing, and an empty field removes the key. `CONFIG_GET` lays it on `AppConfig.git.stopScript` for that row, and nothing else reads that copy. It has no database representation, so `buildBoardConfigFromDb` carries it across a write-back. An individual can replace it in `kangentic.local.json`, or turn it off on one machine with `"stopScript": ""`. While that file holds the key, the row edits it there, since a change to the team's value would not reach this machine, and an empty field leaves `""`. A project with no `kangentic.json` still reads the script from `kangentic.local.json` alone. A script committed here runs on every teammate's machine with no prompt, as a committed Run script automation does when a project opens. There is no per-script trust record for either. The one difference is an edit that lands while the project is open: a Run script automation waits for the reconciliation banner when `skipBoardConfigConfirm` is off, and `stopScript` is read straight from the file, so it takes effect at once.

## serve

The `serve` field names the command that serves the project's app for a task's Design agent
(#1495). When a task's Design agent starts, Kangentic reserves a port in the dev-port ledger under a
key of its own (`design-serve:<task id>`), so the task's own `{{port}}` never resolves to it, runs `command` in the task's worktree, and waits for the port to listen. `url` is the page
`kangentic_artifact_kit` captures: the Design agent's hidden browser opens on it at its first
capture, and the task's Browser pane is never touched (#1517).
`{{port}}` in either value is that port. Any other `{{...}}` stays as written.

```json
{
  "serve": {
    "command": "npm run dev -- --port {{port}}",
    "url": "http://127.0.0.1:{{port}}/"
  }
}
```

The command is typed into a hidden session of the shell set for terminals, so write it for that
shell: `&&` chains a command in pwsh 7, bash and cmd, and fails to parse in Windows PowerShell 5.1.
A chain is safest in a package script, which npm runs in its own shell: this repo's entry is
`npm run demo:serve:fresh -- --port {{port}}`, a build of the web demo and then its server. The
port is freed once the server's session has ended.
Both keys must be non-empty strings, or the project reads as naming no command. There is no
settings UI. `kangentic.local.json` replaces the whole object, and it has no database
representation, so `buildBoardConfigFromDb` carries it across a write-back, as written. Only a
`serve` that reads as a command moves the file to format 6. A command committed here runs on every
teammate's machine whenever a task's Design agent starts, with no prompt, as `stopScript`
does. It is read straight from the file, so an edit pulled while the project is open applies at the
next start and never waits for the reconciliation banner. The lifecycle (when it
starts and stops, what a failed start tells the Design agent) is in
[Artifacts](../user-guide/artifacts.md#a-served-build-for-the-design-agent).

The `_modifiedBy` field is auto-set by Kangentic to record which device last wrote the file (last-writer provenance) and should not be edited manually.

### Hand-Written Configs

Config files written by hand (without `id` fields on columns) are treated as additive only. Kangentic will create the specified columns but will not delete or ghost any existing columns. This allows safe experimentation without risking data loss.
