/**
 * The design kit (#1488, #1495): the app's stylesheet and markup kept as searchable files, one kit
 * per build, a capture only adding to its build's kit, and copied into a task's drawing folder in
 * the two parts a save keeps and leaves out. Run against real folders on disk.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Session } from 'electron';
import { localArtifactFs, type ArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import {
  FRAGMENT_NAME, MAX_BUILD_KITS, ageText, chooseKitToCopy, copiedKitAnswer, copyKitInto, designKitLineFor, isAncestorOfHead, kitAnswer,
  listKitRecords, originKitKey, pageSlug, parseKitRecord, readKitRecord, withKitLock, withoutUnusedKit, writeDesignKit,
  type KitCapture, type KitKey, type KitRecord,
} from '../../src/main/artifacts/local/design-kit';
import { DESIGN_KIT_FOLDER } from '../../src/main/artifacts/local/kit-folders';
import { markupLines } from '../../src/main/artifacts/local/markup-lines';
import { isSerializedPage, kitFromPage, oneRulePerLine, type PageKit, type SerializedPage } from '../../src/main/artifacts/local/page-serializer';
import { CANVAS_SHEET_FILE, withCanvasSheet, writeCanvasSheet } from '../../src/main/artifacts/local/canvas-sheet';
import { readLocalSource } from '../../src/main/artifacts/local/artifact-source-files';
import { buildBriefMessage, buildEditMessage, buildNotesMessage, wireframeLine } from '../../src/main/artifacts/local/artifact-messages';
import { LocalArtifactRefusal, type ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { MAX_ARTIFACT_FILE_BYTES } from '../../src/shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../src/shared/types';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-test-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function pageKit(sheets: string | string[], fragments: (string | null)[] = []): PageKit {
  return {
    sheets: typeof sheets === 'string' ? [sheets] : sheets,
    page: '<!doctype html>\n<html\n><body\n><main class="board"\n>Board</main\n></body\n></html\n>',
    fragments,
    assets: new Map([['0123456789abcdef.woff2', Buffer.from('font bytes')]]),
  };
}

function capture(url: string, kit: PageKit, picks: KitCapture['picks']): KitCapture {
  return { url, kit, picks };
}

const COMMIT = `7d41e09${'a'.repeat(33)}`;
const KEY = '7d41e09';
const kitsRoot = () => path.join(root, '.kangentic', DESIGN_KIT_FOLDER);
const kitFolder = (key: string = KEY) => path.join(kitsRoot(), 'builds', key);
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8');
/** A served build's filing: its short sha is the key, and a dirty one would carry a hash after it. */
const buildTarget = (key: string = KEY, dirty = false): KitKey => ({ key, build: { commit: COMMIT, dirty } });
const newKitFs = () => localArtifactFs(root, DESIGN_KIT_FOLDER);

describe('markupLines', () => {
  it('breaks only inside tags, so taking the breaks out gives back the page byte for byte', () => {
    const html = '<!doctype html><html><head><style>a > b { color: red }</style></head><body><p class="a">One <b>two</b> three</p><img src="x.png" alt="a > b"><svg><path d="M0 0"/></svg><textarea>x > y</textarea><!-- a > b --></body></html>';
    const lines = markupLines(html);
    expect(lines.split('\n').length).toBeGreaterThan(10);
    expect(lines.replace(/\n(\/?>)/g, '$1')).toBe(html);
    // No break lands in text, in a style or textarea's raw text, in a quoted value or in a comment.
    expect(lines).toContain('>One <b');
    expect(lines).toContain('a > b { color: red }');
    expect(lines).toContain('alt="a > b"');
    expect(lines).toContain('x > y');
    expect(lines).toContain('<!-- a > b -->');
    // A self-closing tag keeps its slash against the angle bracket.
    expect(lines).toContain('<path d="M0 0"\n/>');
  });
});

describe('oneRulePerLine', () => {
  it('puts each rule on a line of its own and leaves a brace inside a string alone', () => {
    const css = '.a{color:red}.b{content:"}"}@media (width>1px){.c{color:blue}}';
    const lines = oneRulePerLine(css);
    expect(lines.split('\n').filter((line) => line.trim() !== '')).toEqual(['.a{color:red}', '.b{content:"}"}', '@media (width>1px){.c{color:blue}', '}']);
  });
});

describe('pageSlug', () => {
  it('names a page after its path and an app\'s hash route', () => {
    expect(pageSlug('http://localhost:5173/')).toBe('index');
    expect(pageSlug('http://localhost:5173/demo/stage.html')).toBe('demo-stage');
    expect(pageSlug('http://localhost:5173/#/settings/agents')).toBe('settings-agents');
    expect(pageSlug('not a url')).toBe('index');
  });
});

