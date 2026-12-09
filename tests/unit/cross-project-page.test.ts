/**
 * Unit coverage for src/renderer/hooks/useCrossProjectPage.ts.
 *
 * The module answers "is a page that spans projects (Usage, Monitor, Knowledge
 * Graph, Workflows) showing in the app?" for the title bar, the Command Terminal
 * panel's open path and its shortcut. Two things must hold:
 *
 *   - A page that is popped out into its own window does NOT count. The
 *     imperative read and the React hook are two hand-written copies of one
 *     predicate, and the agreement check below is what keeps them from drifting.
 *   - closeCrossProjectPages() closes only the pages that are open. The Knowledge
 *     Graph's close resets its project scope and ends its chat, so it must not
 *     run on a graph the user never had up.
 *
 * The vitest config has no DOM environment and no @testing-library/react, so
 * `zustand`'s `create` is mocked to build the real vanilla store with a hook
 * that reads the live state through its selector. That lets the hook run as a
 * plain function against the real stores, with no React render.
 *
 * Red-green: drop one `!poppedOut[...]` term from isCrossProjectPageShowing (or
 * one `!...PoppedOut` term from the hook) and the matching popped-out case
 * fails; drop the `if (knowledgeGraph.graphOpen)` guard and the all-closed
 * close case fails.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  type Initializer = Parameters<typeof actual.createStore>[0];
  const makeBoundStore = (initializer: Initializer) => {
    const api = actual.createStore(initializer);
    const useBoundStore = (selector: (state: unknown) => unknown = (state) => state) => selector(api.getState());
    return Object.assign(useBoundStore, api);
  };
  const create = (initializer?: Initializer) => (initializer ? makeBoundStore(initializer) : makeBoundStore);
  return { ...actual, create };
});

import {
  closeCrossProjectPages,
  isCrossProjectPageShowing,
  useCrossProjectPageShowing,
} from '../../src/renderer/hooks/useCrossProjectPage';
import { useUsageDashboardStore } from '../../src/renderer/stores/usage-dashboard-store';
import { useMonitorStore } from '../../src/renderer/stores/monitor-store';
import { useKnowledgeGraphStore } from '../../src/renderer/stores/knowledge-graph-store';
import { useWorkflowsPageStore } from '../../src/renderer/stores/workflows-page-store';
import { usePopOutStore } from '../../src/renderer/stores/pop-out-store';
import { popOutInstanceKey } from '../../src/shared/pop-out/pop-out';

type PageKind = 'stats' | 'monitor' | 'knowledge-graph' | 'workflows';

const PAGES: Array<{ kind: PageKind; open: () => void }> = [
  { kind: 'stats', open: () => useUsageDashboardStore.setState({ statsOpen: true }) },
  { kind: 'monitor', open: () => useMonitorStore.setState({ monitorOpen: true }) },
  { kind: 'knowledge-graph', open: () => useKnowledgeGraphStore.setState({ graphOpen: true }) },
  { kind: 'workflows', open: () => useWorkflowsPageStore.setState({ pageOpen: true }) },
];

const originalCloses = {
  stats: useUsageDashboardStore.getState().close,
  monitor: useMonitorStore.getState().close,
  graph: useKnowledgeGraphStore.getState().close,
  workflows: useWorkflowsPageStore.getState().close,
};

const closeSpies = {
  stats: vi.fn(),
  monitor: vi.fn(),
  graph: vi.fn(),
  workflows: vi.fn(),
};

function popOut(kind: PageKind): void {
  usePopOutStore.setState({ openInstanceKeys: { [popOutInstanceKey(kind, {})]: true } });
}

/** Reads the predicate both ways and fails if the two copies disagree. */
function showing(): boolean {
  const imperative = isCrossProjectPageShowing();
  // eslint-disable-next-line react-hooks/rules-of-hooks -- the zustand mock above makes every store hook a plain selector read, so the hook runs as a function here with no React render.
  const subscribed = useCrossProjectPageShowing();
  expect(subscribed).toBe(imperative);
  return imperative;
}

beforeEach(() => {
  useUsageDashboardStore.setState({ statsOpen: false, close: closeSpies.stats });
  useMonitorStore.setState({ monitorOpen: false, close: closeSpies.monitor });
  useKnowledgeGraphStore.setState({ graphOpen: false, close: closeSpies.graph });
  useWorkflowsPageStore.setState({ pageOpen: false, close: closeSpies.workflows });
  usePopOutStore.setState({ openInstanceKeys: {} });
  for (const spy of Object.values(closeSpies)) spy.mockClear();
});

afterAll(() => {
  useUsageDashboardStore.setState({ close: originalCloses.stats });
  useMonitorStore.setState({ close: originalCloses.monitor });
  useKnowledgeGraphStore.setState({ close: originalCloses.graph });
  useWorkflowsPageStore.setState({ close: originalCloses.workflows });
});

describe('cross-project page showing', () => {
  it('is false with no page open', () => {
    expect(showing()).toBe(false);
  });

  for (const page of PAGES) {
    describe(page.kind, () => {
      it('counts while open in the app', () => {
        page.open();
        expect(showing()).toBe(true);
      });

      it('does not count while popped out into its own window', () => {
        page.open();
        popOut(page.kind);
        expect(showing()).toBe(false);
      });

      it('is false when only its pop-out key is set and the page is closed', () => {
        popOut(page.kind);
        expect(showing()).toBe(false);
      });

      it('still counts when a different page is the one popped out', () => {
        page.open();
        const otherKind = PAGES.find((candidate) => candidate.kind !== page.kind)!.kind;
        popOut(otherKind);
        expect(showing()).toBe(true);
      });
    });
  }
});

describe('closeCrossProjectPages', () => {
  it('calls no close when every page is closed, the Knowledge Graph included', () => {
    closeCrossProjectPages();
    expect(closeSpies.stats).not.toHaveBeenCalled();
    expect(closeSpies.monitor).not.toHaveBeenCalled();
    expect(closeSpies.graph).not.toHaveBeenCalled();
    expect(closeSpies.workflows).not.toHaveBeenCalled();
  });

  const closeKeyFor: Record<PageKind, keyof typeof closeSpies> = {
    stats: 'stats',
    monitor: 'monitor',
    'knowledge-graph': 'graph',
    workflows: 'workflows',
  };

  for (const page of PAGES) {
    it(`closes only ${page.kind} when it alone is open`, () => {
      page.open();
      closeCrossProjectPages();
      for (const [name, spy] of Object.entries(closeSpies)) {
        if (name === closeKeyFor[page.kind]) expect(spy).toHaveBeenCalledTimes(1);
        else expect(spy).not.toHaveBeenCalled();
      }
    });
  }
});
