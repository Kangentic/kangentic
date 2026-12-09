export const BUILT_IN_BOARD_PROMPT_ID = 'built-in-plan-workflow';
export const DEFAULT_BOARD_PROMPT_ICON = 'message-square-text';
/** The built-in prompt's English name, which the renderer translates while the user keeps it. */
export const BUILT_IN_BOARD_PROMPT_NAME = 'Plan a workflow';

/**
 * The longest message a prompt may hold. A prompt sent to a task with no agent
 * running is held for its next agent, and a held message has the cap a Move to
 * column message has (`MOVE_MESSAGE_MAX_CHARS`), so a longer prompt could never
 * be held. `board-prompts.test.ts` keeps the two equal.
 */
export const BOARD_PROMPT_MESSAGE_MAX_CHARS = 20_000;
/** The longest name a prompt may have: it is one menu row. */
export const BOARD_PROMPT_NAME_MAX_CHARS = 80;

export interface BoardPrompt {
  id: string;
  name: string;
  body: string;
  icon: string;
}

/** What the user changed on the built-in prompt. A field left out keeps the default. */
export interface BuiltInBoardPromptCustomization {
  icon?: string;
  name?: string;
  body?: string;
}

export interface BoardPromptLibrary {
  custom: BoardPrompt[];
  builtIn?: BuiltInBoardPromptCustomization;
  /** Every prompt's id in menu order, the built-in included. Absent until the user orders them. */
  order?: string[];
}

const BUILT_IN_BOARD_PROMPT: BoardPrompt = {
  id: BUILT_IN_BOARD_PROMPT_ID,
  name: BUILT_IN_BOARD_PROMPT_NAME,
  body: `Help me plan a workflow for this Kangentic project. First ask what I want to deliver, then clarify the outcome and any requirements.

Discover the Kangentic tools and inspect this project's columns and relevant existing cards. Propose the fewest tasks that can deliver the goal. Explain each task's route, acceptance criteria and any dependencies that require another task to finish first. Let independent work run in parallel.

Show me the proposed workflow and wait for my approval before saving it. Once I approve, use kangentic_save_workflow in this project to save a new draft. Tell me where to find it in Workflows. Leave starting the workflow to me. If the workflow tools are unavailable or the save fails, show me the plan and say it stayed in this conversation.`,
  icon: 'workflow',
};

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function isValidBoardPromptName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= BOARD_PROMPT_NAME_MAX_CHARS && !/[\x00-\x1f\x7f]/.test(name);
}

export function isValidBoardPromptBody(body: string): boolean {
  // Newlines and tabs belong in the message, but other terminal controls do not.
  return body.trim().length > 0 && body.length <= BOARD_PROMPT_MESSAGE_MAX_CHARS
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body);
}

export function isValidBoardPromptContent(name: string, body: string): boolean {
  return isValidBoardPromptName(name) && isValidBoardPromptBody(body);
}