describe('writeDesignKit', () => {
  it('writes the stylesheet, the page, each fragment that matched and the record, and names one that did not', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const result = await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div class="card"\n>Card</div\n>', null]), [
      { name: 'card', selector: '.card' },
      { name: 'missing', selector: '.nothing' },
    ]), buildTarget(), new Date('2026-12-17T10:00:00.000Z'));
    expect(read(kitFolder(), 'styles.css')).toBe('.a{color:red}');
    expect(read(kitFolder(), 'pages', 'board.html')).toContain('<main class="board"');
    expect(read(kitFolder(), 'fragments', 'card.html')).toContain('<div class="card"');
    expect(fs.existsSync(path.join(kitFolder(), 'fragments', 'missing.html'))).toBe(false);
    expect(fs.readdirSync(path.join(kitFolder(), 'assets'))).toEqual(['0123456789abcdef.woff2']);
    expect(result.missed).toEqual([{ name: 'missing', selector: '.nothing' }]);
    // The agent is told, or it looks for a file that was never written.
    expect(kitAnswer(result, '/work/drawings/task', { kind: 'origin' })).toContain('Matched nothing on this page: missing (.nothing).');
    const record = parseKitRecord(fs.readFileSync(path.join(kitFolder(), 'kit.json')));
    expect(record).toMatchObject({
      key: KEY, url: 'http://localhost:5173/board', capturedAt: '2026-12-17T10:00:00.000Z', build: { commit: COMMIT, dirty: false },
      pages: { board: 'http://localhost:5173/board' }, fragments: { card: { selector: '.card', page: 'board' } },
    });
    expect(record?.sheets).toHaveLength(1);
  });

  it('merges two screens of one build: a new sheet is appended after the first\'s, a shared sheet is kept once, and both screens\' pages and fragments stay', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(['.a{color:red}', '.shared{x:1}'], ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget(), new Date('2026-12-17T10:00:00.000Z'));
    const second = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit(['.shared{x:1}', '.b{color:blue}'], ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]), buildTarget(), new Date('2026-12-17T10:05:00.000Z'));

    expect(read(kitFolder(), 'styles.css')).toBe('.a{color:red}\n.shared{x:1}\n.b{color:blue}');
    expect(second.addedSheets).toBe(1);
    expect(second.previous?.key).toBe(KEY);
    expect(second.record.sheets).toHaveLength(3);
    expect(fs.readdirSync(path.join(kitFolder(), 'pages')).sort()).toEqual(['board.html', 'settings.html']);
    expect(fs.readdirSync(path.join(kitFolder(), 'fragments')).sort()).toEqual(['card.html', 'tabs.html']);
    expect(second.record.pages).toEqual({ board: 'http://localhost:5173/board', settings: 'http://localhost:5173/settings' });
    expect(second.keptPages).toEqual(['board']);
    expect(second.keptFragments).toEqual(['card']);

    const answer = kitAnswer(second, '/work/drawings/task', { kind: 'origin' });
    expect(answer).toContain('Kept from earlier captures of this build: pages/board.html, fragments/card.html.');
    expect(answer).toContain('merged from 2 screens');
    // Every answer asks for sample text, and never carries a file's contents.
    expect(answer).toContain('sample text');
    expect(answer).not.toContain('color:blue');
  });

  it('adds nothing and rewrites no stylesheet when a second capture brings only sheets the kit holds', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(['.a{color:red}']), []), buildTarget());
    const writes: string[] = [];
    const counting: ArtifactFs = { ...kitFs, writeFile: async (filePath, bytes) => { writes.push(filePath); return kitFs.writeFile(filePath, bytes); } };
    const second = await writeDesignKit(counting, capture('http://localhost:5173/settings', pageKit(['.a{color:red}']), []), buildTarget());
    expect(second.addedSheets).toBe(0);
    expect(read(kitFolder(), 'styles.css')).toBe('.a{color:red}');
    expect(writes.filter((filePath) => filePath.endsWith('styles.css'))).toEqual([]);
  });

  it('keeps a sheet once when one capture brings the same text twice', async () => {
    const result = await writeDesignKit(newKitFs(), capture('http://localhost:5173/board', pageKit(['.a{}', '.a{}', '.b{}']), []), buildTarget());
    expect(read(kitFolder(), 'styles.css')).toBe('.a{}\n.b{}');
    expect(result.record.sheets).toHaveLength(2);
  });

  it('starts the stylesheet again from this page\'s sheets when the record\'s stylesheet is gone', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(['.a{}']), []), buildTarget());
    fs.rmSync(path.join(kitFolder(), 'styles.css'));
    const again = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit(['.b{}']), []), buildTarget());
    expect(read(kitFolder(), 'styles.css')).toBe('.b{}');
    expect(again.record.sheets).toHaveLength(1);
  });

  it('files another key in a folder of its own and leaves the first key\'s files as they were', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget(), new Date('2026-12-17T10:00:00.000Z'));
    const stylesBefore = fs.readFileSync(path.join(kitFolder(), 'styles.css'));
    const recordBefore = fs.readFileSync(path.join(kitFolder(), 'kit.json'));

    const other = await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:green}'), []), buildTarget('1234abc'), new Date('2026-12-17T11:00:00.000Z'));

    expect(other.previous).toBeNull();
    expect(read(kitFolder('1234abc'), 'styles.css')).toBe('.a{color:green}');
    expect(fs.existsSync(path.join(kitFolder('1234abc'), 'fragments', 'card.html'))).toBe(false);
    expect(fs.readFileSync(path.join(kitFolder(), 'styles.css'))).toEqual(stylesBefore);
    expect(fs.readFileSync(path.join(kitFolder(), 'kit.json'))).toEqual(recordBefore);
    expect((await listKitRecords(kitFs)).map((record) => record.key)).toEqual(['1234abc', KEY]);
  });

  it('refuses a key that is no plain folder name', async () => {
    await expect(writeDesignKit(newKitFs(), capture('http://localhost:5173/', pageKit('.a{}'), []), { key: '../x', build: null })).rejects.toThrow('plain folder name');
    expect(fs.existsSync(kitsRoot())).toBe(false);
  });

  it('removes the single kit #1488 kept at the folder\'s root on the first capture, once, and says so', async () => {
    const kitFs = newKitFs();
    fs.mkdirSync(path.join(kitsRoot(), 'pages'), { recursive: true });
    fs.writeFileSync(path.join(kitsRoot(), 'styles.css'), '.old{}');
    fs.writeFileSync(path.join(kitsRoot(), 'kit.json'), '{"url":"http://old/"}');
    fs.writeFileSync(path.join(kitsRoot(), 'pages', 'old.html'), 'old');

    const first = await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{}'), []), buildTarget());
    expect(first.legacyCleared).toBe(true);
    expect(fs.readdirSync(path.join(kitsRoot(), 'builds'))).toEqual([KEY]);
    expect(kitAnswer(first, '/work/drawings/task', { kind: 'origin' })).toContain('older single kit was removed');

    const second = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{}'), []), buildTarget());
    expect(second.legacyCleared).toBe(false);
    expect(kitAnswer(second, '/work/drawings/task', { kind: 'origin' })).not.toContain('older single kit');
  });

  it(`keeps the newest ${MAX_BUILD_KITS} builds' kits by capture time and removes the older ones`, async () => {
    const kitFs = newKitFs();
    const start = Date.parse('2026-12-17T10:00:00.000Z');
    const results = [];
    for (let index = 1; index <= MAX_BUILD_KITS + 1; index += 1) {
      results.push(await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(`.k${index}{}`), []), buildTarget(`build-${index}`), new Date(start + index * 60_000)));
    }
    expect(MAX_BUILD_KITS).toBe(6);
    expect(results.slice(0, MAX_BUILD_KITS).every((result) => result.pruned.length === 0)).toBe(true);
    expect(results[MAX_BUILD_KITS]?.pruned).toEqual(['build-1']);
    expect(fs.readdirSync(path.join(kitsRoot(), 'builds')).sort()).toEqual(['build-2', 'build-3', 'build-4', 'build-5', 'build-6', 'build-7']);
  });

  it('never prunes the kit it just wrote, however old its capture time says it is', async () => {
    const kitFs = newKitFs();
    const start = Date.parse('2026-12-17T10:00:00.000Z');
    for (let index = 1; index <= MAX_BUILD_KITS; index += 1) {
      await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(`.k${index}{}`), []), buildTarget(`build-${index}`), new Date(start + index * 60_000));
    }
    const oldest = await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.late{}'), []), buildTarget('build-late'), new Date(start - 86_400_000));
    expect(oldest.pruned).toEqual(['build-1']);
    expect(fs.existsSync(kitFolder('build-late'))).toBe(true);
  });

  it('keeps every asset an earlier capture of the build wrote, adds the new ones, and writes none twice', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{}'), []), buildTarget());
    const next = pageKit('.b{}');
    next.assets = new Map([['0123456789abcdef.woff2', Buffer.from('font bytes')], ['fedcba9876543210.woff2', Buffer.from('new font')]]);
    const writes: string[] = [];
    const counting: ArtifactFs = { ...kitFs, writeFile: async (filePath, bytes) => { writes.push(filePath); return kitFs.writeFile(filePath, bytes); } };
    const second = await writeDesignKit(counting, capture('http://localhost:5173/settings', next, []), buildTarget());
    expect(fs.readdirSync(path.join(kitFolder(), 'assets')).sort()).toEqual(['0123456789abcdef.woff2', 'fedcba9876543210.woff2']);
    expect(writes.filter((filePath) => filePath.endsWith('.woff2'))).toHaveLength(1);
    expect(second.assetCount).toBe(2);
  });

  it('a drawing folder\'s kit/styles.css only grows across two captures of one key: the first copy\'s bytes are a prefix of the second\'s', async () => {
    const kitFs = newKitFs();
    const drawings = localArtifactFs(root, 'drawings');
    const taskFolder = path.join(drawings.root, 'task-1');
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit(['.a{color:red}', '.shared{x:1}']), []), buildTarget());
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    const firstCopy = read(taskFolder, 'kit', 'styles.css');

    await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit(['.shared{x:1}', '.b{color:blue}']), []), buildTarget());
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    const secondCopy = read(taskFolder, 'kit', 'styles.css');

    expect(firstCopy).not.toBe('');
    expect(secondCopy.startsWith(firstCopy)).toBe(true);
    expect(secondCopy.length).toBeGreaterThan(firstCopy.length);
    expect(secondCopy).toContain('.b{color:blue}');
  });

  it('copies one key\'s kit and nothing of another\'s', async () => {
    const kitFs = newKitFs();
    const drawings = localArtifactFs(root, 'drawings');
    const taskFolder = path.join(drawings.root, 'task-1');
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.mine{}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    await writeDesignKit(kitFs, capture('http://localhost:5173/other', pageKit('.theirs{}'), []), buildTarget('9999999'));
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    expect(read(taskFolder, 'kit', 'styles.css')).toBe('.mine{}');
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
  });

  it('answers a record that sits in another key\'s folder as no record', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{}'), []), buildTarget());
    fs.mkdirSync(kitFolder('copied'), { recursive: true });
    fs.copyFileSync(path.join(kitFolder(), 'kit.json'), path.join(kitFolder('copied'), 'kit.json'));
    expect(await readKitRecord(kitFs, 'copied')).toBeNull();
    expect((await readKitRecord(kitFs, KEY))?.key).toBe(KEY);
    expect((await listKitRecords(kitFs)).map((record) => record.key)).toEqual([KEY]);
  });

  it('leaves a failed capture\'s record as it was, naming only files that exist', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    const before = fs.readFileSync(path.join(kitFolder(), 'kit.json'), 'utf8');
    const failing: ArtifactFs = {
      ...kitFs,
      writeFile: async (filePath, bytes) => {
        if (filePath.replace(/\\/g, '/').includes('/fragments/')) throw new Error('disk gone');
        return kitFs.writeFile(filePath, bytes);
      },
    };
    await expect(writeDesignKit(failing, capture('http://localhost:5173/settings', pageKit('.b{}', ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]), buildTarget())).rejects.toThrow('disk gone');
    const record = await readKitRecord(kitFs, KEY);
    expect(record).not.toBeNull();
    expect(fs.readFileSync(path.join(kitFolder(), 'kit.json'), 'utf8')).toBe(before);
    for (const slug of Object.keys(record?.pages ?? {})) expect(fs.existsSync(path.join(kitFolder(), 'pages', `${slug}.html`)), slug).toBe(true);
    for (const name of Object.keys(record?.fragments ?? {})) expect(fs.existsSync(path.join(kitFolder(), 'fragments', `${name}.html`)), name).toBe(true);
  });
});

