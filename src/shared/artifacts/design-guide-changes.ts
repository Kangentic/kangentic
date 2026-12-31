/**
 * The owner's changes to the design guide (#1510), kept apart from the default they change
 * (`design-guide.ts`). What is stored is each changed rule and never a copy of the guide, so the
 * changes go back on top of every new default by themselves, and the owner's wording wins where both
 * changed a rule.
 *
 * A Design agent (or a Command Terminal) changes one rule at a time through `kangentic_design_guide`.
 * The owner edits the guide as one text, and `guideChangesFromText` reads which rules that edit
 * changed. Both end as the same `DesignGuideChange`, and Settings > Artifacts lists them as a diff
 * against the current default.
 *
 * Pure: main applies and saves, and the Settings dialog draws its unsaved draft with the same code.
 */
import type { ArtifactsConfig, DesignGuideChange } from '../types';
import { DEFAULT_DESIGN_GUIDE_RULES, GUIDE_RULE_SEPARATOR, type DesignGuideRule } from './design-guide';

/** One place in the guide: a rule in effect, or where the owner dropped a default rule. */
interface GuideRow {
  /** A default rule's key, or an added rule's own id. */
  id: string;
  /** The default's text, or null for a rule the owner added. */
  base: string | null;
  /** The text in effect, or null for a default rule the owner dropped. */
  text: string | null;
  /** When the owner's change was made, for a row that has one. */
  change: { at: string | null } | null;
}

/** One change as Settings draws it, whole paragraphs. */
export interface DesignGuideDiffEntry {
  id: string;
  at: string | null;
  /** The rule in effect just ahead of it, or null at the guide's start. */
  context: string | null;
  removed: string | null;
  added: string | null;
}

const ADDED_ID_PREFIX = 'added-';

/** The rules of a text: its paragraphs, whatever line endings and spacing it was typed with. */
export function guideParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '');
}

/** The default with the owner's changes on it, in guide order, dropped rules kept in their places. */
function guideRows(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[]): GuideRow[] {
  const byId = new Map(changes.map((change) => [change.id, change]));
  const rows: GuideRow[] = rules.map((rule) => {
    const change = byId.get(rule.key);
    // The default took the owner's wording: nothing is left to list.
    if (!change || change.text === rule.text) return { id: rule.key, base: rule.text, text: rule.text, change: null };
    return { id: rule.key, base: rule.text, text: change.text, change: { at: change.at } };
  });

  // What is not a default rule's: a rule the owner added, or their wording of one the default no longer has.
  // One a default rule now says word for word is left out, since the default has caught up with it.
  const defaultKeys = new Set(rules.map((rule) => rule.key));
  let waiting = changes.filter((change) => !defaultKeys.has(change.id) && change.text !== null
    && !rows.some((row) => row.base !== null && row.text === change.text));
  const place = (change: DesignGuideChange, index: number): void => {
    rows.splice(index, 0, { id: change.id, base: null, text: change.text, change: { at: change.at } });
  };
  const placedAfter = new Map<string | null, number>();
  while (waiting.length > 0) {
    const later: DesignGuideChange[] = [];
    for (const change of waiting) {
      const anchorIndex = change.after === null ? -1 : rows.findIndex((row) => row.id === change.after);
      if (change.after !== null && anchorIndex === -1) {
        later.push(change);
        continue;
      }
      // Two rules after one anchor keep the order they are stored in.
      const earlier = placedAfter.get(change.after) ?? 0;
      placedAfter.set(change.after, earlier + 1);
      place(change, anchorIndex + 1 + earlier);
    }
    if (later.length === waiting.length) {
      // Their anchors are gone, so they go last.
      for (const change of later) place(change, rows.length);
      break;
    }
    waiting = later;
  }
  return rows;
}

function textOfRows(rows: readonly GuideRow[]): string {
  return rows.flatMap((row) => (row.text === null ? [] : [row.text])).join(GUIDE_RULE_SEPARATOR);
}

/** What is stored for these rows: each changed one, with the row ahead of it as its anchor. */
function changesOfRows(rows: readonly GuideRow[]): DesignGuideChange[] {
  return rows.flatMap((row, index) => (row.change === null
    ? []
    : [{ id: row.id, at: row.change.at, text: row.text, after: index === 0 ? null : rows[index - 1].id }]));
}

