/**
 * Word, Excel and PowerPoint files as an artifact (#1370 [42]). Each is a zip
 * of XML parts. They are read here, in main, with no network and no library
 * beyond fflate's unzip, into one list of blocks. That list is drawn twice: as
 * the page the viewer opens, and as `readable.md`, a copy an agent can read,
 * since it cannot read the zip itself.
 *
 * Pure: no Electron. A file that is not what its extension says throws
 * `OfficeFileError`; anything else thrown is a defect in this reader.
 *
 * What is read, and what is left out on purpose:
 * - Word: paragraphs with bold, italic and links, headings by their style's
 *   name, lists, tables, pictures, text boxes. Deleted tracked changes and
 *   field codes are skipped. Headers, footers, footnotes and comments are not read.
 * - Excel: the first 50 visible sheets in workbook order, each as a table of its
 *   first rows, each cell as the value Excel last computed. Dates stay the serial
 *   numbers Excel stores, since the number format that makes them dates lives
 *   in styles this reader does not apply.
 * - PowerPoint: slides in presentation order, each with its title, text,
 *   tables, pictures and speaker notes.
 */

import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { escapeHtml } from '../../shared/escape-html';
import { MAX_TABLE_ROWS } from './file-originals-shared';

export type OfficeFormat = 'docx' | 'xlsx' | 'pptx';

/** A file that is not a readable Office document: not a zip, or a zip without the parts its format needs. */
export class OfficeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfficeFileError';
  }
}

/** Unzipped bytes one XML part may hold. A 25 MB file can expand far past what a page needs. */
const MAX_PART_BYTES = 64 * 1024 * 1024;
/** Unzipped bytes all parts together may hold. */
const MAX_TOTAL_BYTES = 192 * 1024 * 1024;
/** Bytes one picture may hold to be drawn in the page. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/**
 * Bytes all pictures together may hold. They are written beside the page as
 * files, so with the 25 MB file they stay under a version's 80 MB.
 */
const MAX_IMAGES_TOTAL_BYTES = 24 * 1024 * 1024;
/** Pictures kept for one file: a version holds at most 400 files. */
const MAX_PICTURES = 200;
/** The folder beside the page that holds an Office file's pictures. */
export const PICTURES_FOLDER = 'pictures';
const MAX_SHEETS = 50;
const MAX_SHEET_COLUMNS = 200;
const MAX_SLIDES = 500;

// ---------------------------------------------------------------- XML events

export type XmlEvent =
  | { type: 'open'; name: string; attributes: Readonly<Record<string, string>> }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string };

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };

export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

