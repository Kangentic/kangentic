/**
 * Any file as an artifact's Original, or as a version an agent saves (#1370
 * [42]). No file is refused: each comes back as the file itself, kept as it was
 * given, plus an `index.html` the viewer opens. A picture, a PDF, a video or a
 * sound plays in that page; Markdown is drawn, text and code are shown as text,
 * CSV and TSV as a table; anything else is a card with its kind and size.
 *
 * Pure: no Electron, no network. The file drop and `kangentic_artifact_save`
 * both come through `convertFile`, so the two never treat a type differently.
 */

import path from 'node:path';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { CANVAS_MANIFEST_FILE, PAGE_ENTRY_FILE, isSafeRelativeFile } from '../../../shared/artifacts/canvas-manifest';
import { isViewerPdfFile } from '../../../shared/artifacts/artifact-viewer-protocol';
import type { LocalArtifactOriginalKind } from '../../../shared/types';
import { MAX_ARTIFACT_FILE_BYTES } from '../../../shared/artifacts/local-artifacts';
import type { ArtifactCopySource, ArtifactFileInput } from './local-artifact-store';
import { escapeHtml } from '../../shared/escape-html';
import { MAX_TABLE_ROWS } from './file-originals-shared';
import { OFFICE_EXTENSIONS, OfficeFileError, officeBlocks, officeHtml, officeMarkdown, type OfficeFormat } from './office-originals';
import { MAX_PICTURE_FILE_BYTES, PictureFileError, isHeic, type PictureDecoder } from './picture/picture-formats';

export { MAX_TABLE_ROWS };

/** The agent-readable copy kept beside a file an agent cannot read (an Office file). */
export const READABLE_COPY_FILE = 'readable.md';

export interface ConvertedFile {
  kind: LocalArtifactOriginalKind;
  /**
   * The file as given first, then a readable copy when there is one, then the
   * page the viewer opens. One entry when the file is the page.
   */
  files: ArtifactFileInput[];
  /** The copy an agent reads in place of a file it cannot read, by its name in the folder. */
  readable?: string;
  /**
   * A reader that failed on its own bug, not on the file: the file still shows
   * as its card, and the caller reports this. Kept off this module so it stays pure.
   */
  defect?: { format: OfficeFormat | 'heic'; error: unknown };
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.bmp', '.ico', '.jxl']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd']);

const MAX_TABLE_COLUMNS = 200;
/** Characters of text drawn on the page. The file itself keeps all of it. */
export const MAX_TEXT_CHARACTERS = 2_000_000;
/** Bytes looked at for a NUL, the mark of a binary file. */
const BINARY_SNIFF_BYTES = 8_000;

/** A plain file name for a version or `original/`: no folders, no characters a path would trip on. */
export function safeFileName(fileName: string, fallback: string): string {
  const base = path.basename(fileName.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '').trim();
  if (base.length === 0) return fallback;
  // A name the store would refuse (`nul.txt`, which Windows reads as a device) keeps its text behind a mark.
  const name = isSafeRelativeFile(base) ? base : `_${base}`;
  return name.length <= 120 && isSafeRelativeFile(name) ? name : fallback;
}

