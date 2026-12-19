/**
 * A Changes list whose path contains non-ASCII bytes, against a real git
 * (src/main/git/diff-service.ts, src/main/git/git-quoted-path.ts).
 *
 * Git's default `core.quotePath` writes those bytes as octal escapes inside
 * quotes. The panel used that text as the path, so a Chinese directory showed
 * as digits and the file read missed, leaving an empty diff. The diff reads
 * pass `-c core.quotepath=false`, which overrides any repository or global
 * setting, so this case checks the panel end to end. The decoder alone is
 * pinned by the names git quotes even with that flag (see the second case).
 *
 * Tier: Unit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DiffService } from '../../src/main/git/diff-service';

/** English file name under a Chinese directory, the case a basename-only fix would miss. */
const DIRECTORY_PATH = 'docs/中文目录/readme.md';
/** Chinese file name at the repository root. */
const FILE_NAME_PATH = '说明.txt';

let repository: string;

function run(args: string[]): string {
  return execFileSync('git', args, { cwd: repository, windowsHide: true }).toString().trim();
}

beforeEach(() => {
  repository = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-quoted-path-'));
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'dev@example.com']);
  run(['config', 'user.name', 'Dev']);
  run(['config', 'core.autocrlf', 'false']);
  run(['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(repository, 'docs', '中文目录'), { recursive: true });
  fs.writeFileSync(path.join(repository, DIRECTORY_PATH), 'one\n');
  fs.writeFileSync(path.join(repository, FILE_NAME_PATH), 'alpha\n');
  run(['add', '-A']);
  run(['commit', '-m', 'add the files']);
  fs.writeFileSync(path.join(repository, DIRECTORY_PATH), 'one\ntwo\n');
  fs.writeFileSync(path.join(repository, FILE_NAME_PATH), 'alpha\nbeta\n');
});

afterEach(async () => {
  await fs.promises.rm(repository, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('a diff path git would quote', () => {
  it('lists the real path and reads the changed lines, for a Chinese directory and a Chinese file name', async () => {
    const service = new DiffService(repository);
    const listed = await service.getDiffFiles({ projectPath: repository, baseBranch: 'main', scope: 'branch' });

    expect(listed.files).toHaveLength(2);
    expect(listed.files.find((file) => file.path === DIRECTORY_PATH)?.status).toBe('M');
    expect(listed.files.find((file) => file.path === FILE_NAME_PATH)?.status).toBe('M');

    const directoryContent = await service.getFileContent({
      projectPath: repository,
      baseBranch: 'main',
      filePath: DIRECTORY_PATH,
      status: 'M',
      scope: 'branch',
    });
    expect(directoryContent.original).toBe('one\n');
    expect(directoryContent.modified).toBe('one\ntwo\n');

    const fileNameContent = await service.getFileContent({
      projectPath: repository,
      baseBranch: 'main',
      filePath: FILE_NAME_PATH,
      status: 'M',
      scope: 'branch',
    });
    expect(fileNameContent.original).toBe('alpha\n');
    expect(fileNameContent.modified).toBe('alpha\nbeta\n');
  });

  // git still quotes a quote, a backslash or a control character with
  // core.quotepath=false, and a rename quotes whichever side needs it in both
  // `--name-status` and `--stat`. Such names cannot exist on a Windows disk, so
  // the commits are built through the index, and a diff between two commits
  // never touches the working tree. This runs the same way on every platform.
  it('names a rename by its decoded new and old path when git quoted one or both sides', async () => {
    const quoteOldPath = 'docs/a"b.txt';
    const quoteNewPath = 'docs/c\td.txt';
    const plainOldPath = 'docs/plain.txt';
    const quoteOnlyNewPath = 'docs/x"y.txt';

    function writeBlob(content: string): string {
      return execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repository,
        windowsHide: true,
        input: content,
      }).toString().trim();
    }
    function addToIndex(blob: string, indexPath: string): void {
      run(['update-index', '--add', '--cacheinfo', `100644,${blob},${indexPath}`]);
    }

    run(['config', 'core.protectNTFS', 'false']);
    const quoteBlob = writeBlob('first file\nwith several lines\nso rename detection pairs it\n');
    const plainBlob = writeBlob('second file\nwith other lines\nso it pairs with its own rename\n');

    addToIndex(quoteBlob, quoteOldPath);
    addToIndex(plainBlob, plainOldPath);
    run(['commit', '-m', 'add the files to rename']);

    run(['update-index', '--force-remove', quoteOldPath]);
    run(['update-index', '--force-remove', plainOldPath]);
    addToIndex(quoteBlob, quoteNewPath);
    addToIndex(plainBlob, quoteOnlyNewPath);
    run(['commit', '-m', 'rename both']);
    const renameCommit = run(['rev-parse', 'HEAD']);

    const listed = await new DiffService(repository).getDiffFiles({
      projectPath: repository,
      baseBranch: 'main',
      commitOid: renameCommit,
    });

    expect(listed.files).toHaveLength(2);
    expect(listed.files.find((file) => file.path === quoteNewPath)).toMatchObject({ status: 'R', oldPath: quoteOldPath });
    expect(listed.files.find((file) => file.path === quoteOnlyNewPath)).toMatchObject({ status: 'R', oldPath: plainOldPath });
  });
});
