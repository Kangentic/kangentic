#!/usr/bin/env node
/**
 * Write src/main/board-prompts/icon-names.json: every icon name the installed lucide-react
 * draws. Main checks an icon an agent names (a saved prompt's) against this
 * list. lucide only lists its names through `lucide-react/dynamic`, whose
 * import table would pull every icon into main's bundle, so the list is
 * committed instead. `tests/unit/icon-names.test.ts` fails when it drifts from
 * the installed package; run this script after a lucide-react upgrade.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { iconNames } from 'lucide-react/dynamic';

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main', 'board-prompts', 'icon-names.json');
const names = [...iconNames].sort();
writeFileSync(target, `[\n${names.map((name) => `  ${JSON.stringify(name)}`).join(',\n')}\n]\n`);
console.log(`Wrote ${names.length} icon names to src/main/board-prompts/icon-names.json`);