// The space around a card, a player or a table is padding on what holds it, never its own margin:
// a board's height counts the body's padding and no child's margin (`board-height-reporter.ts`).
const PAGE_STYLE = [
  'html,body{margin:0;background:#fff;color:#1f2328}',
  'body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}',
  '.center{display:flex;justify-content:center}',
  'img,video{max-width:100%;height:auto;display:block}',
  'embed{width:100%;height:100vh;border:0}',
  // A video fits the frame whole, letterboxed, so its controls never sit below the fold.
  '.media{height:100vh;display:flex;align-items:center;justify-content:center;background:#000}',
  '.media video{max-width:100%;max-height:100vh;width:auto;height:auto}',
  '.media .card{background:#fff}',
  'body:has(>audio){padding:48px 0}',
  'audio{width:min(560px,100%);margin:0 auto;display:block}',
  '.link{padding:48px;color:#333}',
  '.text{margin:0;padding:24px;font:13px/1.5 ui-monospace,"Cascadia Code",Consolas,monospace;white-space:pre-wrap;word-break:break-word;tab-size:4}',
  '.doc{max-width:860px;margin:0 auto;padding:32px 40px}',
  '.doc pre{background:#f6f8fa;padding:12px;border-radius:6px;overflow:auto}',
  '.doc code{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:90%}',
  '.doc table,.grid{border-collapse:collapse}',
  '.doc th,.doc td,.grid th,.grid td{border:1px solid #d0d7de;padding:4px 10px;text-align:left;vertical-align:top}',
  '.doc img{max-width:100%}',
  'body:has(>.grid){padding-bottom:16px}',
  '.grid{margin:16px 16px 0;font-size:13px}',
  '.grid th{background:#f6f8fa;font-weight:600}',
  '.more{padding:16px 16px 0;color:#656d76;font-size:12px}',
  '.nb .cell{margin:0 0 16px}',
  '.nb .code{display:flex;gap:8px}',
  '.nb .prompt{flex:none;width:48px;text-align:right;color:#656d76;font:12px/1.5 ui-monospace,Consolas,monospace;padding-top:12px}',
  '.nb .body{flex:1;min-width:0}',
  '.nb .src{margin:0}',
  '.nb .out{margin:8px 0 0;padding:4px 12px;background:none;white-space:pre-wrap}',
  '.nb .err{background:#fff0f0;color:#82071e}',
  '.nb .out-img{display:block;margin-top:8px;max-width:100%}',
  '.nb .out-html{margin-top:8px;overflow:auto}',
  '.office .sheet-wrap{overflow:auto;margin:0 0 16px}',
  '.office.xlsx{max-width:none}',
  '.office .notes{margin:12px 0;padding:8px 12px;background:#f6f8fa;border-radius:6px;color:#57606a;font-size:13px}',
  '.office hr{border:0;border-top:1px solid #d0d7de;margin:32px 0}',
  '.office img{max-width:100%}',
  'body:has(>.card:not([hidden])),.center:has(>.card:not([hidden])){padding:64px 0}',
  '.card{margin:0 auto;width:min(360px,calc(100% - 32px));display:flex;gap:16px;align-items:center;padding:20px;border:1px solid #d0d7de;border-radius:10px}',
  '.sheet{flex:none;width:48px;height:60px;border:2px solid #8c959f;border-radius:4px;display:flex;align-items:flex-end;justify-content:center;padding-bottom:6px;box-sizing:border-box;font:600 10px/1 system-ui,sans-serif;color:#57606a;text-transform:uppercase}',
  '.facts{min-width:0}',
  '.name{font-weight:600;overflow-wrap:anywhere}',
  '.size{color:#656d76;font-size:12px}',
  '[hidden]{display:none!important}',
].join('');

/** The page the viewer opens for a file: one document, styled here, with no request off the artifact's own folder. */
export function wrapperPage(title: string, body: string): Buffer {
  return Buffer.from([
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    '</head><body>',
    body,
    '</body></html>',
    '',
  ].join('\n'), 'utf8');
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  // On the rounded value, so 1,048,500 bytes reads "1.0 MB" and never "1024 KB".
  while (Math.round(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The card for a file nothing here can draw: its type, name and size. No words, so it reads the same in every language. */
function fileCard(fileName: string, bytes: number, hidden = false): string {
  const extension = path.extname(fileName).slice(1, 6) || 'file';
  return [
    `<div class="card" id="file-card"${hidden ? ' hidden' : ''}>`,
    `<div class="sheet">${escapeHtml(extension)}</div>`,
    '<div class="facts">',
    `<div class="name">${escapeHtml(fileName)}</div>`,
    `<div class="size">${formatFileSize(bytes)}</div>`,
    '</div></div>',
  ].join('');
}

/** An element the browser may not be able to play (a JPEG XL, an HEVC video): on error the card shows in its place. */
function playable(element: string, fileName: string, bytes: number): string {
  return `${element}${fileCard(fileName, bytes, true)}`;
}

const SHOW_CARD = 'this.remove();document.getElementById(\'file-card\').hidden=false';

/** Text when the bytes are UTF-8 with no NUL near the start, else null. */
export function decodeText(bytes: Buffer): string | null {
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    // report-ok: bytes that are not UTF-8 are a binary file, which gets the card
    return null;
  }
}

/** RFC 4180 rows: quoted fields may hold the separator, quotes doubled, and line breaks. */
export function parseDelimited(text: string, separator: string, maxRows: number): { rows: string[][]; complete: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  // A quoted field was opened in this record: `""` is a field, though it adds no character.
  let openedQuote = false;
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 2;
        continue;
      }
      if (character === '"') quoted = false;
      else field += character;
      index += 1;
      continue;
    }
    if (character === '"' && field === '') {
      quoted = true;
      openedQuote = true;
    } else if (character === separator) {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      openedQuote = false;
      if (rows.length >= maxRows) return { rows, complete: index + 1 >= text.length };
    } else {
      field += character;
    }
    index += 1;
  }
  if (field !== '' || row.length > 0 || openedQuote) {
    row.push(field);
    rows.push(row);
  }
  return { rows, complete: true };
}

