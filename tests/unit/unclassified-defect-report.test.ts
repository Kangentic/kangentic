/**
 * A provider CLI read ends in a catch that sorts what the CLI said: missing or
 * signed out, a transient failure, and everything else, which reads as "no PR
 * here" and returns empty. That catch also holds what the CLI never said: output
 * that will not parse, and a throw of the client's own. Read as "no PR", those
 * unlinked a PR a task really had (Sentry DESKTOP-6J, DESKTOP-6H,
 * `src/main/boards/shared/unclassified-defect.ts`).
 *
 * These run the real `gh` and `az` clients over the which/execFile shim
 * `gh-client-import.test.ts` uses, and check that the two classes that are never
 * the CLI's answer are reported with the shape of the output, never the output,
 * and then thrown as transient rather than answered as "no PR".
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  stdout: '[]',
  /** When set, every CLI call rejects with it. */
  failure: null as Error | null,
}));

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

vi.mock('which', () => ({ default: async () => '/usr/bin/cli' }));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  const mockExecFile = Object.assign(
    (...mockArgs: unknown[]) => {
      const callback = mockArgs[mockArgs.length - 1];
      if (typeof callback === 'function') callback(null, { stdout: state.stdout, stderr: '' });
    },
    {
      [promisifyCustom]: async () => {
        if (state.failure) throw state.failure;
        return { stdout: state.stdout, stderr: '' };
      },
    },
  );
  return { ...original, execFile: mockExecFile };
});

const { GitHubImporter, GhTransientError } = await import('../../src/main/boards/adapters/github-common/gh-client');
const { AzureDevOpsImporter, AzTransientError } = await import('../../src/main/boards/adapters/azure-devops/client');
const { prReporter } = await import('../../src/main/pr/pr-report');
const { reportUnclassifiedDefect, startPrReadRun } = await import('../../src/main/boards/shared/unclassified-defect');
const { classifyCliOutputShape, cliOutputLengthBucket } = await import('../../src/main/shared/cli-output-shape');

/** Output cut off mid-object, holding a title a report must never carry. */
const TRUNCATED_OUTPUT = '[{"number": 12, "title": "Fix Acme billing", ';

/** A rejection shaped like execFile's, as the CLI's own ordinary refusal. */
function cliRefusal(stderr: string): Error {
  return Object.assign(new Error(`Command failed: cli pr list --head fix-acme-billing\n${stderr}`), {
    code: 1,
    killed: false,
    signal: null,
    stdout: '',
    stderr,
  });
}

function reportedTags(): Record<string, string> {
  expect(reportHandledError).toHaveBeenCalledTimes(1);
  return reportHandledError.mock.calls[0][1] as Record<string, string>;
}

/** The rejection a read settles with, so a test can check its class and that its message carries no output. */
async function rejectionOf(read: Promise<unknown>): Promise<Error> {
  const outcome = await read.then(() => null, (error: unknown) => error);
  expect(outcome).toBeInstanceOf(Error);
  return outcome as Error;
}

beforeEach(() => {
  reportHandledError.mockReset();
  prReporter.reset();
  state.stdout = '[]';
  state.failure = null;
});

