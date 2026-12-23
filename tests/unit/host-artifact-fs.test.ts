/**
 * The artifact store's folder operations on a remote project's host (#1370):
 * how a script's `KG:` lines map to entries and errors, and that every value
 * reaches the host as an argument. A scripted host stands in for the shell, so
 * this runs on every OS. The real scripts run in local-artifact-store.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostArtifactFs } from '../../src/main/artifacts/local/host-artifact-fs';
import { HostTransferError, type HostCommandAccess } from '../../src/main/remote/host-transfer';
import type { HostCommandRequest, HostCommandResult } from '../../src/main/remote/protocol/messages';

const PROJECT = '/home/dev/project';
const ROOT = `${PROJECT}/.kangentic/artifacts`;

type Reply = Partial<HostCommandResult> | Error;

function scriptedHost(reply: Reply): HostCommandAccess & { requests: HostCommandRequest[] } {
  const requests: HostCommandRequest[] = [];
  return {
    requests,
    async runCommand(request) {
      requests.push(request);
      if (reply instanceof Error) throw reply;
      return { code: 0, stdout: '', stderr: '', timedOut: false, ...reply };
    },
  };
}

describe('hostArtifactFs folder operations', () => {
  it('lists directories and files, stripping only the carriage return and keeping a trailing space', async () => {
    const host = scriptedHost({ stdout: 'KG:dir:v1\r\nKG:file:a b \r\nKG:ok\r\n' });
    const entries = await hostArtifactFs(host, PROJECT).listDir(`${ROOT}/task`);
    expect(entries).toEqual([
      { name: 'v1', isDirectory: true },
      { name: 'a b ', isDirectory: false },
    ]);
  });

  it('answers null for a folder the host says is missing, and an empty list for an empty folder', async () => {
    expect(await hostArtifactFs(scriptedHost({ stdout: 'KG:missing\n' }), PROJECT).listDir(`${ROOT}/task`)).toBeNull();
    expect(await hostArtifactFs(scriptedHost({ stdout: 'KG:ok\n' }), PROJECT).listDir(`${ROOT}/task`)).toEqual([]);
  });

  it('rejects when the host refuses the path', async () => {
    const host = scriptedHost({ stdout: 'KG:refused\n' });
    const failure = hostArtifactFs(host, PROJECT).listDir(`${ROOT}/task`);
    await expect(failure).rejects.toBeInstanceOf(HostTransferError);
    await expect(failure).rejects.toThrow(/refused/);
  });

  it('rejects for a script error, a non-zero exit, a command that threw and a timeout', async () => {
    const folder = `${ROOT}/task/a`;
    const target = `${ROOT}/task/b`;
    await expect(hostArtifactFs(scriptedHost({ stdout: 'KG:error:rename\n', code: 3 }), PROJECT).renameFolder(folder, target)).rejects.toThrow(/rename/);
    await expect(hostArtifactFs(scriptedHost({ stdout: 'KG:ok\n', code: 2, stderr: 'boom\n' }), PROJECT).listDir(`${ROOT}/task`)).rejects.toThrow(/boom/);
    await expect(hostArtifactFs(scriptedHost({ stdout: 'KG:ok\n', code: 2 }), PROJECT).listDir(`${ROOT}/task`)).rejects.toThrow(/exited with 2/);

    const thrown = hostArtifactFs(scriptedHost(new Error('link down')), PROJECT).listDir(`${ROOT}/task`);
    await expect(thrown).rejects.toBeInstanceOf(HostTransferError);
    await expect(thrown).rejects.toThrow(/link down/);

    const timedOut = hostArtifactFs(scriptedHost({ code: null, timedOut: true }), PROJECT).listDir(`${ROOT}/task`);
    await expect(timedOut).rejects.toBeInstanceOf(HostTransferError);
    await expect(timedOut).rejects.toThrow(/too long/);

    await expect(hostArtifactFs(scriptedHost({ error: 'cannot start' }), PROJECT).listDir(`${ROOT}/task`)).rejects.toThrow(/cannot start/);
  });

  it('does not treat a cut-short script as done', async () => {
    const cutShort = scriptedHost({ stdout: '', code: 0 });
    await expect(hostArtifactFs(cutShort, PROJECT).removeTree(`${ROOT}/task`)).rejects.toThrow(/did not finish/);
    await expect(hostArtifactFs(cutShort, PROJECT).renameFolder(`${ROOT}/task/a`, `${ROOT}/task/b`)).rejects.toThrow(/did not finish/);
    await expect(hostArtifactFs(scriptedHost({ stdout: 'KG:ok\n' }), PROJECT).removeTree(`${ROOT}/task`)).resolves.toBeUndefined();
  });

  it('reads the byte count of a folder', async () => {
    const host = scriptedHost({ stdout: 'KG:bytes:15\nKG:ok' });
    expect(await hostArtifactFs(host, PROJECT).treeBytes(`${ROOT}/task`)).toBe(15);
    expect(await hostArtifactFs(scriptedHost({ stdout: 'KG:bytes:abc\nKG:ok' }), PROJECT).treeBytes(`${ROOT}/task`)).toBe(0);
  });

  it('reads each file\'s size, hash and path from one ask, with no hash for a file the host could not read', async () => {
    const first = 'a'.repeat(64);
    const second = '0123456789abcdef'.repeat(4);
    const host = scriptedHost({ stdout: `KG:hash:12:${first}:boards/a b.html\r\nKG:hash:7::locked.css\nKG:hash:3:${second}:shots/10:30.png\nKG:ok\n` });
    const folder = `${ROOT}/task/artifact/v2`;
    expect(await hostArtifactFs(host, PROJECT).hashTree?.(folder)).toEqual([
      { path: 'boards/a b.html', size: 12, hash: first },
      { path: 'locked.css', size: 7, hash: null },
      { path: 'shots/10:30.png', size: 3, hash: second },
    ]);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0].args.slice(3)).toEqual(['hash', ROOT, folder]);
    expect(await hostArtifactFs(scriptedHost({ stdout: 'KG:missing\n' }), PROJECT).hashTree?.(folder)).toBeNull();
  });

  it('passes the op, root and paths as separate arguments, never in the script text', async () => {
    const hostile = `${ROOT}/task/$(touch pwned);'x`;
    const host = scriptedHost({ stdout: 'KG:ok\n' });
    await hostArtifactFs(host, PROJECT).removeTree(hostile);
    expect(host.requests).toHaveLength(1);
    const [request] = host.requests;
    expect(request.file).toBe('sh');
    expect(request.args[0]).toBe('-c');
    expect(request.args.slice(3)).toEqual(['remove', ROOT, hostile]);
    expect(request.args[1]).not.toContain(hostile);
    expect(request.args[1]).not.toContain(ROOT);
    expect(request.timeoutMs).toBeGreaterThan(0);

    const renameHost = scriptedHost({ stdout: 'KG:ok\n' });
    await hostArtifactFs(renameHost, PROJECT).renameFolder(`${ROOT}/task/a b`, `${ROOT}/task/c`);
    expect(renameHost.requests[0].args.slice(3)).toEqual(['rename', ROOT, `${ROOT}/task/a b`, `${ROOT}/task/c`]);
  });

  it('names its own folder in a refusal: drawings for a drawings fs, artifacts by default', async () => {
    const host = scriptedHost({ stdout: 'KG:ok\n' });
    const outside = `${PROJECT}/src`;
    await expect(hostArtifactFs(host, PROJECT, 'drawings').listDir(outside)).rejects.toThrow(/outside the drawings folder/);
    await expect(hostArtifactFs(host, PROJECT, 'drawings').readFile(outside, 10)).rejects.toThrow(/outside the drawings folder/);
    await expect(hostArtifactFs(host, PROJECT).listDir(outside)).rejects.toThrow(/outside the artifacts folder/);
    expect(host.requests).toEqual([]);
  });

  it('refuses a path outside the artifacts folder before asking the host anything', async () => {
    const host = scriptedHost({ stdout: 'KG:ok\n' });
    const artifactFs = hostArtifactFs(host, PROJECT);
    const outside = [`${PROJECT}/src`, `${PROJECT}/.kangentic/artifacts-other`, ROOT, `${ROOT}/../escape`];
    for (const target of outside) {
      await expect(artifactFs.listDir(target)).rejects.toBeInstanceOf(HostTransferError);
      await expect(artifactFs.treeBytes(target)).rejects.toBeInstanceOf(HostTransferError);
      await expect(artifactFs.removeTree(target)).rejects.toBeInstanceOf(HostTransferError);
      await expect(artifactFs.readFile(target, 10)).rejects.toBeInstanceOf(HostTransferError);
      await expect(artifactFs.writeFile(target, Buffer.from('x'))).rejects.toBeInstanceOf(HostTransferError);
    }
    await expect(artifactFs.renameFolder(`${ROOT}/task/a`, `${PROJECT}/elsewhere`)).rejects.toBeInstanceOf(HostTransferError);
    await expect(artifactFs.renameFolder(`${PROJECT}/elsewhere`, `${ROOT}/task/a`)).rejects.toBeInstanceOf(HostTransferError);
    expect(host.requests).toEqual([]);
  });
});

/** A host that answers a read of the file at `size`, in the shape the read script prints. Offsets and lengths are the request's own. */
function sizedHost(sizes: Array<number | 'missing'>): HostCommandAccess & { requests: HostCommandRequest[] } {
  const requests: HostCommandRequest[] = [];
  return {
    requests,
    async runCommand(request) {
      requests.push(request);
      const size = sizes[Math.min(requests.length - 1, sizes.length - 1)];
      if (size === 'missing') return { code: 0, stdout: 'KG:missing\n', stderr: '', timedOut: false };
      const length = Math.min(Number(request.args[5]), Math.max(0, size - Number(request.args[4])));
      return { code: 0, stdout: `KG:size:${size}\nKG:out:${Buffer.alloc(length, 7).toString('base64')}\n`, stderr: '', timedOut: false };
    },
  };
}

