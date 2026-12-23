/**
 * The loopback server the Artifacts view loads local artifacts from (#1370).
 *
 * It binds 127.0.0.1 on a free port the first time a view asks for a URL, so a
 * launch that opens no artifact never starts it. Every artifact is reached
 * through a random path token registered in memory for this launch; nothing on
 * the port answers without one but the viewer page itself. Artifact files are
 * served with a content security policy that sandboxes the document and keeps
 * every resource and connection it asks for to this server: a page an agent
 * wrote, or a web page snapshot, cannot fetch from or post to another origin,
 * read another artifact, or open a window. What CSP does not govern still
 * applies: the frame can navigate itself to a link it holds.
 *
 * Closed synchronously in the quit path (`closeArtifactServer`), like the MCP
 * server: open keep-alive sockets would otherwise hold the process past exit.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createChokepointReporter } from '../../analytics/handled-report';
import { beforeBodyEnd, boardHeightReporter } from '../../../artifact-viewer/board-height-reporter';
import { isSafeRelativeFile } from '../../../shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES, VERSION_DIGEST_ROUTE, versionOfUrlSegment, ORIGINAL_FOLDER, type VersionDigest } from '../../../shared/artifacts/local-artifacts';
import { isInsideRoot, type ArtifactReadHandle } from './artifact-fs';

/** Reads one file of one version (or the Original) of a registered artifact; null when it is not there. */
export type ArtifactFileReader = (version: number | 'original', relativePath: string) => Promise<Buffer | null>;

/**
 * Opens one file of a registered artifact for ranged reads, at any size; null
 * when it is not there. With one registered, a large file or a video is sent in
 * the spans the browser asks for, never read whole.
 */
export type ArtifactFileOpener = (version: number | 'original', relativePath: string) => Promise<ArtifactReadHandle | null>;

/**
 * Lists one version's files, each by its path in the version with its size; null when the version
 * is not there. With one registered, the server answers for the version's digest.
 */
export type ArtifactFileLister = (version: number) => Promise<{ path: string; size: number; hash: string | null }[] | null>;

/** A file at or under this size is read whole, kept in the cache, and sent at once. */
export const STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024;
/** The most read from a file for one write to the socket. */
const STREAM_PIECE_BYTES = 1024 * 1024;

const artifactServerReporter = createChokepointReporter('artifact_server');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.bmp': 'image/bmp',
  '.jxl': 'image/jxl',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
};

/**
 * The span a `Range: bytes=` header asks for, or null for the whole file. One
 * span only, which is what a media element asks for when it seeks. A span past
 * the end is `'unsatisfiable'`.
 */