/** The element or attribute name without its namespace prefix: `w:p` is `p`. */
function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function tagEnd(xml: string, from: number): number {
  let quote = '';
  for (let index = from; index < xml.length; index += 1) {
    const character = xml[index];
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === '\'') {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return -1;
}

const ATTRIBUTE = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/**
 * The events of an XML document, element names without their prefix. A
 * self-closing element is an open followed by a close, so a walker always
 * sees them paired. Attributes keep their prefix: `r:id` and `id` differ.
 */
export function* xmlEvents(xml: string): Generator<XmlEvent> {
  let index = 0;
  while (index < xml.length) {
    const open = xml.indexOf('<', index);
    if (open === -1) {
      const tail = xml.slice(index);
      if (tail !== '') yield { type: 'text', text: decodeXmlEntities(tail) };
      return;
    }
    if (open > index) yield { type: 'text', text: decodeXmlEntities(xml.slice(index, open)) };
    if (xml.startsWith('<!--', open)) {
      const end = xml.indexOf('-->', open + 4);
      index = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open + 9);
      const text = xml.slice(open + 9, end === -1 ? xml.length : end);
      if (text !== '') yield { type: 'text', text };
      index = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml[open + 1] === '?' || xml[open + 1] === '!') {
      const end = xml.indexOf('>', open);
      index = end === -1 ? xml.length : end + 1;
      continue;
    }
    const end = tagEnd(xml, open + 1);
    if (end === -1) return;
    index = end + 1;
    const inner = xml.slice(open + 1, end);
    if (inner.startsWith('/')) {
      yield { type: 'close', name: localName(inner.slice(1).trim()) };
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameMatch = /^[^\s/>]+/.exec(body);
    if (!nameMatch) continue;
    const name = localName(nameMatch[0]);
    const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
    ATTRIBUTE.lastIndex = nameMatch[0].length;
    for (let match = ATTRIBUTE.exec(body); match !== null; match = ATTRIBUTE.exec(body)) {
      attributes[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
    }
    yield { type: 'open', name, attributes };
    if (selfClosing) yield { type: 'close', name };
  }
}

/** An attribute by its name, with or without a prefix: `val` finds `w:val`. */
function attribute(attributes: Readonly<Record<string, string>>, name: string): string | undefined {
  if (attributes[name] !== undefined) return attributes[name];
  for (const key of Object.keys(attributes)) if (localName(key) === name && key.includes(':')) return attributes[key];
  return undefined;
}

/** A relationship reference (`r:id`, `r:embed`), which always carries a prefix. */
function relationAttribute(attributes: Readonly<Record<string, string>>, name: string): string | undefined {
  for (const key of Object.keys(attributes)) if (key.includes(':') && localName(key) === name) return attributes[key];
  return undefined;
}

/** A Word on/off property: present means on, unless its value says off. */
function toggleOn(attributes: Readonly<Record<string, string>>): boolean {
  const value = attribute(attributes, 'val');
  return value === undefined || !['0', 'false', 'off', 'none'].includes(value.toLowerCase());
}

/**
 * Walk a document's events, leaving out the subtree of any element `skip`
 * names. Each event comes with the depth it sits at.
 */
function* walk(xml: string, skip: ReadonlySet<string>): Generator<XmlEvent> {
  let skippingAt = -1;
  let depth = 0;
  for (const event of xmlEvents(xml)) {
    if (event.type === 'open') {
      depth += 1;
      if (skippingAt === -1 && skip.has(event.name)) skippingAt = depth;
      if (skippingAt === -1) yield event;
    } else if (event.type === 'close') {
      if (skippingAt === -1) yield event;
      if (depth === skippingAt) skippingAt = -1;
      depth -= 1;
    } else if (skippingAt === -1) {
      yield event;
    }
  }
}

// ---------------------------------------------------------------- the zip

type Parts = Readonly<Record<string, Uint8Array>>;

const PICTURE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

function wantedPart(format: OfficeFormat, name: string): 'xml' | 'picture' | null {
  const folder = format === 'docx' ? 'word/' : format === 'xlsx' ? 'xl/' : 'ppt/';
  if (!name.startsWith(folder)) return null;
  if (name.startsWith(`${folder}media/`)) return PICTURE_TYPES[path.posix.extname(name).toLowerCase()] ? 'picture' : null;
  if (!name.endsWith('.xml') && !name.endsWith('.rels')) return null;
  if (format === 'docx') return /^word\/(document\.xml|styles\.xml|numbering\.xml|_rels\/document\.xml\.rels)$/.test(name) ? 'xml' : null;
  if (format === 'xlsx') return /^xl\/(workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(name) ? 'xml' : null;
  return /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|(slides|notesSlides)\/([^/]+\.xml|_rels\/[^/]+\.rels))$/.test(name) ? 'xml' : null;
}

function unzipParts(format: OfficeFormat, bytes: Uint8Array, named: (name: string) => boolean = () => true): Parts {
  let total = 0;
  try {
    return unzipSync(bytes, {
      filter: (file) => {
        const wanted = wantedPart(format, file.name);
        if (wanted === null || !named(file.name)) return false;
        if (file.originalSize > (wanted === 'picture' ? MAX_IMAGE_BYTES : MAX_PART_BYTES)) return false;
        if (total + file.originalSize > MAX_TOTAL_BYTES) return false;
        total += file.originalSize;
        return true;
      },
    });
  } catch {
    // report-ok: bytes that do not unzip are the user's file, not a defect; the caller shows the card
    throw new OfficeFileError('not a zip');
  }
}

function partText(parts: Parts, name: string): string | null {
  const bytes = parts[name];
  return bytes ? strFromU8(bytes) : null;
}

function requiredPart(parts: Parts, name: string): string {
  const text = partText(parts, name);
  if (text === null) throw new OfficeFileError(`missing ${name}`);
  return text;
}

interface Relationship {
  target: string;
  external: boolean;
  type: string;
}

/** The relationships of a part, targets resolved to zip names (or kept as URLs when external). */
function relationships(parts: Parts, partName: string): ReadonlyMap<string, Relationship> {
  const folder = path.posix.dirname(partName);
  const text = partText(parts, `${folder}/_rels/${path.posix.basename(partName)}.rels`);
  const found = new Map<string, Relationship>();
  if (text === null) return found;
  for (const event of xmlEvents(text)) {
    if (event.type !== 'open' || event.name !== 'Relationship') continue;
    const id = event.attributes.Id;
    const target = event.attributes.Target;
    if (!id || !target) continue;
    const external = event.attributes.TargetMode === 'External';
    const resolved = external ? target : target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(folder, target));
    found.set(id, { target: resolved, external, type: event.attributes.Type ?? '' });
  }
  return found;
}

/** A picture kept beside the page, by its path there. */
export interface OfficePicture {
  path: string;
  bytes: Uint8Array;
}

/**
 * Pictures kept beside the page as files, within the budget. A picture two
 * slides share is kept once. The page and `readable.md` both point at the file,
 * so an agent can open it too.
 */
class PictureBudget {
  private spent = 0;
  private readonly kept = new Map<string, OfficePicture>();

  constructor(private readonly parts: Parts) {}

  /** The picture's path beside the page, or null when it is missing or past the budget. */
  keep(zipName: string | undefined): string | null {
    if (!zipName) return null;
    const already = this.kept.get(zipName);
    if (already) return already.path;
    const bytes = this.parts[zipName];
    if (!bytes || !PICTURE_TYPES[path.posix.extname(zipName).toLowerCase()]) return null;
    if (this.kept.size >= MAX_PICTURES || this.spent + bytes.length > MAX_IMAGES_TOTAL_BYTES) return null;
    const base = path.posix.basename(zipName).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
    const picture = { path: `${PICTURES_FOLDER}/${this.kept.size + 1}-${base || 'picture'}`, bytes };
    this.spent += bytes.length;
    this.kept.set(zipName, picture);
    return picture.path;
  }

  pictures(): OfficePicture[] {
    return [...this.kept.values()];
  }
}

// ---------------------------------------------------------------- blocks

interface Run {
  text: string;
  bold: boolean;
  italic: boolean;
  href: string | null;
}

export type OfficeBlock =
  | { kind: 'heading'; level: number; runs: Run[] }
  | { kind: 'paragraph'; runs: Run[]; list: { ordered: boolean; level: number } | null }
  | { kind: 'table'; rows: string[][]; headerRow: boolean; cutAt: number | null }
  | { kind: 'picture'; source: string }
  | { kind: 'notes'; text: string }
  /** The file holds more sheets or slides than the page shows. */
  | { kind: 'more'; unit: 'sheets' | 'slides'; shown: number; total: number }
  | { kind: 'rule' };

function runsText(runs: readonly Run[]): string {
  return runs.map((run) => run.text).join('');
}

/** Adjacent runs that look alike, joined, so the page is not one element per run. */
function mergedRuns(runs: readonly Run[]): Run[] {
  const merged: Run[] = [];
  for (const run of runs) {
    if (run.text === '') continue;
    const last = merged[merged.length - 1];
    if (last && last.bold === run.bold && last.italic === run.italic && last.href === run.href) last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

function safeHref(href: string | null): string | null {
  return href !== null && /^(https?:|mailto:)/i.test(href) ? href : null;
}

/** A list level as a file writes it, held to the nine levels Word and PowerPoint have. */
function listLevel(written: string | null | undefined): number {
  return Math.max(0, Math.min(8, Number(written ?? 0) || 0));
}

// ---------------------------------------------------------------- Word

/** Heading levels by style id, read from each style's name: localized documents give the id in their own language. */
function wordHeadingLevels(parts: Parts): ReadonlyMap<string, number> {
  const levels = new Map<string, number>();
  const text = partText(parts, 'word/styles.xml');
  if (text === null) return levels;
  let styleId: string | null = null;
  for (const event of xmlEvents(text)) {
    if (event.type === 'open' && event.name === 'style') styleId = attribute(event.attributes, 'styleId') ?? null;
    else if (event.type === 'close' && event.name === 'style') styleId = null;
    else if (event.type === 'open' && event.name === 'name' && styleId !== null) {
      const name = (attribute(event.attributes, 'val') ?? '').trim().toLowerCase();
      const heading = /^heading\s*([1-9])$/.exec(name);
      if (heading) levels.set(styleId, Number(heading[1]));
      else if (name === 'title') levels.set(styleId, 1);
      else if (name === 'subtitle') levels.set(styleId, 2);
    }
  }
  return levels;
}

/** The list a paragraph style puts its paragraphs in ("List Bullet"), by style id. A style takes the list of the one it is based on. */
function wordStyleLists(parts: Parts): ReadonlyMap<string, { numId: string; level: number }> {
  const lists = new Map<string, { numId: string; level: number }>();
  const text = partText(parts, 'word/styles.xml');
  if (text === null) return lists;
  const styles = new Map<string, { basedOn: string | null; numId: string | null; level: number }>();
  let style: { basedOn: string | null; numId: string | null; level: number } | null = null;
  for (const event of walk(text, WORD_SKIPPED)) {
    if (event.type === 'close' && event.name === 'style') style = null;
    if (event.type !== 'open') continue;
    const value = attribute(event.attributes, 'val') ?? null;
    if (event.name === 'style') {
      style = { basedOn: null, numId: null, level: 0 };
      const styleId = attribute(event.attributes, 'styleId');
      if (styleId !== undefined) styles.set(styleId, style);
    } else if (style !== null) {
      if (event.name === 'basedOn') style.basedOn = value;
      else if (event.name === 'numId') style.numId = value;
      else if (event.name === 'ilvl') style.level = listLevel(value);
    }
  }
  for (const styleId of styles.keys()) {
    const seen = new Set<string>();
    let current: string | null = styleId;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const ancestor = styles.get(current);
      if (ancestor && ancestor.numId !== null) {
        lists.set(styleId, { numId: ancestor.numId, level: ancestor.level });
        break;
      }
      current = ancestor?.basedOn ?? null;
    }
  }
  return lists;
}

/** Whether a list is numbered, by its numId and level, from `numbering.xml`. */
function wordNumbering(parts: Parts): (numId: string, level: number) => boolean {
  const text = partText(parts, 'word/numbering.xml');
  const abstractFormats = new Map<string, Map<number, string>>();
  const abstractOf = new Map<string, string>();
  if (text !== null) {
    let abstractId: string | null = null;
    let level = -1;
    let numId: string | null = null;
    for (const event of xmlEvents(text)) {
      if (event.type === 'open') {
        if (event.name === 'abstractNum') {
          abstractId = attribute(event.attributes, 'abstractNumId') ?? null;
          if (abstractId !== null) abstractFormats.set(abstractId, new Map());
        } else if (event.name === 'lvl' && abstractId !== null) {
          level = Number(attribute(event.attributes, 'ilvl') ?? -1);
        } else if (event.name === 'numFmt' && abstractId !== null && level >= 0) {
          abstractFormats.get(abstractId)?.set(level, attribute(event.attributes, 'val') ?? 'bullet');
        } else if (event.name === 'num') {
          numId = attribute(event.attributes, 'numId') ?? null;
        } else if (event.name === 'abstractNumId' && numId !== null) {
          const value = attribute(event.attributes, 'val');
          if (value !== undefined) abstractOf.set(numId, value);
        }
      } else if (event.type === 'close') {
        if (event.name === 'abstractNum') abstractId = null;
        else if (event.name === 'lvl') level = -1;
        else if (event.name === 'num') numId = null;
      }
    }
  }
  return (numId, level) => {
    const abstractId = abstractOf.get(numId);
    const format = abstractId === undefined ? undefined : abstractFormats.get(abstractId)?.get(level);
    return format !== undefined && format !== 'bullet' && format !== 'none';
  };
}

/** Elements whose content is not the document's text: deleted changes, field codes, the old-reader branch of a choice. */
// `moveFrom` holds a tracked move's text where it used to be; `moveTo` holds it where it is now.
const WORD_SKIPPED = new Set(['del', 'delText', 'moveFrom', 'instrText', 'Fallback', 'rPrChange', 'pPrChange']);

interface WordParagraph {
  runs: Run[];
  styleId: string | null;
  numId: string | null;
  level: number;
  pictures: string[];
}

interface WordTable {
  rows: string[][];
  row: string[] | null;
  cell: string[] | null;
  headerRow: boolean;
}

function wordBlocks(parts: Parts, pictures: PictureBudget): OfficeBlock[] {
  const document = requiredPart(parts, 'word/document.xml');
  const links = relationships(parts, 'word/document.xml');
  const headingLevels = wordHeadingLevels(parts);
  const styleLists = wordStyleLists(parts);
  const isNumbered = wordNumbering(parts);
  const blocks: OfficeBlock[] = [];
  const paragraphs: WordParagraph[] = [];
  const tables: WordTable[] = [];
  const hrefs: (string | null)[] = [];
  let bold = false;
  let italic = false;
  let inRunProperties = false;
  let inParagraphProperties = false;
  let inText = false;

  const currentParagraph = () => paragraphs[paragraphs.length - 1];
  const addText = (text: string) => {
    const paragraph = currentParagraph();
    if (!paragraph) return;
    paragraph.runs.push({ text, bold, italic, href: hrefs[hrefs.length - 1] ?? null });
  };

  const endParagraph = () => {
    const paragraph = paragraphs.pop();
    if (!paragraph) return;
    const runs = mergedRuns(paragraph.runs);
    const text = runsText(runs);
    const table = tables[tables.length - 1];
    if (table?.cell) {
      if (text.trim() !== '') table.cell.push(text);
      return;
    }
    if (text.trim() !== '') {
      const level = paragraph.styleId === null ? undefined : headingLevels.get(paragraph.styleId);
      if (level !== undefined) blocks.push({ kind: 'heading', level, runs });
      else {
        // The paragraph's own list wins over its style's, and a numId of 0 takes it out of both.
        const list = paragraph.numId !== null
          ? { numId: paragraph.numId, level: paragraph.level }
          : styleLists.get(paragraph.styleId ?? '');
        const inList = list !== undefined && list.numId !== '0';
        blocks.push({ kind: 'paragraph', runs, list: inList ? { ordered: isNumbered(list.numId, list.level), level: list.level } : null });
      }
    }
    for (const source of paragraph.pictures) blocks.push({ kind: 'picture', source });
  };

  for (const event of walk(document, WORD_SKIPPED)) {
    if (event.type === 'text') {
      if (inText) addText(event.text);
      continue;
    }
    const opened = event.type === 'open';
    switch (event.name) {
      case 'p':
        if (opened) paragraphs.push({ runs: [], styleId: null, numId: null, level: 0, pictures: [] });
        else endParagraph();
        break;
      case 'pStyle':
        if (opened && currentParagraph()) currentParagraph().styleId = attribute(event.attributes, 'val') ?? null;
        break;
      case 'numId':
        if (opened && currentParagraph()) currentParagraph().numId = attribute(event.attributes, 'val') ?? null;
        break;
      case 'ilvl':
        if (opened && currentParagraph()) currentParagraph().level = listLevel(attribute(event.attributes, 'val'));
        break;
      case 'r':
        if (opened) {
          bold = false;
          italic = false;
        }
        break;
      case 'rPr':
        inRunProperties = opened;
        break;
      case 'pPr':
        inParagraphProperties = opened;
        break;
      case 'b':
        if (opened && inRunProperties) bold = toggleOn(event.attributes);
        break;
      case 'i':
        if (opened && inRunProperties) italic = toggleOn(event.attributes);
        break;
      case 't':
        inText = opened;
        break;
      case 'tab':
        // A tab in the paragraph's properties is a tab stop, not text.
        if (opened && !inParagraphProperties) addText('\t');
        break;
      case 'br':
      case 'cr':
        if (opened) addText('\n');
        break;
      case 'noBreakHyphen':
        if (opened) addText('-');
        break;
      case 'hyperlink':
        if (opened) {
          const relation = links.get(relationAttribute(event.attributes, 'id') ?? '');
          hrefs.push(relation?.external ? safeHref(relation.target) : null);
        } else {
          hrefs.pop();
        }
        break;
      case 'blip':
      case 'imagedata':
        if (opened) {
          const relation = links.get(relationAttribute(event.attributes, event.name === 'blip' ? 'embed' : 'id') ?? '');
          const source = relation && !relation.external ? pictures.keep(relation.target) : null;
          if (source && currentParagraph() && !tables[tables.length - 1]?.cell) currentParagraph().pictures.push(source);
        }
        break;
      case 'tbl':
        if (opened) {
          tables.push({ rows: [], row: null, cell: null, headerRow: false });
        } else {
          const table = tables.pop();
          if (!table) break;
          const outer = tables[tables.length - 1];
          if (outer?.cell) {
            // A table inside a cell is that cell's text.
            for (const row of table.rows) outer.cell.push(row.filter((cell) => cell !== '').join(' | '));
          } else if (table.rows.length > 0) {
            blocks.push({ kind: 'table', rows: table.rows, headerRow: table.headerRow, cutAt: null });
          }
        }
        break;
      case 'tblHeader':
        if (opened) {
          const table = tables[tables.length - 1];
          if (table && table.rows.length === 0 && toggleOn(event.attributes)) table.headerRow = true;
        }
        break;
      case 'tr': {
        const table = tables[tables.length - 1];
        if (!table) break;
        if (opened) table.row = [];
        else if (table.row) {
          table.rows.push(table.row);
          table.row = null;
        }
        break;
      }
      case 'tc': {
        const table = tables[tables.length - 1];
        if (!table) break;
        if (opened) table.cell = [];
        else if (table.cell) {
          table.row?.push(table.cell.join('\n'));
          table.cell = null;
        }
        break;
      }
      default:
        break;
    }
  }
  return blocks;
}

// ---------------------------------------------------------------- Excel

/** A cell reference's column as a 0-based index: `C7` is 2. */
export function columnIndex(reference: string): number {
  const letters = /^[A-Za-z]+/.exec(reference)?.[0].toUpperCase() ?? '';
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function sharedStrings(parts: Parts): string[] {
  const text = partText(parts, 'xl/sharedStrings.xml');
  const strings: string[] = [];
  if (text === null) return strings;
  let current: string[] | null = null;
  let inText = false;
  // rPh is a phonetic guide over East Asian text, not part of the value.
  for (const event of walk(text, new Set(['rPh']))) {
    if (event.type === 'open' && event.name === 'si') current = [];
    else if (event.type === 'close' && event.name === 'si') {
      strings.push((current ?? []).join(''));
      current = null;
    } else if (event.type === 'text') {
      if (inText && current) current.push(event.text);
    } else if (event.name === 't') {
      inText = event.type === 'open';
    }
  }
  return strings;
}

/** A number as Excel shows it. The file keeps up to 17 digits of the binary value (8.800000000000001), and Excel shows 15. */
function excelNumber(raw: string): string {
  if (raw.replace(/\D/g, '').length <= 15) return raw;
  const number = Number(raw);
  return Number.isFinite(number) ? String(Number(number.toPrecision(15))) : raw;
}

function sheetTable(xml: string, strings: readonly string[]): { rows: string[][]; cut: boolean } {
  const rows: string[][] = [];
  let row: string[] | null = null;
  let column = -1;
  let cellType = '';
  let value: string[] = [];
  let inValue = false;
  let width = 0;
  let nextColumn = 0;
  let cut = false;
  for (const event of walk(xml, new Set(['rPh', 'f', 'extLst']))) {
    if (event.type === 'text') {
      if (inValue) value.push(event.text);
      continue;
    }
    const opened = event.type === 'open';
    if (event.name === 'row') {
      if (opened) {
        row = [];
        nextColumn = 0;
      } else if (row) {
        if (row.some((cell) => cell !== '')) {
          if (rows.length >= MAX_TABLE_ROWS) {
            // Stop reading here: the rest of a large sheet is never drawn.
            cut = true;
            break;
          }
          rows.push(row);
          width = Math.max(width, row.length);
        }
        row = null;
      }
    } else if (event.name === 'c') {
      if (opened) {
        const reference = attribute(event.attributes, 'r');
        column = reference ? columnIndex(reference) : nextColumn;
        cellType = attribute(event.attributes, 't') ?? '';
        value = [];
      } else if (row && column >= 0 && column < MAX_SHEET_COLUMNS) {
        const raw = value.join('');
        let shown = raw;
        if (cellType === 's') shown = strings[Number(raw)] ?? '';
        else if (cellType === 'b') shown = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
        else if (raw !== '' && (cellType === '' || cellType === 'n')) shown = excelNumber(raw);
        while (row.length < column) row.push('');
        row[column] = shown;
        nextColumn = column + 1;
      }
    } else if (event.name === 'v' || event.name === 't') {
      inValue = opened;
    }
  }
  for (const each of rows) while (each.length < width) each.push('');
  return { rows, cut };
}

const WORKBOOK_PARTS = new Set(['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']);

/**
 * The sheets a workbook shows, in its own order: hidden ones left out, and no
 * more than `MAX_SHEETS`. `total` counts the ones past that too.
 */
function shownSheets(parts: Parts): { sheets: { name: string; part: string }[]; total: number } {
  const workbook = requiredPart(parts, 'xl/workbook.xml');
  const links = relationships(parts, 'xl/workbook.xml');
  const sheets: { name: string; part: string }[] = [];
  for (const event of xmlEvents(workbook)) {
    if (event.type !== 'open' || event.name !== 'sheet') continue;
    const state = attribute(event.attributes, 'state');
    if (state === 'hidden' || state === 'veryHidden') continue;
    const relation = links.get(relationAttribute(event.attributes, 'id') ?? '');
    if (relation && !relation.external) sheets.push({ name: attribute(event.attributes, 'name') ?? '', part: relation.target });
  }
  if (sheets.length === 0) throw new OfficeFileError('no sheets');
  return { sheets: sheets.slice(0, MAX_SHEETS), total: sheets.length };
}

function excelBlocks(parts: Parts): OfficeBlock[] {
  const { sheets, total } = shownSheets(parts);
  const strings = sharedStrings(parts);
  const blocks: OfficeBlock[] = [];
  for (const sheet of sheets) {
    const xml = partText(parts, sheet.part);
    if (xml === null) continue;
    const { rows, cut } = sheetTable(xml, strings);
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: sheet.name, bold: false, italic: false, href: null }] });
    if (rows.length > 0) blocks.push({ kind: 'table', rows, headerRow: false, cutAt: cut ? MAX_TABLE_ROWS : null });
  }
  if (total > sheets.length) blocks.push({ kind: 'more', unit: 'sheets', shown: sheets.length, total });
  return blocks;
}

