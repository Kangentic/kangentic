/**
 * CSS text cut into comments, strings, `url()`s and the rest, so a change to one never reaches
 * into another: a selector named in a comment, a brace in a `content` string, a picture of several
 * megabytes inside a `url()`. A scanner, not a regular expression, because that picture is one token.
 */

export type CssPiece =
  | { kind: 'text' | 'string'; text: string }
  | { kind: 'comment' }
  /** A `url()`, its address without quotes or escapes. */
  | { kind: 'url'; address: string };

/** Where the string that opens at `start` ends, past its closing quote. An unclosed one runs to the end. */
function stringEnd(css: string, start: number): number {
  const quote = css[start];
  let index = start + 1;
  while (index < css.length) {
    if (css[index] === '\\') index += 2;
    else if (css[index] === quote) return index + 1;
    else index += 1;
  }
  return css.length;
}

/** A CSS string's or an unquoted address's text, its escapes read. */
function unescapeCss(text: string): string {
  if (!text.includes('\\')) return text;
  return text.replace(/\\(?:([0-9a-f]{1,6})\s?|(\r\n|[\s\S]))/gi, (_escape, code: string | undefined, character: string | undefined) => {
    if (code !== undefined) {
      const point = parseInt(code, 16);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '�';
    }
    return character === undefined || /^[\r\n]/.test(character) ? '' : character;
  });
}

const OPENS_URL = /url\(/iy;

export function cssPieces(css: string): CssPiece[] {
  const pieces: CssPiece[] = [];
  let textStart = 0;
  let index = 0;
  const closeText = (end: number): void => {
    if (end > textStart) pieces.push({ kind: 'text', text: css.slice(textStart, end) });
  };
  while (index < css.length) {
    const character = css[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '/' && css[index + 1] === '*') {
      closeText(index);
      const end = css.indexOf('*/', index + 2);
      index = end === -1 ? css.length : end + 2;
      pieces.push({ kind: 'comment' });
      textStart = index;
      continue;
    }
    if (character === '"' || character === '\'') {
      closeText(index);
      const end = stringEnd(css, index);
      pieces.push({ kind: 'string', text: css.slice(index, end) });
      index = end;
      textStart = index;
      continue;
    }
    OPENS_URL.lastIndex = index;
    // Not the tail of another name, as in `-my-url(`.
    if ((character === 'u' || character === 'U') && OPENS_URL.test(css) && !/[\w-]/.test(css[index - 1] ?? '')) {
      let start = index + 4;
      while (/\s/.test(css[start] ?? '')) start += 1;
      const quoted = css[start] === '"' || css[start] === '\'';
      let addressEnd: number;
      let close: number;
      if (quoted) {
        addressEnd = stringEnd(css, start) - 1;
        close = css.indexOf(')', addressEnd + 1);
      } else {
        close = start;
        while (close < css.length && css[close] !== ')') close += css[close] === '\\' ? 2 : 1;
        addressEnd = close;
      }
      if (close === -1 || close >= css.length) break;
      closeText(index);
      pieces.push({ kind: 'url', address: unescapeCss(css.slice(quoted ? start + 1 : start, addressEnd).trim()) });
      index = close + 1;
      textStart = index;
      continue;
    }
    index += 1;
  }
  closeText(css.length);
  return pieces;
}

/** An address as a quoted `url()`. */
export function cssUrl(address: string): string {
  return `url("${address.replace(/["\\\n\r]/g, (character) => `\\${character.charCodeAt(0).toString(16)} `)}")`;
}

export function cssText(pieces: readonly CssPiece[]): string {
  return pieces.map((piece) => {
    // Kept as an empty comment: it can be all that keeps two names apart.
    if (piece.kind === 'comment') return '/**/';
    return piece.kind === 'url' ? cssUrl(piece.address) : piece.text;
  }).join('');
}