function validIcon(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

function customPrompt(value: unknown): BoardPrompt | null {
  const prompt = record(value);
  const { id, name, body } = prompt;
  if (typeof id !== 'string' || !IDENTIFIER.test(id) || id === BUILT_IN_BOARD_PROMPT_ID
    || typeof name !== 'string' || typeof body !== 'string' || !isValidBoardPromptContent(name, body)) return null;
  return { id, name: name.trim(), body, icon: validIcon(prompt.icon) ?? DEFAULT_BOARD_PROMPT_ICON };
}

/** A saved customization of the built-in prompt, keeping only what differs from the default. */
function builtInCustomization(value: unknown): BuiltInBoardPromptCustomization {
  const saved = record(value);
  const customization: BuiltInBoardPromptCustomization = {};
  const icon = validIcon(saved.icon);
  if (icon !== undefined && icon !== BUILT_IN_BOARD_PROMPT.icon) customization.icon = icon;
  if (typeof saved.name === 'string' && isValidBoardPromptName(saved.name) && saved.name.trim() !== BUILT_IN_BOARD_PROMPT.name) {
    customization.name = saved.name.trim();
  }
  if (typeof saved.body === 'string' && isValidBoardPromptBody(saved.body) && saved.body !== BUILT_IN_BOARD_PROMPT.body) {
    customization.body = saved.body;
  }
  return customization;
}

/**
 * The saved library, cleaned: invalid prompts dropped, a duplicate id kept once,
 * and fields an older build wrote (a title bar `pin`) ignored.
 */
export function normalizeBoardPromptLibrary(value: unknown): BoardPromptLibrary {
  const saved = record(value);
  const custom: BoardPrompt[] = [];
  const seen = new Set<string>();
  if (Array.isArray(saved.custom)) {
    for (const item of saved.custom) {
      const prompt = customPrompt(item);
      if (!prompt || seen.has(prompt.id)) continue;
      seen.add(prompt.id);
      custom.push(prompt);
    }
  }
  const library: BoardPromptLibrary = { custom };
  if (saved.builtIn !== undefined) {
    const customization = builtInCustomization(saved.builtIn);
    if (Object.keys(customization).length > 0) library.builtIn = customization;
  }
  if (Array.isArray(saved.order)) {
    const known = new Set([BUILT_IN_BOARD_PROMPT_ID, ...seen]);
    const order: string[] = [];
    for (const id of saved.order) {
      if (typeof id === 'string' && known.has(id) && !order.includes(id)) order.push(id);
    }
    if (order.length > 0) library.order = order;
  }
  return library;
}

function resolveLibrary(library: BoardPromptLibrary): BoardPrompt[] {
  const all = [{ ...BUILT_IN_BOARD_PROMPT, ...library.builtIn }, ...library.custom];
  const order = library.order;
  if (!order) return all;
  const rank = new Map(order.map((id, index) => [id, index]));
  // A prompt the order does not name yet (one added since) goes after the ones it does.
  return all
    .map((prompt, index) => ({ prompt, rank: rank.get(prompt.id) ?? order.length + index }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ prompt }) => prompt);
}

/** Every prompt in menu order, the built-in one included. */
export function resolveBoardPrompts(value: unknown): BoardPrompt[] {
  return resolveLibrary(normalizeBoardPromptLibrary(value));
}

/** Whether this is the built-in prompt under its default name, which the renderer translates. */
export function isBuiltInBoardPromptNameDefault(prompt: BoardPrompt): boolean {
  return prompt.id === BUILT_IN_BOARD_PROMPT_ID && prompt.name === BUILT_IN_BOARD_PROMPT.name;
}

/** Whether the user changed the built-in prompt's name, message or icon. */
export function isBuiltInBoardPromptCustomized(value: unknown): boolean {
  return normalizeBoardPromptLibrary(value).builtIn !== undefined;
}

export type BoardPromptChange =
  /** `position` is 1-based in the menu; absent puts a new prompt last and leaves an updated one where it is. */
  | { kind: 'create' | 'update'; prompt: BoardPrompt; position?: number }
  | { kind: 'delete'; id: string }
  | { kind: 'reorder'; ids: string[] }
  /** Put the built-in prompt back to its default name, message and icon. */
  | { kind: 'reset-built-in' };

export type BoardPromptRefusal =
  /** The prompt's name or message is empty, too long, or holds control characters. */
  | { reason: 'invalid' }
  | { reason: 'duplicate-name'; existingId: string }
  /** The prompt is no longer saved, or a reorder named a set that changed. */
  | { reason: 'stale' }
  | { reason: 'built-in' };

export type BoardPromptChangeResult =
  | { ok: true; library: BoardPromptLibrary }
  | ({ ok: false } & BoardPromptRefusal);

/** What makes two prompt names the same: case and surrounding space do not count. */
export function boardPromptNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function withOrder(library: BoardPromptLibrary, ids: string[]): BoardPromptLibrary {
  return { ...library, order: ids };
}

