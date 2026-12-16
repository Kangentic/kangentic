/**
 * The files of a canvas as claude.ai's Design type takes them. What a user loses if this goes: a
 * canvas the type refuses after the upload, or a board whose own text closes the sheet around it
 * or opens a template hole the type fills in.
 */
import { describe, expect, it } from 'vitest';
import { DESIGN_UPLOAD_BYTES, designCanvasFiles } from '../../src/main/agent/adapters/claude/design-canvas';
import type { FlatBoard } from '../../src/main/agent/shared/artifact-publishing';
import { isDrawnBoard } from '../../src/main/artifacts/local/drawn-boards';

const flat = (overrides: Partial<FlatBoard> = {}): FlatBoard => ({
  title: 'Cart', width: 800, height: 600, rootAttributes: [], bodyAttributes: [], rootFontSize: '16px',
  bodyBackground: null, plainWhite: true, css: 'p{color:red}', html: '<p>Board</p>', files: [],
  ...overrides,
});

const mainFile = (files: ReturnType<typeof designCanvasFiles>): string => {
  const main = files?.find((file) => file.path === 'project/Main.dc.html');
  if (!main) throw new Error('No Main board');
  return main.bytes.toString('utf8');
};

describe('the limits of a canvas', () => {
  it('refuses a board whose side is under 40 or over 8000 pixels, and takes the sides between', () => {
    for (const side of [40, 8000]) {
      expect(designCanvasFiles('C', [flat({ width: side })]), `width ${side}`).not.toBeNull();
      expect(designCanvasFiles('C', [flat({ height: side })]), `height ${side}`).not.toBeNull();
    }
    for (const side of [39, 8001, 0]) {
      expect(designCanvasFiles('C', [flat({ width: side })]), `width ${side}`).toBeNull();
      expect(designCanvasFiles('C', [flat({ height: side })]), `height ${side}`).toBeNull();
    }
  });

  it('rounds a width and rounds a height up before it counts them', () => {
    expect(designCanvasFiles('C', [flat({ width: 39.5 })])).not.toBeNull();
    expect(designCanvasFiles('C', [flat({ width: 39.4 })])).toBeNull();
    expect(designCanvasFiles('C', [flat({ height: 39.1 })])).not.toBeNull();
    expect(designCanvasFiles('C', [flat({ height: 8000.1 })])).toBeNull();
  });

  it('refuses the whole canvas when one of its boards is out of bounds', () => {
    expect(designCanvasFiles('C', [flat(), flat({ width: 39 })])).toBeNull();
  });

  it('holds at most 512 files, the index among them', () => {
    const boards = (count: number) => Array.from({ length: count }, (_value, index) => flat({ title: `Board ${index}` }));
    // The index and 511 boards are 512 files.
    expect(designCanvasFiles('C', boards(511))).toHaveLength(512);
    expect(designCanvasFiles('C', boards(512))).toBeNull();
    // A picture beside a board is a file too.
    const picture = (name: string) => ({ path: `files/${name}.png`, bytes: Buffer.from(name) });
    expect(designCanvasFiles('C', [flat({ files: [picture('a')] }), ...boards(509)])).toHaveLength(512);
    expect(designCanvasFiles('C', [flat({ files: [picture('a'), picture('b')] }), ...boards(509)])).toBeNull();
  });

  it('refuses a file that with the index passes the 16 MB one upload holds', () => {
    const withPicture = (size: number) => designCanvasFiles('C', [flat({ files: [{ path: 'files/a.png', bytes: Buffer.alloc(size) }] })]);
    const baseline = withPicture(1);
    const indexBytes = baseline?.find((file) => file.path === 'project/canvas.json')?.bytes.length ?? 0;
    expect(indexBytes).toBeGreaterThan(0);
    expect(withPicture(DESIGN_UPLOAD_BYTES - indexBytes)).not.toBeNull();
    expect(withPicture(DESIGN_UPLOAD_BYTES - indexBytes + 1)).toBeNull();
  });
});

describe('a board written into the type\'s file', () => {
  const ATTACK = '16px</style><script>alert(1)</script>';

  const styleElementOf = (file: string): string => {
    const start = file.indexOf('<style>') + '<style>'.length;
    return file.slice(start, file.indexOf('</style>'));
  };

  it('cannot close the style element from the root font size or the body background', () => {
    for (const board of [flat({ rootFontSize: ATTACK }), flat({ bodyBackground: `red}</style><script>alert(1)</script>` })]) {
      const file = mainFile(designCanvasFiles('C', [board]));
      expect(file.match(/<\/style>/g)).toHaveLength(1);
      expect(file).not.toContain('</style><script>alert(1)');
      expect(styleElementOf(file)).toContain('<\\/style><script>alert(1)<\\/script>');
    }
  });

  it('cannot form a template hole from the root font size or the body background', () => {
    for (const board of [flat({ rootFontSize: '16px{{name}}' }), flat({ bodyBackground: 'red{{name}}' })]) {
      const file = mainFile(designCanvasFiles('C', [board]));
      expect(file).not.toContain('{{');
      expect(styleElementOf(file)).toContain('{ {name}}');
    }
  });

  it('cannot form a hole from the markup, a title or an attribute either', () => {
    const file = mainFile(designCanvasFiles('C', [flat({
      title: 'A {{title}}', html: '<p>{{html}}</p>', rootAttributes: [['data-x', '{{root}}']], bodyAttributes: [['style', 'color:red']],
    })]));
    expect(file).not.toContain('{{');
  });
});

describe('what a read may hold', () => {
  const valid = {
    rootAttributes: [], bodyAttributes: [], rootFontSize: '16px', bodyBackground: null, plainWhite: true,
    styles: [], html: '', references: [], inlineStyles: [], scripts: [], needsItsPage: false,
  };

  it('has a root font size that is a plain pixel length, since it goes into a sheet', () => {
    expect(isDrawnBoard(valid)).toBe(true);
    expect(isDrawnBoard({ ...valid, rootFontSize: '12.5px' })).toBe(true);
    for (const rootFontSize of ['</style><script>', '16px;}body{display:none', '1rem', '16px </style>', 'px', '', '{{x}}px', 16]) {
      expect(isDrawnBoard({ ...valid, rootFontSize }), String(rootFontSize)).toBe(false);
    }
  });
});