describe('originKitKey', () => {
  it('names a page\'s origin by host and port, with the scheme\'s default port when the address has none', () => {
    expect(originKitKey('http://localhost:5173/board')).toBe('origin-localhost-5173');
    expect(originKitKey('http://app.test/x')).toBe('origin-app-test-80');
    expect(originKitKey('http://app.test:80/x')).toBe('origin-app-test-80');
    expect(originKitKey('https://App.Test/x')).toBe('origin-app-test-443');
    expect(originKitKey('https://app.test:443/')).toBe('origin-app-test-443');
    expect(originKitKey('https://app.test:8443/')).toBe('origin-app-test-8443');
    expect(originKitKey('not a url')).toBe('origin-page');
  });

  it('is a key writeDesignKit accepts and readKitRecord finds, with no build', async () => {
    await writeDesignKit(newKitFs(), capture('https://app.test/x', pageKit('.a{}'), []), { key: originKitKey('https://app.test/x'), build: null });
    const record = await readKitRecord(newKitFs(), 'origin-app-test-443');
    expect(record?.build).toBeNull();
  });
});

function kitRecord(key: string, capturedAt: string, commit: string | null, url = 'http://localhost:5173/board'): KitRecord {
  return { key, url, capturedAt, build: commit === null ? null : { commit, dirty: false }, sheets: [], pages: { board: url }, fragments: {} };
}

describe('chooseKitToCopy', () => {
  const served = kitRecord('served1', '2026-12-10T10:00:00.000Z', `1111111${'a'.repeat(33)}`);
  const newest = kitRecord('newest1', '2026-12-17T10:00:00.000Z', `2222222${'a'.repeat(33)}`);
  const middle = kitRecord('middle1', '2026-12-16T10:00:00.000Z', `3333333${'a'.repeat(33)}`);
  const origin = kitRecord('origin-app-test-80', '2026-12-18T10:00:00.000Z', null);
  const commitOf = (record: KitRecord): string => record.build?.commit ?? '';
  const onBranchFor = (...records: KitRecord[]) => async (commit: string) => records.some((record) => commitOf(record) === commit);

  it('takes the build served for the task first, even when it is older and another build is on the branch', async () => {
    const choice = await chooseKitToCopy([origin, newest, middle, served], 'served1', onBranchFor(newest));
    expect(choice).toEqual({ record: served, onBranch: true });
  });

  it('takes the newest kit of a commit on the task\'s branch, passing each build\'s commit to the check', async () => {
    const asked: string[] = [];
    const choice = await chooseKitToCopy([origin, newest, middle], null, async (commit) => { asked.push(commit); return commit === commitOf(middle); });
    expect(choice).toEqual({ record: middle, onBranch: true });
    // The origin kit has no commit to ask about, and the walk stops at the first match.
    expect(asked).toEqual([commitOf(newest), commitOf(middle)]);
  });

  it('falls to the newest build when none is on the branch, skipping an origin kit that is newer, and says it is off the branch', async () => {
    expect(await chooseKitToCopy([origin, newest, middle], null, onBranchFor())).toEqual({ record: newest, onBranch: false });
    // A served key that has no kit is no match either.
    expect(await chooseKitToCopy([origin, newest, middle], 'no-such-key', onBranchFor())).toEqual({ record: newest, onBranch: false });
  });

  it('takes an origin kit only when nothing else is there, and none for a project with no kit', async () => {
    expect(await chooseKitToCopy([origin], null, onBranchFor())).toEqual({ record: origin, onBranch: false });
    expect(await chooseKitToCopy([], null, onBranchFor())).toBeNull();
    expect(await chooseKitToCopy([], 'served1', onBranchFor())).toBeNull();
  });
});

