/**
 * Which items `useLabelUsage` reads (#1521). The label suggestions and the
 * Labels popover both read this hook, and the delete confirm shows its count, so
 * a source it stops reading takes that source's labels out of all three.
 *
 * No jsdom here, so the real hook is rendered once through `react-dom/server`.
 * A server render reads a Zustand store's initial state and ignores `setState`,
 * so the three stores are stand-ins that run the hook's selectors over one seed.
 */
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const seed = vi.hoisted(() => ({
  backlog: { items: [{ labels: ['shared', 'on-backlog-item'] }] },
  board: {
    tasks: [{ labels: ['shared', 'on-open-card'] }],
    archivedTasks: [{ labels: ['shared', 'on-done-card'] }],
    olderLabelCounts: [['shared', 2], ['on-older-done-card', 1]],
  },
  config: { config: { backlog: { labelColors: { 'color-only': '#3b82f6' } } } },
}));

vi.mock('../../src/renderer/stores/backlog-store', () => ({
  useBacklogStore: (selector: (state: typeof seed.backlog) => unknown) => selector(seed.backlog),
}));
vi.mock('../../src/renderer/stores/board-store', () => ({
  useBoardStore: (selector: (state: typeof seed.board) => unknown) => selector(seed.board),
}));
vi.mock('../../src/renderer/stores/config-store', () => ({
  useConfigStore: (selector: (state: typeof seed.config) => unknown) => selector(seed.config),
}));

import { useLabelUsage } from '../../src/renderer/hooks/useLabelUsage';

describe('useLabelUsage', () => {
  it('counts backlog items, open cards and Done cards, and lists a saved color at zero', () => {
    const captured: { usage: Map<string, number> | null } = { usage: null };
    function Probe(): null {
      captured.usage = useLabelUsage();
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));

    expect(Object.fromEntries(captured.usage ?? [])).toEqual({
      shared: 5,
      'on-backlog-item': 1,
      'on-open-card': 1,
      'on-done-card': 1,
      'on-older-done-card': 1,
      'color-only': 0,
    });
  });
});