/**
 * A workbook's parts. The workbook is unzipped alone first, since it names the
 * sheets shown: a hidden sheet, or one past the cap, is then never inflated.
 */
function excelParts(bytes: Uint8Array): Parts {
  const shown = new Set(shownSheets(unzipParts('xlsx', bytes, (name) => WORKBOOK_PARTS.has(name))).sheets.map((sheet) => sheet.part));
  return unzipParts('xlsx', bytes, (name) => !name.startsWith('xl/worksheets/') || shown.has(name));
}

// ---------------------------------------------------------------- PowerPoint

/** Placeholders that repeat on every slide and say nothing of its own. */
const SLIDE_CHROME = new Set(['sldNum', 'dt', 'ftr', 'hdr']);

interface SlideText {
  title: string;
  blocks: OfficeBlock[];
}

/** One slide's shapes, or a notes page's: titles, text, tables and pictures, in drawing order. */
function slideText(xml: string, links: ReadonlyMap<string, Relationship>, pictures: PictureBudget | null): SlideText {
  const blocks: OfficeBlock[] = [];
  let title = '';
  let placeholder: string | null = null;
  let inShape = false;
  let shapeParagraphs: { runs: Run[]; level: number }[] = [];
  let paragraph: { runs: Run[]; level: number } | null = null;
  let bold = false;
  let italic = false;
  let inText = false;
  let table: { rows: string[][]; row: string[] | null; cell: string[] | null } | null = null;

  for (const event of walk(xml, new Set(['Fallback']))) {
    if (event.type === 'text') {
      if (inText && paragraph) paragraph.runs.push({ text: event.text, bold, italic, href: null });
      continue;
    }
    const opened = event.type === 'open';
    switch (event.name) {
      case 'sp':
        if (opened) {
          inShape = true;
          placeholder = null;
          shapeParagraphs = [];
        } else {
          inShape = false;
          const texts = shapeParagraphs.map((each) => ({ ...each, runs: mergedRuns(each.runs) })).filter((each) => runsText(each.runs).trim() !== '');
          if (placeholder === 'title' || placeholder === 'ctrTitle') {
            title = texts.map((each) => runsText(each.runs)).join(' ').trim();
          } else if (placeholder === null || !SLIDE_CHROME.has(placeholder)) {
            const asList = placeholder !== null && placeholder !== 'subTitle';
            for (const each of texts) blocks.push({ kind: 'paragraph', runs: each.runs, list: asList ? { ordered: false, level: each.level } : null });
          }
        }
        break;
      case 'ph':
        if (opened && inShape) placeholder = event.attributes.type ?? 'body';
        break;
      case 'p':
        if (opened) paragraph = { runs: [], level: 0 };
        else if (paragraph) {
          if (table?.cell) {
            const text = runsText(paragraph.runs).trim();
            if (text !== '') table.cell.push(text);
          } else if (inShape) {
            shapeParagraphs.push(paragraph);
          }
          paragraph = null;
        }
        break;
      case 'pPr':
        if (opened && paragraph) paragraph.level = listLevel(event.attributes.lvl);
        break;
      case 'rPr':
        if (opened) {
          bold = event.attributes.b === '1' || event.attributes.b === 'true';
          italic = event.attributes.i === '1' || event.attributes.i === 'true';
        }
        break;
      case 'r':
        if (opened) {
          bold = false;
          italic = false;
        }
        break;
      case 't':
        inText = opened;
        break;
      case 'br':
        if (opened && paragraph) paragraph.runs.push({ text: '\n', bold: false, italic: false, href: null });
        break;
      case 'blip':
        if (opened && pictures) {
          const relation = links.get(relationAttribute(event.attributes, 'embed') ?? '');
          const source = relation && !relation.external ? pictures.keep(relation.target) : null;
          if (source) blocks.push({ kind: 'picture', source });
        }
        break;
      case 'tbl':
        if (opened) table = { rows: [], row: null, cell: null };
        else if (table) {
          if (table.rows.length > 0) blocks.push({ kind: 'table', rows: table.rows, headerRow: true, cutAt: null });
          table = null;
        }
        break;
      case 'tr':
        if (!table) break;
        if (opened) table.row = [];
        else if (table.row) {
          table.rows.push(table.row);
          table.row = null;
        }
        break;
      case 'tc':
        if (!table) break;
        if (opened) table.cell = [];
        else if (table.cell) {
          table.row?.push(table.cell.join('\n'));
          table.cell = null;
        }
        break;
      default:
        break;
    }
  }
  return { title, blocks };
}