/** An id no rule, default or added, has. */
function nextAddedId(taken: ReadonlySet<string>): string {
  let number = 1;
  while (taken.has(`${ADDED_ID_PREFIX}${number}`)) number += 1;
  return `${ADDED_ID_PREFIX}${number}`;
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** How much of two paragraphs' wording is shared, 0 to 1 (the Dice coefficient over words). */
function similarity(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of right) {
    const remaining = counts.get(word) ?? 0;
    if (remaining === 0) continue;
    counts.set(word, remaining - 1);
    shared += 1;
  }
  return (2 * shared) / (left.length + right.length);
}

/** How much of two texts' wording is shared, 0 to 1. Case, order and punctuation do not count. */
export function sharedWording(left: string, right: string): number {
  return similarity(wordsOf(left), wordsOf(right));
}

/** An unchanged rule outweighs any run of merely similar ones around it. */
const SAME_TEXT_SCORE = 100;
/** Below this, a paragraph is another rule and not an edit of this one. */
const MIN_EDIT_SIMILARITY = 0.4;

/** A row and the paragraph it became. Null on one side is a rule taken out, or one put in. */
type AlignedPair = { row: GuideRow; paragraph: string | null } | { row: null; paragraph: string };

/** The best in-order pairing of the guide's rows with a text's paragraphs (longest common subsequence, weighted). */
function alignRows(rows: readonly GuideRow[], paragraphs: readonly string[]): AlignedPair[] {
  const rowWords = rows.map((row) => wordsOf(row.text ?? ''));
  const paragraphWords = paragraphs.map(wordsOf);
  const pairScore = (rowIndex: number, paragraphIndex: number): number => {
    const row = rows[rowIndex];
    const paragraph = paragraphs[paragraphIndex];
    // The default's own wording is the same rule too: an Undo, or a dropped rule typed back.
    if (paragraph === row.text || paragraph === row.base) return SAME_TEXT_SCORE;
    const score = similarity(rowWords[rowIndex], paragraphWords[paragraphIndex]);
    return score >= MIN_EDIT_SIMILARITY ? score : 0;
  };
  const scores = rows.map((_row, rowIndex) => paragraphs.map((_paragraph, paragraphIndex) => pairScore(rowIndex, paragraphIndex)));
  const best = Array.from({ length: rows.length + 1 }, () => new Array<number>(paragraphs.length + 1).fill(0));
  for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex -= 1) {
    for (let paragraphIndex = paragraphs.length - 1; paragraphIndex >= 0; paragraphIndex -= 1) {
      const score = scores[rowIndex][paragraphIndex];
      best[rowIndex][paragraphIndex] = Math.max(
        best[rowIndex + 1][paragraphIndex],
        best[rowIndex][paragraphIndex + 1],
        score > 0 ? score + best[rowIndex + 1][paragraphIndex + 1] : 0,
      );
    }
  }
  const pairs: AlignedPair[] = [];
  let rowIndex = 0;
  let paragraphIndex = 0;
  while (rowIndex < rows.length && paragraphIndex < paragraphs.length) {
    const score = scores[rowIndex][paragraphIndex];
    if (score > 0 && best[rowIndex][paragraphIndex] === score + best[rowIndex + 1][paragraphIndex + 1]) {
      pairs.push({ row: rows[rowIndex], paragraph: paragraphs[paragraphIndex] });
      rowIndex += 1;
      paragraphIndex += 1;
    } else if (best[rowIndex][paragraphIndex] === best[rowIndex + 1][paragraphIndex]) {
      pairs.push({ row: rows[rowIndex], paragraph: null });
      rowIndex += 1;
    } else {
      pairs.push({ row: null, paragraph: paragraphs[paragraphIndex] });
      paragraphIndex += 1;
    }
  }
  for (; rowIndex < rows.length; rowIndex += 1) pairs.push({ row: rows[rowIndex], paragraph: null });
  for (; paragraphIndex < paragraphs.length; paragraphIndex += 1) pairs.push({ row: null, paragraph: paragraphs[paragraphIndex] });
  return pairs;
}

/** The guide the changes make. */
export function applyGuideChanges(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[]): string {
  return textOfRows(guideRows(rules, changes));
}

/**
 * The changes that make `text`, for a guide edited as one text. A rule the edit left alone keeps its
 * change and its age. Blank is the default, with no changes.
 */
export function guideChangesFromText(
  rules: readonly DesignGuideRule[],
  text: string,
  previous: readonly DesignGuideChange[],
  at: string | null,
): DesignGuideChange[] {
  const paragraphs = guideParagraphs(text);
  if (paragraphs.length === 0) return [];
  const rows = guideRows(rules, previous);
  const taken = new Set([...rules.map((rule) => rule.key), ...previous.map((change) => change.id)]);
  const edited = alignRows(rows, paragraphs).flatMap(({ row, paragraph }): GuideRow[] => {
    if (row === null) {
      const id = nextAddedId(taken);
      taken.add(id);
      return [{ id, base: null, text: paragraph, change: { at } }];
    }
    if (paragraph === null) {
      if (row.text === null) return [row];
      return row.base === null ? [] : [{ ...row, text: null, change: { at } }];
    }
    if (paragraph === row.text) return [row];
    return [{ ...row, text: paragraph, change: paragraph === row.base ? null : { at } }];
  });
  return changesOfRows(edited);
}

