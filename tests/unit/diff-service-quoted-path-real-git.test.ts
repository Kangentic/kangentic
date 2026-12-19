/**
 * A Changes list whose path contains non-ASCII bytes, against a real git
 * (src/main/git/diff-service.ts, src/main/git/git-quoted-path.ts).
 *
 * Git's default `core.quotePath` writes those bytes as octal escapes inside
 * quotes. The panel used that text as the path, so a Chinese directory showed
 * as digits and the file read missed, leaving an empty diff. The repository
 * here turns quoting on explicitly, so a machine whose global config already
 * turns it off still fails if the decode is dropped.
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
  run(['config', 'core.quotepath', 'true']);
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
});
