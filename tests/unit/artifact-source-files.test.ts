/**
 * What an agent hands kangentic_artifact_save (#1370): the files of a path on
 * this computer, or on a remote project's host. A name that would climb out of
 * the folder is refused before any read, a file over the per-file limit is
 * copied from where it is and never read, and a listing that failed part way is
 * an error, never a short list.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIST_SOURCE_SCRIPT, readHostSource, readLocalSource } from '../../src/main/artifacts/local/artifact-source-files';
import { LocalArtifactRefusal } from '../../src/main/artifacts/local/local-artifact-store';
import { HostTransferError, type HostCommandAccess } from '../../src/main/remote/host-transfer';
import type { HostCommandRequest } from '../../src/main/remote/protocol/messages';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../src/shared/artifacts/local-artifacts';

const SOURCE = '/home/dev/draft';

function listing(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

/** A host that answers the listing script with `listOutput` and each file read from `files` (host path to text). */
function fakeHost(listOutput: string, files: Record<string, string> = {}): HostCommandAccess & { requests: HostCommandRequest[] } {
  const requests: HostCommandRequest[] = [];
  return {
    requests,
    async runCommand(request) {
      requests.push(request);
      if (request.args[2] === 'kangentic-artifact-source') {
        return { code: 0, stdout: listOutput, stderr: '', timedOut: false };
      }
      // A transfer read: args are `-c script name path offset length max`.
      const hostPath = request.args[3];
      const content = files[hostPath];
      if (content === undefined) return { code: 0, stdout: 'KG:missing\n', stderr: '', timedOut: false };
      const bytes = Buffer.from(content);
      return { code: 0, stdout: `KG:size:${bytes.length}\nKG:out:${bytes.toString('base64')}\n`, stderr: '', timedOut: false };
    },
  };
}

describe('readHostSource', () => {
  it('reads each listed file through the host, keeping its relative name', async () => {
    const host = fakeHost(listing('KG:file:boards/a.html', 'KG:ok'), { [`${SOURCE}/boards/a.html`]: '<p>a</p>' });
    const files = await readHostSource(host, SOURCE);
    expect(files.map((file) => file.path)).toEqual(['boards/a.html']);
    expect(files[0].bytes.toString()).toBe('<p>a</p>');
  });

  it('refuses a listed name that climbs out of the folder and reads nothing named by it', async () => {
    const host = fakeHost(listing('KG:file:boards/a.html', 'KG:file:../escape.html', 'KG:ok'), {
      [`${SOURCE}/boards/a.html`]: '<p>a</p>',
      '/home/dev/escape.html': 'secret',
    });
    const attempt = readHostSource(host, SOURCE);
    await expect(attempt).rejects.toBeInstanceOf(LocalArtifactRefusal);
    await expect(attempt).rejects.toThrow(/\.\.\/escape\.html/);
    const reads = host.requests.filter((request) => request.args[2] !== 'kangentic-artifact-source');
    expect(reads).toEqual([]);
    expect(host.requests.some((request) => request.args.some((argument) => argument.includes('escape')))).toBe(false);
  });

  it('is an error, not a short list, when the listing script reports a failure', async () => {
    const host = fakeHost(listing('KG:file:a.html', 'KG:error:find', 'KG:ok'));
    await expect(readHostSource(host, SOURCE)).rejects.toBeInstanceOf(HostTransferError);
    expect(host.requests).toHaveLength(1);
  });

  it('is an error when the listing never finished', async () => {
    const host = fakeHost(listing('KG:file:a.html'));
    await expect(readHostSource(host, SOURCE)).rejects.toBeInstanceOf(HostTransferError);
  });

  it('passes the path and the file limit to the listing as arguments', async () => {
    const hostile = '/home/dev/$(touch pwned) dir';
    const host = fakeHost(listing('KG:missing'));
    await expect(readHostSource(host, hostile)).rejects.toThrow(/Nothing is at/);
    const [request] = host.requests;
    expect(request.args[1]).toBe(LIST_SOURCE_SCRIPT);
    expect(request.args.slice(3)).toEqual([hostile, '400']);
    expect(LIST_SOURCE_SCRIPT).not.toContain(hostile);
  });
});