/**
 * An edit made on a guide that changed since it was opened: what the edit changed, put on the guide as
 * it is now. An agent can add a rule while the Settings dialog is open, and a Save keeps it.
 */
export function mergeGuideEdit(currentText: string, openedText: string, editedText: string): string {
  if (editedText.trim() === '' || currentText === openedText) return editedText;
  const opened = guideParagraphs(openedText).map((text, index): DesignGuideRule => ({ key: `opened-${index}`, text }));
  const edits = guideChangesFromText(opened, editedText, [], null);
  const openedRows = guideRows(opened, []);
  const current = alignRows(openedRows, guideParagraphs(currentText)).flatMap(({ row, paragraph }, index): DesignGuideRule[] => (
    paragraph === null ? [] : [{ key: row?.id ?? `since-${index}`, text: paragraph }]
  ));
  return applyGuideChanges(current, edits);
}

/** The changes with one taken back: the default's rule again, or an added rule gone. */
export function withoutGuideChange(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[], id: string): DesignGuideChange[] {
  return changesOfRows(guideRows(rules, changes).flatMap((row): GuideRow[] => {
    if (row.id !== id) return [row];
    return row.base === null ? [] : [{ ...row, text: row.base, change: null }];
  }));
}

/** Every change against the default, in guide order. One that no longer changes anything is left out. */
export function guideDiff(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[]): DesignGuideDiffEntry[] {
  let context: string | null = null;
  return guideRows(rules, changes).flatMap((row) => {
    const ahead = context;
    if (row.text !== null) context = row.text;
    return row.change === null ? [] : [{ id: row.id, at: row.change.at, context: ahead, removed: row.base, added: row.text }];
  });
}

/** The same changes, without those the default has caught up with, each anchored to the rule ahead of it now. */
export function settledGuideChanges(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[]): DesignGuideChange[] {
  return changesOfRows(guideRows(rules, changes));
}

/** One rule changed by an agent: where it is in the guide, or null for a new one, which goes last. */
export function withGuideRule(
  rules: readonly DesignGuideRule[],
  changes: readonly DesignGuideChange[],
  id: string | null,
  text: string | null,
  at: string,
): DesignGuideChange[] {
  const rows = guideRows(rules, changes);
  if (id === null) {
    if (text === null) return changesOfRows(rows);
    const taken = new Set([...rows.map((row) => row.id), ...changes.map((change) => change.id)]);
    return changesOfRows([...rows, { id: nextAddedId(taken), base: null, text, change: { at } }]);
  }
  return changesOfRows(rows.flatMap((row): GuideRow[] => {
    if (row.id !== id) return [row];
    if (text === null && row.base === null) return [];
    return [{ ...row, text, change: text === row.base ? null : { at } }];
  }));
}

/** The rules in effect, by the id a change to one names. */
export function guideRulesInEffect(rules: readonly DesignGuideRule[], changes: readonly DesignGuideChange[]): DesignGuideRule[] {
  return guideRows(rules, changes).flatMap((row) => (row.text === null ? [] : [{ key: row.id, text: row.text }]));
}

/** Whether a value read from a file or another process is a change as it is stored. */
export function isStoredGuideChange(value: unknown): value is DesignGuideChange {
  if (typeof value !== 'object' || value === null) return false;
  const { id, at, text, after } = value as Record<string, unknown>;
  const isNullableText = (field: unknown): boolean => field === null || typeof field === 'string';
  return typeof id === 'string' && isNullableText(at) && isNullableText(text) && isNullableText(after);
}

/** The stored changes. An entry a hand-edited settings file broke is left out. */
export function storedGuideChanges(artifacts: ArtifactsConfig | undefined): DesignGuideChange[] {
  const stored: unknown = artifacts?.designGuideChanges;
  return Array.isArray(stored) ? stored.filter(isStoredGuideChange) : [];
}

/** The guide an agent gets: the default with the owner's changes on it. */
export function designGuideInEffect(artifacts: ArtifactsConfig | undefined): string {
  return applyGuideChanges(DEFAULT_DESIGN_GUIDE_RULES, storedGuideChanges(artifacts));
}
