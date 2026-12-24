/**
 * The pixel diff client across a hot update. Each copy of the module builds its own worker, so a
 * new copy ends the last one's: at once when idle, and after the last reply when a comparison is
 * still running, since the view waiting on it keeps the old copy.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DecodedImageSide } from '../../src/renderer/components/dialogs/task-detail/changes/diff-content';
import { loadHotModule } from './helpers/hot-module';

type PixelDiffClient = typeof import('../../src/renderer/components/dialogs/task-detail/changes/pixel-diff-client');

interface FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null;
  posted: Array<{ id: number }>;
  terminate: () => void;
}

function side(): DecodedImageSide {
  return { kind: 'image', size: 64, dataUrl: 'data:image/png;base64,AAAA', width: 2, height: 2 };
}

async function loadClient() {
  const workers: FakeWorker[] = [];
  class StubWorker implements FakeWorker {
    onmessage: FakeWorker['onmessage'] = null;
    posted: FakeWorker['posted'] = [];
    terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
    postMessage(request: { id: number }): void {
      this.posted.push(request);
    }
  }
  const hotModule = await loadHotModule<PixelDiffClient>(
    'src/renderer/components/dialogs/task-detail/changes/pixel-diff-client.ts',
    { './pixel-diff.worker?worker': { __esModule: true, default: StubWorker } },
  );
  return { hotModule, workers };
}

function reply(worker: FakeWorker, index: number): void {
  worker.onmessage?.({
    data: { id: worker.posted[index].id, ok: true, maskUrl: 'data:image/png;base64,BBBB', changedPixels: 1, totalPixels: 4 },
  });
}

describe('the pixel diff client across a hot update', () => {
  it('ends an idle worker as soon as a new copy loads', async () => {
    const { hotModule, workers } = await loadClient();
    const pending = hotModule.evaluate().computePixelDiff(side(), side(), false);
    await vi.waitFor(() => expect(workers[0]?.posted).toHaveLength(1));
    reply(workers[0], 0);
    await pending;
    expect(workers[0].terminate).not.toHaveBeenCalled();

    hotModule.evaluate();

    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('keeps a busy worker until its last reply, which still reaches the caller', async () => {
    const { hotModule, workers } = await loadClient();
    const first = hotModule.evaluate();
    const earlier = first.computePixelDiff(side(), side(), false);
    const later = first.computePixelDiff(side(), side(), false);
    await vi.waitFor(() => expect(workers[0]?.posted).toHaveLength(2));

    hotModule.evaluate();
    expect(workers[0].terminate).not.toHaveBeenCalled();
    reply(workers[0], 0);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    reply(workers[0], 1);

    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    expect(await earlier).toMatchObject({ status: 'done' });
    expect(await later).toMatchObject({ status: 'done' });
  });
});
