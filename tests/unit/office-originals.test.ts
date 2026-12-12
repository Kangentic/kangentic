/**
 * Word, Excel and PowerPoint files as an artifact (#1370 [42]): read in main
 * into a page and a readable copy an agent can read. Each fixture is a real zip
 * of the parts the format needs, built here with fflate.
 */

import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { convertFile, READABLE_COPY_FILE } from '../../src/main/artifacts/local/file-originals';
import { columnIndex, decodeXmlEntities, xmlEvents } from '../../src/main/artifacts/local/office-originals';

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function zip(parts: Record<string, string | Uint8Array>): Buffer {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, value] of Object.entries(parts)) entries[name] = typeof value === 'string' ? strToU8(value) : value;
  return Buffer.from(zipSync(entries));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function rels(entries: { id: string; target: string; type?: string; external?: boolean }[]): string {
  return `<?xml version="1.0"?><Relationships>${entries.map((entry) => `<Relationship Id="${entry.id}" Type="http://x/${entry.type ?? 'part'}" Target="${entry.target}"${entry.external ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
}

function converted(fileName: string, bytes: Buffer): { kind: string; page: string; readable: string | null; names: string[]; defect: boolean } {
  const result = convertFile(fileName, bytes);
  const page = result.files.find((file) => file.path === 'index.html');
  const readable = result.files.find((file) => file.path === READABLE_COPY_FILE);
  return {
    kind: result.kind,
    page: page ? page.bytes.toString('utf8') : '',
    readable: readable ? readable.bytes.toString('utf8') : null,
    names: result.files.map((file) => file.path),
    defect: result.defect !== undefined,
  };
}

describe('a Word file', () => {
  // A localized document: its heading style's id is not "Heading1", only its name says so.
  const styles = `<w:styles ${W}><w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style></w:styles>`;
  const numbering = `<w:numbering ${W}>`
    + '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>'
    + '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>'
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
    + '</w:numbering>';
  const body = [
    '<w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t>Rollout plan</w:t></w:r></w:p>',
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Bold </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t xml:space="preserve"> plain &amp; &#x263A;</w:t></w:r></w:p>',
    // A deleted tracked change and a field code are not the document's text.
    '<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:instrText>PAGE</w:instrText></w:r><w:ins><w:r><w:t>added</w:t></w:r></w:ins></w:p>',
    '<w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>Docs</w:t></w:r></w:hyperlink><w:hyperlink r:id="rIdBad"><w:r><w:t xml:space="preserve"> script</w:t></w:r></w:hyperlink></w:p>',
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First bullet</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>First step</w:t></w:r></w:p>',
    // A choice between a new and an old drawing: only one is read.
    '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:t>Choice text</w:t></mc:Choice><mc:Fallback><w:t>Fallback text</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>',
    '<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Phase</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Owner | lead</w:t></w:r></w:p></w:tc></w:tr>'
      + '<w:tr><w:tc><w:p><w:r><w:t>Beta</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Dana</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '<w:p><w:r><w:drawing><a:blip r:embed="rIdPic"/></w:drawing></w:r></w:p>',
    '<w:p><w:r><w:t>&lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p>',
  ].join('');
  const docx = zip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': `<w:document ${W} xmlns:mc="x" xmlns:a="y"><w:body>${body}</w:body></w:document>`,
    'word/styles.xml': styles,
    'word/numbering.xml': numbering,
    'word/_rels/document.xml.rels': rels([
      { id: 'rIdLink', target: 'https://example.com/docs', type: 'hyperlink', external: true },
      { id: 'rIdBad', target: 'javascript:alert(1)', type: 'hyperlink', external: true },
      { id: 'rIdPic', target: 'media/image1.png', type: 'image' },
    ]),
    'word/media/image1.png': PNG_BYTES,
  });

  it('keeps the file, a readable copy and a page, in that order', () => {
    const result = converted('Rollout plan.docx', docx);
    expect(result.kind).toBe('document');
    expect(result.names).toEqual(['Rollout plan.docx', READABLE_COPY_FILE, 'index.html', 'pictures/1-image1.png']);
    // The picture is its own file, not base64 in the page, so a deck of pictures never pushes the page past a file's cap.
    const picture = convertFile('Rollout plan.docx', docx).files.find((file) => file.path === 'pictures/1-image1.png');
    expect(picture?.bytes.equals(PNG_BYTES)).toBe(true);
    expect(convertFile('Rollout plan.docx', docx).readable).toBe(READABLE_COPY_FILE);
  });

  it('draws headings by style name, runs, lists, tables and pictures', () => {
    const { page } = converted('plan.docx', docx);
    expect(page).toContain('<h1>Rollout plan</h1>');
    expect(page).toContain('<strong>Bold </strong><em>italic</em> plain &amp; ☺');
    expect(page).toContain('Kept added');
    expect(page).not.toContain('gone');
    expect(page).not.toContain('PAGE');
    expect(page).toContain('Choice text');
    expect(page).not.toContain('Fallback text');
    expect(page).toContain('<a href="https://example.com/docs">Docs</a>');
    expect(page).not.toContain('javascript:');
    expect(page).toMatch(/<ul>\s*<li>First bullet<\/li>\s*<\/ul>\s*<ol>\s*<li>First step<\/li>\s*<\/ol>/);
    expect(page).toContain('<th>Phase</th>');
    expect(page).toContain('<td>Dana</td>');
    expect(page).toContain('<img src="pictures/1-image1.png"');
    expect(page).not.toContain('base64');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).not.toContain('<script>');
  });

  it('writes the same document as Markdown for an agent', () => {
    const { readable } = converted('plan.docx', docx);
    expect(readable).toContain('# Rollout plan');
    expect(readable).toContain('**Bold** *italic* plain');
    expect(readable).toContain('[Docs](https://example.com/docs)');
    expect(readable).toContain('- First bullet\n1. First step');
    expect(readable).toContain('| Phase | Owner \\| lead |\n| --- | --- |\n| Beta | Dana |');
    expect(readable).toContain('![picture](pictures/1-image1.png)');
    expect(readable).not.toContain('base64');
  });

  // Word's own "List Bullet" names its list in styles.xml, and the paragraph says only the style.
  it('reads the list a paragraph gets from its style, or the style that one is based on', () => {
    const listStyles = `<w:styles ${W}>`
      + '<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>'
      + '<w:style w:type="paragraph" w:styleId="MyBullet"><w:basedOn w:val="ListBullet"/></w:style>'
      + '<w:style w:type="paragraph" w:styleId="ListNumber"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Loop"><w:basedOn w:val="Loop"/></w:style>'
      + '</w:styles>';
    const paragraph = (style: string, text: string, numPr = '') => `<w:p><w:pPr><w:pStyle w:val="${style}"/>${numPr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const { page } = converted('list.docx', zip({
      'word/document.xml': `<w:document ${W}><w:body>${[
        paragraph('ListBullet', 'From the style'),
        paragraph('MyBullet', 'From its base'),
        paragraph('ListNumber', 'Numbered'),
        // A numId of 0 is how Word takes one paragraph out of its style's list.
        paragraph('ListBullet', 'Taken out', '<w:numPr><w:numId w:val="0"/></w:numPr>'),
        paragraph('Loop', 'Plain'),
      ].join('')}</w:body></w:document>`,
      'word/styles.xml': listStyles,
      'word/numbering.xml': numbering,
    }));
    expect(page).toMatch(/<ul>\s*<li>From the style<\/li>\s*<li>From its base<\/li>\s*<\/ul>\s*<ol>\s*<li>Numbered<\/li>\s*<\/ol>/);
    expect(page).toContain('<p>Taken out</p>');
    expect(page).toContain('<p>Plain</p>');
  });
});

describe('an Excel file', () => {
  const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  function workbook(sheets: Record<string, string>, extra: Record<string, string> = {}): Buffer {
    // The sheets' files are named against their order, which comes only from workbook.xml.
    const names = Object.keys(sheets);
    return zip({
      'xl/workbook.xml': `<workbook ${S}><sheets>${names.map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"${name === 'Hidden' ? ' state="hidden"' : ''}/>`).join('')}</sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': rels(names.map((_, index) => ({ id: `rId${index + 1}`, target: `worksheets/sheet${names.length - index}.xml` }))),
      ...Object.fromEntries(names.map((name, index) => [`xl/worksheets/sheet${names.length - index}.xml`, `<worksheet ${S}><sheetData>${sheets[name]}</sheetData></worksheet>`])),
      ...extra,
    });
  }
  const sharedStrings = `<sst ${S}><si><t>Region</t></si><si><r><t>North</t></r><r><rPr><b/></rPr><t xml:space="preserve"> East</t></r></si><si><t>Total</t><rPh><t>PHONETIC</t></rPh></si></sst>`;

  it('reads sheets in workbook order, places cells by reference, and shows cached values', () => {
    const bytes = workbook({
      Summary: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>2</v></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2"><f>SUM(1,2)</f><v>3</v></c></row>'
        + '<row r="3"><c r="A3" t="inlineStr"><is><t>Inline</t></is></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="e"><v>#DIV/0!</v></c></row>',
      Hidden: '<row r="1"><c r="A1"><v>42</v></c></row>',
      Data: '<row r="1"><c r="B1" t="str"><f>"x"</f><v>formula text</v></c></row>',
    }, { 'xl/sharedStrings.xml': sharedStrings });
    const { kind, page, readable } = converted('sales.xlsx', bytes);
    expect(kind).toBe('document');
    expect(page.indexOf('<h2>Summary</h2>')).toBeLessThan(page.indexOf('<h2>Data</h2>'));
    expect(page).not.toContain('Hidden');
    expect(page).toContain('<tr><td>Region</td><td></td><td>Total</td></tr>');
    expect(page).toContain('<tr><td>North East</td><td></td><td>3</td></tr>');
    expect(page).toContain('<tr><td>Inline</td><td>TRUE</td><td>#DIV/0!</td></tr>');
    expect(page).toContain('<td></td><td>formula text</td>');
    expect(page).not.toContain('SUM(');
    expect(page).not.toContain('PHONETIC');
    expect(readable).toContain('## Summary');
    expect(readable).toContain('| North East |  | 3 |');
  });

  it('shows a number to 15 digits, as Excel does, and leaves text alone', () => {
    const row = '<row r="1"><c r="A1"><v>8.800000000000001</v></c><c r="B1" t="n"><v>1.2345678901234567E-5</v></c><c r="C1"><v>3414.4</v></c>'
      + '<c r="D1" t="str"><v>1234567890123456789</v></c></row>';
    const { page } = converted('numbers.xlsx', workbook({ Numbers: row }));
    expect(page).toContain('<tr><td>8.8</td><td>0.0000123456789012346</td><td>3414.4</td><td>1234567890123456789</td></tr>');
  });

  it('stops a long sheet at the row limit and says so', () => {
    const rows = Array.from({ length: 2_100 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${index}</v></c></row>`).join('');
    const { page, readable } = converted('big.xlsx', workbook({ Big: rows }));
    expect(page).toContain('<td>1999</td>');
    expect(page).not.toContain('<td>2000</td>');
    expect(page).toContain('1 - 2,000');
    expect(readable).toContain('The first 2000 rows');
  });
});

describe('a PowerPoint file', () => {
  const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  function shape(type: string | null, paragraphs: string[]): string {
    const placeholder = type === null ? '' : `<p:nvSpPr><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr>`;
    return `<p:sp>${placeholder}<p:txBody>${paragraphs.map((text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
  }
  const deck = zip({
    'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId7"/><p:sldId id="257" r:id="rId8"/></p:sldIdLst></p:presentation>`,
    // The file names run against the order on purpose: slide2.xml is shown first.
    'ppt/_rels/presentation.xml.rels': rels([{ id: 'rId7', target: 'slides/slide2.xml' }, { id: 'rId8', target: 'slides/slide1.xml' }]),
    'ppt/slides/slide2.xml': `<p:sld ${P}><p:cSld><p:spTree>${shape('ctrTitle', ['Launch review'])}${shape('subTitle', ['Q3'])}${shape('sldNum', ['1'])}</p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide2.xml.rels': rels([{ id: 'rId2', target: '../notesSlides/notesSlide1.xml', type: 'notesSlide' }]),
    'ppt/notesSlides/notesSlide1.xml': `<p:notes ${P}><p:cSld><p:spTree>${shape('sldImg', [])}${shape('body', ['Open with the numbers'])}${shape('sldNum', ['1'])}</p:spTree></p:cSld></p:notes>`,
    'ppt/slides/slide1.xml': `<p:sld ${P}><p:cSld><p:spTree>${shape('title', ['Risks'])}${shape('body', ['Supply', 'Hiring'])}<p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic><p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': rels([{ id: 'rIdImg', target: '../media/image1.png', type: 'image' }]),
    'ppt/media/image1.png': PNG_BYTES,
  });

  it('reads slides in presentation order with titles, text, pictures and notes', () => {
    const { kind, page, readable } = converted('deck.pptx', deck);
    expect(kind).toBe('document');
    expect(page.indexOf('1. Launch review')).toBeLessThan(page.indexOf('2. Risks'));
    expect(page).toContain('<p>Q3</p>');
    expect(page).toMatch(/<ul>\s*<li>Supply<\/li>\s*<li>Hiring<\/li>\s*<\/ul>/);
    expect(page).toContain('<aside class="notes">Open with the numbers</aside>');
    // A picture drawn twice is kept once.
    expect(page.match(/<img src="pictures\/1-image1\.png"/g)).toHaveLength(2);
    expect(convertFile('deck.pptx', deck).files.filter((file) => file.path.startsWith('pictures/'))).toHaveLength(1);
    expect(page).not.toMatch(/<p>1<\/p>/);
    expect(readable).toContain('## 1. Launch review');
    expect(readable).toContain('> Open with the numbers');
    expect(readable).toContain('---');
    expect(readable).toContain('- Supply\n- Hiring');
  });
});

describe('a file that is not what its extension says', () => {
  it('shows a non-zip as its card, with no readable copy and no defect', () => {
    const result = converted('notes.docx', Buffer.from('plain text, not a zip'));
    expect(result.kind).toBe('document');
    expect(result.names).toEqual(['notes.docx', 'index.html']);
    expect(result.page).toContain('id="file-card"');
    expect(result.defect).toBe(false);
  });

  it('shows a zip with no document part as its card', () => {
    const result = converted('empty.xlsx', zip({ 'readme.txt': 'hello' }));
    expect(result.page).toContain('id="file-card"');
    expect(result.defect).toBe(false);
  });
});

describe('the XML reader', () => {
  it('decodes the named entities and character references, and leaves unknown ones', () => {
    expect(decodeXmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65;&#x42; &nbsp;')).toBe('a & b <c> "d" \'e\' AB &nbsp;');
  });

  it('pairs a self-closing element, drops prefixes, and reads quoted > in attributes', () => {
    const events = [...xmlEvents('<?xml version="1.0"?><!-- note --><w:p a="x>y"><w:br/>t<![CDATA[<raw>]]></w:p>')];
    expect(events).toEqual([
      { type: 'open', name: 'p', attributes: { a: 'x>y' } },
      { type: 'open', name: 'br', attributes: {} },
      { type: 'close', name: 'br' },
      { type: 'text', text: 't' },
      { type: 'text', text: '<raw>' },
      { type: 'close', name: 'p' },
    ]);
  });

  it('reads a cell reference column', () => {
    expect(columnIndex('A1')).toBe(0);
    expect(columnIndex('Z9')).toBe(25);
    expect(columnIndex('AA10')).toBe(26);
  });
});
