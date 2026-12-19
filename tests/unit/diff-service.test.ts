/**
 * Unit tests for DiffService - git diff logic for the Changes panel.
 * Tests parseNameStatus, inferLanguage, getDiffFiles, and getFileContent.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ──────────────────────────────────────────────────────────────────

const mockGit = {
  diffSummary: vi.fn(),
  diff: vi.fn(),
  show: vi.fn(),
  raw: vi.fn(),
  status: vi.fn(),
};

vi.mock('../../src/main/git/git-client', () => ({
  gitAt: vi.fn(() => mockGit),
}));

vi.mock('node:fs', () => ({
  default: {
    promises: {
      readFile: vi.fn(),
      stat: vi.fn(),
      open: vi.fn(),
    },
  },
}));

// Isolates the offload-threshold decision (diff-service.ts) from the
// worker's own behavior (covered separately in line-count-client.test.ts).
const { mockCountFiles } = vi.hoisted(() => ({ mockCountFiles: vi.fn() }));

vi.mock('../../src/main/git/line-count/line-count-client', () => ({
  lineCountClient: { countFiles: mockCountFiles },
}));

// The image reader's git half. Its own behavior against real git is pinned in
// git-object-reader.test.ts; here it answers from a table (routeObjects).
const { mockReadGitObject } = vi.hoisted(() => ({ mockReadGitObject: vi.fn() }));

vi.mock('../../src/main/git/git-object-reader', () => ({
  readGitObject: mockReadGitObject,
}));

// What a failed line count sends to error reporting (the untracked-count cases).
const { mockReportHandledError } = vi.hoisted(() => ({ mockReportHandledError: vi.fn() }));

vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mockReportHandledError,
}));

import fs from 'node:fs';
import path from 'node:path';
import { DiffService, RACY_FINGERPRINT_SUFFIX, RECENT_WRITE_WINDOW_MS } from '../../src/main/git/diff-service';
import { gitWorktreeReporter } from '../../src/main/git/git-worktree-report';
import { LINE_COUNT_CONCURRENCY } from '../../src/main/git/line-count/count-lines';
import type { GitObjectRead, GitObjectReadOptions } from '../../src/main/git/git-object-reader';
import { IMAGE_PREVIEW_MAX_BYTES } from '../../src/shared/git/image-preview';
import { nextEventLoopTurn, trackCallsInFlight, trackOpenFileHandles } from './helpers/file-call-trackers';
import { gitQuotedPath } from './helpers/git-quoted-path';

/** Backs the countFileLines bounded stat+open read path (see
 *  src/main/git/line-count/count-lines.ts) with a single in-memory buffer, so
 *  an untracked-file test can simulate its content without touching disk. */
function mockUntrackedFileContent(content: Buffer): void {
  vi.mocked(fs.promises.stat).mockResolvedValue({ size: content.length, isFile: () => true } as never);
  vi.mocked(fs.promises.open).mockResolvedValue({
    read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
      content.copy(buffer, offset, position, position + length);
      return { bytesRead: length, buffer };
    }),
    close: vi.fn().mockResolvedValue(undefined),
  } as never);
}

// ── Helpers ────────────────────────────────────────────────────────────────

function makeDiffSummary(files: Array<{ file: string; insertions: number; deletions: number; binary?: boolean }>) {
  return {
    files: files.map((fileEntry) => ({
      file: fileEntry.file,
      insertions: fileEntry.insertions,
      deletions: fileEntry.deletions,
      binary: fileEntry.binary ?? false,
    })),
    insertions: files.reduce((sum, fileEntry) => sum + fileEntry.insertions, 0),
    deletions: files.reduce((sum, fileEntry) => sum + fileEntry.deletions, 0),
  };
}

/**
 * Answers `git.raw` by its arguments, joined with spaces. A null answer, or an
 * argument list not listed, rejects the way git does for a ref it cannot resolve.
 */
