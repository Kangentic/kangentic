/**
 * A board read as it is drawn (`drawn-boards.ts`) turned into files with nothing left to run:
 * one sheet, one piece of markup, and each picture and font a file beside them. Null is
 * the answer for a board that does more than draw itself once: it keeps its own page.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FlatBoard, PublishFile } from '../../agent/shared/artifact-publishing';
import { closedCssText, cssPieces, cssText, withImportsRead, type CssPiece } from '../../agent/shared/css-pieces';
import { boardHeightReporter } from '../../../artifact-viewer/board-height-reporter';
import { escapeHtml } from '../../shared/escape-html';
import { boardTokenPattern, type DrawnBoard, type ReadBoard } from './drawn-boards';

export interface FlatBoardInput {
  title: string;
  width: number;
  read: ReadBoard;
  /** The word that marked the read's tokens. */
  nonce: string;
  /** A file of the version, by its path, or null when it is not there. */
  readFile: (file: string) => Promise<Buffer | null>;
}

/** A script that answers the person or keeps the board moving, so a copy taken once is not the board. */
const REACTIVE_SCRIPT = /addEventListener|\.on[a-z]+\s*=[^=]|requestAnimationFrame|setInterval|setTimeout|Observer\s*\(|\.animate\s*\(|\bimport\b/;

/** A sheet that imports itself, through any number of others, stops here. */
const MAX_IMPORT_DEPTH = 8;

/** Where an address that reaches nothing in the view points: nothing here either. */
const NO_FILE = './files/none';

const EXTENSION_BY_TYPE = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['image/avif', '.avif'],
  ['image/svg+xml', '.svg'],
  ['font/woff2', '.woff2'],
  ['application/font-woff2', '.woff2'],
  ['application/x-font-woff2', '.woff2'],
  ['font/woff', '.woff'],
  ['application/font-woff', '.woff'],
  ['application/x-font-woff', '.woff'],
  ['font/ttf', '.ttf'],
  ['application/x-font-ttf', '.ttf'],
  ['application/x-font-truetype', '.ttf'],
  ['font/otf', '.otf'],
  ['application/x-font-opentype', '.otf'],
]);

/** Thrown inside this module only: the board cannot be flat. */
class KeepsItsPage extends Error {}

/** `%41` read as a byte, and everything else as it is: a `data:` address is often half escaped. */
function percentDecoded(text: string): Buffer {
  const parts: Buffer[] = [];
  let index = 0;
  for (const escape of text.matchAll(/(?:%[0-9a-f]{2})+/gi)) {
    parts.push(Buffer.from(text.slice(index, escape.index), 'utf8'), Buffer.from(escape[0].replaceAll('%', ''), 'hex'));
    index = escape.index + escape[0].length;
  }
  parts.push(Buffer.from(text.slice(index), 'utf8'));
  return Buffer.concat(parts);
}

/** What a `data:` address holds, or null when it is not one. */
function dataAddress(address: string): { type: string; bytes: Buffer } | null {
  const comma = address.indexOf(',');
  if (!/^data:/i.test(address) || comma === -1) return null;
  const [type, ...parameters] = address.slice(5, comma).split(';').map((part) => part.trim().toLowerCase());
  const bytes = percentDecoded(address.slice(comma + 1));
  return { type, bytes: parameters.includes('base64') ? Buffer.from(bytes.toString('latin1'), 'base64') : bytes };
}

class BoardFiles {
  private readonly byPath = new Map<string, PublishFile>();
  private readonly keptFiles = new Map<string, Promise<string | null>>();
  /** `/a/<token>/<version>/` on the server the board came from. */
  private readonly root: string;

  constructor(readonly boardAddress: string, readonly read: FlatBoardInput['readFile']) {
    const { origin, pathname } = new URL(boardAddress);
    this.root = `${origin}${pathname.split('/').slice(0, 4).join('/')}/`;
  }

  get files(): PublishFile[] {
    return [...this.byPath.values()];
  }

  /** The version's file `address` names from `base`, or null for an address anywhere else. */
  served(address: string, base: string): { file: string; hash: string } | null {
    try {
      const url = new URL(address, base);
      const { hash } = url;
      url.hash = '';
      url.search = '';
      return url.href.startsWith(this.root) ? { file: decodeURIComponent(url.href.slice(this.root.length)), hash } : null;
    } catch { // report-ok: an address that does not parse names no file, in the view as here
      return null;
    }
  }

  addressOf(file: string): string {
    return this.root + file.split('/').map(encodeURIComponent).join('/');
  }

  private keep(bytes: Buffer, extension: string): string {
    const filePath = `files/${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}${extension}`;
    this.byPath.set(filePath, { path: filePath, bytes });
    return `./${filePath}`;
  }

  /** Where `address` points once the board is flat. */
  async moved(address: string, base: string): Promise<string> {
    const written = address.trim();
    if (written === '' || written.startsWith('#')) return written;
    if (/^data:/i.test(written)) {
      const hashStart = written.indexOf('#');
      const data = dataAddress(hashStart === -1 ? written : written.slice(0, hashStart));
      if (!data || data.bytes.length === 0) return NO_FILE;
      const extension = EXTENSION_BY_TYPE.get(data.type);
      if (!extension) throw new KeepsItsPage();
      return this.keep(data.bytes, extension) + (hashStart === -1 ? '' : written.slice(hashStart));
    }
    // The view loads nothing from anywhere else, so a copy that did would not be the board.
    const served = this.served(written, base);
    const kept = served ? await this.keptFile(served.file) : null;
    return served && kept ? kept + served.hash : NO_FILE;
  }

