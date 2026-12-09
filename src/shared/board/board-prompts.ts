import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';

export const DEFAULT_BOARD_PROMPT_ICON = 'message-square-text';

/**
 * The longest message a prompt may hold. A prompt sent to a task with no agent
 * running is held for its next agent, and a held message has the cap a Move to
 * column message has (`MOVE_MESSAGE_MAX_CHARS`), so a longer prompt could never
 * be held. `board-prompts.test.ts` keeps the two equal.
 */
export const BOARD_PROMPT_MESSAGE_MAX_CHARS = 20_000;
/** The longest name a prompt may have: it is one menu row. */
export const BOARD_PROMPT_NAME_MAX_CHARS = 80;

// ---------------------------------------------------------------------------
// The starters Kangentic ships
// ---------------------------------------------------------------------------

export const PROMPT_STARTER_IDS = ['review-board', 'right-size-models', 'review-backlog', 'suggest-prompts'] as const;
export type PromptStarterId = typeof PROMPT_STARTER_IDS[number];

export interface PromptStarter {
  id: PromptStarterId;
  icon: string;
  name: MessageDescriptor;
  message: MessageDescriptor;
}

/**
 * The starter prompts, in their shipped order. Each is a board advisor: it reads
 * the project through Kangentic's MCP tools, recommends with evidence, and
 * changes nothing until the user approves. A starter nobody changed is saved in
 * neither board file, so one added in a later release appears on its own.
 */
export const PROMPT_STARTERS: readonly PromptStarter[] = [
  {
    id: 'review-board',
    icon: 'stethoscope',
    name: msg`Review my board`,
    message: msg`Review how this project's board is set up and how work moves through it. Use Kangentic's tools to read the columns with their automations and agent settings, and the recent tasks: where they moved, stalled or came back. Recommend changes to columns and automations, each with the evidence behind it. If the board has too little history to judge, recommend from best practices and from this repository's own scripts, tests and CI, and tell me to run this again once more tasks have gone through. Change nothing until I approve, then make the changes I approve.`,
  },
  {
    id: 'right-size-models',
    icon: 'scale',
    name: msg`Right-size models`,
    message: msg`Compare the agent, model and effort each column runs with what its tasks needed. Use Kangentic's usage and task stats for cost, time, turns and outcome by column and model. Point out where a cheaper model or lower effort would likely do as well, and where tasks struggled and need more, with the numbers behind each. If there is too little history, recommend settings from best practices for the kind of work each column does, and tell me to run this again once more tasks have gone through. Change nothing until I approve.`,
  },
  {
    id: 'review-backlog',
    icon: 'list-x',
    name: msg`Review my backlog`,
    message: msg`Review this project's backlog and the tasks waiting in To Do. For each item, check the repository, its history and any linked issue or pull request for whether the work is already done, no longer applies, repeats another item, or lacks what an agent needs to start. Recommend keep, update (with the new wording), merge, promote or remove for each, and say why. If there are only a few items, review those, suggest how to write items an agent can start from, and tell me to run this again as the backlog grows. Change nothing until I approve.`,
  },
  {
    id: 'suggest-prompts',
    icon: 'message-square-plus',
    name: msg`Suggest prompts to save`,
    message: msg`Look through my past conversations in this project for messages I send again and again, worded the same or nearly so. Leave out anything a column automation or an agent command already does. Recommend up to five prompts to save, each with a name, the message and how often I sent something like it. If there is too little history, suggest prompts that suit this board and repository from best practices, and tell me to run this again once I have more conversations. Save only the ones I pick.`,
  },
];

const STARTER_PROMPT_ID_PREFIX = 'starter:';

export function starterPromptId(starterId: PromptStarterId): string {
  return `${STARTER_PROMPT_ID_PREFIX}${starterId}`;
}

export function isPromptStarterId(value: unknown): value is PromptStarterId {
  return typeof value === 'string' && (PROMPT_STARTER_IDS as readonly string[]).includes(value);
}