describe('ageText', () => {
  it('says the largest whole unit, singular for one, and just now under a minute or in the future', () => {
    const now = new Date('2026-12-17T13:00:00.000Z');
    expect(ageText('2026-12-17T12:59:40.000Z', now)).toBe('just now');
    expect(ageText('2026-12-17T13:30:00.000Z', now)).toBe('just now');
    expect(ageText('2026-12-17T12:59:00.000Z', now)).toBe('1 minute ago');
    expect(ageText('2026-12-17T12:55:00.000Z', now)).toBe('5 minutes ago');
    expect(ageText('2026-12-17T11:00:00.000Z', now)).toBe('2 hours ago');
    expect(ageText('2026-12-14T13:00:00.000Z', now)).toBe('3 days ago');
  });
});

describe('the answers to a kit call', () => {
  const NOW = new Date('2026-12-24T13:05:00.000Z');
  const record = (build: KitRecord['build'], url = 'http://localhost:5173/board'): KitRecord => ({
    key: KEY, url, capturedAt: '2026-12-17T13:05:00.000Z', build, sheets: [], pages: { board: url, settings: url }, fragments: { card: { selector: '.card', page: 'board' } },
  });
  const clean = { commit: COMMIT, dirty: false };

  describe('copiedKitAnswer', () => {
    it('says how old the kit is, when it was captured and from what, with the build named by its short sha', () => {
      const answer = copiedKitAnswer({ record: record(clean), onBranch: true }, '/work/drawings/task', 2048, NOW);
      expect(answer).toContain('nothing was captured');
      expect(answer).toContain('into /work/drawings/task');
      expect(answer).toContain('It was captured 7 days ago (2026-12-17 13:05 UTC) from http://localhost:5173/board, a build of 7d41e09.');
      expect(answer).toContain('kit/styles.css (2 KB)');
      expect(answer).toContain('kit-markup/pages/board.html');
      expect(answer).toContain('kit-markup/pages/settings.html');
      expect(answer).toContain('kit-markup/fragments/card.html');
      expect(answer).toContain('sample text');
      expect(answer).not.toContain('not from this task');
    });

    it('names a build with uncommitted changes, and an origin kit by its address alone', () => {
      expect(copiedKitAnswer({ record: record({ commit: COMMIT, dirty: true }), onBranch: true }, '/d', null, NOW)).toContain('a build of 7d41e09 with uncommitted changes.');
      const origin = copiedKitAnswer({ record: record(null), onBranch: false }, '/d', null, NOW);
      expect(origin).toContain('from http://localhost:5173/board. If the screen');
      expect(origin).not.toContain('a build of');
      // An unknown size is left out rather than printed as 0.
      expect(origin).toContain('kit/styles.css\n');
    });

    it('adds the not-this-branch line only when the kit is not from the task\'s branch', () => {
      expect(copiedKitAnswer({ record: record(clean), onBranch: false }, '/d', 10, NOW)).toContain('It is not from this task\'s branch');
      expect(copiedKitAnswer({ record: record(clean), onBranch: true }, '/d', 10, NOW)).not.toContain('branch');
    });
  });

  describe('kitAnswer by source', () => {
    async function written() {
      return writeDesignKit(newKitFs(), capture('http://localhost:5173/board', pageKit('.secret-rule{}'), []), buildTarget());
    }

    it('says a served build is this task\'s, how long its server has run, and that the capture filed under that build', async () => {
      const answer = kitAnswer(await written(), '/d', { kind: 'served', startedAt: '2026-12-24T13:00:00.000Z' }, NOW);
      expect(answer).toContain('which Kangentic serves from this task\'s worktree (started 5 minutes ago), a build of 7d41e09 (this task\'s branch)');
      expect(answer).toContain('into /d');
      expect(answer).not.toContain('secret-rule');
    });

    it('says another task\'s served build is not this task\'s branch and that this task\'s own kit was not touched', async () => {
      const answer = kitAnswer(await written(), '/d', { kind: 'other-task' }, NOW);
      expect(answer).toContain('that Kangentic serves for another task, not this task\'s branch');
      expect(answer).toContain('never touched this task\'s kit');
    });

    it('says a page Kangentic did not serve has no known build and how to get one served', async () => {
      const answer = kitAnswer(await written(), '/d', { kind: 'origin' }, NOW);
      expect(answer).toContain('Kangentic did not serve this page');
      expect(answer).toContain('Name a serve command in kangentic.json');
      expect(answer).not.toContain('(started ');
      expect(answer).not.toContain('a build of');
    });
  });
});

describe('isAncestorOfHead', () => {
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

  it('is true for HEAD and an earlier commit of it, false for a commit off its history, an unknown sha and garbage', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
    const first = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'second');
    const head = git(repo, 'rev-parse', 'HEAD');
    const mainBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'side');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'side');
    const side = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', mainBranch);

    expect(await isAncestorOfHead(repo, first)).toBe(true);
    expect(await isAncestorOfHead(repo, head)).toBe(true);
    expect(await isAncestorOfHead(repo, first.slice(0, 7))).toBe(true);
    expect(await isAncestorOfHead(repo, side)).toBe(false);
    expect(await isAncestorOfHead(repo, '0'.repeat(40))).toBe(false);
    expect(await isAncestorOfHead(repo, 'not a commit')).toBe(false);
    expect(await isAncestorOfHead(path.join(root, 'no-such-folder'), first)).toBe(false);
  });
});

