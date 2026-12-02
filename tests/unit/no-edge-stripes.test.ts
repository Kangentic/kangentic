/**
 * No colored edge stripes (`.claude/rules/ui-conventions.md`).
 *
 * What a user loses if this goes: a colored bar down one side of a row, card,
 * note or callout reads as a machine-made design tell, and the app grew three
 * of them (the conversation's thinking block, Dictation's cloud fields, and the
 * project sidebar's group drop target) before anyone named the pattern. State
 * is marked with a full-row tint, brighter or bolder text, a full outline, or a
 * small badge instead.
 *
 * This is a convention across files, so it reads source text. It parses every
 * renderer `.ts` and `.tsx` and checks each string and template literal (a
 * template is read whole, interpolations included, so a width in its static
 * text and a color in a nested ternary branch are one class string) for:
 *
 *   - a one-side border 2px or wider on the left or right (`border-l-2`,
 *     `border-r-4`, `border-s-[3px]`, `border-e-3`) in the same class string as
 *     a color on that side or a general border color (`border-l-accent`,
 *     `border-accent`, `border-edge/60`). A top or bottom border is a divider,
 *     not a side stripe, and a transparent one draws nothing;
 *   - a one-side inset box-shadow bar: an `inset` shadow with an x offset of
 *     2px or more and no y offset or blur, inline (`inset 3px 0 0 ${color}`) or
 *     as a Tailwind arbitrary value (`shadow-[inset_3px_0_0_...]`). A ring
 *     (`inset 0 0 0 2px`) passes;
 *   - an inline `borderLeft` / `borderRight` / `borderInlineStart` /
 *     `borderInlineEnd` style 2px or wider.
 *
 * Rendered Markdown blockquotes and GitHub alerts keep their bar, since that is
 * Markdown's own convention; they are styled in `index.css`, which this scan
 * does not read. A site that needs a stripe anyway opts out with
 * `// edge-stripe-ok: <reason>` on its line or in the comment block above it.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { hasOptOutMarker } from './helpers/opt-out-marker';

const rendererRoot = path.join(__dirname, '../../src/renderer');
const MARKER = 'edge-stripe-ok';

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(fullPath));
    else if (/\.tsx?$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

/** The utility with its variant prefixes (`hover:`, `md:`, `group-hover:`) and `!` removed. */
function baseUtility(token: string): string {
  let bracketDepth = 0;
  let lastColon = -1;
  for (let index = 0; index < token.length; index++) {
    const character = token[index];
    if (character === '[') bracketDepth++;
    else if (character === ']') bracketDepth--;
    else if (character === ':' && bracketDepth === 0) lastColon = index;
  }
  return token.slice(lastColon + 1).replace(/^!/, '').replace(/!$/, '');
}

/** A length in px from a Tailwind width value: `2` (px), or `[3px]`, `[0.2rem]`. Null when it is not a width. */
function widthInPixels(value: string): number | null {
  if (/^\d+$/.test(value)) return Number(value);
  const bracketed = /^\[(\d*\.?\d+)(px|rem|em)?\]$/.exec(value);
  if (!bracketed) return null;
  const amount = Number(bracketed[1]);
  return bracketed[2] === 'rem' || bracketed[2] === 'em' ? amount * 16 : amount;
}

/** Logical sides map onto the physical ones, so `border-s-2` pairs with `border-l-accent`. */
const PHYSICAL_SIDE: Readonly<Record<string, string>> = { l: 'l', s: 'l', r: 'r', e: 'r' };

/** Values after `border-` that are not a color: styles, widths, layout utilities. */
const NOT_A_BORDER_COLOR = new Set(['transparent', '0', 'solid', 'dashed', 'dotted', 'double', 'none', 'hidden', 'collapse', 'separate']);