/** The starter a prompt id names, or null for a prompt of the user's own. */
export function starterIdOfPrompt(promptId: string): PromptStarterId | null {
  if (!promptId.startsWith(STARTER_PROMPT_ID_PREFIX)) return null;
  const id = promptId.slice(STARTER_PROMPT_ID_PREFIX.length);
  return isPromptStarterId(id) ? id : null;
}

function starterById(starterId: PromptStarterId): PromptStarter {
  return PROMPT_STARTERS.find((starter) => starter.id === starterId)!;
}

/**
 * Resolves a starter's name or message for whoever reads it: the renderer and
 * main's send path use the UI language, the MCP tools English.
 */
export type PromptTextResolver = (text: MessageDescriptor) => string;

// ---------------------------------------------------------------------------
// What the board files hold
// ---------------------------------------------------------------------------

/** Which board file a prompt is saved in: Team is `kangentic.json`, Personal `kangentic.local.json`. */
export type BoardPromptScope = 'team' | 'personal';
/** The tag a prompt shows: `built-in` is a starter as shipped. */
export type BoardPromptTag = 'built-in' | BoardPromptScope;

/** A prompt of the user's own. */
export interface OwnPromptEntry {
  id: string;
  name: string;
  icon?: string;
  message: string;
}

/**
 * A starter, holding only what differs from the shipped one. Bare (`{ starter }`)
 * it holds the starter's place in the list after a drag; `removed` takes it off.
 */
export interface StarterPromptEntry {
  starter: PromptStarterId;
  name?: string;
  icon?: string;
  message?: string;
  removed?: true;
}

export type BoardPromptEntry = OwnPromptEntry | StarterPromptEntry;

/** The `prompts` list of each board file. */
export interface BoardPromptFiles {
  team: BoardPromptEntry[];
  local: BoardPromptEntry[];
}

/** A prompt as the menus and Settings show it. */
export interface BoardPrompt {
  id: string;
  name: string;
  body: string;
  icon: string;
  tag: BoardPromptTag;
  /** The file its entry lives in; null for a starter nobody changed. */
  file: BoardPromptScope | null;
  starterId?: PromptStarterId;
}

export function isStarterEntry(entry: BoardPromptEntry): entry is StarterPromptEntry {
  return 'starter' in entry;
}

/** What a saved prompt's id, a starter's id and an icon name may hold. */
export const BOARD_PROMPT_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/** `value` as an object to read fields from, or an empty one when it is not a plain object. */
export function asRecord(value: unknown): Record<string, unknown> {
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

export function isValidBoardPromptIcon(value: unknown): value is string {
  return typeof value === 'string' && BOARD_PROMPT_IDENTIFIER.test(value);
}

/**
 * A stable id for a prompt someone wrote into a board file by hand without one,
 * so the menus and a held send can still name it. Derived from the name, which
 * a file cannot hold twice.
 */
function idFromName(name: string): string {
  let hash = 0;
  for (const character of boardPromptNameKey(name)) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) | 0;
  return `p-${(hash >>> 0).toString(36)}`;
}

function normalizeEntry(value: unknown): BoardPromptEntry | null {
  const saved = asRecord(value);
  if (saved.starter !== undefined) {
    if (!isPromptStarterId(saved.starter)) return null;
    const entry: StarterPromptEntry = { starter: saved.starter };
    if (typeof saved.name === 'string' && isValidBoardPromptName(saved.name)) entry.name = saved.name.trim();
    if (isValidBoardPromptIcon(saved.icon)) entry.icon = saved.icon;
    if (typeof saved.message === 'string' && isValidBoardPromptBody(saved.message)) entry.message = saved.message;
    if (saved.removed === true) entry.removed = true;
    return entry;
  }
  const { name, message } = saved;
  if (typeof name !== 'string' || typeof message !== 'string' || !isValidBoardPromptContent(name, message)) return null;
  const id = typeof saved.id === 'string' && BOARD_PROMPT_IDENTIFIER.test(saved.id) ? saved.id : idFromName(name);
  const entry: OwnPromptEntry = { id, name: name.trim(), message };
  if (isValidBoardPromptIcon(saved.icon)) entry.icon = saved.icon;
  return entry;
}

