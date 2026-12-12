/**
 * The client half of the artifacts rig (`node scripts/ssh-link-rig.mjs --client artifacts --work <dir>`): a remote
 * project's artifacts on a real host (#1370), through the real link, helper and `ssh`, with every folder script run
 * by the host's own `sh`. The unit tier runs these scripts under this computer's shell, so this is what proves them on
 * the shells and tools a host has (dash on Ubuntu, Debian 10's older coreutils), behind a ProxyJump, and across a
 * dropped link.
 *
 * It drives the real `LocalArtifactStore` over `hostArtifactFs`, as the app does for an SSH project: saves of bytes,
 * of a local file sent a chunk at a time, and of a host folder whose large file is copied on the host; ranged reads
 * across chunk boundaries; deletes; and the refusals that keep a link or a path from leading a write or a read out of
 * the project's artifacts folder.
 *
 * Not product code, and `tsconfig.json` covers `src/` only, so `npm run typecheck` does not see it.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { RemoteLink } from '../src/main/remote/link/remote-link';
import { openSshStream } from '../src/main/remote/link/ssh-connection';
import { createSshRunner } from '../src/main/remote/link/ssh-run';
import { installHost, type HostAsset } from '../src/main/remote/link/host-installer';
import type { HostCommandAccess } from '../src/main/remote/host-transfer';
import { hostArtifactFs } from '../src/main/artifacts/local/host-artifact-fs';
import { LocalArtifactStore } from '../src/main/artifacts/local/local-artifact-store';
import { readHostSource } from '../src/main/artifacts/local/artifact-source-files';
import { DRAWINGS_FOLDER } from '../src/main/artifacts/drawing-folder';
import { check, finishChecks, sleep, waitFor } from './ssh-rig-checks';

interface Options {
  sshPath: string;
  sshArgs: string[];
  workDirectory: string;
  asset: HostAsset;
}

const options = JSON.parse(process.argv[2]) as Options;
const HOST_HOME = '/home/dev';
const PROJECT = `${HOST_HOME}/project`;
const ARTIFACTS = `${PROJECT}/.kangentic/artifacts`;
const TASK = 'e6c16486-2e84-4348-85f6-a36480245a20';
const LINKED_TASK = '22222222-2e84-4348-85f6-a36480245a20';
let remoteCommand = '';

interface Desktop {
  link: RemoteLink;
  access: HostCommandAccess;
  connected: () => boolean;
  dropLink(): void;
  restoreLink(): void;
  /** Runs `sh -c <script>` on the host and returns its stdout. */
  sh(script: string): Promise<string>;
}

async function startDesktop(): Promise<Desktop> {
  let down = false;
  let connected = false;
  const waiters: Array<() => void> = [];
  const streams: Duplex[] = [];
  const link = new RemoteLink({
    identity: { installId: 'ssh-artifacts-rig', bootId: randomUUID(), label: 'the rig client' },
    connect: async () => {
      while (down) await new Promise<void>((resolve) => waiters.push(resolve));
      const stream = openSshStream({ sshPath: options.sshPath, args: options.sshArgs, remoteCommand });
      streams.push(stream);
      return stream;
    },
    reconnect: { initialDelayMs: 100, maxDelayMs: 500 },
    endpoint: { heartbeatMs: 1000, deadAfterMs: 6000 },
    log: (line) => process.stderr.write(`[link] ${line}\n`),
  });
  link.setHandlers({ onStateChanged: (next) => { connected = next === 'connected'; } });
  link.start();
  await waitFor('the link', () => connected, 30_000);
  const access: HostCommandAccess = { runCommand: (request) => link.requestHelper('runCommand', request) };
  return {
    link,
    access,
    connected: () => connected,
    dropLink: () => { down = true; for (const stream of streams.splice(0)) stream.destroy(); },
    restoreLink: () => { down = false; for (const resume of waiters.splice(0)) resume(); },
    sh: async (script) => (await link.requestHelper('runCommand', { file: 'sh', args: ['-c', script], timeoutMs: 60_000 })).stdout,
  };
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Bytes that differ at every offset, so a span read from the wrong place cannot match. */
function patterned(size: number, seed: number): Buffer {
  const bytes = Buffer.alloc(size);
  let state = seed;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[index] = state >> 16;
  }
  return bytes;
}

