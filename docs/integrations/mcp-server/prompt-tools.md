---
type: Reference
title: Prompt tools
description: "Saved prompts over MCP: list, create, update and delete the Prompts menu's entries, addressed by name or id, the built-in Plan a workflow that updates as a customization and refuses a delete, unique names, Lucide icon names with closest-name refusals, and 1-based menu positions."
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

Prompts are saved per project in `.kangentic/config.json` (`boardPrompts`), the same place
Settings > Prompts writes. Every tool takes `project`; without it the call goes to the caller's
own project. Every write goes through `applyBoardPromptChange` (`src/shared/board/board-prompts.ts`),
the function Settings uses, and every open window's Prompts menu updates once it lands.

Rules shared by the family:

- **A prompt is addressed by name or id.** A name matches case-insensitively.
- **Names are unique in a project**, case-insensitive. A clash is refused with the existing
  prompt's id, so the agent can update it instead.
- **A name is 1 to 80 characters and a message 1 to 20,000.** No control characters other than
  newlines and tabs. The message cap is the held message cap, so a prompt sent to a task with no
  running agent can always be held.
- **An icon is a Lucide name in kebab-case.** An unknown name is refused with the five closest
  names. A new prompt with no icon gets the default message icon. The known names are the
  committed `src/main/board-prompts/icon-names.json`, which `scripts/generate-icon-names.mjs` writes from the
  installed lucide-react and `tests/unit/icon-names.test.ts` keeps equal to it.
- **The built-in "Plan a workflow" is always listed.** An update saves a customization, which the
  user can reset in Settings > Prompts. A delete is refused, and the error points at
  `kangentic_update_prompt`.

## kangentic_list_prompts

Read-only. Returns every prompt in menu order as JSON: `position` (1-based), `id`, `name`,
`icon`, `builtIn`, `customized` on the built-in, and the full `message`.

| Parameter | Type | Description |
|-----------|------|-------------|
| `project` | string, optional | Another project's name or id |

## kangentic_create_prompt

Saves a new prompt. Answers with its id and where it landed in the menu.

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | string | The menu label, unique in the project |
| `message` | string | The message the prompt sends |
| `icon` | string, optional | A Lucide icon name; the default message icon when omitted |
| `position` | integer, optional | 1-based place in the menu; last when omitted |
| `project` | string, optional | Another project's name or id |

## kangentic_update_prompt

Changes a prompt. Fields left out stay as they are; at least one of `name`, `message`, `icon` or
`position` is required.

| Parameter | Type | Description |
|-----------|------|-------------|
| `prompt` | string | The prompt's name or id |
| `name` | string, optional | New menu label |
| `message` | string, optional | New message, replacing the whole message |
| `icon` | string, optional | New Lucide icon name |
| `position` | integer, optional | New 1-based place in the menu |
| `project` | string, optional | Another project's name or id |

## kangentic_delete_prompt

Deletes a saved prompt. Refused for the built-in.

| Parameter | Type | Description |
|-----------|------|-------------|
| `prompt` | string | The prompt's name or id |
| `project` | string, optional | Another project's name or id |
