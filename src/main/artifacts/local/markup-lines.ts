/**
 * Captured markup an agent can search a line at a time (#1488). A serialized page is one line, so a
 * search for one class returned the whole page, and an agent that read it read all of it.
 *
 * The breaks go inside each tag, before its `>`, where HTML reads whitespace as nothing. A break
 * between two tags would be a text node, and between two inline elements it draws a space, so the
 * copy would no longer look like the app. A self-closing tag breaks before its `/`, since `/` must
 * sit right against `>` for a foreign element (an SVG path) to close itself. The text of an element
 * whose content is raw (a style, a script, a textarea) is copied as it is.
 *
 * It reads markup a browser serialized, where every attribute value is in double quotes.
 */

/** Elements whose content the parser reads as text up to their end tag, so a `>` in it is no tag's end. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

const TAG_NAME = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/;

export function markupLines(html: string): string {
  const parts: string[] = [];
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open === -1) {
      parts.push(html.slice(index));
      break;
    }
    parts.push(html.slice(index, open));
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      const stop = end === -1 ? html.length : end + 3;
      parts.push(html.slice(open, stop));
      index = stop;
      continue;
    }
    const next = html[open + 1] ?? '';
    if (!/[a-zA-Z/!?]/.test(next)) {
      parts.push('<');
      index = open + 1;
      continue;
    }
    let cursor = open + 1;
    let quoted = false;
    for (; cursor < html.length; cursor += 1) {
      const character = html[cursor];
      if (character === '"') quoted = !quoted;
      else if (character === '>' && !quoted) break;
    }
    if (cursor >= html.length) {
      parts.push(html.slice(open));
      break;
    }
    const tag = html.slice(open, cursor);
    index = cursor + 1;
    if (next === '!' || next === '?') {
      parts.push(`${tag}>`);
      continue;
    }
    parts.push(tag.endsWith('/') ? `${tag.slice(0, -1)}\n/>` : `${tag}\n>`);
    const name = TAG_NAME.exec(tag)?.[1]?.toLowerCase();
    if (next === '/' || name === undefined || !RAW_TEXT_ELEMENTS.has(name) || tag.endsWith('/')) continue;
    const closing = new RegExp(`</${name}[\\s/>]`, 'ig');
    closing.lastIndex = index;
    const found = closing.exec(html);
    const stop = found ? found.index : html.length;
    parts.push(html.slice(index, stop));
    index = stop;
  }
  return parts.join('');
}
