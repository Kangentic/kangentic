/**
 * A path git prints inside double quotes (`core.quotePath`, on by default).
 * Any byte above 0x7f, and a quote, a backslash or a control character, is
 * written as `\nnn` or as `\n`, `\t` and the other single-letter escapes.
 * The Changes panel reads those lines as file paths. Left quoted, a Chinese
 * directory or file name shows as the octal digits, and the later read looks
 * for a file that is not there, so the diff comes back empty.
 *
 * `git -c core.quotepath=false` stops the octal form for non-ASCII bytes.
 * A quote, a backslash or a control character is still quoted, so a path that
 * arrives in quotes is decoded here before it is stored or opened.
 */

/** One C-quoted field: a quote, then escapes or any other character, then a quote. */
const QUOTED_FIELD = String.raw`"(?:[^"\\]|\\.)*"`;
/** One whole C-quoted path. */
const WHOLE_QUOTED_PATH = new RegExp(`^${QUOTED_FIELD}$`);
/**
 * A `--stat` rename whose names git quoted: `"old" => "new"`, or one side
 * quoted. Git drops the `{old => new}` form when either name needs quoting.
 */
const QUOTED_STAT_RENAME = new RegExp(`^(${QUOTED_FIELD}|.+?) => (${QUOTED_FIELD}|.+)$`);

const SIMPLE_ESCAPE_BYTES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '\\': 0x5c,
  '"': 0x22,
};

/**
 * The path git meant by one quoted path field, decoded as UTF-8. Text that does
 * not start and end with a quote comes back unchanged. Call it once per field:
 * a real name that itself starts and ends with a quote is what one pass
 * returns, and a second pass would strip those quotes.
 */
export function unquoteGitPath(quotedPath: string): string {
  if (quotedPath.length < 2 || !quotedPath.startsWith('"') || !quotedPath.endsWith('"')) {
    return quotedPath;
  }
  const body = quotedPath.slice(1, -1);
  const bytes: number[] = [];
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character !== '\\') {
      appendCharacter(bytes, character);
      continue;
    }
    const escaped = body[index + 1];
    if (escaped === undefined) {
      bytes.push(0x5c);
      break;
    }
    const simple = SIMPLE_ESCAPE_BYTES[escaped];
    if (simple !== undefined) {
      bytes.push(simple);
      index += 1;
      continue;
    }
    const octalDigits = body.slice(index + 1, index + 4);
    if (/^[0-7]{3}$/.test(octalDigits)) {
      bytes.push(Number.parseInt(octalDigits, 8));
      index += 3;
      continue;
    }
    appendCharacter(bytes, escaped);
    index += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * The name of one `git diff --stat` line, decoded. A rename whose names git
 * quoted reads `"docs/a\"b.txt" => "docs/c\td.txt"`, which starts and ends
 * with a quote but is two fields, so each side is decoded on its own and the
 * result keeps the `old => new` shape the rename lookup reads.
 */
export function unquoteGitStatPath(statPath: string): string {
  if (WHOLE_QUOTED_PATH.test(statPath)) return unquoteGitPath(statPath);
  const rename = QUOTED_STAT_RENAME.exec(statPath);
  if (rename && (rename[1].startsWith('"') || rename[2].startsWith('"'))) {
    return `${unquoteGitPath(rename[1])} => ${unquoteGitPath(rename[2])}`;
  }
  return statPath;
}

function appendCharacter(bytes: number[], character: string): void {
  const encoded = Buffer.from(character, 'utf8');
  for (let index = 0; index < encoded.length; index += 1) {
    bytes.push(encoded[index]);
  }
}