/**
 * One file's `prompts` list, cleaned: malformed entries, unknown starters, a
 * repeated id and a repeated starter dropped (the first kept). A hand-edited
 * `"prompts": {}` reads as an empty list.
 */
export function normalizeBoardPromptEntries(value: unknown): BoardPromptEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: BoardPromptEntry[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const entry = normalizeEntry(item);
    if (!entry) continue;
    const key = isStarterEntry(entry) ? starterPromptId(entry.starter) : entry.id;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return entries;
}

function normalizeFiles(files: BoardPromptFiles): BoardPromptFiles {
  return { team: normalizeBoardPromptEntries(files.team), local: normalizeBoardPromptEntries(files.local) };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function hasChangedFields(entry: StarterPromptEntry): boolean {
  return entry.name !== undefined || entry.icon !== undefined || entry.message !== undefined;
}

/**
 * A starter with its entry's changes. `file` is null for one no entry names. It
 * is tagged Built in until a field changes or it is made Personal; a bare Team
 * entry only holds its place, so it stays Built in.
 */
function resolveStarter(entry: StarterPromptEntry, file: BoardPromptScope | null, text: PromptTextResolver): BoardPrompt {
  const starter = starterById(entry.starter);
  const tag: BoardPromptTag = file === 'personal' || (file === 'team' && hasChangedFields(entry)) ? file : 'built-in';
  return {
    id: starterPromptId(starter.id),
    name: entry.name ?? text(starter.name),
    body: entry.message ?? text(starter.message),
    icon: entry.icon ?? starter.icon,
    tag,
    file,
    starterId: starter.id,
  };
}

function resolveOwn(entry: OwnPromptEntry, file: BoardPromptScope): BoardPrompt {
  return { id: entry.id, name: entry.name, body: entry.message, icon: entry.icon ?? DEFAULT_BOARD_PROMPT_ICON, tag: file, file };
}

function shippedIndex(starterId: PromptStarterId): number {
  return PROMPT_STARTER_IDS.indexOf(starterId);
}

/** Which file's entry speaks for each starter: Personal wins over Team, as a Shortcut's does. */
function starterOwners(files: BoardPromptFiles): Map<PromptStarterId, BoardPromptScope> {
  const owners = new Map<PromptStarterId, BoardPromptScope>();
  for (const entry of files.team) if (isStarterEntry(entry)) owners.set(entry.starter, 'team');
  for (const entry of files.local) if (isStarterEntry(entry)) owners.set(entry.starter, 'personal');
  return owners;
}

/**
 * Every prompt in menu order. A starter no entry names sits in its shipped
 * place among the Team file's starter entries, ahead of the first prompt of the
 * user's own; the Team file's entries follow in file order, then the Personal
 * file's. An entry naming a starter takes its fields from the entry and the rest
 * from the shipped starter; `removed` hides it.
 */
export function resolveBoardPrompts(rawFiles: BoardPromptFiles, text: PromptTextResolver): BoardPrompt[] {
  const files = normalizeFiles(rawFiles);
  const owners = starterOwners(files);
  const untouched = PROMPT_STARTER_IDS.filter((starterId) => !owners.has(starterId));
  const result: BoardPrompt[] = [];
  const flushUntouched = (beforeIndex: number): void => {
    while (untouched.length > 0 && shippedIndex(untouched[0]) < beforeIndex) {
      result.push(resolveStarter({ starter: untouched.shift()! }, null, text));
    }
  };
  for (const entry of files.team) {
    if (isStarterEntry(entry)) {
      if (owners.get(entry.starter) !== 'team' || entry.removed) continue;
      flushUntouched(shippedIndex(entry.starter));
      result.push(resolveStarter(entry, 'team', text));
    } else {
      flushUntouched(Number.POSITIVE_INFINITY);
      result.push(resolveOwn(entry, 'team'));
    }
  }
  flushUntouched(Number.POSITIVE_INFINITY);
  for (const entry of files.local) {
    if (isStarterEntry(entry)) {
      if (!entry.removed) result.push(resolveStarter(entry, 'personal', text));
    } else {
      result.push(resolveOwn(entry, 'personal'));
    }
  }
  return result;
}

/** The starters a project has removed, which the Presets menu offers back. */
export function removedPromptStarters(rawFiles: BoardPromptFiles): PromptStarterId[] {
  const files = normalizeFiles(rawFiles);
  const owners = starterOwners(files);
  const removed: PromptStarterId[] = [];
  for (const [starterId, owner] of owners) {
    const entries = owner === 'team' ? files.team : files.local;
    const entry = entries.find((item) => isStarterEntry(item) && item.starter === starterId) as StarterPromptEntry | undefined;
    if (entry?.removed) removed.push(starterId);
  }
  return PROMPT_STARTER_IDS.filter((starterId) => removed.includes(starterId));
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

/** A prompt as an editor or a tool hands it in. */
export interface BoardPromptInput {
  id: string;
  name: string;
  body: string;
  icon: string;
}

export type BoardPromptChange =
  /** `position` is 1-based in the menu; absent puts a new prompt last in its file. */
  | { kind: 'create'; prompt: BoardPromptInput; scope: BoardPromptScope; position?: number }
  /** `scope` absent keeps the file the prompt is in (Team for a starter as shipped). */
  | { kind: 'update'; prompt: BoardPromptInput; scope?: BoardPromptScope; position?: number }
  | { kind: 'delete'; id: string }
  /** Every prompt's id in the new menu order. */
  | { kind: 'reorder'; ids: string[] }
  /** Put a removed starter back. */
  | { kind: 'add-starter'; starterId: PromptStarterId };

function isPromptInput(value: unknown): value is BoardPromptInput {
  const input = asRecord(value);
  return typeof input.id === 'string' && typeof input.name === 'string'
    && typeof input.body === 'string' && typeof input.icon === 'string';
}

function isScope(value: unknown): value is BoardPromptScope {
  return value === 'team' || value === 'personal';
}

/**
 * The shape check for a change that crossed a process boundary (an IPC call).
 * `applyBoardPromptChange` trusts its argument's shape and judges only its content.
 */
export function isBoardPromptChange(value: unknown): value is BoardPromptChange {
  const change = asRecord(value);
  const position = change.position === undefined || typeof change.position === 'number';
  switch (change.kind) {
    case 'create': return isPromptInput(change.prompt) && isScope(change.scope) && position;
    case 'update': return isPromptInput(change.prompt) && (change.scope === undefined || isScope(change.scope)) && position;
    case 'delete': return typeof change.id === 'string';
    case 'reorder': return Array.isArray(change.ids) && change.ids.every((id) => typeof id === 'string');
    case 'add-starter': return isPromptStarterId(change.starterId);
    default: return false;
  }
}

export type BoardPromptRefusal =
  /** The prompt's name or message is empty, too long, or holds control characters. */
  | { reason: 'invalid' }
  | { reason: 'duplicate-name'; existingId: string }
  /** The prompt is no longer saved, a reorder named a set that changed, or a starter is already listed. */
  | { reason: 'stale' };

export type BoardPromptChangeResult =
  | { ok: true; files: BoardPromptFiles }
  | ({ ok: false } & BoardPromptRefusal);

/** What makes two prompt names the same: case and surrounding space do not count. */
export function boardPromptNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function fileKey(scope: BoardPromptScope): keyof BoardPromptFiles {
  return scope === 'team' ? 'team' : 'local';
}

/** `files` with one scope's list replaced and the prompt taken out of the other. */
function withHome(files: BoardPromptFiles, scope: BoardPromptScope, entries: BoardPromptEntry[], key: string): BoardPromptFiles {
  return scope === 'team'
    ? { team: entries, local: withoutKey(files.local, key) }
    : { team: withoutKey(files.team, key), local: entries };
}

function entryKey(entry: BoardPromptEntry): string {
  return isStarterEntry(entry) ? starterPromptId(entry.starter) : entry.id;
}

function withoutKey(entries: BoardPromptEntry[], key: string): BoardPromptEntry[] {
  return entries.filter((entry) => entryKey(entry) !== key);
}

/** The file a prompt is saved in. An untouched starter is in neither and reads as Team. */
function homeOf(prompt: BoardPrompt): BoardPromptScope {
  return prompt.file ?? 'team';
}

function sameOrder(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Rewrite the files so the menu reads `desiredIds` as nearly as the files allow:
 * Team prompts always come before Personal ones. Entries that already exist are
 * reordered first, and only when that cannot put an untouched starter in its
 * place is each Team-section starter written bare to hold its place.
 */
function arrange(files: BoardPromptFiles, desiredIds: string[], text: PromptTextResolver): BoardPromptFiles {
  const resolved = resolveBoardPrompts(files, text);
  const byId = new Map(resolved.map((prompt) => [prompt.id, prompt]));
  const desired = desiredIds.filter((id) => byId.has(id));
  const teamIds = desired.filter((id) => homeOf(byId.get(id)!) === 'team');
  const localIds = desired.filter((id) => homeOf(byId.get(id)!) === 'personal');
  const target = [...teamIds, ...localIds];

  const hidden = (entries: BoardPromptEntry[], listed: Set<string>): BoardPromptEntry[] =>
    entries.filter((entry) => !listed.has(entryKey(entry)));
  const ordered = (entries: BoardPromptEntry[], ids: string[]): BoardPromptEntry[] => {
    const byKey = new Map(entries.map((entry) => [entryKey(entry), entry]));
    const listed = ids.flatMap((id) => byKey.has(id) ? [byKey.get(id)!] : []);
    return [...listed, ...hidden(entries, new Set(ids))];
  };

  const local = ordered(files.local, localIds);
  const minimal: BoardPromptFiles = { team: ordered(files.team, teamIds), local };
  if (sameOrder(resolveBoardPrompts(minimal, text).map((prompt) => prompt.id), target)) return minimal;

  // Hold every Team-section starter in place with a bare entry.
  const teamByKey = new Map(files.team.map((entry) => [entryKey(entry), entry]));
  const team: BoardPromptEntry[] = teamIds.map((id) => {
    const existing = teamByKey.get(id);
    if (existing) return existing;
    const starterId = starterIdOfPrompt(id)!;
    return { starter: starterId };
  });
  return { team: [...team, ...hidden(files.team, new Set(teamIds))], local };
}

function placed(ids: string[], id: string, position: number | undefined): string[] {
  const rest = ids.filter((existing) => existing !== id);
  // A position that is not a number puts it last, as an absent one does.
  if (position === undefined || !Number.isFinite(position)) return [...rest, id];
  const index = Math.min(Math.max(Math.trunc(position) - 1, 0), rest.length);
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

/** The fields of an edited starter that differ from the shipped one, as the reader sees it. */
function starterDifference(starterId: PromptStarterId, incoming: BoardPromptInput, text: PromptTextResolver): StarterPromptEntry {
  const starter = starterById(starterId);
  const entry: StarterPromptEntry = { starter: starterId };
  if (incoming.name.trim() !== text(starter.name)) entry.name = incoming.name.trim();
  if (incoming.body !== text(starter.message)) entry.message = incoming.body;
  if (incoming.icon !== starter.icon) entry.icon = incoming.icon;
  return entry;
}

/**
 * Apply one edit to a project's two prompt lists. Settings and the MCP prompt
 * tools both write through this, so they share one set of rules. A stale edit is
 * refused rather than recreating something that was deleted.
 */
export function applyBoardPromptChange(rawFiles: BoardPromptFiles, change: BoardPromptChange, text: PromptTextResolver): BoardPromptChangeResult {
  const files = normalizeFiles(rawFiles);
  const resolved = resolveBoardPrompts(files, text);
  const ids = resolved.map((prompt) => prompt.id);

  if (change.kind === 'reorder') {
    const sameSet = change.ids.length === ids.length && new Set(change.ids).size === ids.length
      && change.ids.every((id) => ids.includes(id));
    return sameSet ? { ok: true, files: normalizeFiles(arrange(files, change.ids, text)) } : { ok: false, reason: 'stale' };
  }

  if (change.kind === 'add-starter') {
    if (!removedPromptStarters(files).includes(change.starterId)) return { ok: false, reason: 'stale' };
    const key = starterPromptId(change.starterId);
    return { ok: true, files: { team: withoutKey(files.team, key), local: withoutKey(files.local, key) } };
  }

  if (change.kind === 'delete') {
    const target = resolved.find((prompt) => prompt.id === change.id);
    if (!target) return { ok: false, reason: 'stale' };
    if (!target.starterId) {
      const ownHome = homeOf(target);
      return { ok: true, files: withHome(files, ownHome, withoutKey(files[fileKey(ownHome)], change.id), change.id) };
    }
    // A starter stays removed with one line, in the file that held it, else Team.
    const removal: StarterPromptEntry = { starter: target.starterId, removed: true };
    const home = homeOf(target);
    const homeEntries = files[fileKey(home)];
    const index = homeEntries.findIndex((entry) => entryKey(entry) === change.id);
    const nextHome = index >= 0
      ? homeEntries.map((entry, entryIndex) => entryIndex === index ? removal : entry)
      : [...homeEntries, removal];
    return { ok: true, files: withHome(files, home, nextHome, change.id) };
  }

  const incoming = change.prompt;
  if (!isValidBoardPromptContent(incoming.name, incoming.body) || !isValidBoardPromptIcon(incoming.icon)) {
    return { ok: false, reason: 'invalid' };
  }
  const incomingName = boardPromptNameKey(incoming.name);
  const clash = resolved.find((prompt) => prompt.id !== incoming.id && boardPromptNameKey(prompt.name) === incomingName);
  if (clash) return { ok: false, reason: 'duplicate-name', existingId: clash.id };

  if (change.kind === 'create') {
    if (starterIdOfPrompt(incoming.id) || !BOARD_PROMPT_IDENTIFIER.test(incoming.id) || ids.includes(incoming.id)) return { ok: false, reason: 'stale' };
    const entry: OwnPromptEntry = { id: incoming.id, name: incoming.name.trim(), icon: incoming.icon, message: incoming.body };
    const next = withHome(files, change.scope, [...files[fileKey(change.scope)], entry], incoming.id);
    if (change.position === undefined) return { ok: true, files: next };
    return { ok: true, files: normalizeFiles(arrange(next, placed([...ids, incoming.id], incoming.id, change.position), text)) };
  }

  const current = resolved.find((prompt) => prompt.id === incoming.id);
  if (!current) return { ok: false, reason: 'stale' };
  const scope = change.scope ?? homeOf(current);
  let entry: BoardPromptEntry | null;
  if (current.starterId) {
    entry = starterDifference(current.starterId, incoming, text);
    // Back to its shipped text in Team: untouched again. `arrange` below writes it
    // back bare only when the menu order needs it held. A Personal pick keeps it.
    if (!hasChangedFields(entry) && scope === 'team') entry = null;
  } else {
    entry = { id: incoming.id, name: incoming.name.trim(), icon: incoming.icon, message: incoming.body };
  }

  const homeEntries = files[fileKey(scope)];
  const index = homeEntries.findIndex((item) => entryKey(item) === incoming.id);
  let nextHome: BoardPromptEntry[];
  if (entry === null) nextHome = withoutKey(homeEntries, incoming.id);
  else if (index >= 0) nextHome = homeEntries.map((item, itemIndex) => itemIndex === index ? entry! : item);
  else nextHome = [...homeEntries, entry];
  const next = withHome(files, scope, nextHome, incoming.id);
  // Keep the prompt where it was in the menu unless a position moves it.
  const order = change.position === undefined ? ids : placed(ids, incoming.id, change.position);
  return { ok: true, files: normalizeFiles(arrange(next, order, text)) };
}
