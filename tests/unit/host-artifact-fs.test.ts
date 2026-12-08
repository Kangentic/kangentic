/**
 * The artifact store's folder operations on a remote project's host (#1370):
 * how a script's `KG:` lines map to entries and errors, and that every value
 * reaches the host as an argument. A scripted host stands in for the shell, so
 * this runs on every OS. The real scripts run in local-artifact-store.test.ts.
 */
import { describe, expect, it } from 'vitest';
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
