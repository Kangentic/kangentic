/**
 * The saved prompt tools: list, create, update and delete a project's prompts
 * (the Prompts menu on the board, a task, and a Command Terminal). Every write
 * goes through `applyBoardPromptChange`, the function Settings uses, so an
 * agent's edit follows the same rules as the user's.
 *
 * Prompts are addressed by name (case-insensitive) or id. Each one has a scope:
 * `built-in` is one of the starters Kangentic ships, unchanged; `team` is saved
 * in `kangentic.json` and shared through git; `personal` is saved in
 * `kangentic.local.json` on this computer. A starter can be changed or deleted
 * like any other prompt; deleting one hides it, and Settings > Prompts >
 * Presets puts it back.
 */

import { randomUUID } from 'node:crypto';
import {
  boardPromptNameKey,
  resolveBoardPrompts,
  BOARD_PROMPT_MESSAGE_MAX_CHARS,
  BOARD_PROMPT_NAME_MAX_CHARS,
  DEFAULT_BOARD_PROMPT_ICON,
  type BoardPrompt,
  type BoardPromptChange,
  type BoardPromptInput,
  type BoardPromptRefusal,
  type BoardPromptScope,
} from '../../../shared/board/board-prompts';
import { englishText } from '../../../shared/i18n/english';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { closestIconNames, isKnownIconName, ICON_NAME_MAX_CHARS } from '../../board-prompts/prompt-icons';
import type { CommandContext, CommandHandler, CommandResponse } from './types';

const NO_PROMPT_STORE = 'Saved prompts cannot be read or changed from this caller.';
const LIST_HINT = 'Call kangentic_list_prompts to see this project\'s prompts.';

function findPrompt(prompts: BoardPrompt[], selector: string): BoardPrompt | undefined {
  const key = boardPromptNameKey(selector);
  return prompts.find((prompt) => prompt.id === selector.trim())
    ?? prompts.find((prompt) => boardPromptNameKey(prompt.name) === key);
}

function promptNames(prompts: BoardPrompt[]): string {
  return prompts.length > 0 ? prompts.map((prompt) => `"${prompt.name}"`).join(', ') : 'none';
}

/** The icon to save, or the refusal that names the closest known icons. */
function checkIcon(icon: unknown): { ok: true; icon: string | undefined } | { ok: false; error: string } {
  if (icon === undefined || icon === null || icon === '') return { ok: true, icon: undefined };
  const name = String(icon).trim();
  if (isKnownIconName(name)) return { ok: true, icon: name };
  if (name.length > ICON_NAME_MAX_CHARS) {
    return { ok: false, error: `An icon name is at most ${ICON_NAME_MAX_CHARS} characters. Use a kebab-case name from lucide.dev/icons, or omit icon for the default.` };
  }
  const closest = closestIconNames(name).map((candidate) => `"${candidate}"`).join(', ');
  return { ok: false, error: `"${name}" is not a Lucide icon name. Closest names: ${closest}. Use a kebab-case name from lucide.dev/icons, or omit icon for the default.` };
}

function checkPosition(position: unknown): { ok: true; position: number | undefined } | { ok: false; error: string } {
  if (position === undefined || position === null) return { ok: true, position: undefined };
  const value = Number(position);
  if (!Number.isInteger(value) || value < 1) {
    return { ok: false, error: 'position is the prompt\'s 1-based place in the menu: 1 is first. Omit it to put a new prompt last.' };
  }
  return { ok: true, position: value };
}

function checkScope(scope: unknown): { ok: true; scope: BoardPromptScope | undefined } | { ok: false; error: string } {
  if (scope === undefined || scope === null || scope === '') return { ok: true, scope: undefined };
  if (scope === 'team' || scope === 'personal') return { ok: true, scope };
  return { ok: false, error: 'scope is "team" (saved in kangentic.json, shared through git) or "personal" (saved in kangentic.local.json on this computer).' };
}

function messageOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : undefined;
}

function refusalText(result: BoardPromptRefusal, prompts: BoardPrompt[]): string {
  switch (result.reason) {
    case 'invalid':
      return `A prompt needs a name of 1 to ${BOARD_PROMPT_NAME_MAX_CHARS} characters and a message of 1 to ${BOARD_PROMPT_MESSAGE_MAX_CHARS} characters, with no control characters other than newlines and tabs.`;
    case 'duplicate-name': {
      const existing = prompts.find((prompt) => prompt.id === result.existingId);
      return `A prompt named "${existing?.name ?? ''}" already exists (id ${result.existingId}). Change it with kangentic_update_prompt, or pick another name.`;
    }
    case 'stale':
      return `That prompt is no longer saved in this project. ${LIST_HINT}`;
  }
}

/** The project's prompts as the menu lists them, in English. */
function listedPrompts(context: CommandContext): BoardPrompt[] | null {
  if (!context.getBoardPromptFiles) return null;
  return resolveBoardPrompts(context.getBoardPromptFiles(), englishText);
}

