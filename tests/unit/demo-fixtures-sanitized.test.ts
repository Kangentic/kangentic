/**
 * The sample install ships in a public repo and on a public web page, so nothing under
 * tests/captures/fixtures/demo/ or in the dataset modules may carry a personal or machine-specific
 * marker: a real home directory, a user name, an email address, a host name, or a client's name.
 * The capture script sanitizes at record time (scripts/capture-agent-scrollback.js) and refuses to
 * write when a marker survives; this test is the CI backstop for anything hand-edited afterwards.
 *
 * This is the mechanical check .claude/rules/no-personal-info.md names as a candidate, scoped to
 * the demo fixtures, where the exposure is largest.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// The capture refuses an email at record time with this same pattern (scripts/lib/demo-sanitizer.js).
const { FIXTURE_EMAIL_PATTERN } = createRequire(import.meta.url)('../../scripts/lib/demo-sanitizer.js') as { FIXTURE_EMAIL_PATTERN: RegExp };

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'captures', 'fixtures', 'demo');
const DATASET_FILES = [
  path.join(REPO_ROOT, 'tests', 'captures', 'helpers', 'demo-dataset.ts'),
  // The completed-task scenes' report: read off one recorded run's transcript and clone.
  path.join(REPO_ROOT, 'tests', 'captures', 'helpers', 'demo-task-report.ts'),
  path.join(REPO_ROOT, 'tests', 'captures', 'scenes.ts'),
];

/** Patterns that mean a real machine or person leaked into the sample install. */
const FORBIDDEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'a Windows home directory', pattern: /C:[\\/]+Users[\\/]+(?!dev\b)[A-Za-z0-9._-]+/ },
  { label: 'a macOS home directory', pattern: /\/Users\/(?!dev\b)[A-Za-z0-9._-]+/ },
  { label: 'a Linux home directory other than /home/dev', pattern: /\/home\/(?!dev\b)[A-Za-z0-9._-]+/ },
  { label: 'an email address', pattern: FIXTURE_EMAIL_PATTERN },
  // The sample install is a Windows machine whose user is "dev", so C:\Users\dev\AppData\Local\Temp
  // is a legitimate path; only the capture rig's scratch root under it may never appear.
  { label: 'the capture scratch directory', pattern: /kng-demo/ },
  // Both are anchored to word boundaries. Unanchored, the codename alternation matched any
  // word CONTAINING one of them, and "OKIES" sits inside the ordinary word "cookies": a
  // recording of an agent discussing session cookies (the sample repo is a JWT auth app, so
  // that is a likely capture) would have failed this test claiming it found a client project
  // name. A boundary still matches the real forms, which are whole tokens or hyphen-separated
  // ("OCC-OKIES", "troyweb.com"), since neither "-" nor "." is a word character.
  { label: 'the client organization', pattern: /\btroyweb\b/i },
  { label: 'a client project name', pattern: /\b(?:RBDMS|OKIES|GWPC|AKWISE|NYSDOT)\b/i },
  // Claude's footer links "/rc" to the recording account's own Remote Control session; the
  // sanitizer drops the link's target (demo-sanitizer.js, stripAccountLinks).
  { label: 'the recording account\'s claude.ai session link', pattern: /claude\.ai\/code\/session_/ },
];

/**
 * Every text fixture under the demo directory, subdirectories included: the recordings at the
 * top, the scaffold history under history/, the agent transcripts under transcripts/, which
 * quote tool inputs and results and so carry the identity in more places than a recording does,
 * and the files of the artifacts agents saved under artifacts/.
 */
function listFixtureFiles(directory: string = FIXTURES_DIR): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listFixtureFiles(fullPath);
    // A recorded artifact's boards are the agent's own HTML, served on the public page as they are.
    return /\.(?:json|html?|css|js|svg|md|txt)$/i.test(entry.name) ? [fullPath] : [];
  });
}

function findLeak(text: string): string | null {
  for (const { label, pattern } of FORBIDDEN_PATTERNS) {
    const match = text.match(pattern);
    if (match) return `${label} ("${match[0].slice(0, 60)}")`;
  }
  return null;
}

describe('FORBIDDEN_PATTERNS word-anchoring', () => {
  // Real-world case that motivated the anchor: "cookies" embeds the literal
  // substring "okies" (c-o-[okies]), so the unanchored codename alternation
  // flagged any recording where an agent discussed session cookies - a near
  // certainty, since the sample install is a JWT auth app.
  it('does not flag ordinary text about session cookies', () => {
    const benign = 'The auth middleware sets an HttpOnly session cookie and refreshes stale cookies on login.';
    expect(findLeak(benign)).toBeNull();
  });

  it('does not flag another innocuous word that merely embeds a codename substring', () => {
    // "brookies" is not a client marker; it embeds "okies" the same way
    // "cookies" does, so it doubles as a second unanchored-regex trap.
    expect(findLeak('the team calls their weekend hikes "brookies" trips')).toBeNull();
  });

  it('does not flag a word that embeds troyweb with no boundary on either side', () => {
    expect(findLeak('see the introywebsite docs for details')).toBeNull();
  });

  const CODENAMES = ['RBDMS', 'OKIES', 'GWPC', 'AKWISE', 'NYSDOT'];

  it.each(CODENAMES)('still flags the bare codename %s', (codename) => {
    const leak = findLeak(`the internal doc references ${codename} directly`);
    expect(leak).not.toBeNull();
    expect(leak).toContain('a client project name');
  });

  it.each(CODENAMES)('still flags the hyphenated form OCC-%s', (codename) => {
    const leak = findLeak(`ticket OCC-${codename}-142 needs review`);
    expect(leak).not.toBeNull();
    expect(leak).toContain('a client project name');
  });

  it('still flags troyweb.com', () => {
    const leak = findLeak('see troyweb.com for the client portal');
    expect(leak).not.toBeNull();
    expect(leak).toContain('the client organization');
  });
});

