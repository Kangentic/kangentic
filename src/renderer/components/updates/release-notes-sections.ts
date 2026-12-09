/**
 * Split a release's markdown notes into the changelog's sections, in the
 * changelog's order: Breaking changes, Features, Fixes, Other (task #1264).
 *
 * Reads both heading sets: the notes `/release` writes now (`## Breaking
 * changes`, `## Features`, `## Fixes`, `## Other`) and every release published
 * before (`## Breaking Changes`, `## What's New`, `## Bug Fixes`). A heading it
 * does not know keeps its own title and comes after the four, in the order
 * written. Each item stays markdown, so its `([#965](...))` link still renders.
 */

export type ReleaseSectionKey = 'breaking' | 'features' | 'fixes' | 'other' | 'unknown';

export interface ReleaseSection {
  key: ReleaseSectionKey;
  /** The heading as written, for an `unknown` section's label. Empty when the notes had none. */
  title: string;
  /** Each item's markdown, without its list marker. */
  items: string[];
}

const KNOWN_ORDER: readonly ReleaseSectionKey[] = ['breaking', 'features', 'fixes', 'other'];

const HEADING_KEYS: Readonly<Record<string, ReleaseSectionKey>> = {
  'breaking changes': 'breaking',
  'breaking change': 'breaking',
  breaking: 'breaking',
  features: 'features',
  feature: 'features',
  "what's new": 'features',
  'whats new': 'features',
  new: 'features',
  fixes: 'fixes',
  fix: 'fixes',
  'bug fixes': 'fixes',
  other: 'other',
};

/** The section a heading names, or `unknown`. */
export function sectionKeyForHeading(heading: string): ReleaseSectionKey {
  const normalized = heading.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/:$/, '');
  return HEADING_KEYS[normalized] ?? 'unknown';
}

// A closing `#` run counts only after a space, as in CommonMark, so `## C#` keeps its `#`.
const HEADING_PATTERN = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const ITEM_PATTERN = /^\s{0,3}[-*+]\s+(.*)$/;
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const COMMENT_OPEN_PATTERN = /<!--/g;
// A line that opens with `<!--` starts a CommonMark HTML block, and with no `-->` after it the
// block runs to the end of the notes, so GitHub shows nothing past it either.
const UNCLOSED_BLOCK_COMMENT_PATTERN = /^ {0,3}<!--/m;

/**
 * Drop HTML comments, so no `<!--` reaches the rendered notes. Each removal repeats until nothing
 * changes, because removing one comment or opener can join the text around it into another.
 * An unclosed comment that opens a line hides everything after it, as on GitHub. Any other
 * unclosed `<!--` loses only those four characters, so a note that mentions it keeps the rest.
 */
function stripHtmlComments(markdown: string): string {
  let previous: string;
  let current = markdown;
  do {
    previous = current;
    current = current.replace(COMMENT_PATTERN, '');
  } while (current !== previous);
  // Every `<!--` left has no `-->` after it, or the pattern would have matched it.
  const blockStart = current.search(UNCLOSED_BLOCK_COMMENT_PATTERN);
  if (blockStart !== -1) current = current.slice(0, blockStart);
  do {
    previous = current;
    current = current.replace(COMMENT_OPEN_PATTERN, '');
  } while (current !== previous);
  return current;
}

export function parseReleaseSections(markdown: string): ReleaseSection[] {
  const withoutComments = stripHtmlComments(markdown);
  const sections: ReleaseSection[] = [];
  let current: ReleaseSection | null = null;
  let lastItemIndex = -1;

  const ensureSection = (): ReleaseSection => {
    if (!current) {
      current = { key: 'unknown', title: '', items: [] };
      sections.push(current);
    }
    return current;
  };

  for (const rawLine of withoutComments.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (line.trim() === '') {
      lastItemIndex = -1;
      continue;
    }
    const heading = HEADING_PATTERN.exec(line);
    if (heading) {
      const title = heading[1];
      current = { key: sectionKeyForHeading(title), title, items: [] };
      sections.push(current);
      lastItemIndex = -1;
      continue;
    }
    const section = ensureSection();
    const item = ITEM_PATTERN.exec(line);
    if (item) {
      section.items.push(item[1].trim());
      lastItemIndex = section.items.length - 1;
      continue;
    }
    // A wrapped line continues the item above it; a lone paragraph is an item of its own.
    if (lastItemIndex >= 0 && /^\s+/.test(line)) {
      section.items[lastItemIndex] = `${section.items[lastItemIndex]} ${line.trim()}`;
      continue;
    }
    section.items.push(line.trim());
    lastItemIndex = section.items.length - 1;
  }

  // One section per known key, items in the order written; unknown headings stay apart.
  const merged = new Map<ReleaseSectionKey, ReleaseSection>();
  const unknown: ReleaseSection[] = [];
  for (const section of sections) {
    if (section.items.length === 0) continue;
    if (section.key === 'unknown') {
      unknown.push(section);
      continue;
    }
    const existing = merged.get(section.key);
    if (existing) existing.items.push(...section.items);
    else merged.set(section.key, { ...section, items: [...section.items] });
  }
  const ordered: ReleaseSection[] = [];
  for (const key of KNOWN_ORDER) {
    const section = merged.get(key);
    if (section) ordered.push(section);
  }
  return [...ordered, ...unknown];
}

/** How many items each section holds, for a collapsed release's counts. */
export function releaseSectionCounts(sections: readonly ReleaseSection[]): Partial<Record<ReleaseSectionKey, number>> {
  const counts: Partial<Record<ReleaseSectionKey, number>> = {};
  for (const section of sections) counts[section.key] = (counts[section.key] ?? 0) + section.items.length;
  return counts;
}