function tableBody(text: string, separator: string): string {
  const { rows, complete } = parseDelimited(text, separator, MAX_TABLE_ROWS);
  if (rows.length === 0) return '<pre class="text"></pre>';
  const cells = (row: string[], tag: 'th' | 'td') => row.slice(0, MAX_TABLE_COLUMNS).map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join('');
  const [header, ...body] = rows;
  const html = [
    '<table class="grid">',
    `<thead><tr>${cells(header, 'th')}</tr></thead>`,
    '<tbody>',
    ...body.map((row) => `<tr>${cells(row, 'td')}</tr>`),
    '</tbody></table>',
  ];
  // A cut table says where it stopped, in numbers only.
  if (!complete) html.push(`<div class="more">1 - ${MAX_TABLE_ROWS.toLocaleString('en-US')} …</div>`);
  return html.join('\n');
}

function textBody(text: string, extension: string): string {
  let shown = text;
  // Text past what the page draws is cut anyway, so it is not parsed and written out again first.
  if (extension === '.json' && text.length <= MAX_TEXT_CHARACTERS) {
    try {
      shown = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // report-ok: JSON that does not parse is shown as it was written
    }
  }
  const cut = shown.length > MAX_TEXT_CHARACTERS;
  return `<pre class="text">${escapeHtml(cut ? shown.slice(0, MAX_TEXT_CHARACTERS) : shown)}</pre>${cut ? '<div class="more">…</div>' : ''}`;
}

