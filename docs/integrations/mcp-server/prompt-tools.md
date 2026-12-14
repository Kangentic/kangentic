---
type: Reference
title: Prompt tools
description: "Saved prompts over MCP: list, create, update and delete the Prompts menu's entries, addressed by name or id, with a team or personal scope, built-in starters that save only what changed and hide on delete, unique names, Lucide icon names with closest-name refusals, and 1-based menu positions."
tags: [mcp, prompts, board]
sources:
  - resource: src/main/agent/mcp-http/prompt-tools.ts
  - resource: src/main/agent/commands/prompt-commands.ts
  - resource: src/main/board-prompts/prompt-icons.ts
  - resource: src/shared/board/board-prompts.ts
---
# Prompt tools

A saved prompt is a named message a user sends often. The Prompts menu offers each one on the
board toolbar, where a pick opens a new [Command Terminal](../../user-guide/command-terminal.md)
with it, in a task's header and menu, where it goes to the task's agent or is held for its next
one, and in a running Command Terminal's menu. These tools let an agent save one when the user
says "I type this a lot, save it as a prompt", and keep the list tidy.

Prompts are saved in the project's board files, the same place Settings > Prompts writes: a
`team` prompt in `kangentic.json`, shared through git, and a `personal` one in
`kangentic.local.json` on this computer. Every tool takes `project`; without it the call goes to
the caller's own project. Every write goes through `applyBoardPromptChange`
(`src/shared/board/board-prompts.ts`), the function Settings uses, and every open window's Prompts
menu updates once it lands.

Rules shared by the family:

- **A prompt is addressed by name or id.** A name matches case-insensitively.
- **Names are unique in a project**, case-insensitive. A clash is refused with the existing
  prompt's id, so the agent can update it instead.
- **A name is 1 to 80 characters and a message 1 to 20,000.** No control characters other than
  newlines and tabs. The message cap is the held message cap, so a prompt sent to a task with no
  running agent can always be held.
- **A message may use task template variables** (`{{title}}`, `{{branchName}}` and the rest of
  the spawn set). They are filled in when the prompt is sent to a task, or at claim time for a
  prompt held for the task's next agent, and dropped when it goes to a Command Terminal, which has
  no task.
- **An icon is a Lucide name in kebab-case.** An unknown name is refused with the five closest
  names. A new prompt with no icon gets the default message icon. The known names are the
  committed `src/main/board-prompts/icon-names.json`, which `scripts/generate-icon-names.mjs` writes from the
  installed lucide-react and `tests/unit/icon-names.test.ts` keeps equal to it.
- **The built-in starters are listed with scope `built-in` until changed.** Kangentic ships four:
  Review my board, Right-size models, Review my backlog and Suggest prompts to save. An update
  saves only the fields that differ from the starter, in the scope named (team by default). A
  delete hides the starter, and Settings > Prompts > Presets puts it back.

## kangentic_list_prompts

Read-only. Returns every prompt in menu order as JSON: `position` (1-based), `id`, `name`,
`icon`, `scope` (`built-in`, `team` or `personal`), and the full `message`. Names and messages are
English.

| Parameter | Type | Description |
|-----------|------|-------------|
| `project` | string, optional | Another project's name or id |

## kangentic_create_prompt

Saves a new prompt. Answers with its id, its scope, and where it landed in the menu.

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | string | The menu label, unique in the project |
| `message` | string | The message the prompt sends |
| `icon` | string, optional | A Lucide icon name; the default message icon when omitted |
| `position` | integer, optional | 1-based place in the menu; last when omitted |
| `scope` | `team` or `personal`, optional | Which board file saves it; team when omitted |
| `project` | string, optional | Another project's name or id |

## kangentic_update_prompt

Changes a prompt. Fields left out stay as they are; at least one of `name`, `message`, `icon`,
`position` or `scope` is required.

| Parameter | Type | Description |
|-----------|------|-------------|
| `prompt` | string | The prompt's name or id |
| `name` | string, optional | New menu label |
| `message` | string, optional | New message, replacing the whole message |
| `icon` | string, optional | New Lucide icon name |
| `position` | integer, optional | New 1-based place in the menu |
| `scope` | `team` or `personal`, optional | Moves the prompt to that board file |
| `project` | string, optional | Another project's name or id |

## kangentic_delete_prompt

Deletes a saved prompt. A built-in starter is hidden instead, and its answer says Presets puts it
back.

| Parameter | Type | Description |
|-----------|------|-------------|
| `prompt` | string | The prompt's name or id |
| `project` | string, optional | Another project's name or id |