function powerPointBlocks(parts: Parts, pictures: PictureBudget): OfficeBlock[] {
  const presentation = requiredPart(parts, 'ppt/presentation.xml');
  const links = relationships(parts, 'ppt/presentation.xml');
  const slideParts: string[] = [];
  for (const event of xmlEvents(presentation)) {
    if (event.type !== 'open' || event.name !== 'sldId') continue;
    const relation = links.get(relationAttribute(event.attributes, 'id') ?? '');
    if (relation && !relation.external) slideParts.push(relation.target);
  }
  if (slideParts.length === 0) throw new OfficeFileError('no slides');
  const blocks: OfficeBlock[] = [];
  slideParts.slice(0, MAX_SLIDES).forEach((part, index) => {
    const xml = partText(parts, part);
    if (xml === null) return;
    const slideLinks = relationships(parts, part);
    const slide = slideText(xml, slideLinks, pictures);
    if (index > 0) blocks.push({ kind: 'rule' });
    const heading = slide.title === '' ? `${index + 1}` : `${index + 1}. ${slide.title}`;
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: heading, bold: false, italic: false, href: null }] });
    blocks.push(...slide.blocks);
    const notesRelation = [...slideLinks.values()].find((relation) => relation.type.endsWith('/notesSlide'));
    const notesXml = notesRelation ? partText(parts, notesRelation.target) : null;
    if (notesXml !== null) {
      // The notes page also holds the slide's picture and its number; only the body is the notes.
      const notes = slideText(notesXml, new Map(), null).blocks
        .filter((block): block is Extract<OfficeBlock, { kind: 'paragraph' }> => block.kind === 'paragraph' && block.list !== null)
        .map((block) => runsText(block.runs))
        .join('\n')
        .trim();
      if (notes !== '') blocks.push({ kind: 'notes', text: notes });
    }
  });
  if (slideParts.length > MAX_SLIDES) blocks.push({ kind: 'more', unit: 'slides', shown: MAX_SLIDES, total: slideParts.length });
  return blocks;
}

