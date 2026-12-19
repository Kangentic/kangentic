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
 * arrives in quotes is decoded here before it is stored or opened. Call this
 * once: a real name that itself starts and ends with a quote is what one pass
 * returns, and a second pass would strip those quotes.
 */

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

function appendCharacter(bytes: number[], character: string): void {
  const encoded = Buffer.from(character, 'utf8');
  for (let index = 0; index < encoded.length; index += 1) {
    bytes.push(encoded[index]);
  }
}