describe('hostArtifactFs openRead', () => {
  const FILE = `${ROOT}/task/artifact/original/clip.mp4`;

  it('asks once for the size, and reads a span of a file whose size has not changed', async () => {
    const host = sizedHost([100, 100]);
    const handle = await hostArtifactFs(host, PROJECT).openRead(FILE);
    expect(handle?.size).toBe(100);
    expect(host.requests).toHaveLength(1);
    expect((await handle?.read(10, 5))?.equals(Buffer.alloc(5, 7))).toBe(true);
    // Every read is held to the folder, so a link out of it is refused by the host.
    expect(host.requests[1].args[7]).toBe(ROOT);
  });

  it('answers null for a file the host does not hold', async () => {
    expect(await hostArtifactFs(sizedHost(['missing']), PROJECT).openRead(FILE)).toBeNull();
  });

  it('fails a read once the file is a different size, or gone', async () => {
    const grown = await hostArtifactFs(sizedHost([100, 140]), PROJECT).openRead(FILE);
    await expect(grown?.read(0, 10)).rejects.toThrow(/changed while it was being read/);
    const gone = await hostArtifactFs(sizedHost([100, 'missing']), PROJECT).openRead(FILE);
    await expect(gone?.read(0, 10)).rejects.toBeInstanceOf(HostTransferError);
  });

  it('refuses a path outside its folder before asking the host', async () => {
    const host = sizedHost([100]);
    await expect(hostArtifactFs(host, PROJECT).openRead(`${PROJECT}/src/a.mp4`)).rejects.toThrow(/outside the artifacts folder/);
    expect(host.requests).toEqual([]);
  });
});