// ---------------------------------------------------------------- drawing

function htmlRuns(runs: readonly Run[]): string {
  return runs.map((run) => {
    let html = escapeHtml(run.text).replace(/\n/g, '<br>');
    if (run.bold) html = `<strong>${html}</strong>`;
    if (run.italic) html = `<em>${html}</em>`;
    const href = safeHref(run.href);
    return href ? `<a href="${escapeHtml(href)}">${html}</a>` : html;
  }).join('');
}

function htmlTable(rows: readonly string[][], headerRow: boolean): string {
  const cell = (text: string, tag: 'th' | 'td') => `<${tag}>${escapeHtml(text).replace(/\n/g, '<br>')}</${tag}>`;
  const body = rows.map((row, index) => `<tr>${row.map((text) => cell(text, headerRow && index === 0 ? 'th' : 'td')).join('')}</tr>`);
  return `<table>\n${body.join('\n')}\n</table>`;
}

export function officeHtml(blocks: readonly OfficeBlock[], format: OfficeFormat): string {
  const html: string[] = [];
  const lists: { ordered: boolean }[] = [];
  const closeLists = (depth: number) => {
    while (lists.length > depth) html.push(lists.pop()?.ordered ? '</ol>' : '</ul>');
  };
  for (const block of blocks) {
    if (block.kind !== 'paragraph' || block.list === null) closeLists(0);
    switch (block.kind) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, block.level));
        html.push(`<h${level}>${htmlRuns(block.runs)}</h${level}>`);
        break;
      }
      case 'paragraph':
        if (block.list === null) {
          html.push(`<p>${htmlRuns(block.runs)}</p>`);
          break;
        }
        closeLists(block.list.level + 1);
        while (lists.length < block.list.level + 1) {
          lists.push({ ordered: block.list.ordered });
          html.push(block.list.ordered ? '<ol>' : '<ul>');
        }
        if (lists[lists.length - 1].ordered !== block.list.ordered) {
          html.push(lists.pop()?.ordered ? '</ol>' : '</ul>');
          lists.push({ ordered: block.list.ordered });
          html.push(block.list.ordered ? '<ol>' : '<ul>');
        }
        html.push(`<li>${htmlRuns(block.runs)}</li>`);
        break;
      case 'table':
        html.push(`<div class="sheet-wrap">${htmlTable(block.rows, block.headerRow)}</div>`);
        if (block.cutAt !== null) html.push(`<div class="more">1 - ${block.cutAt.toLocaleString('en-US')} …</div>`);
        break;
      case 'picture':
        html.push(`<p><img src="${escapeHtml(encodeURI(block.source))}" alt=""></p>`);
        break;
      case 'notes':
        html.push(`<aside class="notes">${escapeHtml(block.text).replace(/\n/g, '<br>')}</aside>`);
        break;
      case 'more':
        // Numbers only, as a cut table's line is: the page holds no words of its own to translate.
        html.push(`<div class="more">1 - ${block.shown.toLocaleString('en-US')} / ${block.total.toLocaleString('en-US')}</div>`);
        break;
      case 'rule':
        html.push('<hr>');
        break;
    }
  }
  closeLists(0);
  return `<article class="doc office ${format}">${html.join('\n')}</article>`;
}

