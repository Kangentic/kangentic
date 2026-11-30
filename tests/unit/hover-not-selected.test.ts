/**
 * A hovered item must not look like the selected one (`.claude/rules/ui-conventions.md`).
 *
 * What a user loses if this goes: on the app rail, pointing at Usage while on
 * Projects drew Usage with the very fill and name colour the lit item rests on,
 * so two items looked selected and the pointer read as a change of place.
 *
 * This is a convention across files, so it reads source text. It finds the shape
 * the rail had: a class ternary whose unselected branch hovers to the fill the
 * selected branch rests on (`active ? 'bg-x' : 'hover:bg-x'`). A fill that is
 * weaker on hover (`hover:bg-x/50`) or different passes.
 *
 * It cannot see a selected state held in a lookup table or built from several
 * expressions, so review covers those. A keyboard highlight that shares the
 * hover look on purpose (a listbox's current option) opts out with
 * `// hover-selected-ok: <reason>` on its line or in the comment block above it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasOptOutMarker } from './helpers/opt-out-marker';

const rendererRoot = path.join(__dirname, '../../src/renderer');

/**
 * Files that had the shape before the rule existed, with how many sites each
 * holds. They are not classified yet: some may be a keyboard highlight that is
 * meant to match hover. The list only shrinks: a file with fewer sites than it
 * lists fails too, so a fix has to lower its number or remove its line.
 */
const KNOWN_SITES: Readonly<Record<string, number>> = {
  'components/FilterPopover.tsx': 1,
  'components/command-bar/CommandTerminalWindow.tsx': 1,
  'components/dialogs/BranchPicker.tsx': 1,
  'components/dialogs/task-detail/changes/FileTreePanel.tsx': 1,
  'components/dialogs/task-detail/completed/report-parts.tsx': 1,
};

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(fullPath));
    else if (/\.tsx?$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

const restingFills = (classes: string): string[] => classes.split(/\s+/).filter((token) => token.startsWith('bg-'));
const hoverFills = (classes: string): string[] =>
  classes.split(/\s+/).filter((token) => token.startsWith('hover:bg-')).map((token) => token.slice('hover:'.length));

/** The lines (0-based) of class ternaries whose unselected branch hovers to the selected branch's fill. */
function findHoverAsSelected(source: string): number[] {
  const lines = source.split(/\r?\n/);
  const found: number[] = [];
  const ternary = /\?\s*(['"`])([^'"`\n]*)\1\s*:\s*(['"`])([^'"`\n]*)\3/g;
  for (const match of source.matchAll(ternary)) {
    const branches: Array<[string, string]> = [[match[2], match[4]], [match[4], match[2]]];
    const offends = branches.some(([selected, unselected]) =>
      hoverFills(selected).length === 0 && hoverFills(unselected).some((fill) => restingFills(selected).includes(fill)));
    if (!offends) continue;
    const lineIndex = source.slice(0, match.index).split(/\r?\n/).length - 1;
    if (!hasOptOutMarker(lines, lineIndex, 'hover-selected-ok')) found.push(lineIndex);
  }
  return found;
}

describe('a hovered item does not look selected', () => {
  it('finds the shape, so the scan cannot pass vacuously', () => {
    expect(findHoverAsSelected("const a = active ? 'text-fg bg-surface-hover' : 'text-fg-muted hover:text-fg hover:bg-surface-hover';")).toHaveLength(1);
    // The branches the other way round.
    expect(findHoverAsSelected("const a = idle ? 'hover:bg-accent/20' : 'bg-accent/20 text-fg';")).toHaveLength(1);
    // A weaker hover, a different hover, and a selected branch with a hover of its own all pass.
    expect(findHoverAsSelected("const a = active ? 'bg-surface-hover' : 'hover:bg-surface-hover/50';")).toHaveLength(0);
    expect(findHoverAsSelected("const a = active ? 'bg-accent' : 'hover:bg-surface-hover';")).toHaveLength(0);
    expect(findHoverAsSelected("const a = open ? 'bg-surface-hover hover:bg-surface-hover' : 'hover:bg-surface-hover';")).toHaveLength(0);
    // The marker, on the line or in the comment above it, with its reason.
    expect(findHoverAsSelected("// hover-selected-ok: the keyboard highlight is the hover look\nconst a = current ? 'bg-surface-hover' : 'hover:bg-surface-hover';")).toHaveLength(0);
    expect(findHoverAsSelected("// hover-selected-ok:\nconst a = current ? 'bg-surface-hover' : 'hover:bg-surface-hover';")).toHaveLength(1);
  });

  it('no renderer file gives hover the selected fill, beyond the sites listed', () => {
    const counts: Record<string, number> = {};
    for (const file of listSourceFiles(rendererRoot)) {
      const sites = findHoverAsSelected(fs.readFileSync(file, 'utf8'));
      if (sites.length > 0) counts[path.relative(rendererRoot, file).replace(/\\/g, '/')] = sites.length;
    }
    expect(counts, 'give hover a weaker fill than selected (hover:bg-surface-hover/50), or mark a keyboard highlight // hover-selected-ok: <reason>').toEqual(KNOWN_SITES);
  });
});