describe('hostArtifactFs copyIn', () => {
  const TARGET = `${ROOT}/task/artifact/original/clip.mp4`;
  let scratch: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-host-copy-'));
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  it('copies a file already on the host there, so none of its bytes cross the link', async () => {
    const host = scriptedHost({ stdout: 'KG:size:5000\nKG:ok\n' });
    const written = await hostArtifactFs(host, PROJECT).copyIn(TARGET, { place: 'host', path: '/home/dev/clip.mp4', size: 5000 });
    expect(written).toBe(5000);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0].args.slice(3, 5)).toEqual(['/home/dev/clip.mp4', TARGET]);
    expect(host.requests[0].stdin).toBeUndefined();
  });

  it('sends a file from this computer in pieces, reporting progress, and can be stopped', async () => {
    const source = path.join(scratch, 'clip.mp4');
    fs.writeFileSync(source, Buffer.alloc(300 * 1024, 3));
    const steps: string[] = [];
    const host: HostCommandAccess = {
      async runCommand(request) {
        steps.push(request.args[5] ?? '');
        return { code: 0, stdout: 'KG:ok\n', stderr: '', timedOut: false };
      },
    };
    const progress: number[] = [];
    const written = await hostArtifactFs(host, PROJECT).copyIn(TARGET, { place: 'local', path: source, size: 300 * 1024, onProgress: (sent) => progress.push(sent) });
    expect(written).toBe(300 * 1024);
    expect(steps).toEqual(['first', 'more', 'more', 'finish']);
    expect(progress.at(-1)).toBe(300 * 1024);

    const stopped = new AbortController();
    stopped.abort();
    steps.length = 0;
    await expect(hostArtifactFs(host, PROJECT).copyIn(TARGET, { place: 'local', path: source, size: 300 * 1024, stop: stopped.signal })).rejects.toBeInstanceOf(HostTransferError);
    expect(steps).toEqual([]);
  });

  it('refuses a target outside its folder before asking the host', async () => {
    const host = scriptedHost({ stdout: 'KG:ok\n' });
    await expect(hostArtifactFs(host, PROJECT).copyIn(`${PROJECT}/src/clip.mp4`, { place: 'host', path: '/home/dev/clip.mp4', size: 1 })).rejects.toThrow(/outside the artifacts folder/);
    expect(host.requests).toEqual([]);
  });
});