function placed(ids: string[], id: string, position: number | undefined): string[] {
  const rest = ids.filter((existing) => existing !== id);
  // A position that is not a number puts it last, as an absent one does.
  if (position === undefined || !Number.isFinite(position)) return [...rest, id];
  const index = Math.min(Math.max(Math.trunc(position) - 1, 0), rest.length);
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

/**
 * Apply one edit to the saved library. Settings and the MCP prompt tools both
 * write through this, so they share one set of rules. A stale edit is refused
 * rather than recreating something that was deleted.
 */
export function applyBoardPromptChange(value: unknown, change: BoardPromptChange): BoardPromptChangeResult {
  const library = normalizeBoardPromptLibrary(value);
  const resolved = resolveLibrary(library);
  const ids = resolved.map((prompt) => prompt.id);

  if (change.kind === 'reorder') {
    const sameSet = change.ids.length === ids.length && new Set(change.ids).size === ids.length
      && change.ids.every((id) => ids.includes(id));
    return sameSet ? { ok: true, library: withOrder(library, [...change.ids]) } : { ok: false, reason: 'stale' };
  }

  if (change.kind === 'reset-built-in') {
    // The default name may have been taken while the built-in had another one.
    const defaultName = boardPromptNameKey(BUILT_IN_BOARD_PROMPT.name);
    const clash = library.custom.find((prompt) => boardPromptNameKey(prompt.name) === defaultName);
    if (clash) return { ok: false, reason: 'duplicate-name', existingId: clash.id };
    const { builtIn: _builtIn, ...rest } = library;
    return { ok: true, library: rest };
  }

  if (change.kind === 'delete') {
    if (change.id === BUILT_IN_BOARD_PROMPT_ID) return { ok: false, reason: 'built-in' };
    if (!library.custom.some(({ id }) => id === change.id)) return { ok: false, reason: 'stale' };
    const custom = library.custom.filter(({ id }) => id !== change.id);
    const next: BoardPromptLibrary = { ...library, custom };
    return { ok: true, library: library.order ? withOrder(next, ids.filter((id) => id !== change.id)) : next };
  }

  const incoming = change.prompt;
  if (!isValidBoardPromptContent(incoming.name, incoming.body)) return { ok: false, reason: 'invalid' };
  const incomingName = boardPromptNameKey(incoming.name);
  const clash = resolved.find((prompt) => prompt.id !== incoming.id && boardPromptNameKey(prompt.name) === incomingName);
  if (clash) return { ok: false, reason: 'duplicate-name', existingId: clash.id };

  if (incoming.id === BUILT_IN_BOARD_PROMPT_ID) {
    if (change.kind === 'create') return { ok: false, reason: 'stale' };
    const customization = builtInCustomization(incoming);
    const { builtIn: _builtIn, ...rest } = library;
    const next: BoardPromptLibrary = Object.keys(customization).length > 0 ? { ...rest, builtIn: customization } : rest;
    return { ok: true, library: change.position === undefined ? next : withOrder(next, placed(ids, incoming.id, change.position)) };
  }

  // The content passed above, so this refuses only an id that is not a plain identifier.
  const prompt = customPrompt(incoming);
  if (!prompt) return { ok: false, reason: 'invalid' };
  const exists = library.custom.some(({ id }) => id === prompt.id);
  if (change.kind === 'create') {
    if (exists) return { ok: false, reason: 'stale' };
    const next: BoardPromptLibrary = { ...library, custom: [...library.custom, prompt] };
    // Last by default, which an unordered library already is.
    if (change.position === undefined && !library.order) return { ok: true, library: next };
    return { ok: true, library: withOrder(next, placed(ids, prompt.id, change.position)) };
  }
  if (!exists) return { ok: false, reason: 'stale' };
  const next: BoardPromptLibrary = { ...library, custom: library.custom.map((item) => item.id === prompt.id ? prompt : item) };
  return { ok: true, library: change.position === undefined ? next : withOrder(next, placed(ids, prompt.id, change.position)) };
}
