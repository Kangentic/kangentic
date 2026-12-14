import { RefusalError } from '../../../../shared/error-reporting/refusal';

/** One item a script printed. `body` is empty when the script omitted it. */
export interface ScriptImportItem {
  id: string;
  title: string;
  body: string;
  /** The item's own labels, merged with the source's Label on import. Empty when the script printed none. */
  labels: string[];
  /** When the item last changed, as an ISO 8601 instant, or null when the script did not say. */
  updatedAt: string | null;
}

/** Past this many items the Import dialog cannot usefully show them. */
export const MAX_SCRIPT_IMPORT_ITEMS = 500;

/**
 * Parse a script's stdout as a JSON array of `{id, title, body?, labels?,
 * updatedAt?}`. A UTF-8 BOM (PowerShell sometimes writes one) is stripped.
 * Anything else is a refusal the Import UI shows: not JSON, not an array, a
 * missing id or title, a field of the wrong type, a repeated id, or more than
 * `MAX_SCRIPT_IMPORT_ITEMS` items.
 */
export function parseScriptOutput(stdout: string): ScriptImportItem[] {
  const text = stdout.replace(/^\uFEFF/, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RefusalError('The script did not print a JSON array.');
  }
  if (!Array.isArray(parsed)) throw new RefusalError('The script did not print a JSON array.');
  if (parsed.length > MAX_SCRIPT_IMPORT_ITEMS) {
    throw new RefusalError(`The script printed more than ${String(MAX_SCRIPT_IMPORT_ITEMS)} items.`);
  }
  const seenIds = new Set<string>();
  const items: ScriptImportItem[] = [];
  for (const [itemIndex, entry] of parsed.entries()) {
    const item = readItem(entry, itemIndex);
    if (seenIds.has(item.id)) throw new RefusalError(`The script printed the id ${item.id} twice.`);
    seenIds.add(item.id);
    items.push(item);
  }
  return items;
}

function readItem(entry: unknown, itemIndex: number): ScriptImportItem {
  const itemNumber = String(itemIndex + 1);
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new RefusalError(`Item ${itemNumber} is not an object with an id and a title.`);
  }
  const record = entry as Record<string, unknown>;
  const id = readRequiredString(record.id, 'an id', itemNumber);
  const title = readRequiredString(record.title, 'a title', itemNumber);
  let body = '';
  if (record.body !== undefined && record.body !== null) {
    if (typeof record.body !== 'string') throw new RefusalError(`Item ${itemNumber} has a body that is not text.`);
    body = record.body;
  }
  return { id, title, body, labels: readLabels(record.labels, itemNumber), updatedAt: readUpdatedAt(record.updatedAt, itemNumber) };
}

/** Required non-blank text, trimmed, so a padded id matches its unpadded twin. */
function readRequiredString(value: unknown, field: string, itemNumber: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') throw new RefusalError(`Item ${itemNumber} is missing ${field}.`);
  return text;
}

/** Optional: a list of non-blank text, trimmed, each once. */
function readLabels(value: unknown, itemNumber: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((label) => typeof label !== 'string' || label.trim() === '')) {
    throw new RefusalError(`Item ${itemNumber} has labels that are not a list of text.`);
  }
  return [...new Set((value as string[]).map((label) => label.trim()))];
}

/** Optional: a date JavaScript can read, as an ISO 8601 instant. */
function readUpdatedAt(value: unknown, itemNumber: string): string | null {
  if (value === undefined || value === null) return null;
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new RefusalError(`Item ${itemNumber} has an updatedAt that is not a date.`);
  return new Date(time).toISOString();
}
