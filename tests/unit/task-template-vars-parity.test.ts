/**
 * Task-template-variable parity guard (see .claude/rules/task-template-vars-parity.md).
 *
 * src/shared/templates/task-template-vars.ts is the single declaration of the 12
 * task-template keywords (auto_command + spawn_agent promptTemplate share it).
 * It drives the UI chip list (BoardManagerDialog.tsx), the main-process
 * resolver map (task-template-resolvers.ts), and the docs tables. This test
 * makes drift unmergeable: every catalog name has a resolver and vice versa,
 * every catalog chip is documented, and the resolver/interpolation behavior
 * (the {{baseBranch}} bug fix and the drop-and-collapse semantics) is pinned.
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';

const SELF_MANAGED_SERVERS = vi.hoisted(() => ({ gitlab: new Set(['https://corp.example.com/gitlab']) }));
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: async () => SELF_MANAGED_SERVERS,
  issueLinkServers: () => SELF_MANAGED_SERVERS,
}));
import path from 'node:path';
import {
  TASK_TEMPLATE_VAR_NAMES,
  TASK_TEMPLATE_VARS,
  TEMPLATE_VARIABLE_PATTERN,
  templateVarsFor,
  templateUsesVar,
} from '../../src/shared/templates/task-template-vars';
import { TASK_TEMPLATE_RESOLVERS, resolveTaskTemplateVars } from '../../src/main/agent/shared/task-template-resolvers';
import { interpolateTaskTemplate } from '../../src/main/agent/shared/template-utils';
import { guideInText } from '../../src/main/artifacts/design-guide-block';
import type { Task } from '../../src/shared/types';

const REPO_ROOT = path.resolve(__dirname, '../..');

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    display_id: 1,
    title: 'My Task',
    description: 'Do the thing',
    swimlane_id: 'lane-1',
    position: 0,
    agent: 'claude',
    agent_override: null,
    model_override: null,
    effort_override: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    artifacts: [],
    priority: 0,
    attachment_count: 0,
    archived_at: null,
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('task template vars: catalog <-> resolvers <-> chips <-> docs parity', () => {
  it('every catalog name has a resolver and every resolver names a catalog entry', () => {
    const catalogNames = [...TASK_TEMPLATE_VAR_NAMES].sort();
    const resolverNames = Object.keys(TASK_TEMPLATE_RESOLVERS).sort();
    expect(resolverNames).toEqual(catalogNames);
  });

  it('TASK_TEMPLATE_VARS covers exactly the names in TASK_TEMPLATE_VAR_NAMES, no more, no less', () => {
    const varsNames = TASK_TEMPLATE_VARS.map((entry) => entry.name).sort();
    expect(varsNames).toEqual([...TASK_TEMPLATE_VAR_NAMES].sort());
  });

  it('every chip matches the literal {{name}} form', () => {
    for (const entry of TASK_TEMPLATE_VARS) {
      expect(entry.chip).toBe(`{{${entry.name}}}`);
    }
  });

  it('every name is matched by the shared pattern, so it can actually substitute', () => {
    // Nothing enforced this before, and it is not cosmetic: a name like
    // `pr-url` passes every other assertion in this file while silently never
    // substituting, because both interpolators tokenize on `\w+`. The shared
    // pattern IS the definition now, so asking it directly cannot drift.
    for (const name of TASK_TEMPLATE_VAR_NAMES) {
      const matches = [...`{{${name}}}`.matchAll(TEMPLATE_VARIABLE_PATTERN)];
      expect(matches.length, `${name} is not a substitutable name`).toBe(1);
      expect(matches[0][1]).toBe(name);
    }
  });

  it('every entry declares at least one context', () => {
    // An entry with no context is offered nowhere, which makes it dead weight
    // that still has to be resolved and documented.
    for (const entry of TASK_TEMPLATE_VARS) {
      expect(entry.contexts.length, `${entry.name} declares no context`).toBeGreaterThan(0);
    }
  });

  it('the picker filters by context, so a spawn prompt is never offered a move keyword', () => {
    const spawn = templateVarsFor('spawn').map((entry) => entry.name);
    const automation = templateVarsFor('automation').map((entry) => entry.name);

    // The five move keywords have no meaning outside a move: a spawn prompt is
    // not one, so offering them there would be offering a permanent empty
    // string.
    const moveOnly = ['column', 'fromColumn', 'toColumn', 'trigger', 'agentReply'];
    for (const name of moveOnly) {
      expect(spawn, `${name} must not be offered in a spawn prompt`).not.toContain(name);
      expect(automation, `${name} must be offered in an automation`).toContain(name);
    }

    // Everything else with a task is available in both, and an automation sees
    // the whole catalog but a workflow agent's own two.
    const workflowAgentOnly = ['columns', 'brief_xml'];
    expect(automation.length).toBe(TASK_TEMPLATE_VAR_NAMES.length - workflowAgentOnly.length);
    expect(spawn.length).toBe(TASK_TEMPLATE_VAR_NAMES.length - moveOnly.length - workflowAgentOnly.length);
  });

  it('a workflow agent\'s first message is offered the project\'s facts and its own two, never a task\'s', () => {
    const workflow = templateVarsFor('workflow').map((entry) => entry.name).sort();
    expect(workflow).toEqual(['baseBranch', 'brief_xml', 'columns', 'projectName', 'projectPath']);
    for (const name of ['columns', 'brief_xml']) {
      expect(templateVarsFor('automation').map((entry) => entry.name)).not.toContain(name);
      expect(templateVarsFor('spawn').map((entry) => entry.name)).not.toContain(name);
    }
  });

  it('every chip is documented in docs/architecture/automations/transition-engine.md', () => {
    const docContent = fs.readFileSync(path.join(REPO_ROOT, 'docs/architecture/automations/transition-engine.md'), 'utf-8');
    const undocumented = TASK_TEMPLATE_VARS.map((entry) => entry.chip).filter((chip) => !docContent.includes(chip));
    expect(
      undocumented,
      `These chips are not documented in docs/architecture/automations/transition-engine.md:\n${undocumented.join('\n')}`,
    ).toEqual([]);
  });

  it('every chip is documented in docs/architecture/system-overview.md', () => {
    const docContent = fs.readFileSync(path.join(REPO_ROOT, 'docs/architecture/system-overview.md'), 'utf-8');
    const undocumented = TASK_TEMPLATE_VARS.map((entry) => entry.chip).filter((chip) => !docContent.includes(chip));
    expect(
      undocumented,
      `These chips are not documented in docs/architecture/system-overview.md:\n${undocumented.join('\n')}`,
    ).toEqual([]);
  });
});

describe('templateUsesVar', () => {
  it('is true for a template that names the keyword, wherever it sits', () => {
    expect(templateUsesVar('Read {{attachments}} first', 'attachments')).toBe(true);
    expect(templateUsesVar('{{task_xml}}{{attachments}}', 'attachments')).toBe(true);
  });

  it('is false for a template that does not name it', () => {
    expect(templateUsesVar('Work on {{title}}', 'attachments')).toBe(false);
    expect(templateUsesVar('no keywords at all', 'attachments')).toBe(false);
  });

  it('is false for a longer keyword that holds the same letters', () => {
    expect(templateUsesVar('Read {{attachmentsList}}', 'attachments')).toBe(false);
    expect(templateUsesVar('Read {{myattachments}}', 'attachments')).toBe(false);
  });
});

describe('resolveTaskTemplateVars: {{baseBranch}} effective-default fix (red-green)', () => {
  it('falls back to the effective project default when task.base_branch is null (the bug: this used to resolve empty)', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ base_branch: null }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
    });
    expect(vars.baseBranch).toBe('main');
  });

  it('the per-task override wins when set', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ base_branch: 'develop' }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
    });
    expect(vars.baseBranch).toBe('develop');
  });

  it('falls back to "main" when both the task override and defaultBaseBranch are empty', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ base_branch: null }),
      defaultBaseBranch: '',
      attachmentPaths: [],
    });
    expect(vars.baseBranch).toBe('main');
  });

  it('{{worktreePath}} and {{branchName}} stay a raw read (empty when null), unlike {{baseBranch}}', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ worktree_path: null, branch_name: null }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
    });
    expect(vars.worktreePath).toBe('');
    expect(vars.branchName).toBe('');
  });

  it('{{attachments}} lists resolved paths, one per line, with a leading newline', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: ['/mock/a.png', '/mock/b.png'],
    });
    expect(vars.attachments).toBe('\n/mock/a.png\n/mock/b.png');
  });
});

describe('resolveTaskTemplateVars: {{issueKey}} and {{issueUrl}} fall back to the first linked issue (#1317)', () => {
  const link = (issueId: string, url: string) => ({
    url,
    tracker: 'github',
    issue_id: issueId,
    display_id: `#${issueId}`,
    repository: 'owner/repo',
    title: null,
  }) as Task['issue_links'][number];
  const resolve = (task: Task) => resolveTaskTemplateVars({ task, defaultBaseBranch: 'main', attachmentPaths: [] });

  it('uses the first link\'s bare issue id and url when the task was not imported', () => {
    const vars = resolve(makeTask({
      external_id: null,
      external_url: null,
      issue_links: [link('1089', 'https://github.com/owner/repo/issues/1089'), link('7', 'https://github.com/owner/repo/issues/7')],
    }));
    expect(vars.issueKey).toBe('1089');
    expect(vars.issueUrl).toBe('https://github.com/owner/repo/issues/1089');
  });

  it('keeps an imported external id and url ahead of a link', () => {
    const vars = resolve(makeTask({
      external_id: 'IMPORTED-5',
      external_url: 'https://tracker.test/IMPORTED-5',
      issue_links: [link('1089', 'https://github.com/owner/repo/issues/1089')],
    }));
    expect(vars.issueKey).toBe('IMPORTED-5');
    expect(vars.issueUrl).toBe('https://tracker.test/IMPORTED-5');
  });

  it('is empty with no import origin and no links', () => {
    const vars = resolve(makeTask({ external_id: null, external_url: null, issue_links: [] }));
    expect(vars.issueKey).toBe('');
    expect(vars.issueUrl).toBe('');
  });

  // #1369: a pull request linked as an issue has a number that names no issue.
  it('skips a pull request link and takes the first link that is not one', () => {
    const vars = resolve(makeTask({
      external_id: null,
      external_url: null,
      issue_links: [link('42', 'https://github.com/owner/repo/pull/42'), link('7', 'https://github.com/owner/repo/issues/7')],
    }));
    expect(vars.issueKey).toBe('7');
    expect(vars.issueUrl).toBe('https://github.com/owner/repo/issues/7');
  });

  it('skips a merge request on a connected self-managed GitLab listed first and takes the issue after it', () => {
    const gitlabLink = (issueId: string, url: string) => ({ ...link(issueId, url), tracker: 'gitlab', repository: 'group/project' }) as Task['issue_links'][number];
    const vars = resolve(makeTask({
      external_id: null,
      external_url: null,
      issue_links: [
        gitlabLink('7', 'https://corp.example.com/gitlab/group/project/-/merge_requests/7'),
        gitlabLink('3', 'https://corp.example.com/gitlab/group/project/-/issues/3'),
      ],
    }));
    expect(vars.issueKey).toBe('3');
    expect(vars.issueUrl).toBe('https://corp.example.com/gitlab/group/project/-/issues/3');
  });

  it('is empty when the only link is a pull request', () => {
    const vars = resolve(makeTask({
      external_id: null,
      external_url: null,
      issue_links: [link('42', 'https://github.com/owner/repo/pull/42')],
    }));
    expect(vars.issueKey).toBe('');
    expect(vars.issueUrl).toBe('');
  });
});

describe('resolveTaskTemplateVars: {{port}} resolves the task\'s leased dev-server port (red-green)', () => {
  it('resolves the reserved devPort as a string', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: 7300,
    });
    expect(vars.port).toBe('7300');
  });

  // Normal state: nothing is reserved until an agent asks for one via
  // kangentic_reserve_dev_ports, so most tasks resolve empty. A raw read
  // like {{worktreePath}} / {{branchName}} - it must never fall back to
  // another task's port, which is exactly the collision this exists to
  // prevent.
  it('resolves to an empty string when the task holds no port reservation (devPort: null)', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: null,
    });
    expect(vars.port).toBe('');
  });
});

describe('resolveTaskTemplateVars: {{design_guide}} carries the guide in its tagged block', () => {
  const context = { task: makeTask(), defaultBaseBranch: 'main', attachmentPaths: [], devPort: null };

  // The block is the one a note from the Artifacts view carries, so the guide's
  // delivery record reads a column's message the same way (`guideInText`).
  it('resolves to a block the delivery record reads the guide back from', () => {
    const vars = resolveTaskTemplateVars({ ...context, designGuide: 'One decision per board.\n' });
    expect(vars.design_guide).toMatch(/^<design_guide>\n[^\n]+\nGuide version: [0-9a-f]{8}\nOne decision per board\.\n<\/design_guide>$/);
    expect(guideInText(`Design phase.\n\n${vars.design_guide}`)).toBe('One decision per board.');
  });

  it('keeps the guide\'s own spacing and line breaks through interpolation', () => {
    const vars = resolveTaskTemplateVars({ ...context, designGuide: 'Draw it.\n\nSave  early.' });
    expect(interpolateTaskTemplate('Design  phase.\n\n{{design_guide}}', vars)).toContain('Draw it.\n\nSave  early.');
  });

  it('resolves empty with no guide, so the keyword drops out of the message', () => {
    const vars = resolveTaskTemplateVars({ ...context, designGuide: null });
    expect(vars.design_guide).toBe('');
    expect(interpolateTaskTemplate('Design phase. {{design_guide}}', vars)).toBe('Design phase.');
  });
});

describe('resolveTaskTemplateVars: {{artifacts}} lists the task\'s links (red-green)', () => {
  const FIGMA = 'https://www.figma.com/design/AbC123xyz/Checkout-flow';
  const MIRO = 'https://miro.com/app/board/uXjVabc123=/';
  const stamp = '2026-01-01T00:00:00.000Z';

  function varsFor(artifacts: Task['artifacts']): Record<string, string> {
    return resolveTaskTemplateVars({
      task: makeTask({ artifacts }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
    });
  }

  it('is empty for a task with no artifacts, so the placeholder drops', () => {
    expect(varsFor([]).artifacts).toBe('');
  });

  it('is one `name: link` line each, after a leading newline, falling back to the name the link carries', () => {
    const vars = varsFor([
      { url: FIGMA, name: 'Checkout', source: 'user', added_at: stamp },
      { url: MIRO, name: null, source: 'agent', added_at: stamp },
    ]);
    expect(vars.artifacts).toBe(`\nCheckout: ${FIGMA}\nmiro.com/app/board/uXjVabc123=/: ${MIRO}`);
  });

  it('puts the same links in {{task_xml}}, where the default prompt reads them', () => {
    const vars = varsFor([{ url: FIGMA, name: 'Checkout', source: 'user', added_at: stamp }]);
    expect(vars.task_xml).toContain(`<artifact name="Checkout" platform="Figma">${FIGMA}</artifact>`);
  });

  it('adds no artifacts section to {{task_xml}} for a task without any', () => {
    expect(varsFor([]).task_xml).not.toContain('<artifacts>');
  });
});

describe('{{port}} in a flag-shaped template: the documented drop-and-collapse hazard (red-green)', () => {
  // .claude/rules/task-template-vars-parity.md clause 6: an empty-valued
  // placeholder is DROPPED and surrounding horizontal whitespace collapses.
  // For {{port}} that means an unreserved task turns "--port {{port}}" into a
  // bare "--port" with no value, which most CLIs reject. This is a documented
  // hazard, not a bug - pinning it stops a future "helpful" change from
  // silently altering the collapse behavior for this one keyword.
  it('collapses "--port {{port}}" to a bare "--port" when the task has no reservation', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: null,
    });
    expect(interpolateTaskTemplate('--port {{port}}', vars)).toBe('--port');
  });

  it('inserts the reserved port verbatim when the task holds one', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: 7300,
    });
    expect(interpolateTaskTemplate('--port {{port}}', vars)).toBe('--port 7300');
  });
});

describe('{{projectPath}}: the one project-scoped keyword (red-green)', () => {
  // Asserted through interpolateTaskTemplate, not the raw resolver value:
  // the semantic that matters is what a user's template delivers, and
  // asserting resolveTaskTemplateVars(...).projectPath directly would just
  // restate the resolver's own `projectPath ?? ''` line.
  it('resolves the path verbatim when a project is open', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask(),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: null,
      projectPath: 'C:\\Users\\dev\\repo',
    });
    expect(interpolateTaskTemplate('git -C {{projectPath}} status', vars)).toBe('git -C C:\\Users\\dev\\repo status');
  });

  // .claude/rules/task-template-vars-parity.md clause 6: an empty-valued
  // placeholder is DROPPED and surrounding horizontal whitespace collapses.
  // For {{projectPath}} that reads worse than {{port}}'s bare "--port":
  // "git -C {{projectPath}} merge {{branchName}}" with no project open
  // collapses to "git -C merge feature-x", where git takes the SUBCOMMAND as
  // the -C argument. It still fails loudly (measured: "fatal: cannot change
  // to 'merge'", exit 128), but the error names a directory nobody asked for
  // rather than the value that went missing. Pinning the collapsed string
  // stops a future "helpful" change from altering it for this keyword.
  it('collapses to a mis-parsing "git -C merge <branch>" when no project is open', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ branch_name: 'feature-x' }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: null,
      projectPath: null,
    });
    expect(interpolateTaskTemplate('git -C {{projectPath}} merge {{branchName}}', vars)).toBe('git -C merge feature-x');
  });

  // The regression this whole keyword exists to prevent: a future "helpful"
  // change making {{worktreePath}} fall back to the project path (forbidden
  // by clause 5) would leave both resolving to the SAME value. Asserting
  // only that each is individually non-empty would still pass under that
  // regression, so this pins the inequality directly with distinct fixtures.
  it('stays distinct from {{worktreePath}} for a task that has a worktree', () => {
    const vars = resolveTaskTemplateVars({
      task: makeTask({ worktree_path: 'C:\\Users\\dev\\repo\\.kangentic\\worktrees\\x' }),
      defaultBaseBranch: 'main',
      attachmentPaths: [],
      devPort: null,
      projectPath: 'C:\\Users\\dev\\repo',
    });
    expect(vars.projectPath).not.toBe(vars.worktreePath);
    expect(vars.projectPath).toBe('C:\\Users\\dev\\repo');
    expect(vars.worktreePath).toBe('C:\\Users\\dev\\repo\\.kangentic\\worktrees\\x');
  });
});

describe('interpolateTaskTemplate: drop-and-collapse semantics', () => {
  it('drops an empty-valued placeholder along with its leading separator', () => {
    expect(interpolateTaskTemplate('/code-review {{baseBranch}}', { baseBranch: '' })).toBe('/code-review');
  });

  it('drops an unknown placeholder identically to an empty-valued one', () => {
    expect(interpolateTaskTemplate('/code-review {{unknownVar}}', {})).toBe('/code-review');
  });

  it('collapses a whitespace run split across two adjacent dropped placeholders', () => {
    expect(interpolateTaskTemplate('/foo {{a}} {{b}} bar', { a: '', b: '' })).toBe('/foo bar');
  });

  it('inserts a non-empty value verbatim without collapsing its own internal whitespace', () => {
    expect(interpolateTaskTemplate('{{x}}', { x: 'a  b' })).toBe('a  b');
  });

  it('does not corrupt a substituted value that itself contains literal "{{...}}" text', () => {
    expect(interpolateTaskTemplate('{{description}}', { description: 'See {{title}} for context' }))
      .toBe('See {{title}} for context');
  });

  it('preserves newlines while collapsing only horizontal whitespace, with no dangling trailing space before the newline', () => {
    const result = interpolateTaskTemplate('Base: {{baseBranch}}\n{{body}}', { baseBranch: '', body: 'line1\nline2' });
    expect(result).toBe('Base:\nline1\nline2');
  });

  it('keeps a literal command with no placeholders untouched', () => {
    expect(interpolateTaskTemplate('/standup', {})).toBe('/standup');
  });

  it('keeps a multi-line {{task_xml}}-style value fully intact', () => {
    const xml = '<task>\n  <title>x</title>\n</task>';
    expect(interpolateTaskTemplate('{{task_xml}}{{attachments}}', { task_xml: xml, attachments: '' })).toBe(xml);
  });

  // Regression: the whitespace cleanup used to run on the CONCATENATED result,
  // so it reached into substituted values and stripped a markdown hard break
  // (a line ending in two spaces) out of the raw description {{task_xml}}
  // deliberately carries unsanitized. Cleanup is now per-text-segment.
  it('preserves a markdown hard break inside a substituted value', () => {
    const xml = '<task>\n  <description>line one  \nline two</description>\n</task>';
    expect(interpolateTaskTemplate('{{task_xml}}', { task_xml: xml })).toBe(xml);
  });

  it('does not trim an outermost substituted value, only template text edges', () => {
    expect(interpolateTaskTemplate('{{attachments}}', { attachments: '\n/mock/a.png' })).toBe('\n/mock/a.png');
    expect(interpolateTaskTemplate('  /standup  ', {})).toBe('/standup');
  });

  // Regression: /[ \t]+\n/ could not see a space sitting before a CRLF, so a
  // Windows-authored template kept the stray space and the bare \r.
  it('strips trailing horizontal whitespace before a CRLF line break', () => {
    expect(interpolateTaskTemplate('/foo {{gone}} \r\nbar', { gone: '' })).toBe('/foo\r\nbar');
  });
});

describe('the Template variable menu is sourced from the catalog', () => {
  // Static scan rather than importing the .tsx (which would pull in React):
  // pins that the menu renders the shared catalog instead of a hand-maintained
  // array that can silently drift from the resolvers. The menu is one shared
  // component; the Board Manager's automation fields and Settings' workflow
  // agent prompt each pick a context of it.
  //
  // Asserted as the INVARIANT (rendered from the catalog, no hardcoded chips)
  // rather than as one exact line. The presentation has already changed once -
  // a row of always-on chips became a picker menu - and pinning the old
  // `const TEMPLATE_VARIABLES = ...` spelling failed that refactor while the
  // property it exists to protect was never violated.
  const pickerSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/components/TemplateVariablePicker.tsx'),
    'utf-8',
  );
  const dialogSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/components/dialogs/BoardManagerDialog.tsx'),
    'utf-8',
  );

  it('renders the variable list by mapping one context of the shared catalog', () => {
    expect(pickerSource).toMatch(/from '\.\.\/\.\.\/shared\/templates\/task-template-vars'/);
    // One context of the catalog. The context filter is still the shared
    // declaration, and offering a keyword where it cannot resolve is the thing
    // `contexts` exists to prevent.
    expect(pickerSource).toMatch(/templateVarsFor\(context\)/);
    expect(pickerSource).toMatch(/variables\.map\(/);
    expect(dialogSource).toMatch(/<TemplateVariablePicker context="automation"/);
  });

  it('hardcodes no template-variable chips of its own', () => {
    // Matches a STANDALONE quoted chip, which is the shape a hand-maintained
    // array takes (`['{{task_xml}}', '{{title}}', ...]`). Deliberately not a
    // bare `{{name}}` scan: that also hits any comment that names a variable
    // in prose (the JSDoc on the inserter mentions `{{chip}}` and
    // `{{variable}}`), which is not a second source of truth.
    for (const source of [pickerSource, dialogSource]) {
      const hardcoded = source.match(/['"]\{\{[a-zA-Z_]+\}\}['"]/g) ?? [];
      expect(hardcoded).toEqual([]);
    }
    // Non-vacuous: the catalog is big enough that a hand-rolled copy of it
    // would trip the scan above many times over.
    expect(TASK_TEMPLATE_VARS.length).toBeGreaterThan(3);
  });
});