describe('demo fixtures carry no personal or machine-specific markers', () => {
  const files = [...listFixtureFiles(), ...DATASET_FILES.filter((file) => fs.existsSync(file))];

  it('has files to scan', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s is clean', (file) => {
    const leak = findLeak(fs.readFileSync(file, 'utf-8'));
    expect(leak, `${path.relative(REPO_ROOT, file)} contains ${leak}`).toBeNull();
  });

  it('recorded sessions ship a clean, non-empty serialized stream and never the raw bytes', () => {
    // The recordings sit at the top of the directory; history/ and transcripts/ have their own
    // shapes and are covered by the leak scan above and by their own tests.
    for (const file of listFixtureFiles().filter((candidate) => path.dirname(candidate) === FIXTURES_DIR)) {
      if (path.basename(file) === 'manifest.json') continue;
      const record = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
        raw?: unknown; rawBytes?: unknown; serialized?: unknown; agent?: unknown;
        stream?: Array<{ t: number; data: string }>; peek?: string[];
        openFrame?: { beforeEndMs?: unknown; serialized?: unknown; peek?: unknown } | null;
        peekTimeline?: Array<{ t?: unknown; lines?: unknown }>;
        frameTimeline?: Array<{ t?: unknown; frame?: unknown }>;
      };
      expect(typeof record.agent, `${path.basename(file)} has no agent`).toBe('string');
      expect(typeof record.serialized === 'string' && record.serialized.length > 0, `${path.basename(file)} has an empty serialized stream`).toBe(true);
      // The unsanitized raw PTY stream never ships; the timed stream is the same bytes, sanitized
      // per window and checked here as one string, since a path can straddle two windows.
      expect(record.raw, `${path.basename(file)} carries the raw PTY stream`).toBeUndefined();
      expect(typeof record.rawBytes === 'number' && record.rawBytes > 0, `${path.basename(file)} has no raw byte count`).toBe(true);
      expect(Array.isArray(record.stream) && record.stream.length > 0, `${path.basename(file)} has no timed stream`).toBe(true);
      expect(findLeak(String(record.serialized ?? '')), `${path.basename(file)} serialized stream`).toBeNull();
      expect(findLeak((record.stream ?? []).map((window) => window.data).join('')), `${path.basename(file)} timed stream`).toBeNull();
      expect(findLeak((record.peek ?? []).join('\n')), `${path.basename(file)} peek`).toBeNull();
      // A session the app shows as working also ships the frame at the moment the live frame
      // opens it. Null is legitimate (a recording shorter than the tail never reaches such a
      // moment); present means it must be a real frame, or a still paints an empty terminal.
      if (record.openFrame != null) {
        const openFrame = record.openFrame;
        expect(typeof openFrame.beforeEndMs === 'number' && (openFrame.beforeEndMs as number) > 0, `${path.basename(file)} open frame has no beforeEndMs`).toBe(true);
        expect(typeof openFrame.serialized === 'string' && (openFrame.serialized as string).length > 0, `${path.basename(file)} has an empty open frame`).toBe(true);
        expect(findLeak(String(openFrame.serialized ?? '')), `${path.basename(file)} open frame`).toBeNull();
        expect(findLeak(((openFrame.peek as string[]) ?? []).join('\n')), `${path.basename(file)} open frame peek`).toBeNull();
      }
      // The Monitor peek over the course of the recording, which the live frame schedules against
      // the same clock it replays the bytes on. Read from the RENDERED buffer, where cursor
      // positioning can join text the sanitizer only ever saw in separate stream windows, so the
      // lines are scanned in their own right rather than trusted to the stream's check above.
      expect(Array.isArray(record.peekTimeline), `${path.basename(file)} has no peek timeline: run "node scripts/backfill-demo-timelines.mjs"`).toBe(true);
      for (const change of record.peekTimeline ?? []) {
        expect(typeof change.t === 'number' && (change.t as number) >= 0, `${path.basename(file)} peek timeline entry has no time`).toBe(true);
        expect(Array.isArray(change.lines) && (change.lines as string[]).length > 0, `${path.basename(file)} peek timeline entry has no lines`).toBe(true);
        expect(findLeak(((change.lines as string[]) ?? []).join('\n')), `${path.basename(file)} peek timeline at ${String(change.t)} ms`).toBeNull();
      }
      // The screen every quarter second, which a terminal on any other grid plays instead of the
      // bytes. Without it such a terminal has nothing live to show, so it is required, not optional.
      expect(Array.isArray(record.frameTimeline) && (record.frameTimeline ?? []).length > 0,
        `${path.basename(file)} has no frame timeline: run "node scripts/backfill-demo-timelines.mjs"`).toBe(true);
      for (const step of record.frameTimeline ?? []) {
        expect(typeof step.t === 'number' && (step.t as number) >= 0, `${path.basename(file)} frame timeline entry has no time`).toBe(true);
        expect(typeof step.frame === 'string' && (step.frame as string).length > 0, `${path.basename(file)} frame timeline entry has no frame`).toBe(true);
        expect(findLeak(String(step.frame ?? '')), `${path.basename(file)} frame timeline at ${String(step.t)} ms`).toBeNull();
      }
    }
  });
});
