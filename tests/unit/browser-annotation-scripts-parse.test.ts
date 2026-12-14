/**
 * The scripts the Browser pane injects into its guest page with
 * `executeJavaScript`. They are text, so a syntax slip compiles fine in
 * TypeScript and only fails inside the guest, where the pane swallows the
 * rejection: annotations would silently never draw. Parsing each one here
 * (without running it, since the unit tier has no DOM) catches that.
 */
import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import {
  ANNOTATION_LAYER_AFTER_PAINT_SCRIPT,
  ANNOTATION_LAYER_CANCEL_BADGE_WAIT_SCRIPT,
  ANNOTATION_LAYER_CLEAR_SCRIPT,
  ANNOTATION_LAYER_NEXT_BADGE_CLICK_SCRIPT,
  ANNOTATION_LAYER_SCROLL_SCRIPT,
  ANNOTATION_LAYER_HOST_ATTRIBUTE,
  hoverAnnotationLayerScript,
  renderAnnotationLayerScript,
} from '../../src/renderer/components/browser/annotations/annotationLayerScript';
import {
  MARK_CAPTURE_HOLD_SCRIPT,
  MARK_CAPTURE_RELEASE_SCRIPT,
  MARK_HOVER_CLEAR_SCRIPT,
  hoverAtPointScript,
  pickAtPointScript,
} from '../../src/renderer/components/browser/inspectScript';

const parses = (source: string): void => {
  // Constructing a Function parses its body and throws a SyntaxError on a slip.
  expect(() => new Function(source)).not.toThrow();
};

describe('Browser pane guest scripts', () => {
  it('every annotation layer call parses', () => {
    parses(ANNOTATION_LAYER_SCROLL_SCRIPT);
    parses(hoverAnnotationLayerScript({ hoveredNumber: 2, hoveredItemId: null }));
    parses(ANNOTATION_LAYER_CLEAR_SCRIPT);
    parses(ANNOTATION_LAYER_NEXT_BADGE_CLICK_SCRIPT);
    parses(ANNOTATION_LAYER_CANCEL_BADGE_WAIT_SCRIPT);
    parses(ANNOTATION_LAYER_AFTER_PAINT_SCRIPT);
    parses(renderAnnotationLayerScript({
      hidden: false,
      barRect: { x: 1, y: 2, width: 3, height: 4 },
      hoveredNumber: null,
      hoveredItemId: null,
      annotations: [{
        number: 1,
        emphasis: 'strong',
        items: [
          { id: 'e', kind: 'element', selector: 'button[data-testid="it\'s"]', tag: 'button', name: 'Save "now"' },
          { id: 'd', kind: 'drawing', strokes: [[{ x: 1, y: 2 }]] },
        ],
      }],
    }));
  });

  it('the layer embeds its layout and its host attribute, not their placeholders', () => {
    expect(ANNOTATION_LAYER_SCROLL_SCRIPT).toContain('function kngPlaceBadges');
    expect(ANNOTATION_LAYER_SCROLL_SCRIPT).toContain(`'${ANNOTATION_LAYER_HOST_ATTRIBUTE}'`);
    expect(ANNOTATION_LAYER_SCROLL_SCRIPT).not.toContain('${');
  });

  it('the Mark scripts parse, and skip the layer host when they hit-test', () => {
    parses(pickAtPointScript(12.5, 40));
    parses(hoverAtPointScript(12.5, 40));
    parses(MARK_HOVER_CLEAR_SCRIPT);
    parses(MARK_CAPTURE_HOLD_SCRIPT);
    parses(MARK_CAPTURE_RELEASE_SCRIPT);
    expect(pickAtPointScript(1, 2)).toContain(ANNOTATION_LAYER_HOST_ATTRIBUTE);
    expect(hoverAtPointScript(1, 2)).toContain(ANNOTATION_LAYER_HOST_ATTRIBUTE);
    // A point that is not a number never reaches the page as text.
    expect(pickAtPointScript(Number.NaN, Number.POSITIVE_INFINITY)).toContain('elementAtPoint(0, 0)');
  });

  it('the selector Pick builds escapes a quote and a backslash in a data-testid, so it names that element', () => {
    const testId = 'say \"hi\" \\ now';
    const body = { tagName: 'BODY' };
    const target = {
      tagName: 'BUTTON',
      id: '',
      classList: [],
      parentElement: body,
      previousElementSibling: null,
      textContent: 'Go',
      outerHTML: '<button></button>',
      getAttribute: (name: string) => (name === 'data-testid' ? testId : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 1, height: 1 }),
    };
    const documentStub = {
      body,
      documentElement: { tagName: 'HTML' },
      elementsFromPoint: () => [target],
      querySelectorAll: () => [target],
      getElementById: () => null,
    };
    const context = vm.createContext({
      document: documentStub,
      window: { getComputedStyle: () => ({}), scrollX: 0, scrollY: 0 },
    });
    const picked = vm.runInContext(pickAtPointScript(1, 2), context) as { selector: string };
    // Inside the attribute's quotes, each quote and backslash of the value is escaped with a backslash.
    expect(picked.selector).toBe('button[data-testid="say \\"hi\\" \\\\ now"]');
    // And reading the quoted string back gives the original value.
    const quoted = picked.selector.slice(picked.selector.indexOf('"') + 1, picked.selector.lastIndexOf('"'));
    expect(quoted.replace(/\\(.)/g, '$1')).toBe(testId);
    expect(picked.selector).not.toContain('__HELPERS__');
  });
});