/** The offset in `text` of the width token that makes this class string a side stripe, or -1. */
function sideStripeOffset(text: string): number {
  const tokens = text.split(/[\s'"`{}(),$?]+/).filter((token) => token.length > 0);
  const stripeWidths: Array<{ token: string; side: string }> = [];
  const coloredSides = new Set<string>();
  let hasGeneralColor = false;

  for (const token of tokens) {
    const utility = baseUtility(token);
    const sided = /^border-([lrse])-(.+)$/.exec(utility);
    if (sided) {
      const side = PHYSICAL_SIDE[sided[1]];
      const width = widthInPixels(sided[2]);
      if (width !== null) {
        if (width >= 2) stripeWidths.push({ token, side });
      } else if (!NOT_A_BORDER_COLOR.has(sided[2]) && !sided[2].startsWith('transparent')) {
        coloredSides.add(side);
      }
      continue;
    }
    const general = /^border-(.+)$/.exec(utility);
    if (!general) continue;
    const value = general[1];
    // A side or axis utility (`border-t-2`, `border-x`, `border-b-accent`). `border-edge` and
    // `border-red-500` are colors: the side letter has to be followed by a hyphen or nothing.
    if (/^[lrsetbxy](-|$)/.test(value)) continue;
    if (NOT_A_BORDER_COLOR.has(value) || value.startsWith('transparent') || value.startsWith('spacing')) continue;
    if (widthInPixels(value) !== null) continue;
    hasGeneralColor = true;
  }

  const stripe = stripeWidths.find(({ side }) => hasGeneralColor || coloredSides.has(side));
  return stripe ? text.indexOf(stripe.token) : -1;
}

/** Offsets in `text` of every one-side inset shadow bar. */
function insetBarOffsets(text: string): number[] {
  // Tailwind arbitrary values write spaces as underscores. The swap keeps every offset.
  const normalized = text.replace(/_/g, ' ');
  const length = '(-?\\d*\\.?\\d+)(px|rem|em)?';
  const inset = new RegExp(`\\binset\\s+${length}\\s+${length}\\s+${length}(?=[\\s,)\\]]|$)`, 'g');
  const offsets: number[] = [];
  for (const match of normalized.matchAll(inset)) {
    const toPixels = (amount: string, unit: string | undefined): number =>
      Math.abs(Number(amount)) * (unit === 'rem' || unit === 'em' ? 16 : 1);
    const horizontal = toPixels(match[1], match[2]);
    const vertical = toPixels(match[3], match[4]);
    const blur = toPixels(match[5], match[6]);
    if (horizontal >= 2 && vertical === 0 && blur === 0) offsets.push(match.index ?? 0);
  }
  return offsets;
}

const SIDE_BORDER_PROPERTIES = new Set(['borderLeft', 'borderRight', 'borderInlineStart', 'borderInlineEnd']);

/** True when an inline side-border style value draws a line 2px or wider. */
function isWideSideBorderValue(text: string): boolean {
  if (/\b(transparent|none)\b/.test(text)) return false;
  return [...text.matchAll(/(\d*\.?\d+)px/g)].some((match) => Number(match[1]) >= 2);
}

function propertyName(node: ts.Node): string | null {
  const parent = node.parent;
  if (!parent || !ts.isPropertyAssignment(parent) || parent.initializer !== node) return null;
  return ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name) ? parent.name.text : null;
}

/** The lines (0-based) that draw a colored edge stripe, without an opt-out marker. */
function findEdgeStripes(source: string, fileName = 'fixture.tsx'): number[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const lines = source.split(/\r?\n/);
  const found = new Set<number>();
  const lineOf = (position: number): number => sourceFile.getLineAndCharacterOfPosition(position).line;

  const check = (node: ts.Node): void => {
    const start = node.getStart(sourceFile);
    const text = node.getText(sourceFile);
    const offsets: number[] = [];
    const stripe = sideStripeOffset(text);
    if (stripe >= 0) offsets.push(stripe);
    offsets.push(...insetBarOffsets(text));
    const property = propertyName(node);
    if (property && SIDE_BORDER_PROPERTIES.has(property) && isWideSideBorderValue(text)) offsets.push(0);

    const startLine = lineOf(start);
    for (const offset of offsets) {
      const line = lineOf(start + offset);
      if (hasOptOutMarker(lines, line, MARKER) || hasOptOutMarker(lines, startLine, MARKER)) continue;
      found.add(line);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) {
      // Read whole: the width and the color can sit on either side of an interpolation.
      check(node);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      check(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...found].sort((first, second) => first - second);
}

describe('no colored edge stripes', () => {
  it('finds the shapes, so the scan cannot pass vacuously', () => {
    const knownBad = [
      // The three sites the rule was written for, as they stood.
      'const thinking = <div className="border-l-2 border-edge/60 pl-2" data-testid="conversation-thinking" />;',
      'const cloud = <div className="mt-1 space-y-2 border-l-2 border-edge pl-3" data-testid="dictation-cloud-fields" />;',
      [
        'const header = <div',
        '  className={`group flex items-center gap-1.5 px-3 py-2 border-l-2 border-t cursor-pointer bg-surface-hover/20 hover:bg-surface-hover/40 transition-colors ${',
        "    isOver ? 'border-l-accent bg-accent/10 border-t-accent/50' : 'border-l-transparent border-t-edge/50'",
        '  }`}',
        '/>;',
      ].join('\n'),
      "const a = 'border-r-4 border-r-red-500';",
      "const a = 'border-s-[3px] border-accent';",
      "const a = 'border-e-3 border-e-accent';",
      "const a = 'hover:border-l-2 hover:border-l-accent';",
      "const a = 'border-l-2 border-l-[#abc]';",
      "const a = 'border-l-[0.25rem] border-current';",
      "const a = <div style={{ boxShadow: 'inset 3px 0 0 var(--color-accent)' }} />;",
      'const a = <div style={{ boxShadow: `inset -3px 0 0 ${color}` }} />;',
      "const a = 'shadow-[inset_3px_0_0_0_var(--color-accent)]';",
      "const a = <div style={{ borderLeft: '3px solid var(--color-accent)' }} />;",
    ];
    for (const source of knownBad) expect(findEdgeStripes(source), source).toHaveLength(1);

    const knownGood = [
      // A hairline, a top or bottom divider, a transparent side, a full outline.
      "const a = 'border-l border-edge';",
      "const a = 'border-t-2 border-accent';",
      "const a = 'border-b-4 border-b-accent';",
      "const a = 'border-l-2 border-transparent';",
      "const a = 'border-l-2 border-l-transparent';",
      "const a = 'border-2 border-accent rounded';",
      // `border-edge` is a color, not a side-`e` width, and a color alone draws no stripe.
      "const a = 'border-edge border-l pl-2';",
      "const a = 'border-l-[#abc]';",
      // The replacements.
      "const a = 'rounded bg-surface-hover/30 px-2 py-1';",
      "const a = 'bg-accent/10 ring-1 ring-inset ring-accent/50';",
      // Rings, a top highlight, a blurred inset shade, and a 1px hairline are not bars.
      "const a = <span style={{ boxShadow: 'inset 0 0 0 2px var(--color-edge-input)' }} />;",
      'const a = <span style={{ boxShadow: `inset 0 0 0 1.5px ${color}` }} />;',
      "const a = <span style={{ boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.1)' }} />;",
      "const a = <span style={{ boxShadow: 'inset 3px 0 8px rgba(0,0,0,0.2)' }} />;",
      "const a = 'shadow-[inset_1px_0_0_var(--color-edge)]';",
      "const a = <div style={{ borderLeft: '1px solid var(--color-edge)' }} />;",
      "const a = <div style={{ borderLeft: '3px solid transparent' }} />;",
    ];
    for (const source of knownGood) expect(findEdgeStripes(source), source).toHaveLength(0);

    // The marker, on the line or in the comment block above it, with its reason.
    expect(findEdgeStripes("// edge-stripe-ok: a diff gutter, where the bar is the convention\nconst a = 'border-l-2 border-accent';")).toHaveLength(0);
    expect(findEdgeStripes("const a = 'border-l-2 border-accent'; // edge-stripe-ok: a diff gutter")).toHaveLength(0);
    expect(findEdgeStripes("// edge-stripe-ok:\nconst a = 'border-l-2 border-accent';")).toHaveLength(1);
  });

  it('no renderer file draws a colored edge stripe', () => {
    const files = listSourceFiles(rendererRoot);
    expect(files.length, 'the scan read no renderer files').toBeGreaterThan(100);
    const sites: string[] = [];
    for (const file of files) {
      const relative = path.relative(rendererRoot, file).replace(/\\/g, '/');
      for (const line of findEdgeStripes(fs.readFileSync(file, 'utf8'), file)) sites.push(`src/renderer/${relative}:${line + 1}`);
    }
    expect(
      sites,
      'mark state with a full-row tint, brighter text, a full outline or a badge, not a bar down one side; '
      + 'or mark the site // edge-stripe-ok: <reason>',
    ).toEqual([]);
  });
});
