/**
 * What the local artifact server reports (#1472). A viewer file that is not in
 * the build and a server that fails while it runs both arrive as no exception,
 * and left every artifact blank with nothing in Sentry.
 */
import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ reportHandledError: vi.fn((..._report: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: mocks.reportHandledError }));

import type { ArtifactServer as ArtifactServerType } from '../../src/main/artifacts/local/artifact-server';

/** A server from a fresh module, since a reporter sends each kind once per run. */
async function startServer(viewerRoot: string | null): Promise<ArtifactServerType> {
  vi.resetModules();
  const { ArtifactServer } = await import('../../src/main/artifacts/local/artifact-server');
  return ArtifactServer.start({ viewerRoot: () => viewerRoot });
}

const sentTags = (): unknown[] => mocks.reportHandledError.mock.calls.map((call) => call[1]);

/** The sent error, its tags and its contexts as text, so a path or a name in any of them shows. */
function sentText(): string {
  return mocks.reportHandledError.mock.calls
    .map(([error, ...rest]) => `${(error as Error).message} ${JSON.stringify(rest)}`)
    .join('\n');
}

describe('artifact server reports', () => {
  let viewerRoot: string;
  let server: ArtifactServerType | null = null;

  beforeAll(() => {
    viewerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-Acme-viewer-'));
    fs.writeFileSync(path.join(viewerRoot, 'index.html'), '<p>viewer</p>');
  });
  afterAll(() => fs.rmSync(viewerRoot, { recursive: true, force: true, maxRetries: 3 }));
  beforeEach(() => {
    mocks.reportHandledError.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    server?.close();
    server = null;
    vi.restoreAllMocks();
  });

  it('reports each of the viewer\'s own files that is missing, once, with a fixed word for it', async () => {
    server = await startServer(viewerRoot);
    for (const file of ['viewer.js', 'viewer.js', 'viewer.css', 'index.html']) await fetch(`${server.origin}/viewer/${file}`);

    expect(sentTags()).toEqual([
      expect.objectContaining({ source: 'artifact_server', stage: 'viewer_file', viewer_file: 'script' }),
      expect.objectContaining({ source: 'artifact_server', stage: 'viewer_file', viewer_file: 'style' }),
    ]);
    expect(sentText()).not.toMatch(/acme|viewer\.(js|css)|127\.0\.0\.1/i);
  });

  it('reports the page when the app has no viewer folder', async () => {
    server = await startServer(null);
    expect((await fetch(server.viewerUrl({ token: 'a'.repeat(48) }))).status).toBe(404);
    expect(sentTags()).toEqual([expect.objectContaining({ stage: 'viewer_file', viewer_file: 'page' })]);
    expect(sentText()).not.toContain('aaaa');
  });

  it('stays silent for a file the viewer never had, a path out of its folder, and an artifact\'s missing file', async () => {
    server = await startServer(viewerRoot);
    const token = server.register('project:task:artifact', async () => null);
    for (const request of ['/viewer/favicon.ico', '/viewer/..%2Fviewer.js', '/viewer/%zz', `/a/${token}/v1/missing.png`, '/a/nothing']) {
      expect((await fetch(`${server.origin}${request}`)).status).toBe(404);
    }
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
  });

  it('reports an error the running server raises, and not its text', async () => {
    server = await startServer(viewerRoot);
    const httpServer = (server as unknown as { httpServer: EventEmitter }).httpServer;
    httpServer.emit('error', Object.assign(new Error('accept EMFILE C:\\Users\\dev\\Acme'), { code: 'EMFILE' }));
    expect(sentTags()).toEqual([expect.objectContaining({ source: 'artifact_server', stage: 'server_error' })]);
    expect(sentText()).not.toContain('Acme');
  });

  it('leaves a failed start to the caller it rejects', async () => {
    const http = await import('node:http');
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: EventEmitter) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES' })));
      return this as never;
    });
    await expect(startServer(viewerRoot)).rejects.toThrow('EACCES');
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
  });
});
