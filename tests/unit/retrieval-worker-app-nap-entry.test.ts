/**
 * The retrieval worker entry's App Nap wiring (`retrieval-worker.ts`): `init`
 * with `appNapHeld: true` begins the worker's own activity, later `appNapHeld`
 * messages end and begin it, a malformed `held` counts as false, and the
 * `appNap.selfCheck` request reaches the activity. The options the entry hands
 * the activity carry its state and its failures back to main. koffi is
 * darwin-only, so `createAppNapActivity` is replaced with a fake whose begin and
 * end are spies; the entry is driven through a stand-in `process.parentPort`, as
 * in retrieval-worker-init-thread.test.ts.
 *
 * Red-green: drop `if (message.appNapHeld) workerAppNap.applyHeld(true)` from
 * `initialize` and the first test goes red; make the `appNapHeld` branch pass
 * `message.held` unchecked and the malformed case goes red; drop `onStateChange`
 * from the activity's options (it is optional, so typecheck passes) and the
 * forwarding case goes red.
 *
 * Tier: Unit.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkpointRunner } from '../../src/main/retrieval/worker/checkpoint-runner';
import type { AppNapActivityOptions } from '../../src/main/platform/app-nap-activity';
import type { FromWorkerMessage } from '../../src/main/retrieval/worker/protocol';

const { fakeActivity, built } = vi.hoisted(() => ({
  fakeActivity: {
    begin: vi.fn(),
    end: vi.fn(),
    state: () => 'none' as const,
    prepare: async () => {},
    selfCheck: vi.fn(async () => ({ outcome: 'passed' as const, errorName: null })),
  },
  built: { options: null as AppNapActivityOptions | null },
}));

vi.mock('../../src/main/platform/app-nap-activity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/platform/app-nap-activity')>()),
  createAppNapActivity: (options: AppNapActivityOptions) => {
    built.options = options;
    return fakeActivity;
  },
}));

type PortListener = (event: { data: unknown }) => void;

let messageListener: PortListener | null = null;
let directory: string;
const posted: FromWorkerMessage[] = [];
const replies = new Map<number, (reply: FromWorkerMessage) => void>();

const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-worker-app-nap-'));
  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: {
      on: (eventName: string, listener: PortListener) => {
        if (eventName === 'message') messageListener = listener;
      },
      postMessage: (message: FromWorkerMessage) => {
        posted.push(message);
        if (message.type === 'reply') replies.get(message.id)?.(message);
      },
    },
  });
  await import('../../src/main/retrieval/worker/retrieval-worker');
});

afterAll(() => {
  checkpointRunner.configure(null);
  Object.assign(console, originalConsole);
  Reflect.deleteProperty(process, 'parentPort');
  fs.rmSync(directory, { recursive: true, force: true });
});

function send(data: unknown): void {
  if (!messageListener) throw new Error('the worker entry did not register a message listener');
  messageListener({ data });
}

describe('retrieval worker entry: its App Nap hold', () => {
  it('begins at init when main holds, and follows main\'s later ends and begins', async () => {
    send({ type: 'init', projectsDir: directory, vecLoadablePath: null, appNapHeld: true });
    expect(fakeActivity.begin).toHaveBeenCalledTimes(1);
    expect(fakeActivity.end).not.toHaveBeenCalled();

    send({ type: 'appNapHeld', held: false });
    expect(fakeActivity.end).toHaveBeenCalledTimes(1);

    send({ type: 'appNapHeld', held: true });
    expect(fakeActivity.begin).toHaveBeenCalledTimes(2);

    // A malformed value is not a hold: it lets go.
    send({ type: 'appNapHeld', held: 'yes' });
    expect(fakeActivity.end).toHaveBeenCalledTimes(2);
    expect(fakeActivity.begin).toHaveBeenCalledTimes(2);
  });

  // Without these, every crash record reads app_nap=unreported and a failed activity never
  // reaches main (Sentry DESKTOP-63 is triaged on both).
  it('posts the activity\'s state changes and failures to main', () => {
    if (!built.options) throw new Error('the worker entry built no App Nap activity');
    built.options.onStateChange?.('held');
    expect(posted).toContainEqual({ type: 'appNapState', state: 'held' });

    built.options.reporter.report(new TypeError('begin failed'), { tags: { stage: 'begin' } });
    expect(posted).toContainEqual({ type: 'handledError', code: 'app_nap_begin', errorName: 'TypeError' });
  });

  it('answers the appNap.selfCheck request with its own activity\'s result', async () => {
    const reply = new Promise<FromWorkerMessage>((resolve) => replies.set(7, resolve));
    send({ type: 'request', id: 7, method: 'appNap.selfCheck', params: {} });
    await expect(reply).resolves.toMatchObject({ type: 'reply', id: 7, ok: true, result: { outcome: 'passed', errorName: null } });
    expect(fakeActivity.selfCheck).toHaveBeenCalledTimes(1);
  });
});
