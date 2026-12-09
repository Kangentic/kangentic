/**
 * The saved prompt tools: list, create, update and delete a project's prompts
 * (the Prompts menu on the board, a task, and a Command Terminal). Every write
 * goes through `applyBoardPromptChange`, the function Settings uses, so an
 * agent's edit follows the same rules as the user's.
 *
 * Prompts are addressed by name (case-insensitive) or id. The built-in "Plan a
 * workflow" is always listed; an update to it saves a customization, and a
 * delete is refused with the way to change it instead.
 */

import { randomUUID } from 'node:crypto';
import {
  applyBoardPromptChange,
  boardPromptNameKey,
  resolveBoardPrompts,
  isBuiltInBoardPromptCustomized,
  BUILT_IN_BOARD_PROMPT_ID,
  BOARD_PROMPT_MESSAGE_MAX_CHARS,
  BOARD_PROMPT_NAME_MAX_CHARS,
  DEFAULT_BOARD_PROMPT_ICON,
  type BoardPrompt,
  type BoardPromptChange,
  type BoardPromptRefusal,
} from '../../../shared/board/board-prompts';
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
  return prompts.map((prompt) => `"${prompt.name}"`).join(', ');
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
    case 'built-in':
      return 'The built-in prompt cannot be deleted. Change its name, message or icon with kangentic_update_prompt instead.';
  }
}

/** Apply one change and save it, or answer why not. */
function save(context: CommandContext, change: BoardPromptChange): { ok: true; prompts: BoardPrompt[] } | { ok: false; error: string } {
  if (!context.getBoardPromptLibrary || !context.setBoardPromptLibrary) return { ok: false, error: NO_PROMPT_STORE };
  const saved = context.getBoardPromptLibrary();
  const result = applyBoardPromptChange(saved, change);
  if (!result.ok) return { ok: false, error: refusalText(result, resolveBoardPrompts(saved)) };
  if (!context.setBoardPromptLibrary(result.library)) {
    return { ok: false, error: 'The prompt could not be saved to this project\'s .kangentic/config.json. Try again.' };
  }
  return { ok: true, prompts: resolveBoardPrompts(result.library) };
}

function placeOf(prompts: BoardPrompt[], id: string): number {
  return prompts.findIndex((prompt) => prompt.id === id) + 1;
}

export const handleListPrompts: CommandHandler = (_params, context): CommandResponse => {
  if (!context.getBoardPromptLibrary) return { success: false, error: NO_PROMPT_STORE };
  const saved = context.getBoardPromptLibrary();
  const customized = isBuiltInBoardPromptCustomized(saved);
  const prompts = resolveBoardPrompts(saved).map((prompt, index) => ({
    position: index + 1,
    id: prompt.id,
    name: prompt.name,
    icon: prompt.icon,
    builtIn: prompt.id === BUILT_IN_BOARD_PROMPT_ID,
    ...(prompt.id === BUILT_IN_BOARD_PROMPT_ID ? { customized } : {}),
    message: prompt.body,
  }));
  return { success: true, data: prompts, message: JSON.stringify(prompts, null, 2) };
};

export const handleCreatePrompt: CommandHandler = (params, context): CommandResponse => {
  const icon = checkIcon(params.icon);
  if (!icon.ok) return { success: false, error: icon.error };
  const position = checkPosition(params.position);
  if (!position.ok) return { success: false, error: position.error };
  const prompt: BoardPrompt = {
    id: randomUUID(),
    name: String(params.name ?? ''),
    body: messageOf(params.message) ?? '',
    icon: icon.icon ?? DEFAULT_BOARD_PROMPT_ICON,
  };
  const outcome = save(context, { kind: 'create', prompt, position: position.position });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const place = placeOf(outcome.prompts, prompt.id);
  return {
    success: true,
    data: { id: prompt.id, name: prompt.name.trim(), icon: prompt.icon, position: place },
    message: `Saved prompt "${prompt.name.trim()}" (id ${prompt.id}) at position ${place} of ${outcome.prompts.length} in the Prompts menu.`,
  };
};

export const handleUpdatePrompt: CommandHandler = (params, context): CommandResponse => {
  if (!context.getBoardPromptLibrary) return { success: false, error: NO_PROMPT_STORE };
  const selector = String(params.prompt ?? '').trim();
  if (!selector) return { success: false, error: `Name the prompt to change, by name or id. ${LIST_HINT}` };
  const prompts = resolveBoardPrompts(context.getBoardPromptLibrary());
  const target = findPrompt(prompts, selector);
  if (!target) return { success: false, error: `No prompt matches "${selector}". This project's prompts: ${promptNames(prompts)}.` };
  const icon = checkIcon(params.icon);
  if (!icon.ok) return { success: false, error: icon.error };
  const position = checkPosition(params.position);
  if (!position.ok) return { success: false, error: position.error };
  const name = typeof params.name === 'string' ? params.name : undefined;
  const body = messageOf(params.message);
  if (name === undefined && body === undefined && icon.icon === undefined && position.position === undefined) {
    return { success: false, error: 'Provide at least one of name, message, icon or position to change.' };
  }
  const updated: BoardPrompt = { ...target, name: name ?? target.name, body: body ?? target.body, icon: icon.icon ?? target.icon };
  const outcome = save(context, { kind: 'update', prompt: updated, position: position.position });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const place = placeOf(outcome.prompts, target.id);
  const builtInNote = target.id === BUILT_IN_BOARD_PROMPT_ID ? ' The built-in prompt keeps this customization until it is reset in Settings.' : '';
  return {
    success: true,
    data: { id: target.id, name: updated.name.trim(), icon: updated.icon, position: place },
    message: `Updated prompt "${updated.name.trim()}" (id ${target.id}), position ${place} of ${outcome.prompts.length}.${builtInNote}`,
  };
};

export const handleDeletePrompt: CommandHandler = (params, context): CommandResponse => {
  if (!context.getBoardPromptLibrary) return { success: false, error: NO_PROMPT_STORE };
  const selector = String(params.prompt ?? '').trim();
  if (!selector) return { success: false, error: `Name the prompt to delete, by name or id. ${LIST_HINT}` };
  const prompts = resolveBoardPrompts(context.getBoardPromptLibrary());
  const target = findPrompt(prompts, selector);
  if (!target) return { success: false, error: `No prompt matches "${selector}". This project's prompts: ${promptNames(prompts)}.` };
  const outcome = save(context, { kind: 'delete', id: target.id });
  if (!outcome.ok) return { success: false, error: outcome.error };
  return { success: true, data: { id: target.id, name: target.name }, message: `Deleted prompt "${target.name}".` };
};