function markdownInline(runs: readonly Run[]): string {
  return runs.map((run) => {
    const whole = run.text.replace(/\n/g, '  \n');
    if (whole.trim() === '') return whole;
    // Emphasis markers must touch the text: `**Bold **` is not bold, so edge spaces go outside them.
    const [, leading, inner, trailing] = /^(\s*)([\s\S]*?)(\s*)$/.exec(whole) ?? ['', '', whole, ''];
    let text = inner;
    if (run.bold) text = `**${text}**`;
    if (run.italic) text = `*${text}*`;
    const href = safeHref(run.href);
    return `${leading}${href ? `[${text}](${href})` : text}${trailing}`;
  }).join('');
}

function markdownCell(text: string): string {
  // The backslash first, so a `\|` in the cell cannot leave a live pipe behind an escaped backslash.
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}

/** The readable copy an agent reads in place of the zip. A picture links its file beside it. */
export function officeMarkdown(blocks: readonly OfficeBlock[], fileName: string): string {
  // A name holding `-->` or `--!>` would end the comment early, so no `--` in it stays whole.
  const lines: string[] = [`<!-- A readable copy of ${fileName.replace(/-(?=-)/g, '- ')}, made by Kangentic. The file itself is beside it. -->`, ''];
  for (const block of blocks) {
    // A list's items sit on adjacent lines; anything else starts after a blank one.
    if ((block.kind !== 'paragraph' || block.list === null) && lines[lines.length - 1] !== '') lines.push('');
    switch (block.kind) {
      case 'heading':
        // A heading is one line: a line break inside it would end it.
        lines.push(`${'#'.repeat(Math.min(6, Math.max(1, block.level)))} ${markdownInline(block.runs).replace(/ *\n/g, ' ')}`, '');
        break;
      case 'paragraph':
        if (block.list === null) {
          lines.push(markdownInline(block.runs), '');
        } else {
          const indent = '  '.repeat(block.list.level);
          const marker = block.list.ordered ? '1.' : '-';
          // A line break inside an item stays in the item only when the next line is indented under its text.
          const continuation = `\n${indent}${' '.repeat(marker.length + 1)}`;
          lines.push(`${indent}${marker} ${markdownInline(block.runs).replace(/\n/g, continuation)}`);
        }
        break;
      case 'table': {
        const [header, ...rest] = block.rows;
        lines.push(`| ${header.map(markdownCell).join(' | ')} |`, `|${header.map(() => ' --- ').join('|')}|`);
        for (const row of rest) lines.push(`| ${row.map(markdownCell).join(' | ')} |`);
        if (block.cutAt !== null) lines.push('', `(The first ${block.cutAt} rows. The file holds more.)`);
        lines.push('');
        break;
      }
      case 'picture':
        lines.push(`![picture](${encodeURI(block.source)})`, '');
        break;
      case 'notes':
        lines.push(...block.text.split('\n').map((line) => `> ${line}`), '');
        break;
      case 'more':
        lines.push(`(The first ${block.shown} ${block.unit}. The file holds ${block.total}.)`, '');
        break;
      case 'rule':
        lines.push('---', '');
        break;
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export const OFFICE_EXTENSIONS: Readonly<Record<string, OfficeFormat>> = {
  '.docx': 'docx', '.docm': 'docx', '.dotx': 'docx',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.xltx': 'xlsx',
  '.pptx': 'pptx', '.pptm': 'pptx', '.potx': 'pptx',
};

/** An Office file's blocks and the pictures they point at. Throws `OfficeFileError` for a file that is not one. */
export function officeBlocks(format: OfficeFormat, bytes: Uint8Array): { blocks: OfficeBlock[]; pictures: OfficePicture[] } {
  const parts = format === 'xlsx' ? excelParts(bytes) : unzipParts(format, bytes);
  const pictures = new PictureBudget(parts);
  const blocks = format === 'docx' ? wordBlocks(parts, pictures) : format === 'xlsx' ? excelBlocks(parts) : powerPointBlocks(parts, pictures);
  return { blocks, pictures: pictures.pictures() };
}