/** Apply one change and save it, or answer why not. */
function save(context: CommandContext, change: BoardPromptChange): { ok: true; prompts: BoardPrompt[] } | { ok: false; error: string } {
  if (!context.getBoardPromptFiles || !context.applyBoardPromptChange) return { ok: false, error: NO_PROMPT_STORE };
  const before = resolveBoardPrompts(context.getBoardPromptFiles(), englishText);
  let result;
  try {
    result = context.applyBoardPromptChange(change);
  } catch (error) {
    // A board file that cannot be written is a refusal the store throws on purpose (a newer
    // or unreadable kangentic.json); the agent gets its sentence to act on. Anything else
    // goes on to the MCP chokepoint, which reports it.
    if (!(error instanceof RefusalError)) throw error;
    return { ok: false, error: `The prompt could not be saved: ${error.message}` };
  }
  if (!result.ok) return { ok: false, error: refusalText(result, before) };
  return { ok: true, prompts: resolveBoardPrompts(result.files, englishText) };
}

function placeOf(prompts: BoardPrompt[], id: string): number {
  return prompts.findIndex((prompt) => prompt.id === id) + 1;
}

function scopeOf(prompts: BoardPrompt[], id: string): string {
  return prompts.find((prompt) => prompt.id === id)?.tag ?? 'team';
}

export const handleListPrompts: CommandHandler = (_params, context): CommandResponse => {
  const listed = listedPrompts(context);
  if (!listed) return { success: false, error: NO_PROMPT_STORE };
  const prompts = listed.map((prompt, index) => ({
    position: index + 1,
    id: prompt.id,
    name: prompt.name,
    icon: prompt.icon,
    scope: prompt.tag,
    message: prompt.body,
  }));
  return { success: true, data: prompts, message: JSON.stringify(prompts, null, 2) };
};

export const handleCreatePrompt: CommandHandler = (params, context): CommandResponse => {
  const icon = checkIcon(params.icon);
  if (!icon.ok) return { success: false, error: icon.error };
  const position = checkPosition(params.position);
  if (!position.ok) return { success: false, error: position.error };
  const scope = checkScope(params.scope);
  if (!scope.ok) return { success: false, error: scope.error };
  const prompt: BoardPromptInput = {
    id: randomUUID(),
    name: String(params.name ?? ''),
    body: messageOf(params.message) ?? '',
    icon: icon.icon ?? DEFAULT_BOARD_PROMPT_ICON,
  };
  const outcome = save(context, { kind: 'create', prompt, scope: scope.scope ?? 'team', position: position.position });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const place = placeOf(outcome.prompts, prompt.id);
  const savedScope = scopeOf(outcome.prompts, prompt.id);
  return {
    success: true,
    data: { id: prompt.id, name: prompt.name.trim(), icon: prompt.icon, position: place, scope: savedScope },
    message: `Saved ${savedScope} prompt "${prompt.name.trim()}" (id ${prompt.id}) at position ${place} of ${outcome.prompts.length} in the Prompts menu.`,
  };
};

export const handleUpdatePrompt: CommandHandler = (params, context): CommandResponse => {
  const prompts = listedPrompts(context);
  if (!prompts) return { success: false, error: NO_PROMPT_STORE };
  const selector = String(params.prompt ?? '').trim();
  if (!selector) return { success: false, error: `Name the prompt to change, by name or id. ${LIST_HINT}` };
  const target = findPrompt(prompts, selector);
  if (!target) return { success: false, error: `No prompt matches "${selector}". This project's prompts: ${promptNames(prompts)}.` };
  const icon = checkIcon(params.icon);
  if (!icon.ok) return { success: false, error: icon.error };
  const position = checkPosition(params.position);
  if (!position.ok) return { success: false, error: position.error };
  const scope = checkScope(params.scope);
  if (!scope.ok) return { success: false, error: scope.error };
  const name = typeof params.name === 'string' ? params.name : undefined;
  const body = messageOf(params.message);
  if (name === undefined && body === undefined && icon.icon === undefined && position.position === undefined && scope.scope === undefined) {
    return { success: false, error: 'Provide at least one of name, message, icon, position or scope to change.' };
  }
  const updated: BoardPromptInput = { id: target.id, name: name ?? target.name, body: body ?? target.body, icon: icon.icon ?? target.icon };
  const outcome = save(context, { kind: 'update', prompt: updated, scope: scope.scope, position: position.position });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const place = placeOf(outcome.prompts, target.id);
  const savedScope = scopeOf(outcome.prompts, target.id);
  return {
    success: true,
    data: { id: target.id, name: updated.name.trim(), icon: updated.icon, position: place, scope: savedScope },
    message: `Updated prompt "${updated.name.trim()}" (id ${target.id}), now ${savedScope}, position ${place} of ${outcome.prompts.length}.`,
  };
};

export const handleDeletePrompt: CommandHandler = (params, context): CommandResponse => {
  const prompts = listedPrompts(context);
  if (!prompts) return { success: false, error: NO_PROMPT_STORE };
  const selector = String(params.prompt ?? '').trim();
  if (!selector) return { success: false, error: `Name the prompt to delete, by name or id. ${LIST_HINT}` };
  const target = findPrompt(prompts, selector);
  if (!target) return { success: false, error: `No prompt matches "${selector}". This project's prompts: ${promptNames(prompts)}.` };
  const outcome = save(context, { kind: 'delete', id: target.id });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const starterNote = target.starterId ? ' It is a built-in starter: Settings > Prompts > Presets puts it back.' : '';
  return { success: true, data: { id: target.id, name: target.name }, message: `Deleted prompt "${target.name}".${starterNote}` };
};