  /** Where the version's file went, read once however often the board names it: on a host, a read is a round trip. */
  private keptFile(file: string): Promise<string | null> {
    let kept = this.keptFiles.get(file);
    if (!kept) {
      kept = this.read(file).then((bytes) => (bytes ? this.keep(bytes, path.posix.extname(file).toLowerCase()) : null));
      this.keptFiles.set(file, kept);
    }
    return kept;
  }
}

/** A picture named by a bare string, which only a full parser tells from any other string. */
const NAMES_PICTURE_BY_STRING = /image-set\(\s*["']/i;

/** One sheet's text with its imports read in, each address moved and its `@charset` dropped. */
async function flatSheet(css: string, base: string, files: BoardFiles, depth: number): Promise<string> {
  if (NAMES_PICTURE_BY_STRING.test(css)) throw new KeepsItsPage();
  const pieces = await withImportsRead(cssPieces(css), async (address, condition) => {
    if (/\b(layer|supports)\b/i.test(condition)) throw new KeepsItsPage();
    const imported = await linkedSheet(address, base, files, depth + 1);
    return condition === '' ? imported : `@media ${condition}{${imported}}`;
  });
  return closedCssText(await movedPieces(pieces, base, files));
}

async function movedPieces(pieces: readonly CssPiece[], base: string, files: BoardFiles): Promise<CssPiece[]> {
  return Promise.all(pieces.map(async (piece): Promise<CssPiece> => (piece.kind === 'url' ? { kind: 'url', address: await files.moved(piece.address, base) } : piece)));
}

/** A sheet by its address: one of the version's files, or nothing, since the view loads no other. */
async function linkedSheet(address: string, base: string, files: BoardFiles, depth: number): Promise<string> {
  if (depth > MAX_IMPORT_DEPTH) return '';
  const data = dataAddress(address);
  if (data) return flatSheet(data.bytes.toString('utf8'), base, files, depth);
  const served = files.served(address, base);
  const bytes = served ? await files.read(served.file) : null;
  if (!served || !bytes) return '';
  const text = bytes.toString('utf8');
  return flatSheet(text.startsWith('﻿') ? text.slice(1) : text, files.addressOf(served.file), files, depth);
}

/** A `style` attribute's text, or a computed value, with each address moved. */
async function flatDeclarations(declarations: string, files: BoardFiles): Promise<string> {
  if (NAMES_PICTURE_BY_STRING.test(declarations)) throw new KeepsItsPage();
  return cssText(await movedPieces(cssPieces(declarations), files.boardAddress, files));
}

/** Whether a script of the board does more than build the picture. Kangentic's own, which the server adds, does not count. */
async function reacts(scripts: DrawnBoard['scripts'], files: BoardFiles): Promise<boolean> {
  const reporter = boardHeightReporter(new URL(files.boardAddress).origin);
  for (const { source, text } of scripts) {
    if (source === null) {
      const isReporter = text.trim() !== '' && reporter.includes(text.trim());
      if (!isReporter && REACTIVE_SCRIPT.test(text)) return true;
      continue;
    }
    if (/^(data|blob):/i.test(source.trim())) return true;
    // The view runs no script from anywhere else.
    const served = files.served(source, files.boardAddress);
    const bytes = served ? await files.read(served.file) : null;
    if (bytes && REACTIVE_SCRIPT.test(bytes.toString('utf8'))) return true;
  }
  return false;
}

async function flatten(input: FlatBoardInput, board: DrawnBoard): Promise<FlatBoard | null> {
  const files = new BoardFiles(input.read.address, input.readFile);
  if (board.needsItsPage || await reacts(board.scripts, files)) return null;

  const sheets: string[] = [];
  for (const style of board.styles) {
    const css = style.href === null
      ? await flatSheet(style.css ?? '', files.boardAddress, files, 0)
      : await linkedSheet(style.href, files.boardAddress, files, 0);
    if (css.trim() === '') continue;
    const media = style.media.trim();
    sheets.push(media === '' || media.toLowerCase() === 'all' ? css : `@media ${media}{${css}}`);
  }

  const written: Record<'reference' | 'style', string[]> = { reference: [], style: [] };
  for (const reference of board.references) written.reference.push(escapeHtml(await files.moved(reference, files.boardAddress)));
  for (const declarations of board.inlineStyles) written.style.push(escapeHtml(await flatDeclarations(declarations, files)));
  const html = board.html.replace(boardTokenPattern(input.nonce), (token, kind: 'reference' | 'style', index: string) => written[kind][Number(index)] ?? token);
  const attributes = (pairs: readonly [string, string][]): Promise<[string, string][]> => Promise.all(pairs.map(async ([name, value]): Promise<[string, string]> =>
    [name, name.toLowerCase() === 'style' ? await flatDeclarations(value, files) : value]));

  return {
    title: input.title,
    width: input.width,
    height: input.read.height,
    rootAttributes: await attributes(board.rootAttributes),
    bodyAttributes: await attributes(board.bodyAttributes),
    rootFontSize: board.rootFontSize,
    bodyBackground: board.bodyBackground === null ? null : await flatDeclarations(board.bodyBackground, files),
    plainWhite: board.plainWhite,
    css: sheets.join('\n'),
    html,
    files: files.files,
  };
}

/** The board as flat files, or null when it reacts, keeps moving, or holds what only its own page can show. */
export async function flatBoard(input: FlatBoardInput): Promise<FlatBoard | null> {
  if (!input.read.board) return null;
  try {
    return await flatten(input, input.read.board);
  } catch (error) {
    if (error instanceof KeepsItsPage) return null;
    throw error;
  }
}
