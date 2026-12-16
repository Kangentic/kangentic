/**
 * A canvas as claude.ai's Design Artifact type draws one: `project/canvas.json` beside a
 * `.dc.html` file for each board. Written to the type's release of 2026-12, and each shape here was
 * published and looked at on claude.ai before it was used.
 *
 * A board there is not a page. Its markup sits inside the type's own document, so the board's
 * `<html>` and `<body>` become elements of their own and its sheet is rewritten to name those.
 */

import path from 'node:path';
import { escapeHtml } from '../../../shared/escape-html';
import type { FlatBoard, PublishFile } from '../../shared/artifact-publishing';
import { cssPieces, cssText, type CssPiece } from '../../shared/css-pieces';

/** The type a new canvas is created from. */
export const DESIGN_TYPE_URL = 'https://claude.ai/artifact/QKN21svewxgyPb6SYRqWnd';

/** The folder of the canvas's own files, the only one a publish may write. */
const PROJECT_FOLDER = 'project';
export const DESIGN_CANVAS_INDEX = `${PROJECT_FOLDER}/canvas.json`;

/** What the type takes: a board's sides in pixels, and the files of one canvas. */
const MIN_BOARD_SIDE = 40;
const MAX_BOARD_SIDE = 8000;
const MAX_CANVAS_FILES = 512;
/** One upload's limit, so also the most one file can hold. */
export const DESIGN_UPLOAD_BYTES = 16 * 1024 * 1024;

/** Room between two boards, where the type draws the lower one's title. */
const BOARD_GAP = 120;

const ROOT_ELEMENT = 'board-root';
const BODY_ELEMENT = 'board-body';
const ROOT_MARK = 'data-board-root';

/**
 * The type's page around a board, undone, then what a browser gives a page with no styles. The
 * second part is in a layer, and a sheet outside every layer outranks it, so a board's own rules
 * win as they do over a browser's. Elements of their own names, so a board's `div` rules miss them.
 */
const PAGE_STYLES = 'html,body,#dc-root,.sc-host{margin:0!important;padding:0!important;border:0!important;height:auto!important;background:none!important}'
  + `@layer kng-page{${ROOT_ELEMENT}{all:initial;display:flow-root}${BODY_ELEMENT}{display:block;margin:8px}}`;

