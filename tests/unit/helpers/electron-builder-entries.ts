import fs from 'node:fs';
import path from 'node:path';

const CONFIG = path.resolve(__dirname, '../../../electron-builder.yml');

/** Every list entry of a top-level block of electron-builder.yml, in file order, comments left out. */
export function electronBuilderEntries(section: 'deb' | 'rpm'): string[] {
  const config = fs.readFileSync(CONFIG, 'utf-8').replace(/\r\n/g, '\n');
  const block = new RegExp(`\\n${section}:\\n((?:[ \\t].*\\n|\\n)*)`).exec(config)?.[1] ?? '';
  const entries = [...block.matchAll(/^ {4}- (.+)$/gm)].map((entry) => entry[1].trim());
  if (entries.length === 0) throw new Error(`electron-builder.yml has no list entries under ${section}`);
  return entries;
}
