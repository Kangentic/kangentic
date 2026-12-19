/**
 * The decoders for the C-quoted paths git prints (src/main/git/git-quoted-path.ts).
 * A path the Changes panel reads that stayed quoted is a file it cannot open.
 *
 * Tier: Unit. Pure functions, no git needed.
 */
import { describe, it, expect } from 'vitest';
import { unquoteGitPath, unquoteGitStatPath } from '../../src/main/git/git-quoted-path';
import { gitQuotedPath } from './helpers/git-quoted-path';

describe('unquoteGitPath', () => {
  it.each([
    ['text with no quotes is returned unchanged', 'docs/readme.md', 'docs/readme.md'],
    ['a lone quote is returned unchanged', '"', '"'],
    ['text that only starts with a quote is unchanged', '"docs/readme.md', '"docs/readme.md'],
    ['an empty quoted field decodes to an empty path', '""', ''],
    ['an alert escape', '"a\\ab"', 'a\x07b'],
    ['a backspace escape', '"a\\bb"', 'a\x08b'],
    ['a tab escape', '"a\\tb"', 'a\tb'],
    ['a newline escape', '"a\\nb"', 'a\nb'],
    ['a vertical tab escape', '"a\\vb"', 'a\x0bb'],
    ['a form feed escape', '"a\\fb"', 'a\x0cb'],
    ['a carriage return escape', '"a\\rb"', 'a\rb'],
    ['an escaped backslash', '"a\\\\b"', 'a\\b'],
    ['an escaped quote', '"a\\"b"', 'a"b'],
    ['octal bytes reassembled into a UTF-8 name', '"\\344\\270\\255\\346\\226\\207.txt"', '中文.txt'],
    ['an unknown escape keeps its character', '"a\\qb"', 'aqb'],
    ['fewer than three octal digits keep the digit as a character', '"a\\12b"', 'a12b'],
    ['a trailing lone backslash yields a backslash', '"ab\\"', 'ab\\'],
  ])('%s', (_name, quoted, expected) => {
    expect(unquoteGitPath(quoted)).toBe(expected);
  });

  it('round trips what the test encoder writes for non-ASCII, quote and backslash names', () => {
    for (const original of ['docs/中文目录/readme.md', 'caf\u00e9/a"b.txt', 'dir\\file.txt', '\u{1F600}.md']) {
      expect(unquoteGitPath(gitQuotedPath(original))).toBe(original);
    }
  });
});

describe('unquoteGitStatPath', () => {
  it.each([
    ['a whole quoted path', '"docs/\\344\\270\\255.md"', 'docs/中.md'],
    ['a rename with both sides quoted', '"docs/a\\"b.txt" => "docs/c\\td.txt"', 'docs/a"b.txt => docs/c\td.txt'],
    ['a rename with only the new side quoted', 'docs/plain.txt => "docs/c\\td.txt"', 'docs/plain.txt => docs/c\td.txt'],
    ['a rename with only the old side quoted', '"docs/a\\"b.txt" => docs/plain.txt', 'docs/a"b.txt => docs/plain.txt'],
    ['a plain braced rename is left unchanged', 'docs/{old => new}.md', 'docs/{old => new}.md'],
    ['a plain unquoted rename is left unchanged', 'docs/old.md => docs/new.md', 'docs/old.md => docs/new.md'],
    ['a plain path is left unchanged', 'src/index.ts', 'src/index.ts'],
  ])('%s', (_name, statPath, expected) => {
    expect(unquoteGitStatPath(statPath)).toBe(expected);
  });
});
