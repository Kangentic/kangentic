/**
 * No CircleDashed icon (`.claude/rules/ui-conventions.md`, Icons).
 *
 * What a user loses if this goes: the owner rejected lucide's CircleDashed for
 * every state it was tried on (the Workflows Draft chip was the last, #1358),
 * and nothing else stops it coming back on the next chip someone draws. This is
 * a convention across files, so it reads source text: every renderer `.ts` and
 * `.tsx` file's imports from `lucide-react`, and a registry icon named by its
 * kebab-case form.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const rendererRoot = path.join(__dirname, '../../src/renderer');

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return /\.tsx?$/.test(entry.name) ? [fullPath] : [];
  });
}

/** The offending names in one file's text: a lucide import of CircleDashed, or its registry name. */
export function circleDashedUses(source: string): string[] {
  const found: string[] = [];
  const importPattern = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]lucide-react['"]/g;
  for (const match of source.matchAll(importPattern)) {
    for (const specifier of match[1].split(',')) {
      // An inline `type` modifier still names the icon.
      const imported = specifier.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
      // lucide exports each icon under its own name and the Icon and Lucide aliases.
      if (/^(Lucide)?CircleDashed(Icon)?$/.test(imported)) found.push(imported);
    }
  }
  // A deep import of the icon's own module (lucide-react/dist/esm/icons/circle-dashed)
  // carries the registry name, so the check below finds it too.
  if (/['"][^'"]*\bcircle-dashed(?:\.js)?['"]/.test(source)) found.push('circle-dashed');
  return found;
}

describe('no CircleDashed icon in the renderer', () => {
  it('the detector finds an import, an aliased import and a registry name, and passes other circles', () => {
    expect(circleDashedUses("import { CircleDashed, Pause } from 'lucide-react';")).toEqual(['CircleDashed']);
    expect(circleDashedUses("import { CircleDashed as Draft } from 'lucide-react';")).toEqual(['CircleDashed']);
    expect(circleDashedUses("const icon = 'circle-dashed';")).toEqual(['circle-dashed']);
    expect(circleDashedUses("import { type CircleDashedIcon, Pause } from 'lucide-react';")).toEqual(['CircleDashedIcon']);
    expect(circleDashedUses("import Draft from 'lucide-react/dist/esm/icons/circle-dashed';")).toEqual(['circle-dashed']);
    expect(circleDashedUses("import { CirclePause, CircleCheckBig } from 'lucide-react';")).toEqual([]);
    expect(circleDashedUses("const icon = 'circle-dashed-line';")).toEqual([]);
  });

  it('no renderer file uses it', () => {
    const files = sourceFiles(rendererRoot);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((file) =>
      circleDashedUses(fs.readFileSync(file, 'utf8')).map((name) => `${path.relative(rendererRoot, file)}: ${name}`),
    );
    expect(offenders, 'CircleDashed is banned: pick another lucide glyph (ui-conventions.md, Icons)').toEqual([]);
  });
});
