/**
 * The web demo opens every frame as the sample install opened fresh, so demo/boot.js removes the
 * renderer's localStorage keys before the renderer reads them (the `kng-` prefix). A key outside
 * that prefix would survive from one frame to the next on the same origin, which is how
 * artifacts-canvas failed every other boot: it waits for Select to light, and a stored Select
 * turned off at the click instead. This holds every key the renderer reads or writes to the prefix,
 * and boot.js to clearing it, so a new key cannot carry state between frames unnoticed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..');
const rendererRoot = path.join(repoRoot, 'src', 'renderer');
const KEY_PREFIX = 'kng-';

const STORAGE_CALL = /localStorage\.(?:getItem|setItem|removeItem)\(\s*([^,)]+?)\s*[,)]/g;
/**
 * A use of localStorage the call scan cannot follow: the object taken into a name, indexed, or
 * reached through another member (`.key`, `.clear`). Prose that mentions it matches none of these.
 */
const UNREAD_STORAGE_USE = /=\s*(?:window\.)?localStorage\b\s*[;,)\n]|localStorage\s*\[|localStorage\.(?!(?:getItem|setItem|removeItem)\()[A-Za-z_$]/g;

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** A `const NAME = '...'` in the same file, or null when the name holds no plain string. */
function constantValue(source: string, name: string): string | null {
  const match = new RegExp(`const\\s+${name}\\s*=\\s*(['"])([^'"]*)\\1`).exec(source);
  return match ? match[2] : null;
}

/**
 * The key, or its fixed start, each storage call names. A call whose key this cannot read is
 * returned as null, so a key built some new way fails rather than slipping past.
 */
function storageKeysOf(source: string): Array<string | null> {
  const keys: Array<string | null> = [];
  for (const match of source.matchAll(STORAGE_CALL)) {
    const argument = match[1];
    const literal = /^(['"])([^'"]*)\1$/.exec(argument);
    const template = /^`(?:\$\{([A-Za-z_$][\w$]*)\})?([^`$]*)/.exec(argument);
    if (literal) keys.push(literal[2]);
    else if (/^[A-Za-z_$][\w$]*$/.test(argument)) keys.push(constantValue(source, argument));
    else if (template?.[1]) keys.push(constantValue(source, template[1]));
    else if (template) keys.push(template[2] || null);
    else keys.push(null);
  }
  for (const _unread of source.matchAll(UNREAD_STORAGE_USE)) keys.push(null);
  return keys;
}

describe('the renderer\'s localStorage keys', () => {
  it('reads each way a key is written', () => {
    expect(storageKeysOf("localStorage.getItem('kng-a')")).toEqual(['kng-a']);
    expect(storageKeysOf("const KEY = 'kng-b'; window.localStorage.setItem(KEY, value)")).toEqual(['kng-b']);
    expect(storageKeysOf("const PREFIX = 'kng-c:'; localStorage.getItem(`${PREFIX}${id}`)")).toEqual(['kng-c:']);
    expect(storageKeysOf("localStorage.removeItem('theme')")).toEqual(['theme']);
    expect(storageKeysOf('localStorage.getItem(keyFor(id))')).toEqual([null]);
    // An alias or another member hides the key, so it is a key this test cannot read.
    expect(storageKeysOf("const storage = window.localStorage;\nstorage.setItem('theme', value)")).toEqual([null]);
    expect(storageKeysOf("localStorage['theme'] = value")).toEqual([null]);
    expect(storageKeysOf('localStorage.clear()')).toEqual([null]);
    expect(storageKeysOf('// keeps the corner in localStorage, per viewer')).toEqual([]);
  });

  it('starts every key with the prefix boot.js clears', () => {
    const found: string[] = [];
    for (const file of sourceFiles(rendererRoot)) {
      const source = fs.readFileSync(file, 'utf8');
      const relative = path.relative(repoRoot, file);
      for (const key of storageKeysOf(source)) {
        expect(key, `${relative} names a localStorage key this test cannot read; name it with a string constant`).not.toBeNull();
        expect(key?.startsWith(KEY_PREFIX), `${relative} stores "${key}", which demo/boot.js does not clear; start it with ${KEY_PREFIX}`).toBe(true);
        if (key) found.push(key);
      }
    }
    // Vacuity guard: the scan has to reach the key the bug was about.
    expect(found).toContain('kng-artifact-tool');
  });

  it('is cleared by demo/boot.js before the renderer runs', () => {
    const boot = fs.readFileSync(path.join(repoRoot, 'demo', 'boot.js'), 'utf8');
    const clear = boot.indexOf('function forgetAppStorage');
    expect(clear, 'demo/boot.js no longer clears the renderer\'s storage').toBeGreaterThan(-1);
    // The function's own body: from its name to the IIFE's close.
    const body = boot.slice(clear, boot.indexOf('})();', clear));
    expect(body).toContain(`'${KEY_PREFIX}'`);
    expect(body).toContain('removeItem');
  });
});
