/**
 * PopOutButton's accessible name: `label ?? (isOpen ? 'Focus detached window' : 'Open in new window')`.
 *
 * Unit tier, not the UI tier, because the open branch cannot be reached in a page. Strict mutual
 * exclusivity (.claude/rules/pop-out-surface-registry.md) unmounts the in-app surface in the same
 * commit that flips `isOpen`: AppLayout renders `{statsOpen && !statsPopOut.isOpen && <StatsPage />}`
 * and TaskDetailBody guards the Changes and Browser panes the same way, so the button that says
 * "Focus detached window" is never on screen in the main window. A pop-out window never loads the
 * open set. The closed default is pinned in tests/ui/usage-dashboard.spec.ts; the open name and the
 * `label` override are pinned here. So is `DetachableSurfaceHeader`'s default: the icon, unless the
 * header asks for the pill.
 *
 * `react-dom/server`, no jsdom, like tooltip.test.ts. A static render reads a zustand store's
 * INITIAL state, so the pop-out store is replaced by a stand-in that reads a mutable record. The real
 * `usePopOut` and `popOutInstanceKey` still run, so the key the button looks up is the real one.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup as renderBareMarkup } from 'react-dom/server';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { popOutInstanceKey } from '../../src/shared/pop-out/pop-out';
import { DetachableSurfaceHeader } from '../../src/renderer/pop-out/DetachableSurfaceHeader';
import { PopOutButton } from '../../src/renderer/pop-out/PopOutButton';

/** A static render inside the I18nProvider the button's `useLingui` reads from, as in the app. */
function renderToStaticMarkup(element: ReactElement): string {
  return renderBareMarkup(createElement(I18nProvider, { i18n }, element));
}

// vi.mock and vi.hoisted run before the imports above, so PopOutButton sees the stand-in store.
const openInstanceKeys = vi.hoisted(() => ({ current: {} as Record<string, true> }));

vi.mock('../../src/renderer/stores/pop-out-store', () => ({
  usePopOutStore: <Selected>(select: (state: { openInstanceKeys: Record<string, true> }) => Selected): Selected =>
    select({ openInstanceKeys: openInstanceKeys.current }),
}));

const TASK_PARAMS = { taskId: 'task-pop-out', projectId: 'proj-pop-out' };

/** The opening tag of the button, whatever order its attributes come in. */
function buttonTag(markup: string): string {
  const match = /^<button[^>]*>/.exec(markup);
  if (match === null) throw new Error(`Markup does not start with a button: ${markup}`);
  return match[0];
}

function ariaLabelOf(openingTag: string): string | null {
  const match = /\saria-label="([^"]*)"/.exec(openingTag);
  return match === null ? null : match[1];
}

describe('PopOutButton name', () => {
  beforeEach(() => {
    openInstanceKeys.current = {};
  });

  it('says it opens a new window while the surface is attached', () => {
    const tag = buttonTag(renderToStaticMarkup(createElement(PopOutButton, { kind: 'stats', params: {} })));
    expect(ariaLabelOf(tag)).toBe('Open in new window');
    expect(tag).toContain('data-testid="pop-out-button-stats"');
  });

  it('says it focuses the window once the surface is detached', () => {
    openInstanceKeys.current = { [popOutInstanceKey('stats', {})]: true };
    const tag = buttonTag(renderToStaticMarkup(createElement(PopOutButton, { kind: 'stats', params: {} })));
    expect(ariaLabelOf(tag)).toBe('Focus detached window');
  });

  it('names a task-scoped surface by its own instance key, not another one', () => {
    const params = TASK_PARAMS;
    const render = (): string => buttonTag(renderToStaticMarkup(createElement(PopOutButton, { kind: 'changes', params })));

    // Another task's window and another kind's window for the same task are not this surface.
    openInstanceKeys.current = {
      [popOutInstanceKey('changes', { taskId: 'task-other', projectId: params.projectId })]: true,
      [popOutInstanceKey('browser', params)]: true,
      [popOutInstanceKey('stats', {})]: true,
    };
    expect(ariaLabelOf(render())).toBe('Open in new window');

    openInstanceKeys.current = { [popOutInstanceKey('changes', params)]: true };
    expect(ariaLabelOf(render())).toBe('Focus detached window');
  });

  it('keeps an explicit label in both states', () => {
    const render = (): string => buttonTag(renderToStaticMarkup(
      createElement(PopOutButton, { kind: 'browser', params: TASK_PARAMS, label: 'Pop the page out' }),
    ));

    expect(ariaLabelOf(render())).toBe('Pop the page out');
    openInstanceKeys.current = { [popOutInstanceKey('browser', TASK_PARAMS)]: true };
    expect(ariaLabelOf(render())).toBe('Pop the page out');
  });

  it('shows its name as text when labeled, with no tip and no separate aria-label', () => {
    const markup = renderToStaticMarkup(createElement(PopOutButton, { kind: 'stats', params: {}, labeled: true }));
    const tag = buttonTag(markup);
    // The text is the name, so a tip or an aria-label would only repeat it.
    expect(markup).toContain('>Open in new window</span>');
    expect(tag).toContain('data-testid="pop-out-button-stats"');
    expect(ariaLabelOf(tag)).toBeNull();
    expect(markup).not.toContain('aria-description');
  });

  it('keeps the icon in a detachable header unless the header asks for the pill', () => {
    // The Changes panel's header is narrow and asks for nothing; the rail's pages ask.
    const headerButton = (popOutLabeled?: boolean): string => {
      const markup = renderToStaticMarkup(createElement(DetachableSurfaceHeader<'changes'>, {
        kind: 'changes', params: TASK_PARAMS, popOutLabeled, children: null,
      }));
      const match = /<button[\s\S]*?<\/button>/.exec(markup);
      if (match === null) throw new Error(`The header has no button: ${markup}`);
      return match[0];
    };

    const icon = headerButton();
    expect(ariaLabelOf(buttonTag(icon))).toBe('Open in new window');
    expect(icon).not.toContain('>Open in new window<');

    expect(headerButton(true)).toContain('>Open in new window</span>');
  });

  it('reads no description, because the tip only repeats the name', () => {
    const closed = renderToStaticMarkup(createElement(PopOutButton, { kind: 'stats', params: {} }));
    expect(closed).not.toContain('aria-description');

    openInstanceKeys.current = { [popOutInstanceKey('stats', {})]: true };
    const open = renderToStaticMarkup(createElement(PopOutButton, { kind: 'stats', params: {} }));
    expect(open).not.toContain('aria-description');
  });
});