describe('readLocalSource', () => {
  let scratch: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-source-'));
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  it('refuses a relative path', async () => {
    await expect(readLocalSource('relative/folder')).rejects.toBeInstanceOf(LocalArtifactRefusal);
    await expect(readLocalSource('relative/folder')).rejects.toThrow(/not an absolute path/);
  });

  it('skips .git, node_modules and .kangentic folders at any depth', async () => {
    const folder = path.join(scratch, 'draft');
    for (const skipped of ['.git', 'node_modules', '.kangentic', path.join('boards', 'node_modules')]) {
      fs.mkdirSync(path.join(folder, skipped), { recursive: true });
      fs.writeFileSync(path.join(folder, skipped, 'inside.txt'), 'skip me');
    }
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    fs.writeFileSync(path.join(folder, 'boards', 'a.html'), '<p>a</p>');
    const files = await readLocalSource(folder);
    expect(files.map((file) => file.path).sort()).toEqual(['boards/a.html', 'index.html']);
  });

  it('reads a drawing folder, which is itself under .kangentic', async () => {
    const folder = path.join(scratch, '.kangentic', 'drawings', 'task-1');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    expect((await readLocalSource(folder)).map((file) => file.path)).toEqual(['index.html']);
  });

  it('skips a link inside the folder and refuses a link as the path itself', async (context) => {
    const folder = path.join(scratch, 'draft');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    const outside = path.join(scratch, 'outside.txt');
    fs.writeFileSync(outside, 'outside');
    const folderLink = path.join(scratch, 'folder-link');
    try {
      fs.symlinkSync(outside, path.join(folder, 'linked.txt'));
      fs.symlinkSync(folder, folderLink, 'dir');
    } catch { // A machine that cannot make links (Windows without the privilege) has nothing to test.
      context.skip();
      return;
    }
    const files = await readLocalSource(folder);
    expect(files.map((file) => file.path)).toEqual(['index.html']);
    await expect(readLocalSource(folderLink)).rejects.toThrow(/is a link/);
  });

  it('copies a file over the per-file limit from where it is, and holds the small ones', async () => {
    const folder = path.join(scratch, 'draft');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    const big = path.join(folder, 'big.bin');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, MAX_ARTIFACT_FILE_BYTES + 1);
    const files = await readLocalSource(folder);
    expect(files.find((file) => file.path === 'big.bin')).toEqual({
      path: 'big.bin',
      copyFrom: { place: 'local', path: big, size: MAX_ARTIFACT_FILE_BYTES + 1 },
    });
    expect(files.find((file) => file.path === 'index.html')).toEqual({ path: 'index.html', bytes: Buffer.from('<p>page</p>') });
  });

  it('still refuses a folder whose held files pass the version limit', async () => {
    const folder = path.join(scratch, 'draft');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    // Each just under the per-file limit, so each is held, and together past the version's.
    const count = Math.floor(MAX_ARTIFACT_VERSION_BYTES / MAX_ARTIFACT_FILE_BYTES) + 1;
    for (let index = 0; index < count; index += 1) {
      const file = path.join(folder, `part${index}.bin`);
      fs.writeFileSync(file, '');
      fs.truncateSync(file, MAX_ARTIFACT_FILE_BYTES);
    }
    await expect(readLocalSource(folder)).rejects.toBeInstanceOf(LocalArtifactRefusal);
  });

  it('takes a single file of any size or type, copying it rather than holding it', async () => {
    const big = path.join(scratch, 'big.html');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, MAX_ARTIFACT_FILE_BYTES + 1);
    expect(await readLocalSource(big)).toEqual([{ path: 'index.html', copyFrom: { place: 'local', path: big, size: MAX_ARTIFACT_FILE_BYTES + 1 } }]);

    const text = path.join(scratch, 'notes.txt');
    fs.writeFileSync(text, 'hello');
    const drawn = await readLocalSource(text);
    // The text is drawn into a page, and the file itself is kept beside it as a copy.
    const page = drawn.find((file) => file.path === 'index.html');
    expect(page && 'bytes' in page && page.bytes.toString('utf8')).toContain('hello');
    expect(drawn.some((file) => 'copyFrom' in file && file.copyFrom.path === text)).toBe(true);
  });
});

const hasPosixShell = process.platform !== 'win32'
  && spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe.runIf(hasPosixShell)('LIST_SOURCE_SCRIPT through the real shell', () => {
  let scratch: string;
  let home: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-list-'));
    home = path.join(scratch, 'home');
    fs.mkdirSync(home);
  });

  afterEach(() => {
    // A folder left at mode 000 cannot be removed until it is readable again.
    const locked = path.join(home, 'draft', 'locked');
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  function run(sourcePath: string): string {
    const result = spawnSync('sh', ['-c', LIST_SOURCE_SCRIPT, 'kangentic-artifact-source', sourcePath, '400'], {
      env: { PATH: process.env.PATH, HOME: home },
      encoding: 'utf8',
    });
    return result.stdout;
  }

  it('lists plain files and skips the folders a save never takes', () => {
    const folder = path.join(home, 'draft');
    fs.mkdirSync(path.join(folder, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'node_modules', 'dep.js'), 'x');
    fs.mkdirSync(path.join(folder, 'boards'));
    fs.writeFileSync(path.join(folder, 'boards', 'a.html'), '<p>a</p>');
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    const lines = run(folder).split('\n').filter((line) => line !== '');
    expect(lines.filter((line) => line.startsWith('KG:file:')).sort()).toEqual(['KG:file:boards/a.html', 'KG:file:index.html']);
    expect(lines).toContain('KG:ok');
  });

  it('lists a drawing folder, which is itself under .kangentic', () => {
    const folder = path.join(home, '.kangentic', 'drawings', 'task-1');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    expect(run(folder).split('\n')).toContain('KG:file:index.html');
  });

  it.skipIf(runsAsRoot)('reports an error line, not a short list, when a subfolder cannot be read', () => {
    const folder = path.join(home, 'draft');
    const locked = path.join(folder, 'locked');
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, 'hidden.html'), '<p>hidden</p>');
    fs.writeFileSync(path.join(folder, 'index.html'), '<p>page</p>');
    fs.chmodSync(locked, 0o000);
    const lines = run(folder).split('\n').filter((line) => line !== '');
    expect(lines.some((line) => line.startsWith('KG:error:'))).toBe(true);
  });
});