function routeGit(answers: Record<string, string | null>): void {
  mockGit.raw.mockImplementation(async (args: string[]) => {
    const answer = answers[args.join(' ')];
    if (answer === undefined || answer === null) throw new Error(`fatal: no route for git ${args.join(' ')}`);
    return `${answer}\n`;
  });
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('DiffService', () => {
  // Create a fresh instance per test so the merge-base cache doesn't leak between tests
  let service: DiffService;

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) also drops each mock's configured
    // implementation/resolved-value - clearAllMocks only clears call history,
    // so a mockResolvedValue set by one test (e.g. mockUntrackedFileContent's
    // fs.promises.stat/open) would otherwise silently leak into the next test
    // that never configures those mocks itself.
    vi.resetAllMocks();
    // The reporter sends each failure once per run, and one module instance serves the file.
    gitWorktreeReporter.reset();
    service = new DiffService('/project');
    // Default merge-base mock - tests can override as needed
    mockGit.raw.mockResolvedValue('abc123\n');
    // Default git status mock - returns no untracked files
    mockGit.status.mockResolvedValue({ not_added: [] });
    // Default: a path on disk is a regular file. A case that cares about its size or that it is gone says so.
    vi.mocked(fs.promises.stat).mockResolvedValue({ size: 0, isFile: () => true } as never);
  });

  describe('getDiffFiles', () => {
    it('reads a rename whose paths git quoted because a directory is not ASCII', async () => {
      const newPath = 'docs/中文目录/readme.md';
      const oldPath = 'docs/旧目录/readme.md';
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: newPath, insertions: 1, deletions: 0 }]));
      mockGit.diff.mockResolvedValue(`R100\t${gitQuotedPath(oldPath)}\t${gitQuotedPath(newPath)}\n`);

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files).toEqual([
        expect.objectContaining({ path: newPath, oldPath, status: 'R', insertions: 1, deletions: 0 }),
      ]);
    });

    it('joins a modified and an added file whose --name-status paths git quoted to their stat entries', async () => {
      const tabbedPath = 'dir/a\tb.txt';
      const nonAsciiPath = 'assets/中文.png';
      // The counts point the other way from the real status (insertions only
      // reads as A, deletions only as D), so only a join by path gets M and A.
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: tabbedPath, insertions: 3, deletions: 0 },
        { file: nonAsciiPath, insertions: 0, deletions: 4 },
      ]));
      mockGit.diff.mockResolvedValue(`M\t"dir/a\\tb.txt"\nA\t${gitQuotedPath(nonAsciiPath)}\n`);

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files).toEqual([
        expect.objectContaining({ path: tabbedPath, status: 'M', insertions: 3, deletions: 0 }),
        expect.objectContaining({ path: nonAsciiPath, status: 'A', insertions: 0, deletions: 4 }),
      ]);
    });

    it('names a rename whose stat line quoted both sides by its decoded new path and old path', async () => {
      const oldPath = 'docs/a"b.txt';
      const newPath = 'docs/c\td.txt';
      // The stat parser has already decoded each side; the shape stays old => new.
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: `${oldPath} => ${newPath}`, insertions: 0, deletions: 0 }]));
      mockGit.diff.mockResolvedValue('R100\t"docs/a\\"b.txt"\t"docs/c\\td.txt"\n');

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files).toEqual([
        expect.objectContaining({ path: newPath, oldPath, status: 'R' }),
      ]);
    });

    it('reads a copy whose new path git quoted because it holds a tab', async () => {
      const copiedPath = 'docs/c\td.txt';
      // Insertions only would read as A, so only a join by the decoded path gets C.
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: copiedPath, insertions: 2, deletions: 0 }]));
      mockGit.diff.mockResolvedValue('C100\tdocs/a.txt\t"docs/c\\td.txt"\n');

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files).toEqual([
        expect.objectContaining({ path: copiedPath, status: 'C' }),
      ]);
    });

    it('parses modified files with correct status and stats', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/index.ts', insertions: 10, deletions: 3 },
        { file: 'src/utils.ts', insertions: 5, deletions: 0 },
      ]));
      mockGit.diff.mockResolvedValue('M\tsrc/index.ts\nA\tsrc/utils.ts\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files).toHaveLength(2);
      expect(result.files[0]).toEqual({
        path: 'src/index.ts',
        status: 'M',
        insertions: 10,
        deletions: 3,
        oldPath: undefined,
        binary: false,
      });
      expect(result.files[1]).toEqual({
        path: 'src/utils.ts',
        status: 'A',
        insertions: 5,
        deletions: 0,
        oldPath: undefined,
        binary: false,
      });
      expect(result.totalInsertions).toBe(15);
      expect(result.totalDeletions).toBe(3);
    });

    it('parses renamed files with old path', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/new-name.ts', insertions: 2, deletions: 1 },
      ]));
      mockGit.diff.mockResolvedValue('R100\tsrc/old-name.ts\tsrc/new-name.ts\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].status).toBe('R');
      expect(result.files[0].oldPath).toBe('src/old-name.ts');
      expect(result.files[0].path).toBe('src/new-name.ts');
    });

    // What real git prints for a rename in `--stat`: both paths, braced.
    it.each([
      ['src/{old-name.ts => new-name.ts}', 'src/old-name.ts', 'src/new-name.ts'],
      ['src/{old => new}/file.ts', 'src/old/file.ts', 'src/new/file.ts'],
      ['src/{ => nested}/file.ts', 'src/file.ts', 'src/nested/file.ts'],
      ['src/{nested => }/file.ts', 'src/nested/file.ts', 'src/file.ts'],
      ['old-name.ts => new-name.ts', 'old-name.ts', 'new-name.ts'],
      // The new name ends at the FIRST `}` after the arrow, so a `}` further
      // along the path stays in the path. A greedy match swallowed it into the
      // new name and printed `b}/y.md`, which `--name-status` never lists.
      ['{a => b}/y}.md', 'a/y}.md', 'b/y}.md'],
      ['src/{old => new}/a}b}.ts', 'src/old/a}b}.ts', 'src/new/a}b}.ts'],
    ])('names a rename the summary prints as %s by its new path', async (summaryPath, oldPath, newPath) => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: summaryPath, insertions: 2, deletions: 1 }]));
      mockGit.diff.mockResolvedValue(`R090\t${oldPath}\t${newPath}\n`);

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files[0]).toMatchObject({ path: newPath, status: 'R', oldPath });
    });

    // The rename parse only runs for a path `--name-status` did not list. A
    // file whose own name holds ` => ` is listed as itself, so it keeps its
    // path and status instead of being read as a rename to `ird.ts`.
    it('leaves a path that merely contains " => " alone when --name-status lists it', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'we => ird.ts', insertions: 3, deletions: 0 }]));
      mockGit.diff.mockResolvedValue('M\twe => ird.ts\n');

      const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(result.files).toHaveLength(1);
      expect(result.files[0]).toMatchObject({ path: 'we => ird.ts', status: 'M', oldPath: undefined });
    });

    it('parses deleted files', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/removed.ts', insertions: 0, deletions: 25 },
      ]));
      mockGit.diff.mockResolvedValue('D\tsrc/removed.ts\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].status).toBe('D');
      expect(result.files[0].deletions).toBe(25);
    });

    it('marks binary files with zero insertions/deletions', async () => {
      mockGit.diffSummary.mockResolvedValue({
        files: [{ file: 'image.png', insertions: 0, deletions: 0, binary: true }],
        insertions: 0,
        deletions: 0,
      });
      mockGit.diff.mockResolvedValue('M\timage.png\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].binary).toBe(true);
      expect(result.files[0].insertions).toBe(0);
      expect(result.files[0].deletions).toBe(0);
    });

    it('uses merge-base diff when worktreePath is provided', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');

      await service.getDiffFiles({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/my-task',
        baseBranch: 'main',
      });

      // Should try origin ref first, then diff against it
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
      expect(mockGit.diffSummary).toHaveBeenCalledWith(['abc123']);
      expect(mockGit.diff).toHaveBeenCalledWith(['--name-status', 'abc123']);
    });

    it('uses merge-base diff when no worktreePath', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');

      await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      // Always uses merge-base with origin ref preferred, even without worktreePath
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
      expect(mockGit.diffSummary).toHaveBeenCalledWith(['abc123']);
      expect(mockGit.diff).toHaveBeenCalledWith(['--name-status', 'abc123']);
    });

    it('falls back to local branch when origin ref fails', async () => {
      // origin/main fails (no remote), local main succeeds. Routed by arguments,
      // since the creation-point lookup runs beside the origin merge-base.
      routeGit({ 'merge-base origin/main HEAD': null, 'merge-base main HEAD': 'def456' });
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');

      await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'main', 'HEAD']);
      expect(mockGit.diffSummary).toHaveBeenCalledWith(['def456']);
    });

    describe('the branch creation point', () => {
      const OLD_BASE = 'a'.repeat(40);
      const CREATED = 'c'.repeat(40);
      const NEW_BASE = 'e'.repeat(40);
      const reflog = (oldest: string) => `${'f'.repeat(40)} commit: the task's work\n${oldest}\n`;

      beforeEach(() => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
      });

      it('wins over a merge-base left far behind by a rewritten base', async () => {
        // The measured case: the base was rewritten after the branch was cut, so
        // its merge-base with HEAD fell back to an old shared commit and the
        // task was charged with most of the repository.
        routeGit({
          'merge-base origin/main HEAD': OLD_BASE,
          'symbolic-ref -q --short HEAD': 'task-branch',
          'reflog show --format=%H %gs refs/heads/task-branch': reflog(`${CREATED} branch: Created from origin/main`),
          [`merge-base ${CREATED} HEAD`]: CREATED,
          [`merge-base ${OLD_BASE} ${CREATED}`]: OLD_BASE,
        });
        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
        expect(mockGit.diffSummary).toHaveBeenCalledWith([CREATED]);
      });

      it('loses to a merge-base that a rebase or merge moved past it', async () => {
        routeGit({
          'merge-base origin/main HEAD': NEW_BASE,
          'symbolic-ref -q --short HEAD': 'task-branch',
          'reflog show --format=%H %gs refs/heads/task-branch': reflog(`${CREATED} branch: Created from origin/main`),
          [`merge-base ${CREATED} HEAD`]: CREATED,
          // The creation point is behind the new merge-base, not past it.
          [`merge-base ${NEW_BASE} ${CREATED}`]: CREATED,
        });
        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
        expect(mockGit.diffSummary).toHaveBeenCalledWith([NEW_BASE]);
      });

      it('is ignored when it is not on HEAD\'s history', async () => {
        routeGit({
          'merge-base origin/main HEAD': OLD_BASE,
          'symbolic-ref -q --short HEAD': 'task-branch',
          'reflog show --format=%H %gs refs/heads/task-branch': reflog(`${CREATED} branch: Created from origin/main`),
          [`merge-base ${CREATED} HEAD`]: OLD_BASE,
        });
        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
        expect(mockGit.diffSummary).toHaveBeenCalledWith([OLD_BASE]);
      });

      it('is ignored once git has expired the creation entry', async () => {
        // The oldest entry left is an ordinary commit, which says nothing about
        // where the branch started.
        routeGit({
          'merge-base origin/main HEAD': OLD_BASE,
          'symbolic-ref -q --short HEAD': 'task-branch',
          'reflog show --format=%H %gs refs/heads/task-branch': reflog(`${CREATED} commit: an early commit`),
        });
        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
        expect(mockGit.diffSummary).toHaveBeenCalledWith([OLD_BASE]);
      });

      it('costs no extra call when it is the merge-base, the common case', async () => {
        routeGit({
          'merge-base origin/main HEAD': CREATED,
          'symbolic-ref -q --short HEAD': 'task-branch',
          'reflog show --format=%H %gs refs/heads/task-branch': reflog(`${CREATED} branch: Created from origin/main`),
        });
        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
        expect(mockGit.diffSummary).toHaveBeenCalledWith([CREATED]);
        const mergeBaseCalls = mockGit.raw.mock.calls.filter(([args]) => (args as string[])[0] === 'merge-base');
        expect(mergeBaseCalls).toHaveLength(1);
      });
    });

    it('falls back to HEAD when both origin and local refs fail', async () => {
      mockGit.raw.mockRejectedValue(new Error('fatal: not a valid object name'));
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');

      await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'nonexistent',
      });

      // Tried both refs
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/nonexistent', 'HEAD']);
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'nonexistent', 'HEAD']);
      // Falls back to HEAD - diffSummary called with HEAD
      expect(mockGit.diffSummary).toHaveBeenCalledWith(['HEAD']);
    });

    it('falls back to heuristic status when name-status is missing', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'added.ts', insertions: 10, deletions: 0 },
        { file: 'deleted.ts', insertions: 0, deletions: 5 },
        { file: 'modified.ts', insertions: 3, deletions: 2 },
      ]));
      // Empty name-status output (edge case)
      mockGit.diff.mockResolvedValue('');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].status).toBe('A');
      expect(result.files[1].status).toBe('D');
      expect(result.files[2].status).toBe('M');
    });

    it('handles empty diff', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files).toHaveLength(0);
      expect(result.totalInsertions).toBe(0);
      expect(result.totalDeletions).toBe(0);
    });

    it('handles copied files', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/copy.ts', insertions: 0, deletions: 0 },
      ]));
      mockGit.diff.mockResolvedValue('C100\tsrc/original.ts\tsrc/copy.ts\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].status).toBe('C');
    });

    it('includes untracked files from git status with status U', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/existing.ts', insertions: 3, deletions: 1 },
      ]));
      mockGit.diff.mockResolvedValue('M\tsrc/existing.ts\n');
      mockGit.status.mockResolvedValue({ not_added: ['src/brand-new.ts'] });
      // 3 lines (2 newlines + content after the last, unterminated line)
      mockUntrackedFileContent(Buffer.from('line1\nline2\nline3'));

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files).toHaveLength(2);
      expect(result.files[1]).toEqual({
        path: 'src/brand-new.ts',
        status: 'U',
        insertions: 3,
        deletions: 0,
        binary: false,
      });
      // Total insertions includes both tracked and untracked
      expect(result.totalInsertions).toBe(3 + 3);
    });

    it('detects binary untracked files via null byte check', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');
      mockGit.status.mockResolvedValue({ not_added: ['image.png'] });
      // Buffer with a null byte in the first 8KB
      const binaryBuffer = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x0A]);
      mockUntrackedFileContent(binaryBuffer);

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0]).toEqual({
        path: 'image.png',
        status: 'U',
        insertions: 0,
        deletions: 0,
        binary: true,
      });
    });

    it('deduplicates untracked files already present in diff', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/file.ts', insertions: 5, deletions: 0 },
      ]));
      mockGit.diff.mockResolvedValue('A\tsrc/file.ts\n');
      // Same file appears in both diff and status.not_added
      mockGit.status.mockResolvedValue({ not_added: ['src/file.ts'] });

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      // Should not duplicate - only one entry with status 'A' from diff
      expect(result.files).toHaveLength(1);
      expect(result.files[0].status).toBe('A');
    });

    it('lists a file deleted between git status and the read with no lines, and reports nothing', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');
      mockGit.status.mockResolvedValue({ not_added: ['deleted-before-read.ts'] });
      vi.mocked(fs.promises.stat).mockRejectedValue(
        Object.assign(new Error('ENOENT: no such file or directory, stat'), { code: 'ENOENT', syscall: 'stat' }),
      );

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files).toHaveLength(1);
      expect(result.files[0]).toEqual({
        path: 'deleted-before-read.ts',
        status: 'U',
        insertions: 0,
        deletions: 0,
        binary: false,
      });
      expect(mockReportHandledError).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-5A. One folder missing from .gitignore lists every file
    // under it, and the Changes panel then failed to load at all.
    describe('a very large untracked set', () => {
      it('returns every entry for 200,000 untracked paths', async () => {
        // Spreading the list as call arguments threw RangeError past about
        // 125,000 entries, so the handler rejected and the panel showed an error.
        const untrackedCount = 200_000;
        const untrackedPaths = Array.from({ length: untrackedCount }, (_unused, index) => `vendor/file-${index}.txt`);
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'src/tracked.ts', insertions: 4, deletions: 1 }]));
        mockGit.diff.mockResolvedValue('M\tsrc/tracked.ts\n');
        mockGit.status.mockResolvedValue({ not_added: untrackedPaths });
        // Far past the offload threshold in total, so the counts come from the
        // worker client's mock and the test reads no file.
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: 1024, isFile: () => true } as never);
        mockCountFiles.mockImplementation(async (absolutePaths: string[]) =>
          absolutePaths.map(() => ({ insertions: 2, binary: false })));

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(result.files).toHaveLength(untrackedCount + 1);
        expect(result.files[1]).toEqual({ path: 'vendor/file-0.txt', status: 'U', insertions: 2, deletions: 0, binary: false });
        expect(result.files[untrackedCount]).toEqual({
          path: `vendor/file-${untrackedCount - 1}.txt`, status: 'U', insertions: 2, deletions: 0, binary: false,
        });
        expect(result.totalInsertions).toBe(4 + untrackedCount * 2);
        expect(result.totalDeletions).toBe(1);
      }, 30_000);

      it('holds at most LINE_COUNT_CONCURRENCY files open while it counts inline', async () => {
        // One open per file at once held a descriptor for every untracked file.
        const untrackedPaths = Array.from({ length: 200 }, (_unused, index) => `notes/file-${index}.txt`);
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: untrackedPaths });
        const content = Buffer.from('line1\nline2\n');
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: content.length, isFile: () => true } as never);
        const handles = trackOpenFileHandles(content);
        vi.mocked(fs.promises.open).mockImplementation(handles.open as never);

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        // Under the offload threshold, so main counted these itself.
        expect(mockCountFiles).not.toHaveBeenCalled();
        expect(result.files).toHaveLength(200);
        expect(result.totalInsertions).toBe(400);
        // Above 1, so a count that went serial does not pass as bounded.
        expect(handles.peakOpenHandles).toBeGreaterThan(1);
        expect(handles.peakOpenHandles).toBeLessThanOrEqual(LINE_COUNT_CONCURRENCY);
        expect(handles.openHandles).toBe(0);
      });

      it('keeps each untracked path with its own count when inline counts finish out of order', async () => {
        // A count matched to the wrong path shows one file's lines on another in the Changes panel.
        const untrackedPaths = Array.from({ length: 6 }, (_unused, index) => `notes/file-${index}.txt`);
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: untrackedPaths });
        const fileIndexOf = (filePath: unknown): number => untrackedPaths.findIndex((candidate) => String(filePath).replace(/\\/g, '/').endsWith(candidate));
        const contentOf = (fileIndex: number): Buffer => Buffer.from('x\n'.repeat(fileIndex + 1));
        vi.mocked(fs.promises.stat).mockImplementation((async (filePath: unknown) => (
          { size: contentOf(fileIndexOf(filePath)).length, isFile: () => true }
        )) as never);
        vi.mocked(fs.promises.open).mockImplementation((async (filePath: unknown) => {
          const fileIndex = fileIndexOf(filePath);
          const content = contentOf(fileIndex);
          return {
            read: async (buffer: Buffer, offset: number, length: number, position: number) => {
              // The first file waits the most turns, so the last finishes first.
              for (let turn = 0; turn < (untrackedPaths.length - fileIndex) * 3; turn += 1) await nextEventLoopTurn();
              content.copy(buffer, offset, position, position + length);
              return { bytesRead: length, buffer };
            },
            close: async () => undefined,
          };
        }) as never);

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(mockCountFiles).not.toHaveBeenCalled();
        expect(result.files.map((file) => [file.path, file.insertions])).toEqual(
          untrackedPaths.map((untrackedPath, index) => [untrackedPath, index + 1]),
        );
      });

      it('stats a bounded number of paths, and stops once the total is past the offload threshold', async () => {
        // Two failures this catches: a pass that stats every path at once (a descriptor
        // or libuv queue for each of 150,000 files), and one that goes on statting after
        // the answer is known.
        const pathCount = 3_000;
        const untrackedPaths = Array.from({ length: pathCount }, (_unused, index) => `vendor/file-${index}.txt`);
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: untrackedPaths });
        // 512 KiB each: the threshold (2 MiB) is passed by the fifth file counted.
        const stats = trackCallsInFlight(() => ({ size: 512 * 1024, isFile: () => true }));
        vi.mocked(fs.promises.stat).mockImplementation(stats.call as never);
        mockCountFiles.mockImplementation(async (absolutePaths: string[]) =>
          absolutePaths.map(() => ({ insertions: 1, binary: false })));

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(stats.peakInFlight).toBeGreaterThan(1);
        expect(stats.peakInFlight).toBeLessThanOrEqual(LINE_COUNT_CONCURRENCY);
        // A stat starts only while the finished ones total at most the threshold (4 files),
        // and at most LINE_COUNT_CONCURRENCY are unfinished, so twice the pool is a safe ceiling.
        expect(stats.totalCalls).toBeLessThanOrEqual(2 * LINE_COUNT_CONCURRENCY);
        expect(stats.totalCalls).toBeLessThan(pathCount / 10);
        // The worker still got every path.
        expect(mockCountFiles).toHaveBeenCalledTimes(1);
        const handedPaths = mockCountFiles.mock.calls[0][0] as string[];
        expect(handedPaths).toHaveLength(pathCount);
        expect(handedPaths[0]).toBe(path.join('/project', 'vendor/file-0.txt'));
        expect(handedPaths[pathCount - 1]).toBe(path.join('/project', `vendor/file-${pathCount - 1}.txt`));
      });

      it('reports a count that failed on a full descriptor table, and still lists the file', async () => {
        // An EMFILE used to read as a file with no lines, and nothing said the
        // table was full.
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: ['notes/unreadable.txt'] });
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: 12, isFile: () => true } as never);
        vi.mocked(fs.promises.open).mockRejectedValue(Object.assign(
          new Error("EMFILE: too many open files, open '/project/notes/unreadable.txt'"),
          { code: 'EMFILE', syscall: 'open' },
        ));

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(result.files).toEqual([
          { path: 'notes/unreadable.txt', status: 'U', insertions: 0, deletions: 0, binary: false },
        ]);
        expect(mockReportHandledError).toHaveBeenCalledTimes(1);
        const [sent, tags] = mockReportHandledError.mock.calls[0] as [Error, Record<string, string>];
        expect(sent.message).toBe('Handled git_worktree failure: Error');
        expect(tags).toMatchObject({ source: 'git_worktree', stage: 'untracked_count', errno: 'EMFILE', syscall: 'open' });
        // Neither the message nor the stack's header carries the file's path.
        expect(`${sent.message}\n${sent.stack}`).not.toContain('unreadable.txt');
        expect(Object.values(tags).join(' ')).not.toContain('unreadable.txt');
      });
    });

    it('counts lines correctly for files ending with newline', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');
      mockGit.status.mockResolvedValue({ not_added: ['src/file.ts'] });
      // File with trailing newline: 2 lines
      mockUntrackedFileContent(Buffer.from('line1\nline2\n'));

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].insertions).toBe(2);
    });

    describe('untracked line-count offload (UNTRACKED_OFFLOAD_THRESHOLD_BYTES)', () => {
      it('delegates to the line-count worker, with joined absolute paths, when aggregate untracked bytes exceed the offload threshold', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: ['big-file.bin'] });
        // A single 3MB untracked file - aggregate (3MB) > the 2MB threshold.
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: 3 * 1024 * 1024, isFile: () => true } as never);
        const absolutePath = path.join('/project', 'big-file.bin');
        mockCountFiles.mockResolvedValue([{ insertions: 42, binary: false }]);

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(mockCountFiles).toHaveBeenCalledWith([absolutePath]);
      });

      it('does NOT delegate to the line-count worker when aggregate untracked bytes are under the offload threshold', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: ['small-file.txt'] });
        // A handful of bytes, well under the 2MB threshold.
        mockUntrackedFileContent(Buffer.from('a\nb\n'));

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(mockCountFiles).not.toHaveBeenCalled();
      });

      it('falls back to inline counting when the worker is unavailable (countFiles resolves null)', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: ['big-file.bin'] });
        // Force the offload branch (large reported size)...
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: 3 * 1024 * 1024, isFile: () => true } as never);
        // ...but the worker is unavailable (not spawned / crashed / timed out).
        mockCountFiles.mockResolvedValue(null);
        // The inline countFileLines fallback reads via fs.promises.open/read;
        // only the actually-returned bytes are scanned regardless of the
        // inflated stat() size above (see count-lines.test.ts's short-read
        // coverage), so this content resolves deterministically to 3 lines.
        const content = Buffer.from('line1\nline2\nline3\n');
        vi.mocked(fs.promises.open).mockResolvedValue({
          read: vi.fn(async (buffer: Buffer, offset: number, _length: number, position: number) => {
            content.copy(buffer, offset, position, position + content.length);
            return { bytesRead: content.length, buffer };
          }),
          close: vi.fn().mockResolvedValue(undefined),
        } as never);

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        // The offload was attempted (and declined the worker's result), then
        // fell through to inline counting instead of losing the file.
        expect(mockCountFiles).toHaveBeenCalled();
        expect(result.files[0]).toEqual({
          path: 'big-file.bin',
          status: 'U',
          insertions: 3,
          deletions: 0,
          binary: false,
        });
      });

      it('maps worker results back to the original relative untracked paths by index', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');
        mockGit.status.mockResolvedValue({ not_added: ['src/big-one.bin', 'assets/big-two.bin'] });
        // 2 files * 1.5MB = 3MB aggregate, over the 2MB threshold.
        vi.mocked(fs.promises.stat).mockResolvedValue({ size: 1.5 * 1024 * 1024, isFile: () => true } as never);
        // The worker's entries carry no path, so each file takes the entry at its own index.
        mockCountFiles.mockResolvedValue([
          { insertions: 10, binary: false },
          { insertions: 0, binary: true },
        ]);

        const result = await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

        expect(result.files).toEqual([
          { path: 'src/big-one.bin', status: 'U', insertions: 10, deletions: 0, binary: false },
          { path: 'assets/big-two.bin', status: 'U', insertions: 0, deletions: 0, binary: true },
        ]);
      });
    });

    it('skips malformed name-status lines', async () => {
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'valid.ts', insertions: 1, deletions: 0 },
      ]));
      mockGit.diff.mockResolvedValue('M\tvalid.ts\n\n   \ngarbage\n');

      const result = await service.getDiffFiles({
        projectPath: '/project',
        baseBranch: 'main',
      });

      expect(result.files[0].status).toBe('M');
    });
  });

  describe('getChurnSummary', () => {
    it('reuses getDiffFiles(scope: "branch") and maps to linesAdded/linesRemoved/filesChanged', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([
        { file: 'src/a.ts', insertions: 10, deletions: 3 },
        { file: 'src/b.ts', insertions: 5, deletions: 0 },
      ]));
      mockGit.diff.mockResolvedValue('M\tsrc/a.ts\nA\tsrc/b.ts\n');
      mockGit.status.mockResolvedValue({ not_added: [] });

      const result = await service.getChurnSummary('main');

      expect(result).toEqual({ linesAdded: 15, linesRemoved: 3, filesChanged: 2 });
      // branch scope: merge-base resolution, same as the diff panel.
      expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
    });

    it('includes uncommitted + untracked changes (branch scope consults git status)', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');
      mockGit.status.mockResolvedValue({ not_added: ['src/brand-new.ts'] });
      mockUntrackedFileContent(Buffer.from('line1\nline2\n'));

      const result = await service.getChurnSummary('main');

      expect(result).toEqual({ linesAdded: 2, linesRemoved: 0, filesChanged: 1 });
    });
  });

  describe('getFileContent', () => {
    it('fetches original and modified for a modified file', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockResolvedValue('original content');
      vi.mocked(fs.promises.readFile).mockResolvedValue('modified content');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/index.ts',
        status: 'M',
      });

      expect(result.original).toBe('original content');
      expect(result.modified).toBe('modified content');
      expect(result.language).toBe('typescript');
      // Should use merge-base commit for original
      expect(mockGit.show).toHaveBeenCalledWith(['abc123:src/index.ts']);
    });

    it('returns empty original for untracked files', async () => {
      vi.mocked(fs.promises.readFile).mockResolvedValue('untracked file content');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/new-untracked.ts',
        status: 'U',
      });

      expect(result.original).toBe('');
      expect(result.modified).toBe('untracked file content');
      expect(result.language).toBe('typescript');
      // No git show call for untracked files
      expect(mockGit.show).not.toHaveBeenCalled();
    });

    it('returns empty original for added files', async () => {
      vi.mocked(fs.promises.readFile).mockResolvedValue('new file content');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/new.ts',
        status: 'A',
      });

      expect(result.original).toBe('');
      expect(result.modified).toBe('new file content');
      // No merge-base or show call for added files
      expect(mockGit.show).not.toHaveBeenCalled();
    });

    it('returns empty modified for deleted files', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockResolvedValue('old content');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/removed.ts',
        status: 'D',
      });

      expect(result.original).toBe('old content');
      expect(result.modified).toBe('');
      expect(fs.promises.readFile).not.toHaveBeenCalled();
    });

    it('uses oldPath for renamed file originals', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockResolvedValue('original at old path');
      vi.mocked(fs.promises.readFile).mockResolvedValue('modified at new path');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/new-name.ts',
        status: 'R',
        oldPath: 'src/old-name.ts',
      });

      expect(result.original).toBe('original at old path');
      expect(mockGit.show).toHaveBeenCalledWith(['abc123:src/old-name.ts']);
    });

    it('reads from filesystem when no worktreePath', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockResolvedValue('original');
      vi.mocked(fs.promises.readFile).mockResolvedValue('from working tree');

      const result = await service.getFileContent({
        projectPath: '/project',
        baseBranch: 'main',
        filePath: 'src/file.ts',
        status: 'M',
      });

      expect(result.original).toBe('original');
      expect(result.modified).toBe('from working tree');
      // Should read from projectPath when no worktreePath
      expect(fs.promises.readFile).toHaveBeenCalledWith(
        expect.stringMatching(/src[/\\]file\.ts$/),
        'utf-8',
      );
    });

    it('handles git show failure gracefully for original', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockRejectedValue(new Error('fatal: bad revision'));
      vi.mocked(fs.promises.readFile).mockResolvedValue('content');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/file.ts',
        status: 'M',
      });

      expect(result.original).toBe('');
      expect(result.modified).toBe('content');
    });

    it('handles readFile failure gracefully for modified', async () => {
      mockGit.raw.mockResolvedValue('abc123\n');
      mockGit.show.mockResolvedValue('original');
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'src/file.ts',
        status: 'M',
      });

      expect(result.original).toBe('original');
      expect(result.modified).toBe('');
    });

    // git lists an untracked symlink to a FIFO, and opening one holds a thread until something writes to it.
    it('never opens a path that is not a regular file, and shows it empty', async () => {
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 0, isFile: () => false } as never);
      vi.mocked(fs.promises.readFile).mockResolvedValue('read anyway');

      const result = await service.getFileContent({
        projectPath: '/project',
        worktreePath: '/project/.kangentic/worktrees/task',
        baseBranch: 'main',
        filePath: 'run/agent.pipe',
        status: 'U',
      });

      expect(result.modified).toBe('');
      expect(fs.promises.readFile).not.toHaveBeenCalled();
    });

    it('infers language from file extension', async () => {
      mockGit.show.mockResolvedValue('');

      const cases: Array<{ filePath: string; expectedLanguage: string }> = [
        { filePath: 'file.ts', expectedLanguage: 'typescript' },
        { filePath: 'file.tsx', expectedLanguage: 'typescript' },
        { filePath: 'file.js', expectedLanguage: 'javascript' },
        { filePath: 'file.py', expectedLanguage: 'python' },
        { filePath: 'file.json', expectedLanguage: 'json' },
        { filePath: 'file.css', expectedLanguage: 'css' },
        { filePath: 'file.html', expectedLanguage: 'html' },
        { filePath: 'file.md', expectedLanguage: 'markdown' },
        { filePath: 'file.mdx', expectedLanguage: 'markdown' },
        { filePath: 'file.markdown', expectedLanguage: 'markdown' },
        { filePath: 'file.yml', expectedLanguage: 'yaml' },
        { filePath: 'file.rs', expectedLanguage: 'rust' },
        { filePath: 'file.go', expectedLanguage: 'go' },
        { filePath: 'file.unknown', expectedLanguage: 'plaintext' },
      ];

      for (const testCase of cases) {
        const result = await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: testCase.filePath,
          status: 'D',
        });
        expect(result.language).toBe(testCase.expectedLanguage);
      }
    });

    it('infers Dockerfile and Makefile without extensions', async () => {
      mockGit.show.mockResolvedValue('');

      const dockerResult = await service.getFileContent({
        projectPath: '/project',
        baseBranch: 'main',
        filePath: 'Dockerfile',
        status: 'D',
      });
      expect(dockerResult.language).toBe('dockerfile');

      const makeResult = await service.getFileContent({
        projectPath: '/project',
        baseBranch: 'main',
        filePath: 'Makefile',
        status: 'D',
      });
      expect(makeResult.language).toBe('makefile');
    });
  });

  describe('scope', () => {
    describe('getDiffFiles', () => {
      it('working scope: diffs working tree vs index, includes untracked, no merge-base', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'src/a.ts', insertions: 1, deletions: 0 }]));
        mockGit.diff.mockResolvedValue('M\tsrc/a.ts\n');
        mockGit.status.mockResolvedValue({ not_added: [] });

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main', scope: 'working' });

        // No `:path` ref - plain `git diff` (working vs index).
        expect(mockGit.diffSummary).toHaveBeenCalledWith([]);
        expect(mockGit.diff).toHaveBeenCalledWith(['--name-status']);
        // No merge-base lookup for the working scope.
        expect(mockGit.raw).not.toHaveBeenCalled();
        // Untracked files are part of working changes, so status is consulted.
        expect(mockGit.status).toHaveBeenCalled();
      });

      it('staged scope: diffs index vs HEAD and excludes untracked (no git status)', async () => {
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'src/a.ts', insertions: 1, deletions: 0 }]));
        mockGit.diff.mockResolvedValue('A\tsrc/a.ts\n');

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main', scope: 'staged' });

        expect(mockGit.diffSummary).toHaveBeenCalledWith(['--cached']);
        expect(mockGit.diff).toHaveBeenCalledWith(['--cached', '--name-status']);
        expect(mockGit.raw).not.toHaveBeenCalled();
        // Untracked files are not staged, so status is not consulted.
        expect(mockGit.status).not.toHaveBeenCalled();
      });

      it('branch scope is the default and uses the merge-base', async () => {
        mockGit.raw.mockResolvedValue('abc123\n');
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');

        await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main', scope: 'branch' });

        expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
        expect(mockGit.diffSummary).toHaveBeenCalledWith(['abc123']);
      });
    });

    describe('getFileContent', () => {
      it('working scope: original from the index blob, modified from disk', async () => {
        mockGit.show.mockResolvedValue('index content');
        vi.mocked(fs.promises.readFile).mockResolvedValue('working tree content');

        const result = await service.getFileContent({
          projectPath: '/project',
          worktreePath: '/project/wt',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          scope: 'working',
        });

        expect(mockGit.show).toHaveBeenCalledWith([':src/a.ts']);
        expect(mockGit.raw).not.toHaveBeenCalled();
        expect(result.original).toBe('index content');
        expect(result.modified).toBe('working tree content');
      });

      it('staged scope: original from HEAD, modified from the index blob (not disk)', async () => {
        mockGit.show.mockImplementation(async (args: string[]) => {
          const ref = args[0];
          if (ref.startsWith('HEAD:')) return 'head content';
          if (ref.startsWith(':')) return 'index content';
          return 'other';
        });

        const result = await service.getFileContent({
          projectPath: '/project',
          worktreePath: '/project/wt',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          scope: 'staged',
        });

        expect(mockGit.show).toHaveBeenCalledWith(['HEAD:src/a.ts']);
        expect(mockGit.show).toHaveBeenCalledWith([':src/a.ts']);
        // Staged modified content comes from the index, never the working tree.
        expect(fs.promises.readFile).not.toHaveBeenCalled();
        expect(result.original).toBe('head content');
        expect(result.modified).toBe('index content');
      });

      it('branch scope: consults getMergeBase and fetches original via git.show(<mergeBase>:<path>)', async () => {
        // The merge-base is resolved via git.raw(['merge-base','origin/main','HEAD'])
        // (origin/ tried first). The original side is then fetched from that commit
        // via git.show(['<mergeBase>:<path>']).
        mockGit.raw.mockResolvedValue('base999\n');
        mockGit.show.mockResolvedValue('base file content');
        vi.mocked(fs.promises.readFile).mockResolvedValue('working tree content');

        const result = await service.getFileContent({
          projectPath: '/project',
          worktreePath: '/project/wt',
          baseBranch: 'main',
          filePath: 'src/b.ts',
          status: 'M',
          scope: 'branch',
        });

        // getMergeBase must consult origin/main first.
        expect(mockGit.raw).toHaveBeenCalledWith(['merge-base', 'origin/main', 'HEAD']);
        // Original must come from the merge-base commit, not the index or HEAD.
        expect(mockGit.show).toHaveBeenCalledWith(['base999:src/b.ts']);
        expect(result.original).toBe('base file content');
        // Modified is read from disk (working tree).
        expect(result.modified).toBe('working tree content');
      });

      it('branch scope: returns empty string for original when getMergeBase throws', async () => {
        // Both origin/main and main fail -> getMergeBase falls back to 'HEAD'.
        // git.show('HEAD:...') then also throws to exercise the inner catch.
        mockGit.raw.mockRejectedValue(new Error('fatal: not a valid object name'));
        mockGit.show.mockRejectedValue(new Error('fatal: bad revision HEAD:src/c.ts'));
        vi.mocked(fs.promises.readFile).mockResolvedValue('working tree content');

        const result = await service.getFileContent({
          projectPath: '/project',
          worktreePath: '/project/wt',
          baseBranch: 'main',
          filePath: 'src/c.ts',
          status: 'M',
          scope: 'branch',
        });

        // The inner catch must return '' for original (graceful empty).
        expect(result.original).toBe('');
        // Modified is still read from disk.
        expect(result.modified).toBe('working tree content');
      });
    });
  });

  describe('commitOid (single-commit diff, the history browser)', () => {
    const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

    describe('getDiffFiles', () => {
      it('diffs <oid>^..<oid> and never consults git status (no untracked concept for a commit)', async () => {
        mockGit.raw.mockResolvedValue('parent999\n');
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'src/a.ts', insertions: 1, deletions: 0 }]));
        mockGit.diff.mockResolvedValue('M\tsrc/a.ts\n');

        const result = await service.getDiffFiles({
          projectPath: '/project',
          baseBranch: 'main',
          commitOid: 'c0ffee123',
        });

        expect(mockGit.raw).toHaveBeenCalledWith(['rev-parse', '--verify', 'c0ffee123^']);
        expect(mockGit.diffSummary).toHaveBeenCalledWith(['parent999', 'c0ffee123']);
        expect(mockGit.diff).toHaveBeenCalledWith(['--name-status', 'parent999', 'c0ffee123']);
        expect(mockGit.status).not.toHaveBeenCalled();
        expect(result.files[0].status).toBe('M');
      });

      it('root commit: rev-parse <oid>^ fails, falls back to the empty tree', async () => {
        mockGit.raw.mockRejectedValue(new Error('fatal: ambiguous argument \'a0c123^\': unknown revision'));
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([{ file: 'src/a.ts', insertions: 5, deletions: 0 }]));
        mockGit.diff.mockResolvedValue('A\tsrc/a.ts\n');

        const result = await service.getDiffFiles({
          projectPath: '/project',
          baseBranch: 'main',
          commitOid: 'a0c123',
        });

        expect(mockGit.diffSummary).toHaveBeenCalledWith([EMPTY_TREE_HASH, 'a0c123']);
        // Every file in a root commit reads as added against the empty tree.
        expect(result.files[0].status).toBe('A');
      });

      it('commitOid takes precedence over scope', async () => {
        mockGit.raw.mockResolvedValue('parent999\n');
        mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
        mockGit.diff.mockResolvedValue('');

        await service.getDiffFiles({
          projectPath: '/project',
          baseBranch: 'main',
          scope: 'staged',
          commitOid: 'c0ffee123',
        });

        // The commit-diff args are used, not the staged-scope args (--cached).
        expect(mockGit.diffSummary).toHaveBeenCalledWith(['parent999', 'c0ffee123']);
        expect(mockGit.diffSummary).not.toHaveBeenCalledWith(['--cached']);
      });
    });

    describe('getFileContent', () => {
      it('reads both original and modified from the commit tree, never disk', async () => {
        mockGit.raw.mockResolvedValue('parent999\n');
        mockGit.show.mockImplementation(async (args: string[]) => {
          const ref = args[0];
          if (ref.startsWith('parent999:')) return 'parent content';
          if (ref.startsWith('c0ffee123:')) return 'commit content';
          return 'other';
        });

        const result = await service.getFileContent({
          projectPath: '/project',
          worktreePath: '/project/wt',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          commitOid: 'c0ffee123',
        });

        expect(mockGit.show).toHaveBeenCalledWith(['parent999:src/a.ts']);
        expect(mockGit.show).toHaveBeenCalledWith(['c0ffee123:src/a.ts']);
        expect(fs.promises.readFile).not.toHaveBeenCalled();
        expect(result.original).toBe('parent content');
        expect(result.modified).toBe('commit content');
      });

      it('added file in a commit: original is skipped (empty), modified still reads from the commit tree', async () => {
        mockGit.show.mockResolvedValue('new file content');

        const result = await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/new.ts',
          status: 'A',
          commitOid: 'c0ffee123',
        });

        expect(result.original).toBe('');
        expect(mockGit.show).toHaveBeenCalledWith(['c0ffee123:src/new.ts']);
        expect(result.modified).toBe('new file content');
      });

      it('deleted file in a commit: modified is skipped (empty), original still reads from the parent tree', async () => {
        mockGit.raw.mockResolvedValue('parent999\n');
        mockGit.show.mockResolvedValue('old file content');

        const result = await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/removed.ts',
          status: 'D',
          commitOid: 'c0ffee123',
        });

        expect(mockGit.show).toHaveBeenCalledWith(['parent999:src/removed.ts']);
        expect(result.original).toBe('old file content');
        expect(result.modified).toBe('');
      });

      it('root commit: original reads from the empty tree', async () => {
        mockGit.raw.mockRejectedValue(new Error('fatal: unknown revision'));
        mockGit.show.mockResolvedValue('root file content');

        const result = await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          commitOid: 'f00d123',
        });

        expect(mockGit.show).toHaveBeenCalledWith([`${EMPTY_TREE_HASH}:src/a.ts`]);
        expect(result.original).toBe('root file content');
      });

      it('caches the resolved parent ref across calls for the same commitOid', async () => {
        mockGit.raw.mockResolvedValue('parent999\n');
        mockGit.show.mockResolvedValue('content');

        await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          commitOid: 'c0ffee123',
        });
        await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/b.ts',
          status: 'M',
          commitOid: 'c0ffee123',
        });

        // rev-parse is only spawned once for the same commitOid across calls.
        expect(mockGit.raw).toHaveBeenCalledTimes(1);
      });

      it('does NOT cache a failed (empty-tree fallback) parent-ref resolution: a transient error is retried on the next call', async () => {
        // First call: rev-parse fails transiently (not a genuine root commit) -
        // falls back to the empty tree but must not poison the cache for
        // c0ffee123, per resolveParentRef's doc comment ("only a SUCCESSFUL
        // resolution is cached").
        mockGit.raw.mockRejectedValueOnce(new Error('fatal: transient git error'));
        mockGit.show.mockResolvedValue('content');

        await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/a.ts',
          status: 'M',
          commitOid: 'c0ffee123',
        });
        expect(mockGit.show).toHaveBeenCalledWith([`${EMPTY_TREE_HASH}:src/a.ts`]);

        // Second call for the SAME commitOid: rev-parse now succeeds. If the
        // empty-tree fallback had been (incorrectly) cached, this would still
        // resolve to the empty tree instead of the real parent.
        mockGit.raw.mockResolvedValueOnce('parent999\n');
        await service.getFileContent({
          projectPath: '/project',
          baseBranch: 'main',
          filePath: 'src/b.ts',
          status: 'M',
          commitOid: 'c0ffee123',
        });

        // rev-parse was retried (spawned twice total), and the second call's
        // successful resolution is used for the original side.
        expect(mockGit.raw).toHaveBeenCalledTimes(2);
        expect(mockGit.show).toHaveBeenCalledWith(['parent999:src/b.ts']);
      });
    });
  });

  // The image view's byte reader. Same per-scope revisions as getFileContent;
  // what differs is that no side is ever decoded as text, a side the caller
  // already holds is answered unchanged, and a side over the cap is withheld.
  // A git side goes through readGitObject, which stops at the object's header
  // for those two cases (pinned against real git in git-object-reader.test.ts).
  describe('getImageContent', () => {
    const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const OVER_CAP = 10 * 1024 * 1024 + 1;
    /** A modified time well outside RECENT_WRITE_WINDOW_MS, so a match is trusted. */
    const SETTLED_MTIME_MS = Date.now() - 60_000;
    const baseInput = {
      projectPath: '/project',
      worktreePath: '/project/wt',
      baseBranch: 'main',
      filePath: 'img/a.png',
    } as const;

    /** The blob id the reader reports for an object name in routeObjects. */
    function objectIdOf(objectName: string): string {
      return `oid-${objectName}`;
    }

    /**
     * Answers readGitObject from one table keyed by object name, the way the
     * real reader does: missing for a name it cannot resolve, unchanged for
     * the id the caller holds, too-large over the cap, else the bytes.
     */
    function routeObjects(objects: Record<string, Buffer>): void {
      mockReadGitObject.mockImplementation(async (_gitDirectory: string, objectName: string, options: GitObjectReadOptions): Promise<GitObjectRead> => {
        const bytes = objects[objectName];
        if (!bytes) return { kind: 'missing' };
        const objectId = objectIdOf(objectName);
        if (objectId === options.knownObjectId) return { kind: 'unchanged', objectId };
        if (bytes.length > options.maxBytes) return { kind: 'too-large', objectId, size: bytes.length };
        return { kind: 'blob', objectId, bytes };
      });
    }

    /** The object names the reader was asked for, in call order. */
    function objectNamesRead(): string[] {
      return mockReadGitObject.mock.calls.map((call) => String(call[1]));
    }

    function mockDiskFile(bytes: Buffer, mtimeMs: number = SETTLED_MTIME_MS): void {
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: bytes.length, mtimeMs, isFile: () => true } as never);
      vi.mocked(fs.promises.readFile).mockResolvedValue(bytes as never);
    }

    it('working scope: original is the index blob, modified is read from disk with no encoding', async () => {
      routeObjects({ ':img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      const result = await service.getImageContent({ ...baseInput, status: 'M', scope: 'working' });

      expect(mockReadGitObject).toHaveBeenCalledTimes(1);
      expect(mockReadGitObject).toHaveBeenCalledWith('/project', ':img/a.png', { knownObjectId: undefined, maxBytes: IMAGE_PREVIEW_MAX_BYTES });
      expect(fs.promises.readFile).toHaveBeenCalledWith(expect.stringMatching(/img[/\\]a\.png$/));
      expect(vi.mocked(fs.promises.readFile).mock.calls[0]).toHaveLength(1);
      expect(result.original).toEqual({
        kind: 'bytes', size: PNG_BYTES.length, bytes: PNG_BYTES, fingerprint: `blob:${objectIdOf(':img/a.png')}`,
      });
      expect(result.modified).toEqual({
        kind: 'bytes', size: PNG_BYTES.length, bytes: PNG_BYTES, fingerprint: `file:${PNG_BYTES.length}:${SETTLED_MTIME_MS}`,
      });
      expect(mockGit.show).not.toHaveBeenCalled();
    });

    it('a git side whose blob id matches the caller\'s fingerprint answers unchanged', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);
      const originalFingerprint = `blob:${objectIdOf('abc123:img/a.png')}`;

      const result = await service.getImageContent({
        ...baseInput, status: 'M', knownFingerprints: { original: originalFingerprint },
      });

      expect(result.original).toEqual({ kind: 'unchanged', fingerprint: originalFingerprint });
      // The id goes to the reader, which stops at the header on a match.
      expect(mockReadGitObject).toHaveBeenCalledWith('/project', 'abc123:img/a.png', {
        knownObjectId: objectIdOf('abc123:img/a.png'), maxBytes: IMAGE_PREVIEW_MAX_BYTES,
      });
      // The side with no known fingerprint is read as usual.
      expect(result.modified?.kind).toBe('bytes');
    });

    it('a disk side whose size and modified time match answers unchanged and is never read', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);
      const modifiedFingerprint = `file:${PNG_BYTES.length}:${SETTLED_MTIME_MS}`;

      const result = await service.getImageContent({
        ...baseInput, status: 'M', knownFingerprints: { modified: modifiedFingerprint },
      });

      expect(result.modified).toEqual({ kind: 'unchanged', fingerprint: modifiedFingerprint });
      expect(fs.promises.readFile).not.toHaveBeenCalled();
      expect(result.original?.kind).toBe('bytes');
    });

    it('a disk side written inside the recent-write window is reread even when its fingerprint matches', async () => {
      // A second write in the same timestamp tick keeps size and modified time
      // equal, so a match this fresh cannot be trusted. The clock is pinned, so
      // the gap between the two reads of it cannot carry the case out of the window.
      const nowMs = 1_800_000_000_000;
      const recentMtimeMs = nowMs - Math.floor(RECENT_WRITE_WINDOW_MS / 4);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(nowMs);
      try {
        routeObjects({ 'abc123:img/a.png': PNG_BYTES });
        mockDiskFile(PNG_BYTES, recentMtimeMs);
        const modifiedFingerprint = `file:${PNG_BYTES.length}:${recentMtimeMs}`;

        const result = await service.getImageContent({
          ...baseInput, status: 'M', knownFingerprints: { modified: modifiedFingerprint },
        });

        expect(result.modified).toEqual({
          kind: 'bytes', size: PNG_BYTES.length, bytes: PNG_BYTES, fingerprint: `${modifiedFingerprint}${RACY_FINGERPRINT_SUFFIX}`,
        });
        expect(fs.promises.readFile).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a fingerprint read inside the recent-write window is not trusted once the window has passed', async () => {
      // The racy case itself: a second same-size write in the same timestamp
      // tick lands after this read. The caller's copy is the first write's, so
      // matching on size and time after the window would keep it forever.
      const writtenAtMs = 1_800_000_000_000;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        routeObjects({ 'abc123:img/a.png': PNG_BYTES });
        mockDiskFile(PNG_BYTES, writtenAtMs);
        vi.setSystemTime(writtenAtMs + Math.floor(RECENT_WRITE_WINDOW_MS / 4));
        const first = await service.getImageContent({ ...baseInput, status: 'M' });
        const firstFingerprint = first.modified?.kind === 'bytes' ? first.modified.fingerprint : undefined;
        expect(firstFingerprint).toBe(`file:${PNG_BYTES.length}:${writtenAtMs}${RACY_FINGERPRINT_SUFFIX}`);

        vi.setSystemTime(writtenAtMs + RECENT_WRITE_WINDOW_MS * 5);
        const second = await service.getImageContent({ ...baseInput, status: 'M', knownFingerprints: { modified: firstFingerprint } });
        expect(second.modified).toEqual({
          kind: 'bytes', size: PNG_BYTES.length, bytes: PNG_BYTES, fingerprint: `file:${PNG_BYTES.length}:${writtenAtMs}`,
        });

        // Read outside the window, the fingerprint is trusted from then on.
        const third = await service.getImageContent({ ...baseInput, status: 'M', knownFingerprints: { modified: `file:${PNG_BYTES.length}:${writtenAtMs}` } });
        expect(third.modified).toEqual({ kind: 'unchanged', fingerprint: `file:${PNG_BYTES.length}:${writtenAtMs}` });
        expect(fs.promises.readFile).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a fingerprint that no longer matches reads the side again', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      const result = await service.getImageContent({
        ...baseInput,
        status: 'M',
        knownFingerprints: { original: 'blob:an-older-blob', modified: `file:${PNG_BYTES.length}:${SETTLED_MTIME_MS - 1}` },
      });

      expect(result.original?.kind).toBe('bytes');
      expect(result.modified?.kind).toBe('bytes');
      // A blob fingerprint passes its id on; it just no longer matches.
      expect(mockReadGitObject).toHaveBeenCalledWith('/project', 'abc123:img/a.png', {
        knownObjectId: 'an-older-blob', maxBytes: IMAGE_PREVIEW_MAX_BYTES,
      });
      expect(fs.promises.readFile).toHaveBeenCalledTimes(1);
    });

    it('a working-tree fingerprint never reaches the git reader as an object id', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      await service.getImageContent({
        ...baseInput, status: 'M', knownFingerprints: { original: `file:${PNG_BYTES.length}:${SETTLED_MTIME_MS}` },
      });

      expect(mockReadGitObject).toHaveBeenCalledWith('/project', 'abc123:img/a.png', {
        knownObjectId: undefined, maxBytes: IMAGE_PREVIEW_MAX_BYTES,
      });
    });

    it('staged scope: original is HEAD, modified is the index blob, nothing from disk', async () => {
      routeObjects({ 'HEAD:img/a.png': PNG_BYTES, ':img/a.png': PNG_BYTES });

      const result = await service.getImageContent({ ...baseInput, status: 'M', scope: 'staged' });

      expect(objectNamesRead().sort()).toEqual([':img/a.png', 'HEAD:img/a.png']);
      expect(fs.promises.readFile).not.toHaveBeenCalled();
      expect(result.original?.kind).toBe('bytes');
      expect(result.modified?.kind).toBe('bytes');
    });

    it('branch scope (the default): original is the merge base', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      const result = await service.getImageContent({ ...baseInput, status: 'M' });

      expect(objectNamesRead()).toEqual(['abc123:img/a.png']);
      expect(result.original?.kind).toBe('bytes');
    });

    it('commit selection: both sides come from the commit and its parent, never disk', async () => {
      mockGit.raw.mockResolvedValue('parent999\n');
      routeObjects({ 'parent999:img/a.png': PNG_BYTES, 'c0ffee123:img/a.png': PNG_BYTES });

      const result = await service.getImageContent({ ...baseInput, status: 'M', commitOid: 'c0ffee123' });

      expect(objectNamesRead().sort()).toEqual(['c0ffee123:img/a.png', 'parent999:img/a.png']);
      expect(fs.promises.stat).not.toHaveBeenCalled();
      expect(result.original?.kind).toBe('bytes');
      expect(result.modified?.kind).toBe('bytes');
    });

    it('range: both sides come from the range\'s base and head, never disk or the merge base', async () => {
      const base = 'a'.repeat(40);
      const head = 'b'.repeat(40);
      routeObjects({ [`${base}:img/a.png`]: PNG_BYTES, [`${head}:img/a.png`]: PNG_BYTES });

      const result = await service.getImageContent({ ...baseInput, status: 'M', scope: 'working', range: { base, head } });

      expect(objectNamesRead().sort()).toEqual([`${base}:img/a.png`, `${head}:img/a.png`]);
      expect(fs.promises.stat).not.toHaveBeenCalled();
      expect(fs.promises.readFile).not.toHaveBeenCalled();
      expect(mockGit.raw).not.toHaveBeenCalled();
      expect(result.original?.kind).toBe('bytes');
      expect(result.modified?.kind).toBe('bytes');
    });

    it('rename: the original side reads from the old path', async () => {
      routeObjects({ 'abc123:img/old.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      const result = await service.getImageContent({ ...baseInput, status: 'R', oldPath: 'img/old.png' });

      expect(objectNamesRead()).toEqual(['abc123:img/old.png']);
      expect(result.original?.kind).toBe('bytes');
    });

    it('Added and Untracked have no original side; Deleted has no modified side', async () => {
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(PNG_BYTES);

      const added = await service.getImageContent({ ...baseInput, status: 'A' });
      const untracked = await service.getImageContent({ ...baseInput, status: 'U' });
      const deleted = await service.getImageContent({ ...baseInput, status: 'D' });

      expect(added.original).toBeNull();
      expect(added.modified?.kind).toBe('bytes');
      expect(untracked.original).toBeNull();
      expect(deleted.modified).toBeNull();
      expect(deleted.original?.kind).toBe('bytes');
    });

    it('a side over the 10 MB cap reports its size and is never read', async () => {
      mockReadGitObject.mockResolvedValue({ kind: 'too-large', objectId: 'big-blob', size: OVER_CAP } satisfies GitObjectRead);
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: OVER_CAP, mtimeMs: SETTLED_MTIME_MS, isFile: () => true } as never);

      const result = await service.getImageContent({ ...baseInput, status: 'M' });

      expect(result.original).toEqual({ kind: 'too-large', size: OVER_CAP, fingerprint: 'blob:big-blob' });
      expect(result.modified).toEqual({ kind: 'too-large', size: OVER_CAP, fingerprint: `file:${OVER_CAP}:${SETTLED_MTIME_MS}` });
      expect(fs.promises.readFile).not.toHaveBeenCalled();
    });

    it('a working-tree side of exactly the cap is still read, and the git side hands the reader the same cap', async () => {
      // stat reports exactly IMAGE_PREVIEW_MAX_BYTES but readFile hands back a
      // small buffer, so the test never allocates 10 MB. A `>=` in the cap
      // comparison would turn the side into `too-large` and skip the read.
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: IMAGE_PREVIEW_MAX_BYTES, mtimeMs: SETTLED_MTIME_MS, isFile: () => true } as never);
      vi.mocked(fs.promises.readFile).mockResolvedValue(PNG_BYTES as never);

      const result = await service.getImageContent({ ...baseInput, status: 'M' });

      expect(result.modified?.kind).toBe('bytes');
      expect(fs.promises.readFile).toHaveBeenCalledWith(expect.stringMatching(/img[/\\]a\.png$/));
      expect(mockReadGitObject).toHaveBeenCalledWith('/project', 'abc123:img/a.png', expect.objectContaining({ maxBytes: IMAGE_PREVIEW_MAX_BYTES }));
    });

    it('a Git LFS pointer in place of the image is reported as one', async () => {
      const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:4d7a\nsize 12345\n');
      routeObjects({ 'abc123:img/a.png': pointer });
      mockDiskFile(PNG_BYTES);

      const result = await service.getImageContent({ ...baseInput, status: 'M' });

      expect(result.original).toEqual({
        kind: 'lfs-pointer', size: pointer.length, fingerprint: `blob:${objectIdOf('abc123:img/a.png')}`,
      });
      expect(result.modified?.kind).toBe('bytes');
    });

    it('a Git LFS pointer on the working-tree side is reported as one, with the pointer size and a file fingerprint', async () => {
      const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:4d7a\nsize 12345\n');
      routeObjects({ 'abc123:img/a.png': PNG_BYTES });
      mockDiskFile(pointer);

      const result = await service.getImageContent({ ...baseInput, status: 'M' });

      expect(result.modified).toEqual({
        kind: 'lfs-pointer', size: pointer.length, fingerprint: `file:${pointer.length}:${SETTLED_MTIME_MS}`,
      });
      // The blob side is a real image, so the pointer verdict is per side.
      expect(result.original?.kind).toBe('bytes');
    });

    it.each(['working', 'branch'] as const)(
      '%s scope: the modified side is read from the worktree, never from the project root',
      async (scope) => {
        routeObjects({ 'abc123:img/a.png': PNG_BYTES, ':img/a.png': PNG_BYTES });
        mockDiskFile(PNG_BYTES);
        const worktreeFilePath = path.join('/project/wt', 'img/a.png');

        const result = await service.getImageContent({ ...baseInput, status: 'M', scope });

        expect(fs.promises.stat).toHaveBeenCalledWith(worktreeFilePath);
        expect(fs.promises.readFile).toHaveBeenCalledWith(worktreeFilePath);
        expect(fs.promises.stat).not.toHaveBeenCalledWith(path.join('/project', 'img/a.png'));
        expect(fs.promises.readFile).not.toHaveBeenCalledWith(path.join('/project', 'img/a.png'));
        expect(result.modified?.kind).toBe('bytes');
      },
    );

    it('a git failure reads unreadable and is logged, and the verdict is per side', async () => {
      // A header the reader cannot parse, a git that exits before answering,
      // and a git that cannot start all reject inside the reader, with no
      // Node error code (pinned in git-object-reader-stream.test.ts).
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        mockReadGitObject.mockRejectedValue(new Error('git cat-file exited with 128 before it answered'));
        mockDiskFile(PNG_BYTES);

        const result = await service.getImageContent({ ...baseInput, status: 'M' });

        expect(result.original).toEqual({ kind: 'unreadable' });
        expect(result.modified?.kind).toBe('bytes');
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it.each(['ENOENT', 'ENOTDIR', 'EISDIR'])(
      'a side that is not there (no such object; %s on disk) reads unreadable without a log line',
      async (code) => {
        // Met on every refresh after a file is deleted, or turned into a
        // directory, under the open panel, so it must not fill the log.
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          mockReadGitObject.mockResolvedValue({ kind: 'missing' } satisfies GitObjectRead);
          vi.mocked(fs.promises.stat).mockRejectedValue(Object.assign(new Error(`${code}: not a file`), { code }));

          const result = await service.getImageContent({ ...baseInput, status: 'M' });

          expect(result).toEqual({ original: { kind: 'unreadable' }, modified: { kind: 'unreadable' } });
          expect(warn).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      },
    );

    it('never opens a disk side that is not a regular file', async () => {
      mockReadGitObject.mockResolvedValue({ kind: 'missing' } satisfies GitObjectRead);
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 0, mtimeMs: SETTLED_MTIME_MS, isFile: () => false } as never);
      vi.mocked(fs.promises.readFile).mockResolvedValue(PNG_BYTES as never);

      const result = await service.getImageContent({ ...baseInput, status: 'U' });

      expect(result.modified).toEqual({ kind: 'unreadable' });
      expect(fs.promises.readFile).not.toHaveBeenCalled();
    });

    it('a disk failure other than a missing path is logged', async () => {
      // The control for the case above: the same mocks, an error code that means the disk failed.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        mockReadGitObject.mockResolvedValue({ kind: 'missing' } satisfies GitObjectRead);
        vi.mocked(fs.promises.stat).mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));

        const result = await service.getImageContent({ ...baseInput, status: 'M' });

        expect(result.modified).toEqual({ kind: 'unreadable' });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  // The content readers join the caller's paths onto the worktree and hand its
  // commit to git, and the caller is the renderer over IPC or a phone through
  // the mobile bridge. Every legitimate input is a path the diff list reported
  // and a commit from the history, so anything else is refused before any read.
  describe('refuses a path or commit no diff list could hold', () => {
    const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    /** A well-formed full hash, the one end of a range that is valid in the refused rows. */
    const FULL_HASH = '0123456789abcdef0123456789abcdef01234567';

    it.each([
      ['a parent segment', { filePath: '../outside/key.png' }],
      ['a parent segment behind a backslash', { filePath: 'img\\..\\..\\key.png' }],
      ['an absolute POSIX path', { filePath: '/etc/hosts.png' }],
      ['an absolute Windows path', { filePath: 'C:\\Users\\dev\\key.png' }],
      ['a drive-relative Windows path', { filePath: 'C:key.png' }],
      ['an empty path', { filePath: '' }],
      ['a parent segment in the old path of a rename', { filePath: 'img/a.png', oldPath: 'img/../../old.png' }],
      ['a commit that is not an object id', { filePath: 'img/a.png', commitOid: '--output=x' }],
      // A range's ends are full hashes: a branch name, an option, or an
      // abbreviation on either end is refused, whatever the other end is.
      ['a range whose base is a branch name', { filePath: 'img/a.png', range: { base: 'main', head: FULL_HASH } }],
      ['a range whose head is an option', { filePath: 'img/a.png', range: { base: FULL_HASH, head: '--output=x' } }],
      ['a range whose base is an abbreviated hash', { filePath: 'img/a.png', range: { base: FULL_HASH.slice(0, 7), head: FULL_HASH } }],
    ])('%s: neither reader touches git or the disk', async (_label, overrides) => {
      const input = { projectPath: '/project', worktreePath: '/project/wt', baseBranch: 'main', status: 'M' as const, ...overrides };

      const text = await service.getFileContent(input);
      const image = await service.getImageContent(input);

      expect(text).toEqual({ original: '', modified: '', language: expect.any(String) });
      expect(image).toEqual({ original: { kind: 'unreadable' }, modified: { kind: 'unreadable' } });
      expect(mockGit.show).not.toHaveBeenCalled();
      expect(mockGit.raw).not.toHaveBeenCalled();
      expect(mockReadGitObject).not.toHaveBeenCalled();
      expect(fs.promises.stat).not.toHaveBeenCalled();
      expect(fs.promises.readFile).not.toHaveBeenCalled();
    });

    it('a refused image keeps the sides its status has: none before an Added file, none after a Deleted one', async () => {
      const refused = { projectPath: '/project', worktreePath: '/project/wt', baseBranch: 'main', filePath: '../outside/key.png' };

      const added = await service.getImageContent({ ...refused, status: 'A' });
      const deleted = await service.getImageContent({ ...refused, status: 'D' });

      expect(added).toEqual({ original: null, modified: { kind: 'unreadable' } });
      expect(deleted).toEqual({ original: { kind: 'unreadable' }, modified: null });
      expect(mockReadGitObject).not.toHaveBeenCalled();
    });

    it.each([
      ['a name that only holds two dots, with a full commit id', 'img/a..b.png'],
      ['a name with a colon after its first character, legal on POSIX', 'img/a:b.png'],
    ])('%s still reads', async (_label, filePath) => {
      // The control for the cases above: the same mocks, reached by input that is allowed.
      mockReadGitObject.mockResolvedValue({ kind: 'blob', objectId: 'f'.repeat(40), bytes: PNG_BYTES } satisfies GitObjectRead);
      mockGit.show.mockResolvedValue('text');
      const input = {
        projectPath: '/project', baseBranch: 'main', status: 'M' as const,
        filePath, commitOid: '0123456789abcdef0123456789abcdef01234567',
      };

      const image = await service.getImageContent(input);
      const text = await service.getFileContent(input);

      expect(image.original?.kind).toBe('bytes');
      expect(image.modified?.kind).toBe('bytes');
      expect(text.modified).toBe('text');
    });
  });

  // A repository with no commits: the fork point is the empty tree, and the
  // service remembers it so the next diff does not spawn the merge-base reads again.
  describe('the fork point of a repository with no commits', () => {
    const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    const HEAD_PROBE = 'rev-parse --verify --quiet HEAD';
    const FIRST_COMMIT = 'a'.repeat(40);

    /** What `git.raw` was asked, one joined command per call, in order. */
    function askedCommands(): string[] {
      return mockGit.raw.mock.calls.map(([args]) => (args as string[]).join(' '));
    }

    /**
     * No ref resolves and no reflog exists, so the fork point falls back to HEAD.
     * `headProbe` answers the HEAD read: a function that throws, '' for an unborn
     * HEAD, or an object id.
     */
    function routeNoForkPoint(headProbe: () => string): void {
      mockGit.raw.mockImplementation(async (args: string[]) => {
        if (args.join(' ') === HEAD_PROBE) return headProbe();
        throw new Error(`fatal: no route for git ${args.join(' ')}`);
      });
      mockGit.diffSummary.mockResolvedValue(makeDiffSummary([]));
      mockGit.diff.mockResolvedValue('');
    }

    it('keeps HEAD, not the empty tree, when the git read of HEAD fails', async () => {
      routeNoForkPoint(() => { throw new Error('spawn git ENOENT'); });

      await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(mockGit.diffSummary).toHaveBeenCalledWith(['HEAD']);
      expect(mockGit.diff).toHaveBeenCalledWith(['--name-status', 'HEAD']);
      expect(mockGit.diffSummary).not.toHaveBeenCalledWith([EMPTY_TREE]);
    });

    it('diffs against the empty tree when HEAD names no commit', async () => {
      routeNoForkPoint(() => '');

      await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });

      expect(mockGit.diffSummary).toHaveBeenCalledWith([EMPTY_TREE]);
      expect(mockGit.diff).toHaveBeenCalledWith(['--name-status', EMPTY_TREE]);
    });

    it('asks only whether HEAD still names nothing on the next diff, then lets go at the first commit', async () => {
      let headAnswer = '';
      routeNoForkPoint(() => headAnswer);

      await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
      const firstRun = askedCommands();
      expect(firstRun.some((command) => command.startsWith('merge-base '))).toBe(true);
      expect(firstRun.some((command) => command.startsWith('symbolic-ref '))).toBe(true);

      mockGit.raw.mockClear();
      await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
      expect(askedCommands()).toEqual([HEAD_PROBE]);
      expect(mockGit.diffSummary).toHaveBeenLastCalledWith([EMPTY_TREE]);

      // The first commit lands: HEAD answers an oid, so the full resolution runs again.
      headAnswer = `${FIRST_COMMIT}\n`;
      mockGit.raw.mockClear();
      await service.getDiffFiles({ projectPath: '/project', baseBranch: 'main' });
      const afterCommit = askedCommands();
      expect(afterCommit[0]).toBe(HEAD_PROBE);
      expect(afterCommit.some((command) => command.startsWith('merge-base '))).toBe(true);
      expect(mockGit.diffSummary).toHaveBeenLastCalledWith(['HEAD']);
    });
  });
});