function markdownBody(text: string): string {
  // Raw HTML in the file is shown as text, and links with a script protocol are dropped (micromark's defaults).
  return `<article class="doc">${micromark(text, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })}</article>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A notebook's multiline field: a string, or the list of lines nbformat writes. */
function joinedSource(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string').join('') : '';
}

/** Terminal colour codes a traceback carries. */
const ANSI_SEQUENCE = /\x1b\[[0-9;]*[A-Za-z]/g;

const NOTEBOOK_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif'] as const;

/** One output of a code cell, as the notebook's own front end would choose to show it. */
function notebookOutput(output: Record<string, unknown>): string {
  const type = output.output_type;
  if (type === 'stream') return `<pre class="out">${escapeHtml(joinedSource(output.text))}</pre>`;
  if (type === 'error') {
    const traceback = Array.isArray(output.traceback) ? output.traceback.filter((line): line is string => typeof line === 'string').join('\n') : '';
    const shown = traceback || `${String(output.ename ?? '')}: ${String(output.evalue ?? '')}`;
    return `<pre class="out err">${escapeHtml(shown.replace(ANSI_SEQUENCE, ''))}</pre>`;
  }
  if ((type === 'execute_result' || type === 'display_data') && isRecord(output.data)) {
    const data = output.data;
    for (const mime of NOTEBOOK_IMAGE_TYPES) {
      const encoded = joinedSource(data[mime]).replace(/\s/g, '');
      if (/^[A-Za-z0-9+/=]+$/.test(encoded)) return `<img class="out-img" src="data:${mime};base64,${encoded}" alt="">`;
    }
    const svg = joinedSource(data['image/svg+xml']);
    if (svg) return `<img class="out-img" src="data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}" alt="">`;
    // HTML output is drawn as the notebook drew it. The page is sandboxed and reaches no network, as any page here.
    const html = joinedSource(data['text/html']);
    if (html) return `<div class="out-html">${html}</div>`;
    const markdown = joinedSource(data['text/markdown']);
    if (markdown) return `<div class="out-html">${micromark(markdown, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })}</div>`;
    const plain = joinedSource(data['text/plain']);
    if (plain) return `<pre class="out">${escapeHtml(plain)}</pre>`;
  }
  return '';
}

/**
 * A Jupyter notebook drawn the way Jupyter shows it: Markdown cells as prose,
 * code cells with their outputs. Null when the file is not a notebook, so it
 * is shown as its JSON text instead.
 */
export function notebookBody(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // report-ok: a .ipynb that is not JSON is shown as text
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.cells)) return null;
  const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
  const languageInfo = isRecord(metadata.language_info) ? metadata.language_info : {};
  const language = typeof languageInfo.name === 'string' ? languageInfo.name : '';
  const cells = parsed.cells.filter(isRecord).map((cell) => {
    const source = joinedSource(cell.source);
    if (cell.cell_type === 'markdown') {
      return `<section class="cell md">${micromark(source, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })}</section>`;
    }
    if (cell.cell_type === 'code') {
      const count = typeof cell.execution_count === 'number' ? String(cell.execution_count) : ' ';
      const outputs = Array.isArray(cell.outputs) ? cell.outputs.filter(isRecord).map(notebookOutput).join('') : '';
      return [
        '<section class="cell code">',
        `<div class="prompt">[${escapeHtml(count)}]</div>`,
        '<div class="body">',
        `<pre class="src"${language ? ` data-language="${escapeHtml(language)}"` : ''}>${escapeHtml(source)}</pre>`,
        outputs,
        '</div></section>',
      ].join('');
    }
    return `<section class="cell raw"><pre class="src">${escapeHtml(source)}</pre></section>`;
  });
  return `<article class="doc nb">${cells.join('\n')}</article>`;
}

/** The name the file keeps beside the page: never the page's own name or a canvas manifest's. */
function keptName(fileName: string, extension: string): string {
  const name = safeFileName(fileName, `original${extension || '.bin'}`);
  return name === PAGE_ENTRY_FILE || name === CANVAS_MANIFEST_FILE ? `original-${name}` : name;
}

/**
 * The page for a file the browser draws from its address, which needs only the
 * file's name and size, never its bytes: a PDF, a picture, a video or a sound.
 * The server answers a range of such a file, so a video starts and seeks without
 * the whole file being read. Null for every other type.
 */
function browserDrawnPage(extension: string, kept: string, title: string, size: number): { kind: LocalArtifactOriginalKind; body: string } | null {
  const source = encodeURI(kept);
  if (extension === '.pdf') return { kind: 'pdf', body: `<embed src="${source}" type="application/pdf">` };
  if (IMAGE_EXTENSIONS.has(extension)) {
    return { kind: 'image', body: `<div class="center">${playable(`<img src="${source}" alt="" decoding="async" onerror="${SHOW_CARD}">`, title, size)}</div>` };
  }
  if (VIDEO_EXTENSIONS.has(extension)) {
    return { kind: 'video', body: `<div class="media">${playable(`<video src="${source}" controls preload="metadata" onerror="${SHOW_CARD}"></video>`, title, size)}</div>` };
  }
  if (AUDIO_EXTENSIONS.has(extension)) {
    return { kind: 'audio', body: playable(`<audio src="${source}" controls preload="metadata" onerror="${SHOW_CARD}"></audio>`, title, size) };
  }
  return null;
}

/**
 * The PDF a saved version is, when its files are the two `browserDrawnPage` makes of one: the PDF
 * and the page that embeds it. Null for a page an agent wrote, whatever files it keeps beside it.
 */
export function savedPdf(files: readonly ArtifactFileInput[]): string | null {
  const pdf = files.find((file) => isViewerPdfFile(file.path));
  const page = files.find((file) => file.path === PAGE_ENTRY_FILE);
  if (files.length !== 2 || !pdf || !page || !('bytes' in page)) return null;
  const embed = browserDrawnPage('.pdf', pdf.path, '', 0)?.body;
  return embed !== undefined && page.bytes.includes(embed) ? pdf.path : null;
}

/**
 * The most of a file read to draw it as a document, text, a table or a notebook.
 * A larger one is never refused: it is kept as it is beside a card, since drawing
 * it would hold all of it in memory.
 */
export const MAX_DRAWN_FILE_BYTES = MAX_ARTIFACT_FILE_BYTES;

/** A file named by where it is, read only when drawing it needs its bytes, and at most `maxBytes` of it. */
export interface FileAtPath {
  fileName: string;
  copyFrom: ArtifactCopySource;
  readBytes: (maxBytes: number) => Promise<Buffer>;
}

/** The PNG kept beside an HEIC: the file's own name with `.png`, which never matches the file or the page. */
function pictureCopyName(kept: string): string {
  const base = path.basename(kept, path.extname(kept));
  return base.length > 0 ? `${base}.png` : 'picture.png';
}

/**
 * An HEIC shown through a PNG made from it (#1370 [43]). The file is kept as
 * given, the PNG beside it is what the page shows and what an agent reads.
 * A file the decoder cannot read is its card; a decoder that failed on its own
 * bug is the card too, with the error handed back as `defect`.
 */
async function pictureFile(fileName: string, kept: ArtifactFileInput, size: number, bytes: Buffer, decodePicture: PictureDecoder): Promise<ConvertedFile> {
  const title = path.basename(fileName);
  try {
    const picture = await decodePicture(bytes);
    const copy = pictureCopyName(kept.path);
    return {
      kind: 'image',
      files: [
        kept,
        { path: copy, bytes: picture.png },
        { path: PAGE_ENTRY_FILE, bytes: wrapperPage(title, `<div class="center"><img src="${encodeURI(copy)}" alt="" decoding="async"></div>`) },
      ],
      readable: copy,
    };
  } catch (error) {
    // report-ok: a picture the decoder cannot read is an expected outcome and shows as its card. Any other error is
    // the decoder's bug, handed back as `defect`, which convertFileReporting reports.
    const card: ConvertedFile = { kind: 'image', files: [kept, { path: PAGE_ENTRY_FILE, bytes: wrapperPage(title, fileCard(title, size)) }] };
    return error instanceof PictureFileError ? card : { ...card, defect: { format: 'heic', error } };
  }
}

/**
 * Any file at a path as what the viewer opens, at any size. A file the browser
 * draws, and HTML, are copied as they are and never read here. An HEIC is
 * read and turned into a PNG when `decodePicture` is given. Another type is read
 * and drawn as `convertFile` draws it when it is small enough, and kept beside
 * its card when it is not.
 */
export async function convertFileAt(file: FileAtPath, decodePicture?: PictureDecoder): Promise<ConvertedFile> {
  const extension = path.extname(file.fileName).toLowerCase();
  const title = path.basename(file.fileName);
  if (extension === '.html' || extension === '.htm') {
    return { kind: 'web', files: [{ path: PAGE_ENTRY_FILE, copyFrom: file.copyFrom }] };
  }
  const kept = keptName(file.fileName, extension);
  const drawn = browserDrawnPage(extension, kept, title, file.copyFrom.size);
  const pageWith = (kind: LocalArtifactOriginalKind, body: string): ConvertedFile => ({
    kind,
    files: [{ path: kept, copyFrom: file.copyFrom }, { path: PAGE_ENTRY_FILE, bytes: wrapperPage(title, body) }],
  });
  if (drawn) return pageWith(drawn.kind, drawn.body);
  if (isHeic(extension)) {
    if (!decodePicture || file.copyFrom.size > MAX_PICTURE_FILE_BYTES) return pageWith('image', fileCard(title, file.copyFrom.size));
    const bytes = await file.readBytes(MAX_PICTURE_FILE_BYTES);
    return pictureFile(file.fileName, { path: kept, copyFrom: file.copyFrom }, file.copyFrom.size, bytes, decodePicture);
  }
  if (file.copyFrom.size <= MAX_DRAWN_FILE_BYTES) {
    const converted = convertFile(file.fileName, await file.readBytes(MAX_DRAWN_FILE_BYTES));
    // The file itself is still copied from where it is, not written from the bytes read to draw it.
    return { ...converted, files: converted.files.map((entry) => (entry.path === kept ? { path: kept, copyFrom: file.copyFrom } : entry)) };
  }
  return pageWith(OFFICE_EXTENSIONS[extension] ? 'document' : 'file', fileCard(title, file.copyFrom.size));
}

/**
 * `convertFile`, with an HEIC turned into a PNG by `decodePicture`, as
 * `convertFileAt` does for a file at a path.
 */
export async function convertFileWithPictures(fileName: string, bytes: Buffer, decodePicture: PictureDecoder): Promise<ConvertedFile> {
  const extension = path.extname(fileName).toLowerCase();
  if (!isHeic(extension)) return convertFile(fileName, bytes);
  return pictureFile(fileName, { path: keptName(fileName, extension), bytes }, bytes.length, bytes, decodePicture);
}

/**
 * Any file as what the viewer opens. HTML is the page itself; every other file
 * is kept as given, with a page that shows it. An HEIC is shown as its
 * card here; `convertFileWithPictures` draws it.
 */
export function convertFile(fileName: string, bytes: Buffer): ConvertedFile {
  const extension = path.extname(fileName).toLowerCase();
  const title = path.basename(fileName);
  if (extension === '.html' || extension === '.htm') {
    return { kind: 'web', files: [{ path: PAGE_ENTRY_FILE, bytes }] };
  }
  const kept = keptName(fileName, extension);
  const page = (kind: LocalArtifactOriginalKind, body: string): ConvertedFile => ({
    kind,
    files: [{ path: kept, bytes }, { path: PAGE_ENTRY_FILE, bytes: wrapperPage(title, body) }],
  });

  const drawn = browserDrawnPage(extension, kept, title, bytes.length);
  if (drawn) return page(drawn.kind, drawn.body);
  if (isHeic(extension)) return page('image', fileCard(title, bytes.length));

  const officeFormat = OFFICE_EXTENSIONS[extension];
  if (officeFormat) {
    try {
      const { blocks, pictures } = officeBlocks(officeFormat, bytes);
      return {
        kind: 'document',
        files: [
          { path: kept, bytes },
          { path: READABLE_COPY_FILE, bytes: Buffer.from(officeMarkdown(blocks, title), 'utf8') },
          { path: PAGE_ENTRY_FILE, bytes: wrapperPage(title, officeHtml(blocks, officeFormat)) },
          ...pictures.map((picture) => ({ path: picture.path, bytes: Buffer.from(picture.bytes) })),
        ],
        readable: READABLE_COPY_FILE,
      };
    } catch (error) {
      // report-ok: a file that is not what its extension says is an expected outcome and shows as its card. Any other
      // error is this reader's bug, handed back as `defect`, which convertFileReporting reports.
      const card = page('document', fileCard(title, bytes.length));
      return error instanceof OfficeFileError ? card : { ...card, defect: { format: officeFormat, error } };
    }
  }

  const text = decodeText(bytes);
  if (text !== null) {
    // Markdown past what a page draws is shown as cut text: drawing it parses all of it on the
    // main thread, which holds every terminal still while it runs.
    if (MARKDOWN_EXTENSIONS.has(extension) && text.length <= MAX_TEXT_CHARACTERS) return page('text', markdownBody(text));
    if (extension === '.ipynb') {
      const notebook = notebookBody(text);
      if (notebook !== null) return page('text', notebook);
    }
    if (extension === '.csv') return page('text', tableBody(text, ','));
    if (extension === '.tsv' || extension === '.tab') return page('text', tableBody(text, '\t'));
    return page('text', textBody(text, extension));
  }
  return page('file', fileCard(title, bytes.length));
}
