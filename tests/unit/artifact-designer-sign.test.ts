/**
 * The timing of the Designer's sign (#1526). Two pages draw it, the app's and the canvas
 * viewer's, and each has a timeline of its own. A user sees the edge and the dots breathe
 * apart when either the anchoring or a number in one of the hand-kept copies drifts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CANVAS_DOTS } from '../../src/renderer/components/artifacts/view/canvas-dots';
import { DESIGNER_BREATH_MS, DESIGNER_FADE_OUT_MS, anchorDesignerBreath } from '../../src/shared/artifacts/designer-sign';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('anchorDesignerBreath', () => {
  class FakeCssAnimation {
    startTime: number | null = 0;
  }

  /** A page that loaded at `timeOrigin`, holding one breath and one fade. */
  function anchorInPage(timeOrigin: number): { breathStart: number; fadeStart: number | null } {
    vi.stubGlobal('performance', { timeOrigin });
    vi.stubGlobal('CSSAnimation', FakeCssAnimation);
    const breath = new FakeCssAnimation();
    const fade = { startTime: 123 };
    anchorDesignerBreath({ getAnimations: () => [breath, fade] } as unknown as Element);
    return { breathStart: breath.startTime as number, fadeStart: fade.startTime };
  }

  /** How far into its breath a page's animation is at a moment on the wall clock. */
  function phaseAt(wallTime: number, timeOrigin: number, startTime: number): number {
    const elapsed = wallTime - timeOrigin - startTime;
    return ((elapsed % DESIGNER_BREATH_MS) + DESIGNER_BREATH_MS) % DESIGNER_BREATH_MS;
  }

  it('puts two pages that loaded at different times in the same phase, and leaves a fade alone', () => {
    const appOrigin = 1_800_000_001_234;
    const viewerOrigin = appOrigin + 7_777;
    const app = anchorInPage(appOrigin);
    const viewer = anchorInPage(viewerOrigin);
    const wallTime = viewerOrigin + 12_345;

    const apart = Math.abs(phaseAt(wallTime, appOrigin, app.breathStart) - phaseAt(wallTime, viewerOrigin, viewer.breathStart));
    expect(Math.min(apart, DESIGNER_BREATH_MS - apart)).toBeLessThan(0.001);
    expect(app.fadeStart).toBe(123);
  });
});

/** The stylesheet without its comments and its reduced-motion blocks, which reuse these selectors. */
function baseCss(relativePath: string): string {
  const css = fs.readFileSync(path.resolve(__dirname, '../..', relativePath), 'utf-8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  return css.replace(/@media[^{]*prefers-reduced-motion[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
}

/**
 * The one value `selector` gives `property`. A selector that matches no rule, or several
 * values, throws, so a renamed selector cannot pass by reading nothing.
 */
function declared(css: string, selector: string, property: string): string {
  const values: string[] = [];
  for (const rule of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1].split(',').map((entry) => entry.trim());
    if (!selectors.includes(selector)) continue;
    for (const declaration of rule[2].split(';')) {
      const colon = declaration.indexOf(':');
      if (declaration.slice(0, colon).trim() === property) values.push(declaration.slice(colon + 1).trim());
    }
  }
  if (values.length !== 1) throw new Error(`${selector} { ${property} } matched ${values.length} declarations`);
  return values[0];
}

/** The opacity the breath dips to, halfway through. */
function breathLow(css: string): number {
  const match = /@keyframes designer-breathe\s*\{[\s\S]*?50%\s*\{\s*opacity:\s*([\d.]+)\s*;/.exec(css);
  if (!match) throw new Error('designer-breathe has no 50% opacity');
  return Number(match[1]);
}

describe('the sign\'s hand-kept numbers', () => {
  const app = baseCss('src/renderer/index.css');
  const viewer = baseCss('src/artifact-viewer/viewer.css');

  it('breathes, fades out and dips the same in the app, the viewer page and the scripts', () => {
    const breathes = `designer-breathe ${DESIGNER_BREATH_MS}ms ease-in-out infinite`;
    expect(declared(app, ".kng-designer-sign[data-breathes='true']::before", 'animation')).toBe(breathes);
    expect(declared(viewer, '.designer-dots[data-breathes]::before', 'animation')).toBe(breathes);

    // The base rule's transition is the fade-out. `[data-working]` shortens it for the fade-in.
    const fadesOut = `opacity ${DESIGNER_FADE_OUT_MS}ms ease-out`;
    expect(declared(app, '.kng-designer-sign', 'transition')).toBe(fadesOut);
    expect(declared(viewer, '.designer-dots', 'transition')).toBe(fadesOut);

    expect(breathLow(app)).toBe(0.65);
    expect(breathLow(viewer)).toBe(0.65);
  });

  it('spaces the accent dots over the gray ones on every canvas', () => {
    const grid = '22px 22px';
    expect(CANVAS_DOTS.backgroundSize).toBe(grid);
    expect(declared(app, '.kng-designer-dots::before', 'background-size')).toBe(grid);
    expect(declared(viewer, '.canvas', 'background-size')).toBe(grid);
    expect(declared(viewer, '.designer-dots::before', 'background-size')).toBe(grid);
  });
});