/** The board's `<html>` and `<body>` in a selector, named as the elements that stand for them. */
function boardSelector(selector: string): string {
  return selector
    .replace(/:root(?![\w-])/gi, `[${ROOT_MARK}]`)
    .replace(/(?<![\w\-.#:[=\\|"'])(html|body)(?![\w\-\\(|])/gi, (element) => (element.toLowerCase() === 'html' ? ROOT_ELEMENT : BODY_ELEMENT));
}

/**
 * The sheet with its selectors naming the board's own root and body. Only what stands before a `{`
 * is a selector, and an at-rule's is not, so no value, name or string changes.
 */
export function boardSheet(css: string): string {
  const written: CssPiece[] = [];
  /** The text pieces since the last `{`, `}` or `;`: a selector, if a `{` comes next. */
  let ahead: number[] = [];
  const closeAhead = (opensBlock: boolean): void => {
    if (opensBlock) {
      const prelude = ahead.map((index) => cssText([written[index]])).join('').trimStart();
      if (!prelude.startsWith('@') || /^@scope\b/i.test(prelude)) {
        for (const index of ahead) {
          const piece = written[index];
          if (piece.kind === 'text') written[index] = { kind: 'text', text: boardSelector(piece.text) };
        }
      }
    }
    ahead = [];
  };
  for (const piece of cssPieces(css)) {
    if (piece.kind !== 'text') {
      written.push(piece);
      continue;
    }
    for (const part of piece.text.split(/([{};])/)) {
      if (part === '') continue;
      if (part === '{' || part === '}' || part === ';') {
        closeAhead(part === '{');
        written.push({ kind: 'text', text: part });
      } else {
        ahead.push(written.length);
        written.push({ kind: 'text', text: part });
      }
    }
  }
  return inStyleElement(cssText(written.map((piece): CssPiece => (piece.kind === 'string' ? { kind: 'string', text: piece.text.replaceAll('{{', '\\7b \\7b ') } : piece))));
}

/** CSS as a `<style>` of the type holds it: `{{ }}` is a hole the type fills in, and `</style` would end the sheet. */
function inStyleElement(css: string): string {
  return css.replaceAll('{{', '{ {').replaceAll('</', '<\\/');
}

const FONT_TYPES = new Map([['.woff2', 'font/woff2'], ['.woff', 'font/woff'], ['.ttf', 'font/ttf'], ['.otf', 'font/otf']]);

/** The board's font files, each by the address its sheet names. */
function boardFonts(board: FlatBoard): Map<string, string> {
  const fonts = new Map<string, string>();
  for (const file of board.files) {
    const type = FONT_TYPES.get(path.posix.extname(file.path));
    if (type) fonts.set(`./${file.path}`, `data:${type};base64,${file.bytes.toString('base64')}`);
  }
  return fonts;
}

/**
 * The sheet with each font written into it. The type shows a board in a frame with no origin of its
 * own, where a font beside the board is refused and a picture or a mask is not.
 */
function withFontsInside(css: string, fonts: ReadonlyMap<string, string>): string {
  if (fonts.size === 0) return css;
  return cssText(cssPieces(css).map((piece): CssPiece => (piece.kind === 'url' ? { kind: 'url', address: fonts.get(piece.address) ?? piece.address } : piece)));
}

/** Markup with no `{{`, which the type would fill in. The space between them takes no room. */
function withoutHoles(html: string): string {
  return html.replaceAll('{{', '{&#8203;{');
}

/** The element's attributes, `style` ending in `declarations` so they win over the board's own. */
function attributeList(pairs: FlatBoard['rootAttributes'], declarations: string): string {
  const own = pairs.filter(([name]) => /^[a-z_][\w:.-]*$/i.test(name) && name.toLowerCase() !== 'style');
  const style = pairs.find(([name]) => name.toLowerCase() === 'style')?.[1].trim().replace(/;?$/, ';') ?? '';
  return withoutHoles([...own, ['style', `${style}${declarations}`] as const].map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join(''));
}

function boardFile(board: FlatBoard, fonts: ReadonlyMap<string, string>, width: number, height: number): string {
  const rules = [
    PAGE_STYLES,
    // `rem` counts in the document's own font size, which is the type's page here.
    inStyleElement(`html{font-size:${board.rootFontSize}!important}`),
    boardSheet(withFontsInside(board.css, fonts)),
  ];
  // A browser spreads a body's background over the whole page. Here the root is the whole page.
  const background = board.bodyBackground ?? (board.plainWhite ? '#ffffff' : null);
  if (background !== null) rules.push(inStyleElement(`${ROOT_ELEMENT}{background:${background}!important}${BODY_ELEMENT}{background:none!important}`));
  const preview = JSON.stringify({ $preview: { width, height } });
  return [
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${withoutHoles(escapeHtml(board.title))}</title>`,
    `<script src="./support.js"></script></head><body><x-dc><helmet><style>${rules.join('\n')}</style></helmet>`,
    `<${ROOT_ELEMENT} ${ROOT_MARK}=""${attributeList(board.rootAttributes, `width:${width}px;height:${height}px`)}>`
      + `<${BODY_ELEMENT}${attributeList(board.bodyAttributes, '')}>${withoutHoles(board.html)}</${BODY_ELEMENT}></${ROOT_ELEMENT}>`,
    `</x-dc><script type="text/x-dc" data-dc-script data-props='${preview}'>`,
    'class Component extends DCLogic { renderVals() { return {}; } }',
    '</script></body></html>',
    '',
  ].join('\n');
}

/** The canvas's files, or null when the type cannot hold one of its boards. */
export function designCanvasFiles(title: string, boards: readonly FlatBoard[]): PublishFile[] | null {
  const placed: Record<string, { x: number; y: number; w: number; h: number; title: string }> = {};
  const files = new Map<string, Buffer>();
  let top = 0;
  for (const [index, board] of boards.entries()) {
    const width = Math.round(board.width);
    const height = Math.ceil(board.height);
    if ([width, height].some((side) => side < MIN_BOARD_SIDE || side > MAX_BOARD_SIDE)) return null;
    // The type opens on the board named Main.
    const name = index === 0 ? 'Main.dc.html' : `Board-${index + 1}.dc.html`;
    placed[name] = { x: 0, y: top, w: width, h: height, title: board.title };
    top += height + BOARD_GAP;
    const fonts = boardFonts(board);
    files.set(`${PROJECT_FOLDER}/${name}`, Buffer.from(boardFile(board, fonts, width, height), 'utf8'));
    for (const file of board.files) {
      if (!fonts.has(`./${file.path}`)) files.set(`${PROJECT_FOLDER}/${file.path}`, file.bytes);
    }
  }
  const index = {
    v: 3,
    createdOnFiles: { v: 1, at: new Date().toISOString() },
    title,
    launch: { view: 'canvas' },
    pages: [],
    boards: placed,
    order: Object.keys(placed),
    notes: {},
    designSystems: [],
  };
  const written = [
    { path: DESIGN_CANVAS_INDEX, bytes: Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8') },
    ...[...files].map(([filePath, bytes]) => ({ path: filePath, bytes })),
  ];
  const indexBytes = written[0].bytes.length;
  const fits = written.length <= MAX_CANVAS_FILES && written.slice(1).every((file) => file.bytes.length + indexBytes <= DESIGN_UPLOAD_BYTES);
  return fits ? written : null;
}
