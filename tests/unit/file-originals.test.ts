/**
 * Any file as an artifact (#1370 [42]): the dropped-file Original and a single
 * file an agent saves both go through convertFile, so no type is refused and
 * each comes back as the file itself plus a page the viewer opens.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { convertFile, convertFileAt, decodeText, formatFileSize, parseDelimited, safeFileName, MAX_DRAWN_FILE_BYTES, MAX_TABLE_ROWS, MAX_TEXT_CHARACTERS } from '../../src/main/artifacts/local/file-originals';
import { requestedRange } from '../../src/main/artifacts/local/artifact-server';

function pageOf(converted: ReturnType<typeof convertFile>): string {
  const page = converted.files.find((file) => file.path === 'index.html');
  if (!page) throw new Error('no index.html');
  return page.bytes.toString('utf8');
}

describe('convertFile', () => {
  it('keeps the file first, so the store records it as the Original file', () => {
    const converted = convertFile('clip.mp4', Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]));
    expect(converted.kind).toBe('video');
    expect(converted.files.map((file) => file.path)).toEqual(['clip.mp4', 'index.html']);
    expect(pageOf(converted)).toContain('<video src="clip.mp4" controls');
  });

  it('plays audio, and falls back to the card when the browser cannot', () => {
    const converted = convertFile('Voice memo.m4a', Buffer.from('audio'));
    expect(converted.kind).toBe('audio');
    const page = pageOf(converted);
    expect(page).toContain('<audio src="Voice%20memo.m4a"');
    expect(page).toContain('id="file-card" hidden');
  });

  it('draws Markdown with GitHub tables, and shows raw HTML in it as text', () => {
    const markdown = '# Plan\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n';
    const page = pageOf(convertFile('PLAN.md', Buffer.from(markdown)));
    expect(page).toContain('<h1>Plan</h1>');
    expect(page).toContain('<td>2</td>');
    expect(page).not.toContain('<script>alert');
    expect(page).toContain('&lt;script&gt;');
    expect(page).not.toContain('href="javascript:');
  });

  it('shows text and code as escaped text, and pretty-prints JSON', () => {
    const code = convertFile('main.ts', Buffer.from('const a = 1 < 2 && "x";'));
    expect(code.kind).toBe('text');
    expect(pageOf(code)).toContain('const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;');
    expect(pageOf(convertFile('data.json', Buffer.from('{"a":[1,2]}')))).toContain('{\n  &quot;a&quot;: [\n    1,');
    expect(pageOf(convertFile('broken.json', Buffer.from('{"a":')))).toContain('{&quot;a&quot;:');
  });

  it('draws CSV and TSV as a table, quoted fields included', () => {
    const csv = pageOf(convertFile('people.csv', Buffer.from('name,note\r\nAda,"says ""hi"", twice"\r\nBo,"two\nlines"\r\n')));
    expect(csv).toContain('<th>name</th><th>note</th>');
    expect(csv).toContain('<td>says &quot;hi&quot;, twice</td>');
    expect(csv).toContain('<td>two\nlines</td>');
    expect(pageOf(convertFile('a.tsv', Buffer.from('x\ty\n1\t2\n')))).toContain('<td>1</td><td>2</td>');
  });

  it('shows a card for a binary file of a type nothing draws', () => {
    const converted = convertFile('model.bin', Buffer.from([0x00, 0x01, 0x02, 0xff]));
    expect(converted.kind).toBe('file');
    const page = pageOf(converted);
    expect(page).toContain('<div class="sheet">bin</div>');
    expect(page).toContain('<div class="name">model.bin</div>');
    expect(page).toContain('4 B');
  });

  it('keeps HTML as the page itself, and never lets a file take the page or manifest name', () => {
    expect(convertFile('index.htm', Buffer.from('<p>')).files.map((file) => file.path)).toEqual(['index.html']);
    expect(convertFile('canvas.json', Buffer.from('{}')).files[0].path).toBe('original-canvas.json');
    expect(convertFile('../../evil.txt', Buffer.from('x')).files[0].path).toBe('evil.txt');
  });

  it('escapes a hostile file name everywhere it is written', () => {
    const page = pageOf(convertFile('<img onerror=x>.bin', Buffer.from([0])));
    expect(page).not.toContain('<img onerror');
  });
});

describe('convertFileAt, a file named by its path', () => {
  const at = (fileName: string, size: number, bytes?: Buffer) => {
    let reads = 0;
    const copyFrom = { place: 'local' as const, path: `/mock/source/${fileName}`, size };
    const file = {
      fileName,
      copyFrom,
      readBytes: async () => {
        reads += 1;
        if (!bytes) throw new Error('this file was not to be read');
        return bytes;
      },
    };
    return { file, copyFrom, reads: () => reads };
  };

  it('copies a video of any size beside its page, never reading it', async () => {
    const video = at('demo.mp4', 3 * 1024 * 1024 * 1024);
    const converted = await convertFileAt(video.file);
    expect(converted.kind).toBe('video');
    expect(converted.files[0]).toEqual({ path: 'demo.mp4', copyFrom: video.copyFrom });
    expect(converted.files[1].path).toBe('index.html');
    expect(video.reads()).toBe(0);
  });

  it('copies an HTML file as the page itself, never reading it', async () => {
    const page = at('report.html', 10);
    expect((await convertFileAt(page.file)).files).toEqual([{ path: 'index.html', copyFrom: page.copyFrom }]);
    expect(page.reads()).toBe(0);
  });

  it('draws a small text file from its bytes, and still copies the file itself', async () => {
    const text = Buffer.from('a,b\n1,2\n');
    const csv = at('data.csv', text.length, text);
    const converted = await convertFileAt(csv.file);
    expect(csv.reads()).toBe(1);
    expect(converted).toEqual({ ...convertFile('data.csv', text), files: convertFile('data.csv', text).files.map((entry) => (entry.path === 'data.csv' ? { path: 'data.csv', copyFrom: csv.copyFrom } : entry)) });
  });

  it('keeps a file too large to draw beside its card, never reading it', async () => {
    const log = at('build.log', MAX_DRAWN_FILE_BYTES + 1);
    const converted = await convertFileAt(log.file);
    expect(log.reads()).toBe(0);
    expect(converted.kind).toBe('file');
    expect(converted.files[0]).toEqual({ path: 'build.log', copyFrom: log.copyFrom });
    const office = await convertFileAt(at('deck.pptx', MAX_DRAWN_FILE_BYTES + 1).file);
    expect(office.kind).toBe('document');
    expect(office.readable).toBeUndefined();
  });
});

describe('a Jupyter notebook', () => {
  const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: 'python' } },
    cells: [
      { cell_type: 'markdown', metadata: {}, source: ['# Load\n', 'Reads **sales**.'] },
      {
        cell_type: 'code', execution_count: 3, metadata: {}, source: 'df = load()\ndf.head()',
        outputs: [
          { output_type: 'stream', name: 'stdout', text: ['rows: 12\n'] },
          { output_type: 'display_data', metadata: {}, data: { 'image/png': `${ONE_PIXEL_PNG}\n`, 'text/plain': ['<Figure>'] } },
          { output_type: 'execute_result', execution_count: 3, metadata: {}, data: { 'text/plain': ['   a  b\n', '0  1  2'] } },
        ],
      },
      {
        cell_type: 'code', execution_count: 4, metadata: {}, source: ['1 / 0'],
        outputs: [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero', traceback: ['\u001b[0;31mZeroDivisionError\u001b[0m: division by zero'] }],
      },
      { cell_type: 'raw', metadata: {}, source: '<raw & kept>' },
    ],
  };

  it('draws Markdown cells, code with its prompt, and each output as Jupyter shows it', () => {
    const converted = convertFile('analysis.ipynb', Buffer.from(JSON.stringify(notebook)));
    expect(converted.kind).toBe('text');
    expect(converted.files[0].path).toBe('analysis.ipynb');
    const page = pageOf(converted);
    expect(page).toContain('<h1>Load</h1>');
    expect(page).toContain('<strong>sales</strong>');
    expect(page).toContain('<div class="prompt">[3]</div>');
    expect(page).toContain('data-language="python">df = load()\ndf.head()</pre>');
    expect(page).toContain('<pre class="out">rows: 12\n</pre>');
    expect(page).toContain(`<img class="out-img" src="data:image/png;base64,${ONE_PIXEL_PNG}" alt="">`);
    expect(page).not.toContain('&lt;Figure&gt;');
    expect(page).toContain('<pre class="out">   a  b\n0  1  2</pre>');
    expect(page).toContain('<pre class="out err">ZeroDivisionError: division by zero</pre>');
    expect(page).toContain('&lt;raw &amp; kept&gt;');
  });

  it('shows a .ipynb that is not a notebook as its text', () => {
    const page = pageOf(convertFile('broken.ipynb', Buffer.from('{"cells": 3}')));
    expect(page).toContain('<pre class="text">');
    expect(page).toContain('&quot;cells&quot;: 3');
  });
});

describe('the helpers', () => {
  it('cuts a table at its row limit and says so', () => {
    const rows = Array.from({ length: MAX_TABLE_ROWS + 5 }, (_, index) => `${index}`).join('\n');
    const parsed = parseDelimited(rows, ',', MAX_TABLE_ROWS);
    expect(parsed.rows).toHaveLength(MAX_TABLE_ROWS);
    expect(parsed.complete).toBe(false);
    expect(parseDelimited('a\nb\n', ',', 10)).toEqual({ rows: [['a'], ['b']], complete: true });
  });

  it('reads UTF-8 as text, drops a BOM, and calls anything else binary', () => {
    expect(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe('hi');
    expect(decodeText(Buffer.from([0xff, 0xfe, 0x68]))).toBeNull();
    expect(decodeText(Buffer.from([0x68, 0x00, 0x69]))).toBeNull();
  });

  it('formats a size', () => {
    expect(formatFileSize(900)).toBe('900 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(30 * 1024 * 1024)).toBe('30 MB');
  });
});

describe('safeFileName', () => {
  it('strips trailing dots and spaces, which Windows would drop from the name on disk', () => {
    expect(safeFileName('report.', 'fallback.bin')).toBe('report');
    expect(safeFileName('notes.txt. . ', 'fallback.bin')).toBe('notes.txt');
    expect(safeFileName('report.txt', 'fallback.bin')).toBe('report.txt');
  });

  it('falls back when nothing is left of the name', () => {
    expect(safeFileName('...', 'fallback.bin')).toBe('fallback.bin');
    expect(safeFileName(' . ', 'fallback.bin')).toBe('fallback.bin');
    expect(safeFileName('', 'fallback.bin')).toBe('fallback.bin');
  });

  it('keeps a Windows device name behind a mark, with or without an extension', () => {
    expect(safeFileName('CON.txt', 'fallback.bin')).toBe('_CON.txt');
    expect(safeFileName('nul', 'fallback.bin')).toBe('_nul');
    expect(safeFileName('com1.md', 'fallback.bin')).toBe('_com1.md');
    // The trailing dot goes first, so the name is a device name by the time it is judged.
    expect(safeFileName('aux.', 'fallback.bin')).toBe('_aux');
  });

  it('falls back for a name over 120 characters, and keeps one of exactly 120', () => {
    expect(safeFileName(`${'a'.repeat(117)}.md`, 'fallback.bin')).toBe(`${'a'.repeat(117)}.md`);
    expect(safeFileName(`${'a'.repeat(118)}.md`, 'fallback.bin')).toBe('fallback.bin');
  });

  it('reaches the kept file name of a dropped file', () => {
    expect(convertFile('CON.txt', Buffer.from('x')).files[0].path).toBe('_CON.txt');
    expect(convertFile('report.', Buffer.from('x')).files[0].path).toBe('report');
  });
});

describe('a size that rounds up to the next unit', () => {
  it('reads as the next unit, never as 1024 of the one below', () => {
    // 1023.7 KB rounds to 1024 KB, which is 1 MB.
    expect(formatFileSize(Math.round(1023.7 * 1024))).toBe('1.0 MB');
    expect(formatFileSize(1_048_500)).toBe('1.0 MB');
    expect(formatFileSize(Math.round(1023.7 * 1024 * 1024))).toBe('1.0 GB');
    // Just under the rounding point stays in its own unit.
    expect(formatFileSize(Math.round(1023.4 * 1024))).toBe('1023 KB');
  });
});

describe('a CSV whose last record is one empty quoted field', () => {
  it('keeps that record when there is no trailing newline', () => {
    expect(parseDelimited('""', ',', 10)).toEqual({ rows: [['']], complete: true });
    expect(parseDelimited('a\n""', ',', 10)).toEqual({ rows: [['a'], ['']], complete: true });
    expect(parseDelimited('a,""', ',', 10)).toEqual({ rows: [['a', '']], complete: true });
  });

  it('draws that record as a table row', () => {
    const page = pageOf(convertFile('one.csv', Buffer.from('name\nAda\n""')));
    expect(page.match(/<tr>/g)).toHaveLength(3);
  });
});

describe('text past what a page draws', () => {
  const padding = 'x'.repeat(MAX_TEXT_CHARACTERS);

  it('shows long JSON as cut text and does not pretty-print it', () => {
    const page = pageOf(convertFile('big.json', Buffer.from(`{"a":"${padding}"}`)));
    expect(page).toContain('<pre class="text">{&quot;a&quot;:&quot;xxx');
    expect(page).not.toContain('{\n  &quot;a&quot;');
    expect(page).toContain('<div class="more">');
  });

  it('shows long Markdown as cut text and does not draw it as a page', () => {
    const page = pageOf(convertFile('big.md', Buffer.from(`# Title\n\n${padding}`)));
    expect(page).toContain('<pre class="text"># Title');
    expect(page).not.toContain('<h1>');
    expect(page).not.toContain('<article class="doc">');
    expect(page).toContain('<div class="more">');
  });

  it('still draws Markdown at the cap, and a notebook whatever its length', () => {
    expect(pageOf(convertFile('fits.md', Buffer.from('# Title\n')))).toContain('<h1>Title</h1>');
    const notebook = { cells: [{ cell_type: 'markdown', source: '# Long notebook' }, { cell_type: 'raw', source: padding }] };
    const page = pageOf(convertFile('long.ipynb', Buffer.from(JSON.stringify(notebook))));
    expect(page).toContain('<article class="doc nb">');
    expect(page).toContain('<h1>Long notebook</h1>');
  });
});

describe('the real notebook sample', () => {
  it('keeps its cells, outputs and image output in notebook order', () => {
    const samples = path.join(__dirname, '..', 'fixtures', 'artifact-samples');
    const converted = convertFile('Sales analysis.ipynb', fs.readFileSync(path.join(samples, 'Sales analysis.ipynb')));
    expect(converted.kind).toBe('text');
    const page = pageOf(converted);
    const positions = [
      page.indexOf('<h1>Sales this week</h1>'),
      page.indexOf('<div class="prompt">[1]</div>'),
      page.indexOf('<pre class="out">3578</pre>'),
      page.indexOf('<div class="prompt">[2]</div>'),
      page.indexOf('<img class="out-img" src="data:image/svg+xml;base64,'),
      page.indexOf('<div class="prompt">[3]</div>'),
      page.indexOf('<pre class="out err">ZeroDivisionError: division by zero</pre>'),
    ];
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((first, second) => first - second)).toEqual(positions);
    const encoded = /src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"/.exec(page)?.[1] ?? '';
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toContain('<svg');
  });
});

describe('requestedRange', () => {
  it('answers the span a media element asks for when it seeks', () => {
    expect(requestedRange(undefined, 100)).toBeNull();
    expect(requestedRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(requestedRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(requestedRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 });
    expect(requestedRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
  });

  it('refuses a span past the end, and ignores a header it does not read', () => {
    expect(requestedRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(requestedRange('bytes=20-10', 100)).toBe('unsatisfiable');
    expect(requestedRange('bytes=0-1,5-6', 100)).toBeNull();
    expect(requestedRange('items=0-1', 100)).toBeNull();
  });
});