describe('copyKitInto', () => {
  it('puts what a board links in kit/ and the markup in kit-markup/, which a save leaves out', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    const drawings = localArtifactFs(root, 'drawings');
    const taskFolder = path.join(drawings.root, 'task-1');
    fs.mkdirSync(path.join(taskFolder, 'kit-markup', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit-markup', 'pages', 'stale.html'), 'old');
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    expect(read(taskFolder, 'kit', 'styles.css')).toBe('.a{color:red}');
    expect(fs.readdirSync(path.join(taskFolder, 'kit', 'assets'))).toEqual(['0123456789abcdef.woff2']);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
    expect(fs.existsSync(path.join(taskFolder, 'kit', 'kit.json'))).toBe(false);

    fs.writeFileSync(path.join(taskFolder, 'board.html'), '<link rel="stylesheet" href="kit/styles.css">');
    const saved = (await readLocalSource(taskFolder)).map((file) => file.path).sort();
    expect(saved).toEqual(['board.html', 'kit/assets/0123456789abcdef.woff2', 'kit/styles.css']);
  });
});

describe('withoutUnusedKit', () => {
  const file = (filePath: string, text = '') => ({ path: filePath, bytes: Buffer.from(text) });

  it('keeps the kit\'s stylesheet and what it or a board names, and leaves out a captured picture no board draws', () => {
    const kept = withoutUnusedKit([
      file('board.html', '<link rel="stylesheet" href="kit/styles.css"><img src="kit/assets/aaaa.svg">'),
      file('kit/styles.css', '@font-face{src:url("assets/bbbb.woff2")}'),
      file('kit/assets/aaaa.svg'),
      file('kit/assets/bbbb.woff2'),
      file('kit/assets/cccc.png'),
    ]).map((entry) => entry.path);
    expect(kept).toEqual(['board.html', 'kit/styles.css', 'kit/assets/aaaa.svg', 'kit/assets/bbbb.woff2']);
  });

  it('leaves the whole kit out when no board links its stylesheet', () => {
    const kept = withoutUnusedKit([
      file('report.html', '<h1>Report</h1>'),
      file('kit/styles.css', '@font-face{src:url("assets/bbbb.woff2")}'),
      file('kit/assets/bbbb.woff2'),
    ]).map((entry) => entry.path);
    expect(kept).toEqual(['report.html']);
  });
});

describe('the canvas sheet', () => {
  it('is written only when the copy in the folder differs', async () => {
    const drawings = localArtifactFs(root, 'drawings');
    const folder = path.join(drawings.root, 'task-1');
    const writes: string[] = [];
    const counting: ArtifactFs = { ...drawings, writeFile: async (filePath, bytes) => { writes.push(filePath); return drawings.writeFile(filePath, bytes); } };
    const sheet = await writeCanvasSheet(counting, folder);
    expect(writes).toEqual([sheet]);
    await writeCanvasSheet(counting, folder);
    expect(writes).toHaveLength(1);
    fs.writeFileSync(sheet, '/* changed */');
    await writeCanvasSheet(counting, folder);
    expect(writes).toHaveLength(2);
    expect(read(sheet)).toContain('kng-board');
  });

  it('is added to a save wherever a board links it and the folder holds none, and a copy of its own is kept', () => {
    const linked = withCanvasSheet([{ path: 'boards/a.html', bytes: Buffer.from(`<link rel="stylesheet" href="../${CANVAS_SHEET_FILE}?v=2">`) }]);
    expect(linked.map((file) => file.path)).toEqual(['boards/a.html', CANVAS_SHEET_FILE]);
    const own = { path: CANVAS_SHEET_FILE, bytes: Buffer.from('/* mine */') };
    expect(withCanvasSheet([{ path: 'a.html', bytes: Buffer.from(`<link href="${CANVAS_SHEET_FILE}">`) }, own])).toHaveLength(2);
    expect(withCanvasSheet([{ path: 'a.html', bytes: Buffer.from('<link href="https://example.com/kangentic-canvas.css">') }])).toHaveLength(1);
  });
});

describe('the wireframe line', () => {
  it('names each wireframe board by letter and title, and asks for a pick on one drawn real', () => {
    expect(wireframeLine([])).toBeNull();
    const line = wireframeLine([{ index: 0, title: 'Layout' }, { index: 2, title: 'Steps' }]);
    expect(line).toContain('Boards A "Layout" and C "Steps" are wireframes.');
    expect(line).toContain('draw the pick real in this version');
  });

  it('reads one board in the singular and several as a list with "and" before the last', () => {
    expect(wireframeLine([{ index: 0, title: 'Layout' }])?.startsWith('Board A "Layout" is a wireframe.')).toBe(true);
    expect(wireframeLine([{ index: 0, title: 'x' }, { index: 1, title: 'y' }, { index: 3, title: 'z' }])?.startsWith('Boards A "x", B "y" and D "z" are wireframes.')).toBe(true);
  });
});

const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('FRAGMENT_NAME', () => {
  it('accepts a plain name up to 48 characters and refuses anything that is no safe file stem or is a Windows device name', () => {
    for (const name of ['task-card', 'a', 'a'.repeat(48), 'console', 'com10', 'lpt10']) expect(FRAGMENT_NAME.test(name), name).toBe(true);
    for (const name of ['a'.repeat(49), '-a', 'a/b', 'a.b', '../x', 'Card', '', 'con', 'nul', 'aux', 'prn', 'com1', 'lpt9']) expect(FRAGMENT_NAME.test(name), name).toBe(false);
  });
});

describe('pageSlug and Windows device names', () => {
  it('gives a page at a device name a -page suffix and leaves a longer name alone', () => {
    expect(pageSlug('http://localhost:5173/con')).toBe('con-page');
    expect(pageSlug('http://localhost:5173/aux/')).toBe('aux-page');
    expect(pageSlug('http://localhost:5173/console')).toBe('console');
  });
});

describe('parseKitRecord', () => {
  const valid: KitRecord = {
    key: KEY, url: 'http://localhost:5173/', capturedAt: '2026-12-17T10:00:00.000Z', build: { commit: COMMIT, dirty: true },
    sheets: [{ hash: 'abc', source: 'http://localhost:5173/' }],
    pages: { index: 'http://localhost:5173/' }, fragments: { card: { selector: '.card', page: 'index' } },
  };
  const parse = (value: unknown) => parseKitRecord(Buffer.from(JSON.stringify(value)));

  it('round-trips a valid record, one of a build and one of an origin', () => {
    expect(parse(valid)).toEqual(valid);
    const origin = { ...valid, key: 'origin-localhost-5173', build: null };
    expect(parse(origin)).toEqual(origin);
  });

  it('returns null for a key that is missing or is no plain folder name', () => {
    const { key: _omitted, ...withoutKey } = valid;
    expect(parse(withoutKey)).toBeNull();
    for (const key of ['../x', 'a/b', 'A', '', '-a', 4]) expect(parse({ ...valid, key }), String(key)).toBeNull();
  });

  it('returns null for a build that is missing, has a commit that is no sha, or has a dirty flag that is no boolean', () => {
    const { build: _omitted, ...withoutBuild } = valid;
    expect(parse(withoutBuild)).toBeNull();
    for (const commit of ['zzzzzzz', 'abc12', 'abc1234; rm', 7, '']) expect(parse({ ...valid, build: { commit, dirty: false } }), String(commit)).toBeNull();
    expect(parse({ ...valid, build: { commit: COMMIT, dirty: 'yes' } })).toBeNull();
    expect(parse({ ...valid, build: { commit: COMMIT } })).toBeNull();
    expect(parse({ ...valid, build: 'main' })).toBeNull();
  });

  it('returns null for no bytes, bytes that are no JSON, a non-object, and each field of the wrong shape', () => {
    expect(parseKitRecord(null)).toBeNull();
    expect(parseKitRecord(Buffer.from('not json {'))).toBeNull();
    expect(parse([valid])).toBeNull();
    const { sheets: _omitted, ...withoutSheets } = valid;
    expect(parse(withoutSheets)).toBeNull();
    expect(parse({ ...valid, sheets: [{ hash: 'abc' }] })).toBeNull();
    expect(parse({ ...valid, sheets: 'x' })).toBeNull();
    expect(parse({ ...valid, pages: { index: 4 } })).toBeNull();
    expect(parse({ ...valid, fragments: { card: 'x' } })).toBeNull();
    expect(parse({ ...valid, fragments: { card: { selector: '.card' } } })).toBeNull();
  });

  it('returns null for a pages or fragments key that is no plain file stem', () => {
    expect(parse({ ...valid, pages: { '../x': 'u' } })).toBeNull();
    expect(parse({ ...valid, pages: { A: 'u' } })).toBeNull();
    expect(parse({ ...valid, fragments: { '../x': { selector: 's', page: 'p' } } })).toBeNull();
    expect(parse({ ...valid, fragments: { A: { selector: 's', page: 'p' } } })).toBeNull();
  });
});

describe('writeDesignKit edge cases', () => {
  const board = 'http://localhost:5173/board';

  it('starts the build\'s record again from this capture when its kit.json does not parse, and copies none of the files left from before', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    fs.mkdirSync(path.join(kitFolder(), 'pages'), { recursive: true });
    fs.writeFileSync(path.join(kitFolder(), 'pages', 'old.html'), 'old');
    fs.writeFileSync(path.join(kitFolder(), 'kit.json'), 'garbage {');
    const result = await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}'), []), buildTarget());
    expect(result.previous).toBeNull();
    expect(Object.keys(result.record.pages)).toEqual(['board']);
    const drawings = localArtifactFs(root, 'drawings');
    const taskFolder = path.join(drawings.root, 'task-1');
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
  });

  it('refuses a fragment or a stylesheet past the file limit and writes nothing', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const tooLarge = 'a'.repeat(MAX_ARTIFACT_FILE_BYTES + 1);
    await expect(writeDesignKit(kitFs, capture(board, pageKit('.a{}', [tooLarge]), [{ name: 'big', selector: '.big' }]), buildTarget())).rejects.toBeInstanceOf(LocalArtifactRefusal);
    await expect(writeDesignKit(kitFs, capture(board, pageKit(tooLarge), []), buildTarget())).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(fs.existsSync(path.join(kitFolder(), 'kit.json'))).toBe(false);
    expect(fs.existsSync(path.join(kitFolder(), 'styles.css'))).toBe(false);
  });

  it('refuses a stylesheet that only grows past the limit by appending, leaving the kit as it was', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const nearLimit = 'a'.repeat(MAX_ARTIFACT_FILE_BYTES - 10);
    await writeDesignKit(kitFs, capture(board, pageKit(nearLimit), []), buildTarget());
    const before = fs.readFileSync(path.join(kitFolder(), 'styles.css'));
    await expect(writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.b{color:blue;margin:0}'), []), buildTarget())).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(fs.readFileSync(path.join(kitFolder(), 'styles.css'))).toEqual(before);
    expect(fs.existsSync(path.join(kitFolder(), 'pages', 'settings.html'))).toBe(false);
  }, 30_000);

  it('leaves the header\'s own comment end as the only one in a fragment whose selector holds one', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}', ['<div>x</div>']), [{ name: 'tricky', selector: 'a[title="-->"]' }]), buildTarget());
    const fragment = read(kitFolder(), 'fragments', 'tricky.html');
    expect(fragment.split('-->')).toHaveLength(2);
    expect(fragment.trimEnd().endsWith('</div>')).toBe(true);
  });

  it('reports the earlier page and fragment as kept, and not the ones it just took', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    const second = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{}', ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]), buildTarget());
    expect(second.keptPages).toEqual(['board']);
    expect(second.keptFragments).toEqual(['card']);
  });

  it('replaces a fragment of the same name from the later capture and does not call it kept', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}', ['<div>Old card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    const second = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{}', ['<div>New card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    expect(second.keptFragments).toEqual([]);
    expect(read(kitFolder(), 'fragments', 'card.html')).toContain('New card');
    expect(second.record.fragments.card?.page).toBe('settings');
  });
});

