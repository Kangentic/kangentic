/**
 * A project delete stops that project's storage upkeep (`retrieval-service.ts`,
 * Sentry DESKTOP-61).
 *
 * Storage upkeep runs `transcripts.convertLegacy`, `vec.migrateLayout` and
 * `index.buildWhenQuiet` in turn for the project that opened. A delete calls
 * `retrievalService.stop(projectId)` (`cleanupProject`) before the worker closes
 * the database. Before this, `stop` cancelled only the open sweep, so the upkeep
 * kept its worker job and went on to its next step for a project being deleted.
 *
 * The retrieval client is a spy, and `transcripts.convertLegacy` is held open on
 * a promise the test settles, so what is observed is which worker calls main
 * makes after the stop. Tier: Unit.
 *
 * Red-green: drop the `cancelStorageUpkeep(projectId)` line from `stop` and the
 * first case fails: no `job.cancel` reaches the worker for the upkeep's job.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { BoardEventBus } from '../../src/main/mobile-bridge/board-event-bus';

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));

const clientMock = vi.hoisted(() => {
  let settleConversion: (() => void) | null = null;
  return {
    /** Lets the held `transcripts.convertLegacy` call answer. */
    settleConversion: () => settleConversion?.(),
    call: vi.fn(async (method: string): Promise<unknown> => {
      switch (method) {
        case 'transcripts.convertLegacy':
          await new Promise<void>((resolve) => {
            settleConversion = resolve;
          });
          return { converted: 0, moved: 0, bytes: 0 };
        case 'vec.migrateLayout': return { copied: 0, switched: false, freedBlocks: 0 };
        case 'index.buildWhenQuiet': return { built: [] };
        case 'archive.sweep': return { archived: 0, purged: 0 };
        default: return undefined;
      }
    }),
    notifyRunning: vi.fn(),
  };
});
vi.mock('../../src/main/retrieval/retrieval-client', () => ({
  RetrievalUnavailableError: class extends Error {},
  retrievalClient: {
    on: vi.fn(),
    call: clientMock.call,
    notifyRunning: clientMock.notifyRunning,
    closeProject: vi.fn(async () => undefined),
    unavailableReason: null,
  },
}));

vi.mock('../../src/main/retrieval/embedder/embed-engine', () => ({
  embedEngine: {
    attach: vi.fn(),
    setOnRecordsEmbedded: vi.fn(),
    markDirty: vi.fn(),
    dispose: vi.fn(),
    getEmbedder: vi.fn(() => null),
    reconcile: vi.fn(),
    activeDevice: null,
    workerCrashed: false,
    workerCrashReason: null,
  },
}));
vi.mock('../../src/main/retrieval/graph-facade', () => ({
  graphService: {
    notifyChanged: vi.fn(),
    setSummaryActivity: vi.fn(),
    setOnEmbeddingsWaiting: vi.fn(),
    setSummaryNamesOn: vi.fn(),
    setProjectIds: vi.fn(),
  },
}));

const PROJECT = { id: 'project-being-deleted', name: 'Demo', path: '/mock/repo' };

/** Indexing off, so the open goes straight to the storage upkeep. */
function makeContext(): IpcContext {
  return {
    sessionManager: Object.assign(new EventEmitter(), { getSession: () => undefined, getSessionProjectId: () => undefined }),
    boardEvents: new BoardEventBus(),
    configManager: { load: () => ({ knowledgeGraph: { indexingEnabled: false } }) },
    projectRepo: { list: () => [PROJECT], getById: () => null },
    currentProjectId: PROJECT.id,
  } as unknown as IpcContext;
}

function callsTo(method: string): unknown[][] {
  return clientMock.call.mock.calls.filter(([calledMethod]) => calledMethod === method);
}

describe('retrievalService.stop and the storage upkeep', () => {
  let retrievalService: typeof import('../../src/main/retrieval/retrieval-service')['retrievalService'];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // The module keeps the upkeep and its job counter as singleton state.
    vi.resetModules();
    ({ retrievalService } = await import('../../src/main/retrieval/retrieval-service'));
    retrievalService.startForProject(makeContext(), PROJECT as never);
    await vi.advanceTimersByTimeAsync(100);
  });

  afterEach(() => {
    retrievalService.dispose();
    vi.useRealTimers();
  });

  /** The job id the upkeep's first step runs under. */
  function conversionJobId(): string {
    const conversions = callsTo('transcripts.convertLegacy');
    expect(conversions).toHaveLength(1);
    return (conversions[0][1] as { jobId: string }).jobId;
  }

  it('a delete of the upkeep\'s project cancels its running step and starts none after it', async () => {
    const jobId = conversionJobId();

    retrievalService.stop(PROJECT.id);

    expect(clientMock.notifyRunning).toHaveBeenCalledWith('job.cancel', { jobId });
    // The conversion answers with what it did before the cancel reached it.
    clientMock.settleConversion();
    await vi.advanceTimersByTimeAsync(100);
    expect(callsTo('vec.migrateLayout')).toHaveLength(0);
    expect(callsTo('index.buildWhenQuiet')).toHaveLength(0);
  });

  it('a stop for another project leaves the upkeep running through every step', async () => {
    const jobId = conversionJobId();

    retrievalService.stop('project-other');

    expect(clientMock.notifyRunning).not.toHaveBeenCalledWith('job.cancel', { jobId });
    clientMock.settleConversion();
    await vi.advanceTimersByTimeAsync(100);
    expect(callsTo('vec.migrateLayout')).toEqual([['vec.migrateLayout', { projectId: PROJECT.id, jobId: expect.any(String) }, { timeoutMs: null }]]);
    expect(callsTo('index.buildWhenQuiet')).toHaveLength(1);
  });
});