export function requestedRange(header: string | undefined, length: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start: number;
  let end: number;
  if (match[1] === '') {
    // A suffix: the last N bytes.
    const suffix = Number(match[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, length - suffix);
    end = length - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? length - 1 : Math.min(Number(match[2]), length - 1);
  }
  if (start >= length || start > end) return 'unsatisfiable';
  return { start, end };
}

export function contentTypeOf(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The policy on every artifact file. No connections (`connect-src 'none'`),
 * every other fetch kept to this server, and `sandbox allow-scripts`, which
 * gives the document an opaque origin, so its scripts run but cannot read
 * another artifact or anything else the port serves. No popups: a link that
 * opens a window, or `window.open`, does nothing.
 *
 * The server is named by its origin, never `'self'`: a sandboxed document's
 * origin is opaque, and engines differ on what `'self'` matches there. Images,
 * styles and scripts an agent keeps beside a board load from this origin.
 */
export function artifactFileCsp(origin: string): string {
  return [
    `default-src ${origin} 'unsafe-inline' data: blob:`,
    `script-src ${origin} 'unsafe-inline' 'unsafe-eval' data: blob:`,
    "connect-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${origin}`,
    'sandbox allow-scripts',
  ].join('; ');
}

/**
 * The policy on a PDF. Chromium's PDF viewer is a plugin, and a `sandbox`
 * directive blocks plugins, so a PDF carries none. It is still sent as
 * `application/pdf` with `nosniff`, so it never runs as HTML, and only the
 * viewer may frame it.
 */
export function artifactPdfCsp(origin: string): string {
  return [
    "default-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${origin}`,
  ].join('; ');
}

/** The viewer page is ours: it reads its artifact's files and frames its boards. */
export const VIEWER_CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** The HTML with the reporter (`board-height-reporter.ts`) before its last `</body>`, or at its end when it has none. */
export function withBoardHeightReporter(html: Buffer, origin: string): Buffer {
  return Buffer.from(beforeBodyEnd(html.toString('utf8'), boardHeightReporter(origin)), 'utf8');
}

const MAX_CACHE_BYTES = 64 * 1024 * 1024;

interface Registration {
  read: ArtifactFileReader;
  open: ArtifactFileOpener | null;
  list: ArtifactFileLister | null;
}

/** A file sent as the spans asked for, read through its handle. */
function isStreamed(contentType: string, size: number): boolean {
  // A page gets the height reporter, which needs it whole; one past a file's limit goes without, so main never holds it.
  if (contentType.startsWith('text/html')) return size > MAX_ARTIFACT_FILE_BYTES;
  return contentType.startsWith('video/') || contentType.startsWith('audio/') || size > STREAM_THRESHOLD_BYTES;
}

/** A validator for a file that can change in place (the Original): its size and its time. */
export function entityTagOf(size: number, modifiedMs: number | null): string | null {
  if (modifiedMs === null) return null;
  return `"${size.toString(16)}-${Math.floor(modifiedMs).toString(16)}"`;
}

/** What a request path names. Exported for its unit test. */
export type ArtifactRequest =
  | { kind: 'artifact'; token: string; version: number | 'original'; file: string }
  | { kind: 'digest'; token: string; version: number }
  | { kind: 'viewer'; file: string }
  | null;

/**
 * `/a/<token>/<v3|v3.r<revision>|original>/<file>`, `/d/<token>/<v3|v3.r<revision>>` or
 * `/viewer/<file>`; anything else, or an unsafe file, is null.
 */
export function parseArtifactRequestPath(rawUrl: string): ArtifactRequest {
  let pathname: string;
  try {
    pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
  } catch { // report-ok: a malformed request path is a 404, not a defect
    return null;
  }
  const segments = pathname.split('/').slice(1);
  let decoded: string[];
  try {
    decoded = segments.map((segment) => decodeURIComponent(segment));
  } catch { // report-ok: a bad percent escape is a 404, not a defect
    return null;
  }
  if (decoded[0] === 'viewer') {
    const file = decoded.slice(1).join('/') || 'index.html';
    return isSafeRelativeFile(file) ? { kind: 'viewer', file } : null;
  }
  if (decoded[0] === VERSION_DIGEST_ROUTE) {
    if (decoded.length !== 3 || !/^[a-f0-9]{48}$/.test(decoded[1])) return null;
    const digestVersion = versionOfUrlSegment(decoded[2]);
    return digestVersion === null ? null : { kind: 'digest', token: decoded[1], version: digestVersion };
  }
  if (decoded[0] !== 'a' || decoded.length < 4) return null;
  const token = decoded[1];
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const folder = decoded[2];
  const version = folder === ORIGINAL_FOLDER ? 'original' : versionOfUrlSegment(folder);
  if (version === null) return null;
  const file = decoded.slice(3).join('/');
  return isSafeRelativeFile(file) ? { kind: 'artifact', token, version, file } : null;
}

/** The Host a request may carry: loopback at this port. Anything else is a rebinding attempt. */
export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

/**
 * The folder beside the main bundle the viewer page is built into
 * (`ARTIFACT_VIEWER.outDir` in scripts/build-artifact-viewer.js).
 */
export const ARTIFACT_VIEWER_FOLDER = 'artifact-viewer';

/**
 * The viewer's own files, each with the word its report carries. One that is not
 * there means a broken build, so it is reported. Any other name is a request for a
 * file the viewer never had. Pinned to what the build writes
 * (`tests/unit/artifact-viewer-build.test.ts`).
 */
export const ARTIFACT_VIEWER_FILES: ReadonlyMap<string, string> = new Map([
  ['index.html', 'page'],
  ['viewer.css', 'style'],
  ['viewer.js', 'script'],
]);

export interface ArtifactServerOptions {
  /** The folder the built viewer page is served from; null when it is not built. */
  viewerRoot: () => string | null;
}

interface SendOptions {
  bytes: Buffer;
  contentType: string;
  csp: string;
  cacheControl: string;
  sameOriginOnly: boolean;
}

export class ArtifactServer {
  private readonly registrations = new Map<string, Registration>();
  private readonly tokensByKey = new Map<string, string>();
  private readonly cache = new Map<string, Buffer>();
  private cacheBytes = 0;
  /** Each version's digest once every file of it was read, by `<token>/<version>`. Dropped by `forgetVersion` when a build replaces the version. */
  private readonly digests = new Map<string, VersionDigest>();
  /**
   * Counts each token's forgets. A read that began before a delete finishes after
   * it, and must not put the deleted bytes back in the cache.
   */
  private readonly generations = new Map<string, number>();

  private readonly fileCsp: string;
  private readonly pdfCsp: string;

  private constructor(private readonly httpServer: Server, readonly port: number, private readonly options: ArtifactServerOptions) {
    this.fileCsp = artifactFileCsp(`http://127.0.0.1:${port}`);
    this.pdfCsp = artifactPdfCsp(`http://127.0.0.1:${port}`);
  }

  static async start(options: ArtifactServerOptions): Promise<ArtifactServer> {
    let instance: ArtifactServer | null = null;
    const httpServer = createServer((request, response) => {
      if (!instance) {
        response.statusCode = 503;
        response.end();
        return;
      }
      instance.handle(request, response).catch((error) => {
        artifactServerReporter.report(error, { tags: { stage: 'request' } });
        if (!response.headersSent) response.statusCode = 500;
        if (!response.writableEnded) response.end();
      });
    });
    httpServer.on('error', (error) => {
      console.error('[artifact-server] Server error:', error);
      // Before the server is up this is a failed listen(), which rejects the start below.
      if (instance) artifactServerReporter.report(error, { tags: { stage: 'server_error' } });
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      httpServer.close();
      throw new Error('[artifact-server] No address after listen()');
    }
    instance = new ArtifactServer(httpServer, address.port, options);
    return instance;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * The token for one artifact, the same for the rest of this launch. `key`
   * names the artifact (project, task, artifact); `read` is asked for its files.
   */
  register(key: string, read: ArtifactFileReader, open: ArtifactFileOpener | null = null, list: ArtifactFileLister | null = null): string {
    const existing = this.tokensByKey.get(key);
    if (existing) {
      this.registrations.set(existing, { read, open, list });
      return existing;
    }
    const token = randomBytes(24).toString('hex');
    this.tokensByKey.set(key, token);
    this.registrations.set(token, { read, open, list });
    return token;
  }

  /** Drop an artifact's token and its cached files, after a delete. */
  unregister(key: string): void {
    const token = this.tokensByKey.get(key);
    if (!token) return;
    this.tokensByKey.delete(key);
    this.registrations.delete(token);
    this.generations.delete(token);
    this.evictPrefix(`${token}/`);
    for (const digestKey of [...this.digests.keys()]) {
      if (digestKey.startsWith(`${token}/`)) this.digests.delete(digestKey);
    }
  }

  /** Drop cached files of one version, after that version is deleted or a build replaced it. */
  forgetVersion(key: string, version: number): void {
    const token = this.tokensByKey.get(key);
    if (!token) return;
    this.generations.set(token, (this.generations.get(token) ?? 0) + 1);
    this.evictPrefix(`${token}/${version}/`);
    this.digests.delete(`${token}/${version}`);
  }

  /** Whether the artifact is still registered as it was, with no delete or replace, since `generation` was read. */
  private unchangedSince(token: string, registration: Registration, generation: number): boolean {
    return this.registrations.get(token) === registration && (this.generations.get(token) ?? 0) === generation;
  }

  /**
   * A version's digest (#1527): every file's path with the SHA-256 of its bytes. The viewer asks
   * for it at each version change and keeps the boards whose page and linked files hash the same,
   * so only a changed board loads. Null when the artifact lists no files or the version is gone.
   * A host hashes its own files and lists them with their hashes, so no byte crosses the link. Here
   * one file is read and hashed at a time, a large one in pieces. A small one stays in the file cache.
   */
  private async digestOf(token: string, registration: Registration, version: number): Promise<VersionDigest | null> {
    const digestKey = `${token}/${version}`;
    const kept = this.digests.get(digestKey);
    if (kept) return kept;
    if (!registration.list) return null;
    const generation = this.generations.get(token) ?? 0;
    const listed = await registration.list(version);
    if (!listed || listed.length > MAX_ARTIFACT_FILES) return null;
    const files: Record<string, string | null> = {};
    for (const file of listed) {
      files[file.path] = file.hash ?? await this.hashOf(token, registration, version, file, generation);
    }
    const digest: VersionDigest = { files };
    // Kept only when whole, and when no delete or replace came while the files were read.
    if (this.unchangedSince(token, registration, generation) && Object.values(files).every((hash) => hash !== null)) this.digests.set(digestKey, digest);
    return digest;
  }

  /** The SHA-256 of one file of a version, or null when it cannot be read. */
  private async hashOf(token: string, registration: Registration, version: number, file: { path: string; size: number }, generation: number): Promise<string | null> {
    const hash = createHash('sha256');
    if (file.size <= STREAM_THRESHOLD_BYTES) {
      const cacheKey = `${token}/${version}/${file.path}`;
      let bytes = this.cache.get(cacheKey) ?? null;
      if (!bytes) {
        bytes = await registration.read(version, file.path);
        // The board asks for the same file next, so it is kept as a request would keep it.
        if (bytes && this.unchangedSince(token, registration, generation)) this.remember(cacheKey, bytes);
      }
      return bytes ? hash.update(bytes).digest('hex') : null;
    }
    const handle = registration.open ? await registration.open(version, file.path) : null;
    if (!handle) return null;
    try {
      let offset = 0;
      while (offset < handle.size) {
        const piece = await handle.read(offset, Math.min(STREAM_PIECE_BYTES, handle.size - offset));
        if (piece.length === 0) return null;
        hash.update(piece);
        offset += piece.length;
      }
    } finally {
      await handle.close();
    }
    return hash.digest('hex');
  }

  /** Drop every cached file whose key starts with `prefix`. */
  private evictPrefix(prefix: string): void {
    for (const cacheKey of [...this.cache.keys()]) {
      if (cacheKey.startsWith(prefix)) this.evict(cacheKey);
    }
  }

  viewerUrl(query: Record<string, string>): string {
    return `${this.origin}/viewer/index.html?${new URLSearchParams(query).toString()}`;
  }

  close(): void {
    try {
      this.httpServer.closeAllConnections();
      this.httpServer.close();
    } catch (error) { // report-ok: runs only in the quit path, where the process exits next and no report would land
      console.error('[artifact-server] close() failed:', error);
    }
  }

  private evict(cacheKey: string): void {
    const bytes = this.cache.get(cacheKey);
    if (!bytes) return;
    this.cache.delete(cacheKey);
    this.cacheBytes -= bytes.length;
  }

  private remember(cacheKey: string, bytes: Buffer): void {
    if (bytes.length > MAX_CACHE_BYTES / 4) return;
    this.evict(cacheKey);
    this.cache.set(cacheKey, bytes);
    this.cacheBytes += bytes.length;
    // A Map keeps insertion order, so the first key is the least recently used.
    while (this.cacheBytes > MAX_CACHE_BYTES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.evict(oldest);
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!isAllowedHost(request.headers.host, this.port)) {
      response.statusCode = 403;
      response.end();
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.statusCode = 405;
      response.setHeader('Allow', 'GET, HEAD');
      response.end();
      return;
    }
    const parsed = parseArtifactRequestPath(request.url ?? '/');
    if (!parsed) {
      response.statusCode = 404;
      response.end();
      return;
    }

    if (parsed.kind === 'viewer') {
      const root = this.options.viewerRoot();
      const bytes = root ? await readInside(root, parsed.file) : null;
      if (!bytes) {
        reportMissingViewerFile(parsed.file);
        response.statusCode = 404;
        response.end();
        return;
      }
      this.send(request, response, { bytes, contentType: contentTypeOf(parsed.file), csp: VIEWER_CSP, cacheControl: 'no-store', sameOriginOnly: true });
      return;
    }

    const registration = this.registrations.get(parsed.token);
    if (!registration) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (parsed.kind === 'digest') {
      // Only the viewer page reads it: no board's origin is allowed, and it is asked for again at each show.
      const digest = await this.digestOf(parsed.token, registration, parsed.version);
      if (!digest) {
        response.statusCode = 404;
        response.end();
        return;
      }
      this.send(request, response, { bytes: Buffer.from(JSON.stringify(digest), 'utf8'), contentType: contentTypeOf('digest.json'), csp: this.fileCsp, cacheControl: 'no-store', sameOriginOnly: true });
      return;
    }
    // A sandboxed board's origin is opaque, and Chromium loads a web font or a module script only
    // where the server allows that origin. `connect-src 'none'` still stops a board reading any file.
    response.setHeader('Access-Control-Allow-Origin', 'null');
    // Only a version is cached. A build that replaces it drops this cache
    // (forgetVersion) and gives it a new revision, so a browser asks for the new
    // address. The Original is read fresh each time, in case it is taken again.
    const cacheable = parsed.version !== 'original';
    const cacheKey = `${parsed.token}/${parsed.version}/${parsed.file}`;
    // A revision's files never change and its address is never reused, so the browser may keep them.
    const cacheControl = cacheable ? 'private, max-age=31536000, immutable' : 'no-cache';
    const contentType = contentTypeOf(parsed.file);
    let bytes = cacheable ? this.cache.get(cacheKey) ?? null : null;
    let entityTag: string | null = null;
    if (bytes) {
      // Touch: move it to the end of the eviction order.
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, bytes);
    } else {
      const generation = this.generations.get(parsed.token) ?? 0;
      if (registration.open) {
        const handle = await registration.open(parsed.version, parsed.file);
        if (!handle) {
          response.statusCode = 404;
          response.end();
          return;
        }
        entityTag = cacheable ? null : entityTagOf(handle.size, handle.modifiedMs);
        if (entityTag && request.headers['if-none-match'] === entityTag) {
          await handle.close();
          response.statusCode = 304;
          response.setHeader('ETag', entityTag);
          response.setHeader('Cache-Control', cacheControl);
          response.end();
          return;
        }
        if (isStreamed(contentType, handle.size)) {
          await this.stream(request, response, handle, { contentType, csp: contentType === 'application/pdf' ? this.pdfCsp : this.fileCsp, cacheControl, entityTag });
          return;
        }
        try {
          bytes = await handle.read(0, handle.size);
        } finally {
          await handle.close();
        }
      } else {
        bytes = await registration.read(parsed.version, parsed.file);
      }
      // Kept only when no delete or unregister came while the read ran.
      if (bytes && cacheable && this.unchangedSince(parsed.token, registration, generation)) this.remember(cacheKey, bytes);
    }
    if (!bytes) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (entityTag) response.setHeader('ETag', entityTag);
    // The cache keeps the file as saved; the reporter is added on the way out.
    if (contentType.startsWith('text/html')) bytes = withBoardHeightReporter(bytes, this.origin);
    // No Cross-Origin-Resource-Policy here: a sandboxed board's opaque origin makes
    // every file beside it cross-origin, and the path token already gates access.
    const csp = contentType === 'application/pdf' ? this.pdfCsp : this.fileCsp;
    this.send(request, response, { bytes, contentType, csp, cacheControl, sameOriginOnly: false });
  }

  private send(request: IncomingMessage, response: ServerResponse, { bytes: whole, contentType, csp, cacheControl, sameOriginOnly }: SendOptions): void {
    let bytes = whole;
    response.statusCode = 200;
    // A video or a sound seeks by asking for a span; without a 206 it cannot.
    if (contentType.startsWith('video/') || contentType.startsWith('audio/')) {
      response.setHeader('Accept-Ranges', 'bytes');
      const range = requestedRange(request.headers.range, whole.length);
      if (range === 'unsatisfiable') {
        response.statusCode = 416;
        response.setHeader('Content-Range', `bytes */${whole.length}`);
        response.end();
        return;
      }
      if (range) {
        response.statusCode = 206;
        response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${whole.length}`);
        bytes = whole.subarray(range.start, range.end + 1);
      }
    }
    response.setHeader('Content-Type', contentType);
    response.setHeader('Content-Length', String(bytes.length));
    response.setHeader('Content-Security-Policy', csp);
    response.setHeader('Cache-Control', cacheControl);
    if (sameOriginOnly) response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    response.end(bytes);
  }

  /**
   * Send a file through its handle, one piece at a time, in the span the
   * browser asked for. A video starts on its first piece and seeks with a new
   * span, so neither this process nor a host ever reads the file whole. A piece
   * waits for the socket to drain, and a closed connection (the browser seeking
   * elsewhere, the view closed) stops the reads.
   */
  private async stream(request: IncomingMessage, response: ServerResponse, handle: ArtifactReadHandle, headers: { contentType: string; csp: string; cacheControl: string; entityTag: string | null }): Promise<void> {
    try {
      const size = handle.size;
      response.setHeader('Accept-Ranges', 'bytes');
      // A range that names a different validator than the file's is answered whole.
      const ifRange = request.headers['if-range'];
      const rangeHeader = ifRange && headers.entityTag && ifRange !== headers.entityTag ? undefined : request.headers.range;
      const range = requestedRange(rangeHeader, size);
      if (range === 'unsatisfiable') {
        response.statusCode = 416;
        response.setHeader('Content-Range', `bytes */${size}`);
        response.end();
        return;
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      response.statusCode = range ? 206 : 200;
      if (range) response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      response.setHeader('Content-Type', headers.contentType);
      response.setHeader('Content-Length', String(Math.max(0, end - start + 1)));
      response.setHeader('Content-Security-Policy', headers.csp);
      response.setHeader('Cache-Control', headers.cacheControl);
      if (headers.entityTag) response.setHeader('ETag', headers.entityTag);
      if (request.method === 'HEAD' || size === 0) {
        response.end();
        return;
      }
      // The connection may have closed while the file was being opened, before this listener
      // existed. A write to it then never drains, so the loop would wait with the handle open.
      let closed = response.destroyed;
      const markClosed = () => { closed = true; };
      response.once('close', markClosed);
      let offset = start;
      while (offset <= end && !closed) {
        const piece = await handle.read(offset, Math.min(STREAM_PIECE_BYTES, end - offset + 1));
        if (closed) break;
        if (piece.length === 0) throw new Error('The file ended before its span.');
        offset += piece.length;
        if (!response.write(piece)) await new Promise<void>((resolve) => {
          const resume = () => { response.off('drain', resume); response.off('close', resume); resolve(); };
          response.once('drain', resume);
          response.once('close', resume);
        });
      }
      response.off('close', markClosed);
      if (!closed) response.end();
    } catch (error) {
      // Headers are out, so the browser sees a cut response, which a media element retries with a new span.
      if (!response.headersSent) throw error;
      response.destroy();
      // report-ok: a file read that failed mid-send (a host that dropped, a file removed while playing) ends the response; the next span asks again
      console.warn('[artifact-server] A streamed file stopped mid-send:', error instanceof Error ? error.name : 'unknown');
    } finally {
      await handle.close();
    }
  }
}

/** A viewer file that is not in the build leaves every artifact blank, and arrives as a 404 that nothing throws. */
function reportMissingViewerFile(file: string): void {
  const viewerFile = ARTIFACT_VIEWER_FILES.get(file);
  if (!viewerFile) return;
  artifactServerReporter.report(new Error('A viewer file is missing'), { tags: { stage: 'viewer_file', viewer_file: viewerFile } });
}

/** A file under `root`, never outside it, and never through a link. */
async function readInside(root: string, relativePath: string): Promise<Buffer | null> {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...relativePath.split('/'));
  if (!isInsideRoot(resolvedRoot, target)) return null;
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile()) return null;
    return await fs.readFile(target);
  } catch { // report-ok: the caller reports a file of the viewer's own, and any other is a 404
    return null;
  }
}

let running: Promise<ArtifactServer> | null = null;
let started: ArtifactServer | null = null;
let serverOptions: ArtifactServerOptions | null = null;

/** Set where the viewer page is served from. Called once at startup; the server itself starts on first use. */
export function configureArtifactServer(options: ArtifactServerOptions): void {
  serverOptions = options;
}

/** The running server, started on the first call. */
export function getArtifactServer(): Promise<ArtifactServer> {
  if (!running) {
    const options = serverOptions ?? { viewerRoot: () => null };
    const attempt: Promise<ArtifactServer> = ArtifactServer.start(options).then((server) => {
      // Closed while it was starting (the quit path): close it rather than keep a listener no one owns.
      if (running !== attempt) {
        server.close();
        throw new Error('The artifact server was closed while it started.');
      }
      started = server;
      console.log(`[artifact-server] Listening on ${server.origin}`);
      return server;
    }, (error: unknown) => {
      // Let the next call try again instead of keeping a failed start.
      if (running === attempt) running = null;
      throw error;
    });
    running = attempt;
  }
  return running;
}

/** The server's name for one artifact, stable for the launch. */
export function artifactServerKey(projectId: string, taskId: string, artifactId: string): string {
  return `${projectId}:${taskId}:${artifactId}`;
}

/** The server if it is running, without starting it. */
export function runningArtifactServer(): ArtifactServer | null {
  return started;
}

/** Synchronous, for the quit path. */
export function closeArtifactServer(): void {
  started?.close();
  started = null;
  running = null;
}
