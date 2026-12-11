/**
 * What a transcript copy does after a drop lost part of the host's stream (#913), at both ends: the host's
 * file tail that sends each file again from byte 0, and the relay that writes only what leaves no hole.
 *
 * What a user loses if one goes: a transcript copy with a stretch of the conversation missing, or one
 * that stops growing, which the conversation viewer and the search index then read as the whole story.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileTail, type FileChunkEvent } from '../../src/main/remote/helper/file-tail';
import { RemoteSessionRelay, type RemoteSessionFiles } from '../../src/main/remote/remote-session-relay';
import type { SshCliPlace } from '../../src/main/agent/shared/cli-target';

let folder: string;
const teardown: Array<() => void> = [];

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-restart-gaps-'));
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  fs.rmSync(folder, { recursive: true, force: true });
});

function tailer(options: Partial<ConstructorParameters<typeof FileTail>[0]> = {}): { tail: FileTail; events: FileChunkEvent[] } {
  const events: FileChunkEvent[] = [];
  const tail = new FileTail({ emit: (event) => events.push(event), intervalMs: 20, ...options });
  teardown.push(() => tail.dispose());
  return { tail, events };
}

const textOf = (events: FileChunkEvent[]): string => Buffer.concat(events.map((event) => Buffer.from(event.data, 'base64'))).toString('utf8');

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the file tail started over by a drop that lost chunks', () => {
  it('does not send a chunk it had read and was holding for room at its old offset', async () => {
    const file = path.join(folder, 'a.jsonl');
    const whole = 'a'.repeat(100) + 'b'.repeat(100) + 'c'.repeat(100);
    fs.writeFileSync(file, whole);
    // The link has room for one chunk. The last pass reads the second and holds it, at offset 100.
    let room = 1;
    let asked = 0;
    const { tail, events } = tailer({ chunkBytes: 100, maySend: () => { asked += 1; return room > events.length; } });
    tail.watch('s1', [{ key: '0', path: file }]);
    const ended = tail.unwatch('s1');
    await until(() => events.length === 1);
    const askedAfterFirst = asked;
    // Asked again after the first chunk went: that is the held chunk waiting.
    await until(() => asked >= askedAfterFirst + 2);

    // A drop lost chunks, so the file starts over, and then the link has room for everything.
    tail.resumeDetached({ from: 0, to: 100 });
    room = Number.MAX_SAFE_INTEGER;
    await ended;

    // The chunk held at offset 100 is not sent as it was: the next one sent starts the file again.
    expect(events[1].offset).toBe(0);
    expect(textOf(events.slice(1))).toBe(whole);
  });

  it('sends the file from byte 0 once more when the app asks for it again, even when the restart sent it all', async () => {
    const file = path.join(folder, 'a.jsonl');
    fs.writeFileSync(file, 'one\ntwo\n');
    const { tail, events } = tailer();
    tail.watch('s1', [{ key: '0', path: file }]);
    await until(() => textOf(events) === 'one\ntwo\n');

    // The drop lost chunks: the restart sends the whole file again.
    tail.resumeDetached({ from: 0, to: 100 });
    await until(() => events.length === 2);
    expect(events[1]).toMatchObject({ offset: 0, reset: false });

    // The app's answer to its first ask may have been lost, so it asks again, and until it has an answer it drops every chunk.
    tail.watch('s1', [{ key: '0', path: file }]);
    await until(() => events.length === 3);

    expect(events[2]).toMatchObject({ offset: 0, reset: false });
    expect(textOf(events.slice(2))).toBe('one\ntwo\n');
  });
});

describe('a transcript registered by the second watch, after the agent id arrives', () => {
  it('drops a chunk that starts past the copy\'s end, because the host sends the file again from its start', async () => {
    const copy = path.join(folder, 'mirror', '.claude', 'projects', 'p', 'abc.jsonl');
    const hostHome = path.join(folder, 'host-home');
    const hostProject = path.join(hostHome, 'projects', 'api');
    const shellFolder = path.join(folder, 'shell');
    fs.mkdirSync(hostProject, { recursive: true });
    const localSession = path.join(shellFolder, '.kangentic', 'sessions', 's1');
    fs.mkdirSync(localSession, { recursive: true });

    const watched: Array<{ files: Array<{ key: string; path: string }> }> = [];
    const files = {
      writeFiles: async () => undefined,
      writeFileRaw: async () => undefined,
      watchHooks: async () => undefined,
      unwatchHooks: async () => undefined,
      // The host says it starts a file over after a drop.
      watchFiles: async (_hostId: string, _sessionId: string, tailed: Array<{ key: string; path: string }>) => {
        watched.push({ files: tailed });
        return { sizes: {}, restarts: true };
      },
      unwatchFiles: async () => undefined,
      removeFiles: async () => undefined,
      removeEmptyDirectories: async () => undefined,
      runCommand: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    } satisfies RemoteSessionFiles;
    const relay = new RemoteSessionRelay({ files });
    teardown.push(() => relay.dispose());
    const place: SshCliPlace = { kind: 'ssh', hostId: 'host-a', home: hostHome, shellName: 'sh', localHome: path.join(folder, 'mirror'), roots: [{ local: shellFolder, host: hostProject }] };

    // Registered with no file: the conversation's name is not known yet, so the only watch of the copy is the second.
    await relay.register({
      hostId: 'host-a',
      sessionId: 's1',
      place,
      localSessionDirectory: localSession,
      statusOutputPath: path.join(localSession, 'status.json'),
      transcripts: { files: (id) => (id === 'abc' ? [copy] : []) },
    });
    expect(watched).toEqual([]);
    relay.setAgentSessionId('s1', 'abc');
    await until(() => watched.length === 1);
    // The answer is read a turn after the ask is recorded.
    await new Promise((resolve) => setImmediate(resolve));

    const key = watched[0].files[0].key;
    relay.deliverChunk({ type: 'fileChunk', sessionId: 's1', key, offset: 20, reset: false, size: 28, data: Buffer.from('{"n":4}\n').toString('base64') });
    // The copy has nothing, so a chunk at 20 would leave a hole the host is about to fill from byte 0.
    expect(fs.existsSync(copy)).toBe(false);

    relay.deliverChunk({ type: 'fileChunk', sessionId: 's1', key, offset: 0, reset: false, size: 28, data: Buffer.from('{"n":1}\n').toString('base64') });
    expect(fs.readFileSync(copy, 'utf8')).toBe('{"n":1}\n');
  });
});