describe('a provider CLI read that fails for a reason the CLI never gave', () => {
  const projectFolder = os.tmpdir();

  it('reports gh output that will not parse with its shape, and throws transient instead of answering "no PR"', async () => {
    state.stdout = TRUNCATED_OUTPUT;

    const rejection = await rejectionOf(new GitHubImporter().resolvePRByBranch(projectFolder, 'fix-acme-billing'));

    expect(rejection).toBeInstanceOf(GhTransientError);
    expect(rejection.message).not.toMatch(/acme|number/i);
    expect(reportedTags()).toMatchObject({
      source: 'pr',
      provider: 'github',
      stage: 'pr_by_branch',
      error_name: 'SyntaxError',
      output_shape: 'truncated_json',
      output_length: '<100',
    });
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/acme/i);
  });

  it('names the shape of gh output that is not JSON at all', async () => {
    state.stdout = 'not json';

    await expect(new GitHubImporter().resolvePRByNumber(projectFolder, 12)).rejects.toBeInstanceOf(GhTransientError);

    expect(reportedTags()).toMatchObject({ stage: 'pr_by_number', output_shape: 'leading_text', output_length: '<100' });
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/not json/);
  });

  // Sentry DESKTOP-8N: the CLI exited 0 and printed nothing. That is no answer rather than one
  // that cannot be read, so nothing is reported, and it is still never "no PR".
  describe('an empty answer', () => {
    type GhRead = (importer: InstanceType<typeof GitHubImporter>) => Promise<unknown>;
    type AzRead = (importer: InstanceType<typeof AzureDevOpsImporter>) => Promise<unknown>;
    const commit = 'a'.repeat(40);

    const ghReads: Array<[string, GhRead]> = [
      ['resolvePRByBranch', (importer) => importer.resolvePRByBranch(projectFolder, 'fix-acme-billing')],
      ['resolvePRByNumber', (importer) => importer.resolvePRByNumber(projectFolder, 12, undefined, 'person')],
      ['resolvePRByNumber, by a poll', (importer) => importer.resolvePRByNumber(projectFolder, 12, undefined, 'refresh_poll')],
      ['resolvePRByCommit', (importer) => importer.resolvePRByCommit(projectFolder, commit)],
      ['viewPullRequestChecks', (importer) => importer.viewPullRequestChecks(projectFolder, 12)],
      ['viewIssue', (importer) => importer.viewIssue('owner/repo', '12')],
    ];
    const azReads: Array<[string, AzRead]> = [
      ['resolvePRByBranch', (importer) => importer.resolvePRByBranch('organization', 'project', 'repo', 'fix-acme-billing')],
      ['resolvePRByNumber', (importer) => importer.resolvePRByNumber('organization', 12, 'person')],
      ['resolvePRByNumber, by a poll', (importer) => importer.resolvePRByNumber('organization', 12, 'refresh_poll')],
      ['resolvePRByCommit', (importer) => importer.resolvePRByCommit('organization', 'project', 'repo', commit)],
      ['viewPullRequestTitle', (importer) => importer.viewPullRequestTitle('organization', '12')],
      ['viewWorkItemTitle', (importer) => importer.viewWorkItemTitle('organization', '12')],
    ];

    it.each(ghReads)('from gh is transient and not reported: %s', async (_name, read) => {
      for (const stdout of ['', '\n']) {
        state.stdout = stdout;
        const rejection = await rejectionOf(read(new GitHubImporter()));
        expect(rejection).toBeInstanceOf(GhTransientError);
        expect(rejection.message).toBe('The GitHub CLI answered with nothing. Try again.');
      }
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it.each(azReads)('from az is transient and not reported: %s', async (_name, read) => {
      for (const stdout of ['', '\r\n']) {
        state.stdout = stdout;
        const rejection = await rejectionOf(read(new AzureDevOpsImporter()));
        expect(rejection).toBeInstanceOf(AzTransientError);
        expect(rejection.message).toBe('The Azure DevOps CLI answered with nothing. Try again.');
      }
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['pr_by_number', (importer: InstanceType<typeof GitHubImporter>) => importer.resolvePRByNumber(projectFolder, 12)],
    ['pr_checks', (importer: InstanceType<typeof GitHubImporter>) => importer.viewPullRequestChecks(projectFolder, 12)],
    ['pr_by_commit', (importer: InstanceType<typeof GitHubImporter>) => importer.resolvePRByCommit(projectFolder, 'a'.repeat(40))],
  ])('names the gh read that failed, and throws rather than answering empty: %s', async (stage, read) => {
    state.stdout = TRUNCATED_OUTPUT;

    await expect(read(new GitHubImporter())).rejects.toBeInstanceOf(GhTransientError);

    expect(reportedTags()).toMatchObject({ provider: 'github', stage });
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/acme/i);
  });

  // V8's SyntaxError message quotes the output, and gh's classifier reads message text
  // for words like "login" and "network". Output that says one must not read as a
  // signed-out gh, skip the report, or carry the output into the thrown message.
  it.each(['login\n[]', 'network warning\n{}', 'none of the git remotes'])(
    'reads output that quotes a gh failure word as unreadable, not as that failure: %j',
    async (stdout) => {
      state.stdout = stdout;

      const rejection = await rejectionOf(new GitHubImporter().resolvePRByNumber(projectFolder, 12));

      expect(rejection).toBeInstanceOf(GhTransientError);
      expect(rejection.message).not.toMatch(/login|network|remotes/);
      expect(reportedTags()).toMatchObject({ stage: 'pr_by_number', output_shape: 'leading_text' });
    },
  );

  // A live capture of `gh pr view 1044 --json number,state` run with GH_FORCE_TTY=1 (gh 2.83.1):
  // the JSON colored with ANSI escapes. The real bytes, not a shape written by hand.
  it('reads gh output colored by GH_FORCE_TTY as ansi_escape, and carries none of it into the throw', async () => {
    const colored = readFileSync(new URL('../fixtures/gh-pr-view-colored.txt', import.meta.url), 'utf8');
    state.stdout = colored;

    const rejection = await rejectionOf(new GitHubImporter().resolvePRByNumber(projectFolder, 1044));

    expect(rejection).toBeInstanceOf(GhTransientError);
    expect(rejection.message).not.toMatch(/MERGED|number|state/);
    expect(reportedTags()).toMatchObject({
      provider: 'github',
      stage: 'pr_by_number',
      error_name: 'SyntaxError',
      output_shape: 'ansi_escape',
      output_length: cliOutputLengthBucket(colored),
    });
    expect(cliOutputLengthBucket(colored)).toBe('<10k');
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/MERGED/);
  });

  // The output parsed. The throw came from normalizing it, so it is the client's own defect
  // and there is no unparseable output to describe: the shape and length tags stay off.
  it('reports a defect thrown after the output parsed without an output shape', async () => {
    state.stdout = '[null]';

    const rejection = await rejectionOf(new GitHubImporter().resolvePRByCommit(projectFolder, 'a'.repeat(40)));

    expect(rejection).toBeInstanceOf(GhTransientError);
    const tags = reportedTags();
    expect(tags).toMatchObject({ provider: 'github', stage: 'pr_by_commit', error_name: 'TypeError' });
    expect(tags).not.toHaveProperty('output_shape');
    expect(tags).not.toHaveProperty('output_length');
  });

  it('reports an az defect thrown after the output parsed without an output shape', async () => {
    state.stdout = '{"id": 12, "status": "active", "src": 5}';

    const rejection = await rejectionOf(new AzureDevOpsImporter().resolvePRByNumber('organization', 12));

    expect(rejection).toBeInstanceOf(AzTransientError);
    const tags = reportedTags();
    expect(tags).toMatchObject({ provider: 'azure_devops', stage: 'pr_by_number', error_name: 'TypeError' });
    expect(tags).not.toHaveProperty('output_shape');
    expect(tags).not.toHaveProperty('output_length');
  });

  // The same hazard as gh's: V8's SyntaxError message quotes the output, and az's classifier
  // reads message text for sign-in and network words. The unreadable answer is taken first.
  it.each(['Unauthorized: HTTP 401', 'network warning\n{}', 'az login required'])(
    'reads az output that quotes an az failure word as unreadable, not as that failure: %j',
    async (stdout) => {
      state.stdout = stdout;

      const rejection = await rejectionOf(new AzureDevOpsImporter().resolvePRByNumber('organization', 12));

      expect(rejection).toBeInstanceOf(AzTransientError);
      expect(rejection.message).toBe('The Azure DevOps CLI answered with output Kangentic could not read. Try again.');
      expect(reportedTags()).toMatchObject({ provider: 'azure_devops', stage: 'pr_by_number', output_shape: 'leading_text' });
    },
  );

  // The reporter latches once per key per run. A later read that fails the same way
  // is silent, and it must still throw: answering "no PR" there is the bug.
  it('throws on a repeat of the same failure, after the report has latched', async () => {
    state.stdout = TRUNCATED_OUTPUT;
    const importer = new GitHubImporter();

    await expect(importer.resolvePRByNumber(projectFolder, 12)).rejects.toBeInstanceOf(GhTransientError);
    await expect(importer.resolvePRByNumber(projectFolder, 12)).rejects.toBeInstanceOf(GhTransientError);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  // These two reads return raw text, so there is no output to fail parsing. What
  // reaches the empty branch is a throw of the client's own, shaped here as a TypeError.
  it('names the gh job log read when the client throws a defect of its own, with no output shape', async () => {
    state.failure = new TypeError('Cannot read properties of undefined (reading "Fix Acme billing")');

    const rejection = await rejectionOf(new GitHubImporter().viewJobFailedLog(projectFolder, '4821'));

    expect(rejection).toBeInstanceOf(GhTransientError);
    expect(rejection.message).not.toMatch(/acme/i);
    const tags = reportedTags();
    expect(tags).toMatchObject({ provider: 'github', stage: 'job_log', error_name: 'TypeError' });
    expect(tags).not.toHaveProperty('output_shape');
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/acme/i);
  });

  it('names the az build read when the client throws a defect of its own', async () => {
    state.failure = new ReferenceError('Fix Acme billing is not defined');
    const projectGuid = '11111111-2222-3333-4444-555555555555';

    await expect(new AzureDevOpsImporter().fetchBuildLog('organization', projectGuid, 7, 3)).rejects.toBeInstanceOf(AzTransientError);

    expect(reportedTags()).toMatchObject({ provider: 'azure_devops', stage: 'build_read', error_name: 'ReferenceError' });
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/acme/i);
  });

  // GitHub and Azure DevOps give the same failure one answer: reported once, with its shape, and thrown as transient.
  it('reports az output that will not parse with its shape, and throws transient', async () => {
    state.stdout = TRUNCATED_OUTPUT;

    const rejection = await rejectionOf(new AzureDevOpsImporter().resolvePRByNumber('organization', 12));

    expect(rejection).toBeInstanceOf(AzTransientError);
    expect(rejection.message).not.toMatch(/acme|number/i);
    expect(reportedTags()).toMatchObject({
      provider: 'azure_devops',
      stage: 'pr_by_number',
      error_name: 'SyntaxError',
      output_shape: 'truncated_json',
    });
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toMatch(/acme/i);
  });

  // Sentry DESKTOP-7M: a cut-short gh reply in the commit lookup, which could not say how
  // long gh ran or who asked. A background pass keeps the link and shows nothing.
  describe('who asked, and how long the CLI ran', () => {
    const reportedLevel = (call: number): unknown => reportHandledError.mock.calls[call][4];
    const reportedFingerprint = (call: number): unknown => reportHandledError.mock.calls[call][3];

    it('sends a refresh poll\'s cut-short reply as a warning, with the caller and how long gh ran', async () => {
      state.stdout = TRUNCATED_OUTPUT;

      await expect(new GitHubImporter().resolvePRByCommit(projectFolder, 'a'.repeat(40), undefined, 'refresh_poll'))
        .rejects.toBeInstanceOf(GhTransientError);

      expect(reportedTags()).toMatchObject({
        provider: 'github',
        stage: 'pr_by_commit',
        output_shape: 'truncated_json',
        caller: 'refresh_poll',
        requested_by: 'background',
        ran_for: '<1s',
      });
      expect(reportedLevel(0)).toBe('warning');
      expect(reportedFingerprint(0)).toEqual(['{{ default }}', 'warning']);
    });

    it('sends a person\'s Refresh that fails the same way as an error', async () => {
      state.stdout = TRUNCATED_OUTPUT;

      await expect(new GitHubImporter().resolvePRByCommit(projectFolder, 'a'.repeat(40), undefined, 'person'))
        .rejects.toBeInstanceOf(GhTransientError);

      expect(reportedTags()).toMatchObject({ caller: 'person', requested_by: 'person', ran_for: '<1s' });
      expect(reportedLevel(0)).toBe('error');
    });

    it('sends an az link pass as a warning too', async () => {
      state.stdout = TRUNCATED_OUTPUT;

      await expect(new AzureDevOpsImporter().resolvePRByCommit('organization', 'project', 'repo', 'a'.repeat(40), 'link_pass'))
        .rejects.toBeInstanceOf(AzTransientError);

      expect(reportedTags()).toMatchObject({ provider: 'azure_devops', stage: 'pr_by_commit', caller: 'link_pass', requested_by: 'background' });
      expect(reportedLevel(0)).toBe('warning');
    });

    // The latch keys on the tags. Were the caller a detail alone, the poll's warning would
    // spend the key and the person's error below would never be sent.
    it('still sends a person\'s error after a poll\'s warning of the same kind in the same run', async () => {
      state.stdout = TRUNCATED_OUTPUT;
      const importer = new GitHubImporter();

      await expect(importer.resolvePRByCommit(projectFolder, 'a'.repeat(40), undefined, 'refresh_poll')).rejects.toBeInstanceOf(GhTransientError);
      await expect(importer.resolvePRByCommit(projectFolder, 'a'.repeat(40), undefined, 'person')).rejects.toBeInstanceOf(GhTransientError);

      expect(reportHandledError).toHaveBeenCalledTimes(2);
      expect([reportedLevel(0), reportedLevel(1)]).toEqual(['warning', 'error']);
    });
  });

  // The branch this guards exists for these: the CLI ran and said no.
  it('reports nothing when the CLI itself says there is no pull request', async () => {
    state.failure = cliRefusal('no pull requests found for branch "fix-acme-billing"');

    await expect(new GitHubImporter().resolvePRByBranch(projectFolder, 'fix-acme-billing')).resolves.toEqual([]);
    await expect(new GitHubImporter().resolvePRByNumber(projectFolder, 12)).resolves.toBeNull();

    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

// Who asked decides how loudly a defect is reported. Run against the reporter directly, so the
// level and the tags are read for every caller, not only the ones a client test happens to name.
describe('reportUnclassifiedDefect by caller', () => {
  it.each([
    ['agent', 'error', 'person'],
    [undefined, 'error', 'person'],
    ['person', 'error', 'person'],
    ['refresh_poll', 'warning', 'background'],
    ['link_pass', 'warning', 'background'],
  ] as const)('sends caller %s at %s, requested by %s', (caller, level, requestedBy) => {
    const reported = reportUnclassifiedDefect(new TypeError('internal'), 'gitlab', 'mr_branch', undefined, { caller });

    expect(reported).toBe(true);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ provider: 'gitlab', stage: 'mr_branch', requested_by: requestedBy });
    expect(reportHandledError.mock.calls[0][4]).toBe(level);
    if (caller) expect(reportedTags().caller).toBe(caller);
    else expect(reportedTags()).not.toHaveProperty('caller');
  });

  it('adds ran_for as a bucket when the run says how long it took, and omits it otherwise', () => {
    reportUnclassifiedDefect(new RangeError('x'), 'github', 'pr_by_number', undefined, { caller: 'person', ranForMs: 2_500 });
    expect(reportedTags().ran_for).toBe('1-5s');

    reportHandledError.mockReset();
    prReporter.reset();
    reportUnclassifiedDefect(new RangeError('x'), 'github', 'pr_by_number');
    expect(reportedTags()).not.toHaveProperty('ran_for');
  });

  it('reports nothing and answers false for an error that is the CLI\'s own', () => {
    expect(reportUnclassifiedDefect(new Error('no pull requests found'), 'github', 'pr_by_number', undefined, { caller: 'refresh_poll' })).toBe(false);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('carries the az read\'s run time to the report: ran_for from an output that will not parse', async () => {
    state.stdout = TRUNCATED_OUTPUT;

    await expect(new AzureDevOpsImporter().resolvePRByNumber('organization', 12, 'person')).rejects.toBeInstanceOf(AzTransientError);

    expect(reportedTags()).toMatchObject({ provider: 'azure_devops', caller: 'person', requested_by: 'person', ran_for: '<1s' });
  });
});

describe('startPrReadRun', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hands back the caller and the time elapsed since the run started, growing as time passes', () => {
    const clock = vi.spyOn(performance, 'now');
    clock.mockReturnValue(1_000);
    const finish = startPrReadRun('refresh_poll');

    clock.mockReturnValue(1_250);
    expect(finish()).toEqual({ caller: 'refresh_poll', ranForMs: 250 });

    clock.mockReturnValue(7_000);
    expect(finish().ranForMs).toBe(6_000);
  });

  it('leaves the caller unset when none is given, and never reports a negative time', () => {
    const finish = startPrReadRun();
    const run = finish();

    expect(run.caller).toBeUndefined();
    expect(run.ranForMs).toBeGreaterThanOrEqual(0);
  });
});

// Each word tells the next Sentry sweep something different: whether a "start at the first
// bracket" repair would help (leading or trailing text), whether gh colored its output, or
// whether the output was cut off, which no repair fixes.
describe('the shape of output that would not parse', () => {
  it.each([
    ['empty', ''],
    ['empty', '  \n'],
    ['ansi_escape', '\u001b[1;38m{\u001b[m"number": 12}'],
    ['leading_text', 'A new release of gh is available\n[{"number": 12}]'],
    ['leading_text', 'not json'],
    ['truncated_json', TRUNCATED_OUTPUT],
    ['truncated_json', '{"title": "closes ] and } early", "body": '],
    ['trailing_text', '[{"number": 12}]\nwarning: something else'],
    ['other', '{"number": 12,}'],
    // The escaped quote keeps the string open, so the ] inside it does not close anything.
    ['other', '{"a": "x\\" ]"}'],
    ['truncated_json', '{"a": "x\\" }"'],
    ['ansi_escape', '{"number": 12}\u001b[m'],
    ['leading_text', ']'],
  ])('reads %s from %j', (shape, output) => {
    expect(classifyCliOutputShape(output)).toBe(shape);
  });

  it('buckets the length without the bytes', () => {
    expect(cliOutputLengthBucket('')).toBe('0');
    expect(cliOutputLengthBucket('x'.repeat(99))).toBe('<100');
    expect(cliOutputLengthBucket('x'.repeat(100))).toBe('<10k');
    expect(cliOutputLengthBucket('x'.repeat(10_000))).toBe('10k+');
  });
});