describe('copyKitInto edge cases', () => {
  const board = 'http://localhost:5173/board';
  const assetName = '0123456789abcdef.woff2';

  async function captured() {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]), buildTarget());
    const drawings = localArtifactFs(root, 'drawings');
    return { kitFs, drawings, taskFolder: path.join(drawings.root, 'task-1') };
  }

  it('copies only the pages and fragments kit.json names', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    fs.writeFileSync(path.join(kitFolder(), 'pages', 'stray.html'), 'stray page');
    fs.writeFileSync(path.join(kitFolder(), 'fragments', 'stray.html'), 'stray fragment');
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'fragments'))).toEqual(['card.html']);
  });

  it('does not write an asset the drawing folder already holds, and copies again when it holds one the kit lost', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    const assetWrites: string[] = [];
    const counting: ArtifactFs = {
      ...drawings,
      writeFile: async (filePath, bytes) => {
        if (filePath.endsWith(assetName)) assetWrites.push(filePath);
        return drawings.writeFile(filePath, bytes);
      },
    };
    await copyKitInto(kitFs, KEY, counting, taskFolder);
    expect(assetWrites).toHaveLength(1);
    await copyKitInto(kitFs, KEY, counting, taskFolder);
    expect(assetWrites).toHaveLength(1);

    fs.writeFileSync(path.join(taskFolder, 'kit', 'assets', 'gone.woff2'), 'lost from the kit');
    await copyKitInto(kitFs, KEY, counting, taskFolder);
    expect(fs.readdirSync(path.join(taskFolder, 'kit', 'assets'))).toEqual([assetName]);
    expect(assetWrites).toHaveLength(2);
  });

  it('keeps a file the agent put in kit/ and replaces kit-markup/ whole', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    fs.mkdirSync(path.join(taskFolder, 'kit'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit', 'mine.png'), 'mine');
    fs.mkdirSync(path.join(taskFolder, 'kit-markup'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit-markup', 'old.txt'), 'old');
    await copyKitInto(kitFs, KEY, drawings, taskFolder);
    expect(read(taskFolder, 'kit', 'mine.png')).toBe('mine');
    expect(fs.existsSync(path.join(taskFolder, 'kit-markup', 'old.txt'))).toBe(false);
    expect(fs.existsSync(path.join(taskFolder, 'kit', 'styles.css'))).toBe(true);
  });
});

describe('withKitLock', () => {
  it('runs two calls on one kit one after the other, and runs the second after the first failed', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = withKitLock(kitFs, () => new Promise<void>((resolve) => {
      events.push('first-start');
      releaseFirst = () => { events.push('first-end'); resolve(); };
    }));
    const second = withKitLock(localArtifactFs(root, DESIGN_KIT_FOLDER), async () => { events.push('second-start'); });
    await flush();
    expect(events).toEqual(['first-start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);

    const failing = withKitLock(kitFs, async () => { throw new Error('boom'); });
    const after = withKitLock(kitFs, async () => 'ran');
    await expect(failing).rejects.toThrow('boom');
    await expect(after).resolves.toBe('ran');
  });

  it('runs calls on two different kits at the same time', async () => {
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-other-'));
    try {
      const events: string[] = [];
      let releaseFirst: () => void = () => undefined;
      const first = withKitLock(localArtifactFs(root, DESIGN_KIT_FOLDER), () => new Promise<void>((resolve) => { events.push('first-start'); releaseFirst = resolve; }));
      const second = withKitLock(localArtifactFs(otherRoot, DESIGN_KIT_FOLDER), async () => { events.push('second-start'); });
      await flush();
      expect(events).toEqual(['first-start', 'second-start']);
      releaseFirst();
      await Promise.all([first, second]);
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe('withoutUnusedKit edge cases', () => {
  const file = (filePath: string, text = '') => ({ path: filePath, bytes: Buffer.from(text) });
  const paths = (files: readonly ArtifactFileInput[]) => files.map((entry) => entry.path);

  it('links the kit from a CSS board, and from a nested board through ../', () => {
    expect(paths(withoutUnusedKit([file('board.css', '@import "kit/styles.css";'), file('kit/styles.css', 'a{}')]))).toEqual(['board.css', 'kit/styles.css']);
    expect(paths(withoutUnusedKit([file('boards/a.html', '<link rel="stylesheet" href="../kit/styles.css">'), file('kit/styles.css', 'a{}')]))).toEqual(['boards/a.html', 'kit/styles.css']);
  });

  it('drops an asset named only inside a longer asset name', () => {
    const kept = withoutUnusedKit([
      file('board.html', '<link href="kit/styles.css"><img src="kit/assets/aa.png">'),
      file('kit/styles.css', 'a{}'),
      file('kit/assets/aa.png'),
      file('kit/assets/a.png'),
    ]);
    expect(paths(kept)).toEqual(['board.html', 'kit/styles.css', 'kit/assets/aa.png']);
  });

  it('keeps a kit asset with no bytes when a board names it, and drops it when none does', () => {
    const copied = (filePath: string): ArtifactFileInput => ({ path: filePath, copyFrom: { place: 'local', path: `/mock/${filePath}`, size: 10 } });
    const named = withoutUnusedKit([file('board.html', '<link href="kit/styles.css"><img src="kit/assets/clip.png">'), file('kit/styles.css'), copied('kit/assets/clip.png')]);
    expect(paths(named)).toContain('kit/assets/clip.png');
    const unnamed = withoutUnusedKit([file('board.html', '<link href="kit/styles.css">'), file('kit/styles.css'), copied('kit/assets/clip.png')]);
    expect(paths(unnamed)).not.toContain('kit/assets/clip.png');
  });
});

describe('withCanvasSheet links', () => {
  const html = (filePath: string, href: string) => ({ path: filePath, bytes: Buffer.from(`<link rel="stylesheet" href="${href}">`) });

  it('adds nothing for a link that climbs out of the folder or starts at the root', () => {
    expect(withCanvasSheet([html('a.html', `../../${CANVAS_SHEET_FILE}`)])).toHaveLength(1);
    expect(withCanvasSheet([html('a.html', `/${CANVAS_SHEET_FILE}`)])).toHaveLength(1);
  });

  it('adds the sheet beside the folder a nested board links it in, and nothing for a link in a non-HTML file', () => {
    const added = withCanvasSheet([html('boards/a.html', `other/${CANVAS_SHEET_FILE}`)]);
    expect(added.map((entry) => entry.path)).toEqual(['boards/a.html', `boards/other/${CANVAS_SHEET_FILE}`]);
    expect(withCanvasSheet([{ path: 'notes.txt', bytes: Buffer.from(`href="${CANVAS_SHEET_FILE}"`) }])).toHaveLength(1);
  });
});

describe('the messages that carry the kit and the wireframes', () => {
  const artifact: LocalArtifact = {
    id: 'art-1', taskId: 'task-1', name: 'Board', kind: 'canvas', original: null,
    versions: [{ number: 1, savedAt: '2026-12-17T10:00:00.000Z', bytes: 1 }], nextVersion: 2,
    createdAt: '2026-12-17T10:00:00.000Z', updatedAt: '2026-12-17T10:00:00.000Z',
  };

  it('puts both lines in a notes message', () => {
    const message = buildNotesMessage(artifact, 1, [{ number: 1, text: 'Make it wider', board: null }], null, {
      wireframeBoards: [{ index: 1, title: 'Layout' }], designKit: 'KIT LINE FOR THE PROJECT',
    });
    expect(message).toContain('Board B "Layout" is a wireframe.');
    expect(message).toContain('KIT LINE FOR THE PROJECT');
  });

  it('names the kit in the message that asks for a first version from an Original', () => {
    expect(buildEditMessage(artifact, [], null, { designKit: 'KIT LINE FOR THE PROJECT' })).toContain('KIT LINE FOR THE PROJECT');
  });

  it('leads a brief message with the kit line', () => {
    expect(buildBriefMessage('Hello', { designKit: 'KIT LINE FOR THE PROJECT' })).toBe('KIT LINE FOR THE PROJECT\n\nHello');
    expect(buildBriefMessage('Hello')).toBe('Hello');
  });
});

describe('designKitLineFor', () => {
  it('names the page and the capture date for a project with a kit, and gives null for none', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture('http://localhost:5173/older', pageKit('.a{}'), []), buildTarget('1111111'), new Date('2026-12-16T10:00:00.000Z'));
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{}'), []), buildTarget(), new Date('2026-12-17T10:00:00.000Z'));
    const line = await designKitLineFor(root);
    // It names the newest kit: its page, its day and the build's short sha.
    expect(line).toContain('http://localhost:5173/board');
    expect(line).not.toContain('/older');
    expect(line).not.toContain('1111111');
    expect(line).toContain('2026-12-17 at 10:00 UTC');
    expect(line).toContain('a build of 7d41e09');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-bare-'));
    try {
      expect(await designKitLineFor(bare)).toBeNull();
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
    expect(await designKitLineFor(null)).toBeNull();
    expect(await designKitLineFor(undefined)).toBeNull();
  });
});

describe('markupLines with several raw-text blocks', () => {
  it('keeps the text of each style and script block unbroken, the second and later ones too', () => {
    const html = '<style>a > b{}</style><p>x</p><style>c > d{}</style><script>if (a < b && c > d) {}</script>';
    const lines = markupLines(html);
    expect(lines).toContain('a > b{}');
    expect(lines).toContain('c > d{}');
    expect(lines).toContain('if (a < b && c > d) {}');
    expect(lines.replace(/\n(\/?>)/g, '$1')).toBe(html);
  });
});

function serializedPage(overrides: Partial<SerializedPage> = {}): SerializedPage {
  return {
    html: '<html><body><p>Hi</p></body></html>', images: [], styles: [], attributeStyles: [], base: 'https://app.test/', loaded: null,
    fontRanges: [], title: 'App', width: 1000, ...overrides,
  };
}

describe('isSerializedPage fragments', () => {
  it('accepts fragments that are absent or strings and nulls, and refuses any other shape', () => {
    expect(isSerializedPage(serializedPage())).toBe(true);
    expect(isSerializedPage(serializedPage({ fragments: [null, 'a'] }))).toBe(true);
    expect(isSerializedPage({ ...serializedPage(), fragments: 'x' })).toBe(false);
    expect(isSerializedPage({ ...serializedPage(), fragments: [1] })).toBe(false);
  });
});

describe('review fixes', () => {
  const board = 'http://localhost:5173/board';
  const settings = 'http://localhost:5173/settings';
  const writeLegacyRootKit = () => {
    fs.mkdirSync(path.join(kitsRoot(), 'pages'), { recursive: true });
    fs.writeFileSync(path.join(kitsRoot(), 'styles.css'), '.old{}');
    fs.writeFileSync(path.join(kitsRoot(), 'kit.json'), '{"url":"http://old/"}');
    fs.writeFileSync(path.join(kitsRoot(), 'pages', 'old.html'), 'old');
  };

  it('appends a new sheet whose text sits inside a sheet the build already holds, and does not take it for already there', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture(board, pageKit(['.a{color:red}.b{color:blue}']), []), buildTarget());
    const second = await writeDesignKit(kitFs, capture(settings, pageKit(['.a{color:red}']), []), buildTarget());
    expect(second.addedSheets).toBe(1);
    expect(second.record.sheets).toHaveLength(2);
    expect(read(kitFolder(), 'styles.css').split('\n')).toEqual(['.a{color:red}.b{color:blue}', '.a{color:red}']);
  });

  it('leaves a legacy root kit in place when a capture is refused for size', async () => {
    writeLegacyRootKit();
    const oversizedPage: PageKit = { ...pageKit('.a{}'), page: 'a'.repeat(MAX_ARTIFACT_FILE_BYTES + 1) };
    await expect(writeDesignKit(newKitFs(), capture(board, oversizedPage, []), buildTarget())).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(fs.existsSync(path.join(kitsRoot(), 'kit.json'))).toBe(true);
    expect(fs.existsSync(path.join(kitsRoot(), 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(kitsRoot(), 'pages', 'old.html'))).toBe(true);
  });

  it('does not look for the legacy root kit again in a build that already has a kit, and still clears it for a build with none', async () => {
    const kitFs = newKitFs();
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}'), []), buildTarget());
    fs.writeFileSync(path.join(kitsRoot(), 'kit.json'), '{"url":"http://old/"}');
    const again = await writeDesignKit(kitFs, capture(settings, pageKit('.a{}'), []), buildTarget());
    expect(again.legacyCleared).toBe(false);
    expect(fs.existsSync(path.join(kitsRoot(), 'kit.json'))).toBe(true);

    const other = await writeDesignKit(kitFs, capture(board, pageKit('.b{}'), []), buildTarget('1234abc'));
    expect(other.legacyCleared).toBe(true);
    expect(fs.existsSync(path.join(kitsRoot(), 'kit.json'))).toBe(false);
  });

  it('prunes a build folder with a valid key and no readable kit.json, and never the folder being written', async () => {
    const kitFs = newKitFs();
    fs.mkdirSync(path.join(kitFolder('interrupted'), 'pages'), { recursive: true });
    fs.writeFileSync(path.join(kitFolder('interrupted'), 'pages', 'half.html'), 'half');
    fs.mkdirSync(kitFolder('garbled'), { recursive: true });
    fs.writeFileSync(path.join(kitFolder('garbled'), 'kit.json'), 'garbage {');
    const result = await writeDesignKit(kitFs, capture(board, pageKit('.a{}'), []), buildTarget());
    expect([...result.pruned].sort()).toEqual(['garbled', 'interrupted']);
    expect(fs.existsSync(kitFolder('interrupted'))).toBe(false);
    expect(fs.existsSync(kitFolder('garbled'))).toBe(false);
    expect(fs.existsSync(path.join(kitFolder(), 'kit.json'))).toBe(true);
    expect(result.pruned).not.toContain(KEY);
  });

  it('refuses a Windows device name as a build key, and still accepts a longer name that starts with one', async () => {
    for (const key of ['con', 'nul', 'com1', 'lpt9']) {
      await expect(writeDesignKit(newKitFs(), capture(board, pageKit('.a{}'), []), { key, build: null }), key).rejects.toThrow('plain folder name');
    }
    expect(fs.existsSync(kitsRoot())).toBe(false);
    const record = kitRecord('aux', '2026-12-17T10:00:00.000Z', null);
    expect(parseKitRecord(Buffer.from(JSON.stringify(record)))).toBeNull();
    const longer = kitRecord('console-1', '2026-12-17T10:00:00.000Z', null);
    expect(parseKitRecord(Buffer.from(JSON.stringify(longer)))?.key).toBe('console-1');
    await writeDesignKit(newKitFs(), capture(board, pageKit('.a{}'), []), { key: 'console-1', build: null });
    expect((await readKitRecord(newKitFs(), 'console-1'))?.key).toBe('console-1');
  });

  it('refuses a record whose capture time is no date, and never prints NaN for an age', () => {
    const record = kitRecord('7d41e09', 'yesterday', null);
    expect(parseKitRecord(Buffer.from(JSON.stringify(record)))).toBeNull();
    expect(ageText('not a date', new Date('2026-12-17T13:00:00.000Z'))).not.toContain('NaN');
  });

  it('asks every branch check before any answers, and still picks the newest on-branch kit by record order', async () => {
    const newer = kitRecord('newer01', '2026-12-17T10:00:00.000Z', `2222222${'a'.repeat(33)}`);
    const older = kitRecord('older01', '2026-12-16T10:00:00.000Z', `3333333${'a'.repeat(33)}`);
    const resolvers = new Map<string, () => void>();
    const asked: string[] = [];
    const onBranch = (commit: string): Promise<boolean> => {
      asked.push(commit);
      return new Promise<boolean>((resolve) => { resolvers.set(commit, () => resolve(true)); });
    };
    const pending = chooseKitToCopy([newer, older], null, onBranch);
    // Both checks are started in the same tick, before either one has answered.
    expect(asked).toEqual([newer.build?.commit, older.build?.commit]);
    // The older record answers first, the newer one last.
    resolvers.get(older.build?.commit ?? '')?.();
    await flush();
    resolvers.get(newer.build?.commit ?? '')?.();
    expect(await pending).toEqual({ record: newer, onBranch: true });
  });
});

describe('kitFromPage assets and sheets', () => {
  const jar = (files: Record<string, { type: string; body: string }>) => ({
    fetch: async (address: string) => {
      const found = files[address];
      return found ? new Response(found.body, { headers: { 'content-type': found.type } }) : new Response('', { status: 404 });
    },
  }) as unknown as Session;

  it('names a file of unknown type by its address\'s extension when known and .bin otherwise, and keeps one asset for the same bytes', async () => {
    const octet = 'application/octet-stream';
    const kit = await kitFromPage(jar({
      'https://app.test/font.woff2': { type: octet, body: 'font bytes' },
      'https://app.test/copy/font.woff2': { type: octet, body: 'font bytes' },
      'https://app.test/blob.dat': { type: octet, body: 'other bytes' },
    }), serializedPage({
      styles: [{ css: '@font-face{src:url(font.woff2)}.a{background:url(copy/font.woff2)}.b{background:url(blob.dat)}', base: 'https://app.test/', conditions: [], root: 0 }],
    }));
    const names = [...kit.assets.keys()];
    expect(names).toHaveLength(2);
    expect(names.filter((name) => name.endsWith('.woff2'))).toHaveLength(1);
    expect(names.filter((name) => name.endsWith('.bin'))).toHaveLength(1);
  });

  it('leaves a shadow root\'s style out of kit.sheets and keeps the page\'s own', async () => {
    const kit = await kitFromPage(jar({}), serializedPage({
      styles: [
        { css: '.page-rule{color:red}', base: 'https://app.test/', conditions: [], root: 0 },
        { css: '.shadow-rule{color:blue}', base: 'https://app.test/', conditions: [], root: 1 },
      ],
    }));
    const styles = kit.sheets.join('\n');
    expect(styles).toContain('.page-rule');
    expect(styles).not.toContain('.shadow-rule');
  });
});
