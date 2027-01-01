import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Open-source repo hygiene artifacts that nothing else validates. They live
 * outside `src/`, so no typecheck, lint rule, or existing test touches them, and
 * each one fails silently: a Code of Conduct with the Contributor Covenant's
 * `[INSERT CONTACT METHOD]` placeholder still renders fine on GitHub, and a
 * Dependabot config with a typo'd ecosystem name is simply ignored.
 *
 * The CodeQL assertion is the one that carries real weight. See its own comment.
 *
 * Deliberately a line scan rather than a YAML parse, matching
 * ci-required-checks.test.ts: no YAML parser is a direct dependency of this
 * repo, and the shapes asserted here are single keys at a fixed indent.
 */

const REPO_ROOT = join(__dirname, '..', '..');

/**
 * The role address each reporting file routes to. A personal address here would
 * be a `no-personal-info.md` violation in a public repo, and the Covenant ships
 * with a placeholder that has to be replaced by hand, so this pins the one
 * correct value per file rather than merely asserting that some email is present.
 *
 * SECURITY.md deliberately differs: a vulnerability report goes to the security
 * alias, not the general support one. Pinning a single shared address across all
 * three is what made this test fail on main after that split landed, so the map
 * is per file on purpose.
 */
const CONTACT_ADDRESSES: Record<string, string> = {
  'CODE_OF_CONDUCT.md': 'support@kangentic.com',
  'CONTRIBUTING.md': 'support@kangentic.com',
  'SECURITY.md': 'security@kangentic.com',
};