/** Runs `attempt` and returns its error, or null when it did not throw. */
async function errorOf(attempt: () => Promise<unknown>): Promise<Error | null> {
  try {
    await attempt();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

async function scenarios(desktop: Desktop): Promise<void> {
  const shellName = (await desktop.sh('readlink -f /bin/sh; ls --version 2>/dev/null | head -n 1')).trim().replace(/\n/g, ', ');
  process.stderr.write(`[info] the host's sh and coreutils: ${shellName}\n`);
  await desktop.sh(`rm -rf "${PROJECT}" "${HOST_HOME}/outside" "${HOST_HOME}/project2" && mkdir -p "${PROJECT}" "${HOST_HOME}/outside"`);
  const store = new LocalArtifactStore(hostArtifactFs(desktop.access, PROJECT));

  // 1. A save of bytes, and the names a host shell must not split or read as an option.
  const awkwardNames = ['index.html', 'notes with spaces.txt', '-starts-with-dash.txt', 'ünïcode-ファイル.txt', 'deep/a/b/c.css'];
  const first = await store.saveVersion({
    taskId: TASK,
    name: 'Pricing',
    files: awkwardNames.map((name) => ({ path: name, bytes: Buffer.from(`<p>${name}</p>`) })),
  });
  check('a save of bytes makes v1', first.version === 1 && first.created);
  const listed = await store.list(TASK);
  check('the list reads it back', listed.length === 1 && listed[0].id === first.artifact.id && listed[0].versions.length === 1);
  const readBack = await Promise.all(awkwardNames.map((name) => store.readFile(TASK, first.artifact.id, 1, name)));
  check('every awkward file name reads back as written', readBack.every((bytes, index) => bytes?.toString() === `<p>${awkwardNames[index]}</p>`),
    readBack.map((bytes) => bytes?.toString() ?? 'null').join(' | '));
  const onHost = (await desktop.sh(`cd "${store.contentFolder(TASK, first.artifact.id, 1)}" && find . -type f | sort`)).trim().split('\n');
  check('and the host holds exactly those files', onHost.length === awkwardNames.length, onHost.join(', '));

  // 2. A local file sent a chunk at a time, then read back in spans that cross the chunk boundaries.
  const big = patterned(3 * 1024 * 1024 + 4321, 7);
  const bigPath = path.join(options.workDirectory, 'big.bin');
  fs.writeFileSync(bigPath, big);
  let progressCalls = 0;
  const second = await store.saveVersion({
    taskId: TASK,
    artifactId: first.artifact.id,
    files: [
      { path: 'index.html', bytes: Buffer.from('<p>v2</p>') },
      { path: 'big.bin', copyFrom: { place: 'local', path: bigPath, size: big.length, onProgress: () => { progressCalls += 1; } } },
    ],
  });
  check('a local file is sent to the host as v2', second.version === 2);
  check('in pieces, with progress after each', progressCalls > 10, `${progressCalls} pieces`);
  const hostSum = (await desktop.sh(`sha256sum "${store.contentFolder(TASK, first.artifact.id, 2)}/big.bin"`)).split(' ')[0];
  check('and lands whole: the host\'s own sha256 matches', hostSum === sha256(big));
  const handle = await store.openFile(TASK, first.artifact.id, 2, 'big.bin');
  check('a ranged read knows the size without reading the file', handle?.size === big.length);
  if (handle) {
    const spans: Array<[number, number]> = [[0, 10], [147_000, 300_000], [big.length - 5000, 5000], [1_000_000, 1_200_000]];
    const wrong: string[] = [];
    for (const [start, length] of spans) {
      const span = await handle.read(start, length);
      if (!span.equals(big.subarray(start, start + length))) wrong.push(`${start}+${length}`);
    }
    check('every span, across chunk boundaries, matches the file', wrong.length === 0, wrong.join(', '));
    await handle.close();
  }

  // 3. A save from a host folder, as an agent on the host saves its build: small files cross, a large one is copied on the host.
  const hostBuild = `${HOST_HOME}/build-out`;
  await desktop.sh(`rm -rf "${hostBuild}" && mkdir -p "${hostBuild}/assets" && printf '<p>host</p>' > "${hostBuild}/index.html" && printf 'body{}' > "${hostBuild}/assets/site.css" && head -c 27000000 /dev/urandom > "${hostBuild}/assets/movie.bin" && ln -s /etc/passwd "${hostBuild}/assets/passwd-link"`);
  const sourceFiles = await readHostSource(desktop.access, hostBuild);
  const sourceNames = sourceFiles.map((file) => file.path).sort();
  check('a host folder lists its plain files and skips a link', sourceNames.join(',') === 'assets/movie.bin,assets/site.css,index.html', sourceNames.join(','));
  const movie = sourceFiles.find((file) => file.path === 'assets/movie.bin');
  check('a file past the per-file limit is copied on the host, never sent', movie !== undefined && 'copyFrom' in movie && movie.copyFrom.place === 'host');
  const third = await store.saveVersion({ taskId: TASK, artifactId: first.artifact.id, files: sourceFiles });
  const sums = (await desktop.sh(`sha256sum "${hostBuild}/assets/movie.bin" "${store.contentFolder(TASK, first.artifact.id, third.version)}/assets/movie.bin"`)).trim().split('\n').map((line) => line.split(' ')[0]);
  check('and the copy on the host is the same file', sums.length === 2 && sums[0] === sums[1]);
  check('the folder\'s size is counted on the host', (await store.contentBytes(TASK, first.artifact.id, third.version)) >= 27_000_000);

  // 4. Publish state, a version delete and the record that says what is left.
  await store.setPublished(TASK, first.artifact.id, { url: 'https://example.com/page', version: 2, publishedAt: new Date().toISOString() });
  const afterDelete = await store.deleteVersions(TASK, first.artifact.id, [1]);
  const versionsLeft = afterDelete.versions.map((version) => version.number).join(',');
  check('a version delete keeps the others and the published mark', versionsLeft === '2,3' && afterDelete.published?.version === 2, versionsLeft);
  check('and its folder is gone from the host', (await desktop.sh(`[ -e "${store.contentFolder(TASK, first.artifact.id, 1)}" ] && echo there || echo gone`)).trim() === 'gone');

  // 5. Refusals: a link or a path must not lead a write or a read out of the artifacts folder.
  await desktop.sh(`mkdir -p "${ARTIFACTS}" && ln -sfn "${HOST_HOME}/outside" "${ARTIFACTS}/${LINKED_TASK}"`);
  const linkedSave = await errorOf(() => store.saveVersion({ taskId: LINKED_TASK, name: 'Escape', files: [{ path: 'index.html', bytes: Buffer.from('x') }] }));
  const outsideAfter = (await desktop.sh(`find "${HOST_HOME}/outside" -mindepth 1 | wc -l`)).trim();
  check('a task folder that is a link out is refused, and nothing lands where it points', linkedSave !== null && outsideAfter === '0', `${linkedSave?.message ?? 'no error'}; ${outsideAfter} entries outside`);

  await desktop.sh(`mkdir -p "${HOST_HOME}/project2/.kangentic" && ln -sfn "${HOST_HOME}/outside" "${HOST_HOME}/project2/.kangentic/artifacts"`);
  const linkedRoot = new LocalArtifactStore(hostArtifactFs(desktop.access, `${HOST_HOME}/project2`));
  const rootSave = await errorOf(() => linkedRoot.saveVersion({ taskId: TASK, name: 'Escape', files: [{ path: 'index.html', bytes: Buffer.from('x') }] }));
  const rootList = await errorOf(() => linkedRoot.list(TASK));
  const outsideAfterRoot = (await desktop.sh(`find "${HOST_HOME}/outside" -mindepth 1 | wc -l`)).trim();
  check('an artifacts folder that is itself a link is refused for a write and a list', rootSave !== null && rootList !== null && outsideAfterRoot === '0',
    `${rootSave?.message ?? 'save passed'}; ${rootList?.message ?? 'list passed'}; outside holds: ${(await desktop.sh(`find "${HOST_HOME}/outside" -mindepth 1`)).trim() || 'nothing'}`);

  const versionFolder = store.contentFolder(TASK, first.artifact.id, 2);
  await desktop.sh(`ln -sfn /etc/passwd "${versionFolder}/planted.txt"`);
  const plantedRead = await errorOf(() => store.readFile(TASK, first.artifact.id, 2, 'planted.txt'));
  check('a link planted in a version folder is never read', plantedRead !== null, plantedRead?.message ?? 'it was read');

  const etcRead = await errorOf(() => readHostSource(desktop.access, '/etc/hostname'));
  const linkRead = await errorOf(() => readHostSource(desktop.access, `${hostBuild}/assets/passwd-link`));
  check('a source outside the home, or a link, is refused', etcRead !== null && linkRead !== null, `${etcRead?.message ?? 'read'}; ${linkRead?.message ?? 'read'}`);

  // 6. The link drops while a file is being sent: the save fails or lands whole, never half, and the next save works.
  const dropped = patterned(4 * 1024 * 1024, 11);
  const droppedPath = path.join(options.workDirectory, 'dropped.bin');
  fs.writeFileSync(droppedPath, dropped);
  let dropDone = false;
  const cutSave = store.saveVersion({
    taskId: TASK,
    artifactId: first.artifact.id,
    files: [{ path: 'index.html', bytes: Buffer.from('<p>cut</p>') }, {
      path: 'dropped.bin',
      copyFrom: {
        place: 'local', path: droppedPath, size: dropped.length,
        onProgress: (sent) => {
          if (!dropDone && sent > 600_000) {
            dropDone = true;
            desktop.dropLink();
            setTimeout(() => desktop.restoreLink(), 3000);
          }
        },
      },
    }],
  });
  const cutError = await errorOf(() => cutSave);
  check('the link was dropped while the file was being sent', dropDone);
  await waitFor('the link to come back', () => desktop.connected(), 30_000);
  await sleep(500);
  const afterCut = await store.get(TASK, first.artifact.id);
  const newest = afterCut?.versions.at(-1)?.number ?? 0;
  if (cutError) {
    check('a save the link dropped under fails and records no version', newest === 3, `${cutError.message}; newest is v${newest}`);
  } else {
    const landed = (await desktop.sh(`sha256sum "${store.contentFolder(TASK, first.artifact.id, newest)}/dropped.bin"`)).split(' ')[0];
    check('a save the link dropped under lands whole', landed === sha256(dropped), `v${newest}`);
  }
  const strays = (await desktop.sh(`find "${ARTIFACTS}/${TASK}" -name '*.tmp' | wc -l`)).trim();
  process.stderr.write(`[info] staging files left after the drop: ${strays}\n`);
  const recovered = await store.saveVersion({ taskId: TASK, artifactId: first.artifact.id, files: [{ path: 'index.html', bytes: Buffer.from('<p>after</p>') }] });
  check('the next save after the link is back works', (await store.readFile(TASK, first.artifact.id, recovered.version, 'index.html'))?.toString() === '<p>after</p>');

  // 7. A task delete clears its artifacts and its drawings, and leaves the link a task folder was alone.
  await desktop.sh(`mkdir -p "${PROJECT}/.kangentic/${DRAWINGS_FOLDER}/${TASK}" && printf x > "${PROJECT}/.kangentic/${DRAWINGS_FOLDER}/${TASK}/draft.html"`);
  await store.deleteTask(TASK);
  const drawings = hostArtifactFs(desktop.access, PROJECT, DRAWINGS_FOLDER);
  await drawings.removeTree(drawings.join(drawings.root, TASK));
  const left = (await desktop.sh(`[ -e "${ARTIFACTS}/${TASK}" ] && echo artifacts; [ -e "${PROJECT}/.kangentic/${DRAWINGS_FOLDER}/${TASK}" ] && echo drawings; true`)).trim();
  check('a task delete removes its artifacts and drawings on the host', left === '', left);
  const linkedDelete = await errorOf(() => store.deleteTask(LINKED_TASK));
  const outsideStill = (await desktop.sh(`[ -d "${HOST_HOME}/outside" ] && echo there || echo gone`)).trim();
  check('deleting a task whose folder is a link never removes what it points at', outsideStill === 'there', linkedDelete?.message ?? 'the delete passed');
}

async function main(): Promise<void> {
  fs.mkdirSync(options.workDirectory, { recursive: true });
  const run = createSshRunner({ sshPath: options.sshPath, args: options.sshArgs });
  remoteCommand = (await installHost(run, options.asset)).relayCommand;
  const desktop = await startDesktop();
  try {
    await scenarios(desktop);
  } finally {
    desktop.link.stop();
  }
  finishChecks();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(2);
});