/** Drop full-line comments so a file's own prose cannot satisfy a key scan. */
function stripComments(source: string): string[] {
  return source.split('\n').filter((line) => !/^\s*#/.test(line));
}

/** The non-blank lines nested under the key at `keyIndex`, up to the first line back at its indent. */
function linesUnderKey(lines: string[], keyIndex: number): string[] {
  const keyIndent = lines[keyIndex].search(/\S/);
  const nested: string[] = [];
  for (const line of lines.slice(keyIndex + 1)) {
    if (line.trim() === '') continue;
    if (line.search(/\S/) <= keyIndent) break;
    nested.push(line);
  }
  return nested;
}

describe('CODE_OF_CONDUCT.md', () => {
  const codeOfConductPath = join(REPO_ROOT, 'CODE_OF_CONDUCT.md');

  it('exists at the repo root', () => {
    // GitHub's community profile only detects the root, .github/ and docs/.
    // Root is the choice here: docs/ is mirrored to the marketing website.
    expect(
      existsSync(codeOfConductPath),
      'CODE_OF_CONDUCT.md must stay at the repo root so GitHub detects it.',
    ).toBe(true);
  });

  it('does not ship the Covenant placeholder', () => {
    expect(
      readFileSync(codeOfConductPath, 'utf8'),
      'The Contributor Covenant placeholder was never filled in.',
    ).not.toContain('INSERT CONTACT METHOD');
  });
});

/**
 * Three files route reports to a role address. A stale address in any one sends
 * a report nowhere, and none of the three is read often enough for that to
 * surface on its own.
 */
describe('report routing', () => {
  it.each(Object.keys(CONTACT_ADDRESSES))(
    '%s routes reports to its role address',
    (fileName) => {
      const expectedAddress = CONTACT_ADDRESSES[fileName];
      expect(
        readFileSync(join(REPO_ROOT, fileName), 'utf8'),
        `${fileName} must route reports to ${expectedAddress}.`,
      ).toContain(expectedAddress);
    },
  );
});

describe('.github/dependabot.yml', () => {
  const dependabotPath = join(REPO_ROOT, '.github', 'dependabot.yml');

  it('exists and declares the github-actions ecosystem', () => {
    expect(existsSync(dependabotPath), '.github/dependabot.yml is missing.').toBe(true);

    const lines = stripComments(readFileSync(dependabotPath, 'utf8'));
    const declaresActions = lines.some((line) =>
      /^\s*-?\s*package-ecosystem:\s*["']?github-actions["']?\s*$/.test(line),
    );

    // A misspelled ecosystem is accepted by the file and then silently does
    // nothing, so the value is what gets pinned, not just the key.
    expect(
      declaresActions,
      'Dependabot must declare the `github-actions` ecosystem. npm is deliberately excluded; see the file header.',
    ).toBe(true);
  });

  it('groups its updates into a single PR', () => {
    const lines = stripComments(readFileSync(dependabotPath, 'utf8'));

    // Ungrouped bumps open one PR each, and every Dependabot PR fires the full
    // 21-job gate against a ~20-job account-wide cap.
    expect(
      lines.some((line) => /^\s*groups:\s*$/.test(line)),
      'Keep the `groups:` block: ungrouped action bumps open a PR each, and each one runs the whole CI gate.',
    ).toBe(true);

    // `groups:` on its own is satisfied by a group that matches nothing. The
    // catch-all pattern is what actually collapses every bump into one PR, so
    // narrowing it puts the unmatched remainder back on the gate one PR at a
    // time while the assertion above stays green.
    expect(
      lines.some((line) => /^\s*-\s*["']?\*["']?\s*$/.test(line)),
      'Keep the catch-all `- "*"` pattern under `groups:`. A narrowed pattern list leaves every action it does not match opening its own PR.',
    ).toBe(true);
  });
});

describe('.github/workflows/codeql.yml', () => {
  const codeqlPath = join(REPO_ROOT, '.github', 'workflows', 'codeql.yml');

  it('exists', () => {
    expect(existsSync(codeqlPath), 'CodeQL scanning workflow is missing.').toBe(true);
  });

  /**
   * THE LOAD-BEARING ONE.
   *
   * ci.yml's concurrency-budget block documents that the PR gate already runs 21
   * concurrent jobs against GitHub Free's 20-job account-wide cap, and that 21
   * is a ceiling: at 22 a queued UI shard waits for the first shard to finish,
   * and the pole starts that late. CodeQL's two Analyze jobs on a PR would take
   * it to 23.
   *
   * Adding a `pull_request:` trigger here is therefore a CI wall-clock
   * regression on every PR, forever, and it is a completely reasonable-looking
   * one-line edit. Nothing else would catch it: the workflow would go green.
   */
  it('has no pull_request trigger', () => {
    const lines = stripComments(readFileSync(codeqlPath, 'utf8'));
    const prTrigger = lines.find((line) => /^\s*pull_request(_target)?:/.test(line));

    expect(
      prTrigger,
      'CodeQL must not run on pull requests. It would add 2 jobs to a PR gate already at the documented 21-job ceiling (see the concurrency-budget block in ci.yml). Scanning runs on push to main and weekly instead.',
    ).toBeUndefined();
  });

  /**
   * The same 23-job breach as the guard above, through a different door.
   *
   * A `push:` trigger with no `branches:` filter fires on every topic-branch
   * push, and this repo pushes topic branches that already have an open PR as a
   * matter of course. Such a push runs ci.yml's 21-job PR gate and these two
   * Analyze jobs at the same time, so deleting one line here costs exactly what
   * adding a `pull_request:` trigger costs. Both of the other guards stay green
   * through that deletion: no `pull_request:` trigger appears, and `push:`
   * itself is still there. Deleting the whole trigger is a different edit, and
   * the guard below is the one that catches that.
   */
  it('scopes the push trigger to main', () => {
    const lines = stripComments(readFileSync(codeqlPath, 'utf8'));
    const branchFilter = lines.find((line) => /^\s*branches:/.test(line));

    expect(
      branchFilter,
      'The push trigger must keep its `branches:` filter. Without it CodeQL runs on every topic-branch push, stacking 2 Analyze jobs on top of the 21-job PR gate in ci.yml.',
    ).toBeDefined();

    expect(
      branchFilter ?? '',
      'Keep the push trigger scoped to main. A wildcard branch pattern fires CodeQL on every topic-branch push.',
    ).toMatch(/\bmain\b/);

    expect(
      branchFilter ?? '',
      'Keep the push trigger scoped to main. A wildcard branch pattern fires CodeQL on every topic-branch push.',
    ).not.toMatch(/\*/);
  });

  it('still runs on push to main and on a schedule', () => {
    // The guard above is satisfied by a workflow with no triggers at all, which
    // would disable scanning entirely while staying green.
    const lines = stripComments(readFileSync(codeqlPath, 'utf8'));

    expect(
      lines.some((line) => /^\s*push:/.test(line)),
      'CodeQL must still run on push to main, otherwise nothing is scanned after a merge.',
    ).toBe(true);

    expect(
      lines.some((line) => /^\s*schedule:/.test(line)),
      'Keep the weekly schedule: it catches newly published queries against unchanged code.',
    ).toBe(true);
  });

  /**
   * The scope narrowing on the Initialize CodeQL step, pinned for the same
   * reason as the triggers above: it fails green.
   *
   * Two edits break it silently. Deleting the `config:` block is valid YAML and
   * a passing workflow, so the test, script, and devtools trees go back to
   * outnumbering the real findings in the alert list. Or an entry gets a typo
   * (`script` for `scripts`) or names a tree that has since moved, and CodeQL
   * treats a pattern matching nothing as a pattern excluding nothing. It does
   * not warn, so the step stays green and the noise quietly returns.
   *
   * The entry list is asserted exactly, not as a subset. Growth is the half
   * worth catching: adding a tree here removes it from a security scanner's
   * view, which should never ride along inside an unrelated change.
   */
  it('keeps its paths-ignore scope, and every entry names a real directory', () => {
    const lines = stripComments(readFileSync(codeqlPath, 'utf8'));
    const pathsIgnoreIndex = lines.findIndex((line) => /^\s*paths-ignore:\s*$/.test(line));

    expect(
      pathsIgnoreIndex,
      'The `paths-ignore` block on the Initialize CodeQL step is gone. Without it the test, script, and devtools trees are scanned again, and their alerts bury the real findings.',
    ).toBeGreaterThan(-1);

    // A line scan, matching the rest of this file: no YAML parser is a direct
    // dependency, and these are `- value` entries at a fixed indent under the
    // key.
    const ignoredPaths = linesUnderKey(lines, pathsIgnoreIndex).flatMap((line) => {
      const entry = /^\s*-\s*(\S+)\s*$/.exec(line);
      return entry ? [entry[1]] : [];
    });

    expect(
      ignoredPaths,
      'Keep the paths-ignore list exact. Dropping a tree puts its alerts back in front of the real findings, and adding one hides a tree from CodeQL, which is a decision that belongs in its own change.',
    ).toEqual(['tests', 'scripts', 'src/devtools']);

    for (const ignoredPath of ignoredPaths) {
      expect(
        existsSync(join(REPO_ROOT, ignoredPath)),
        `paths-ignore names \`${ignoredPath}\`, which is not a directory in this repo. A pattern that matches nothing excludes nothing, and CodeQL does not warn about it.`,
      ).toBe(true);
    }
  });

  /**
   * The one rule switched off, pinned exactly for the same reason as the paths
   * above. A second `exclude` silences a rule in every file, and a typo in the
   * id silences nothing, with the workflow green either way. So does a block
   * outside `config:`, which the action takes as an input it does not know.
   *
   * This rule flags deploy-demo.yml's steps although that workflow has no cache
   * access, because CodeQL does not read `cache-mode` yet. Delete the filter and
   * this test once github/codeql pull request 22613 is released. Four comments
   * say the rule is excluded and change with it: deploy-demo.yml above
   * `cache-mode`, scripts/verify-dispatch-ref.mjs, its unit test, and pin 6 in
   * ci-workflow-hygiene.test.ts.
   */
  it('excludes the one rule that cannot read cache-mode, and no other', () => {
    const lines = stripComments(readFileSync(codeqlPath, 'utf8'));
    const filtersIndex = lines.findIndex((line) => /^\s*query-filters:\s*$/.test(line));

    expect(
      filtersIndex,
      'The `query-filters` block on the Initialize CodeQL step is gone. If CodeQL now reads `cache-mode`, delete this test with it. If not, its alerts on deploy-demo.yml come back.',
    ).toBeGreaterThan(-1);

    // The top-level keys of the inline config, which is the only place CodeQL reads either block.
    const configIndex = lines.findIndex((line) => /^\s*config:\s*\|\s*$/.test(line));
    expect(configIndex, 'The inline `config: |` on the Initialize CodeQL step is gone.').toBeGreaterThan(-1);
    const configLines = linesUnderKey(lines, configIndex);
    const configIndent = configLines[0].search(/\S/);
    expect(
      configLines.filter((line) => line.search(/\S/) === configIndent).map((line) => line.trim()),
      'Keep `query-filters` inside the `config: |` block, level with `paths-ignore`. Anywhere else CodeQL never reads it, and the workflow stays green.',
    ).toEqual(['paths-ignore:', 'query-filters:']);

    expect(
      linesUnderKey(lines, filtersIndex).map((line) => line.trim()),
      'Keep the query-filters list exact. Excluding a rule hides it in every file, which is a decision that belongs in its own change, with its reason in codeql.yml.',
    ).toEqual(['- exclude:', 'id: actions/cache-poisoning/poisonable-step']);
  });
});
