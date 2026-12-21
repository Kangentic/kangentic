/**
 * Two feeds of the design guide's delivery record (#1448).
 *
 * `guideConversationOf` says which conversation a message goes to and whether its agent reports
 * compactions: a wrong answer keeps a delivery a compaction summarized away (the next note then goes
 * without the guide), or drops one a restart carries on (one more copy each time). And a saved prompt
 * that names `{{design_guide}}` must resolve to the same tagged block, built from the configured text,
 * since the delivery record reads the block back out of what was typed.
 */
import { describe, expect, it, vi } from 'vitest';

const registry = vi.hoisted(() => ({
  adapters: new Map<string, { reportsCompaction?: boolean }>(),
}));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: (name: string) => registry.adapters.get(name) },
}));
vi.mock('../../src/main/ipc/handlers/git-stats-capture', () => ({ resolveDefaultBaseBranch: () => 'main' }));
vi.mock('../../src/main/dev-ports/dev-port-allocator', () => ({ getDevPortForTask: () => null }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({ attachments: { getPathsForTask: () => [] } }),
}));
vi.mock('../../src/main/workflows/workflow-prompt-facts', () => ({ readWorkflowPromptFacts: () => null }));

import { guideConversationOf } from '../../src/main/artifacts/local/artifact-delivery';
import { interpolatePromptForTask, promptTemplateVarsForTask } from '../../src/main/board-prompts/prompt-template';
import { DEFAULT_DESIGN_GUIDE } from '../../src/shared/artifacts/design-guide';
import { guideInText } from '../../src/main/artifacts/design-guide-block';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

function contextWith(session: { agentSessionId?: string } | undefined, agentName: string | undefined): IpcContext {
  return {
    sessionManager: {
      getSessionAgentName: () => agentName,
      getSession: () => session,
    },
  } as unknown as IpcContext;
}

describe('guideConversationOf', () => {
  it('reports compaction for an adapter that does, with the session\'s conversation id', () => {
    registry.adapters.set('compacting-agent', { reportsCompaction: true });
    expect(guideConversationOf(contextWith({ agentSessionId: 'conversation-1' }, 'compacting-agent'), 's1'))
      .toEqual({ id: 'conversation-1', reportsCompaction: true });
  });

  it('does not report compaction for an adapter that does not say so', () => {
    registry.adapters.set('silent-agent', {});
    registry.adapters.set('false-agent', { reportsCompaction: false });
    expect(guideConversationOf(contextWith({ agentSessionId: 'conversation-2' }, 'silent-agent'), 's1').reportsCompaction).toBe(false);
    expect(guideConversationOf(contextWith({ agentSessionId: 'conversation-2' }, 'false-agent'), 's1').reportsCompaction).toBe(false);
  });

  it('does not report compaction for an unknown or missing agent name', () => {
    expect(guideConversationOf(contextWith({ agentSessionId: 'conversation-3' }, 'no-such-agent'), 's1').reportsCompaction).toBe(false);
    expect(guideConversationOf(contextWith({ agentSessionId: 'conversation-3' }, undefined), 's1').reportsCompaction).toBe(false);
  });

  it('has no conversation id for a session whose agent has reported none, or no session', () => {
    registry.adapters.set('compacting-agent', { reportsCompaction: true });
    expect(guideConversationOf(contextWith({}, 'compacting-agent'), 's1').id).toBeNull();
    expect(guideConversationOf(contextWith(undefined, 'compacting-agent'), 's1').id).toBeNull();
  });
});

describe('{{design_guide}} in a saved prompt', () => {
  const task = { id: 'task-1', title: 'Board', description: '', labels: [], issue_links: [], attachments: [] } as unknown as Task;
  function promptContext(addedRule: string | null): IpcContext {
    const designGuideChanges = addedRule === null ? [] : [{ id: 'added-1', at: null, text: addedRule, after: null }];
    return {
      projectRepo: { getById: () => ({ id: 'project-1', name: 'Demo', path: '/mock/project' }) },
      configManager: { getEffectiveConfig: () => ({ artifacts: { designGuideChanges } }) },
    } as unknown as IpcContext;
  }

  it('resolves to the tagged block holding the default with the owner\'s changes', () => {
    const vars = promptTemplateVarsForTask(promptContext('Draw every option side by side.'), 'project-1', task);
    expect(vars.design_guide).toContain('<design_guide>');
    expect(guideInText(vars.design_guide)).toBe(`Draw every option side by side.\n\n${DEFAULT_DESIGN_GUIDE}`);
  });

  it('resolves to the default guide when none is configured, so the saved prompt still carries one', () => {
    const text = interpolatePromptForTask(promptContext(null), 'project-1', task, 'Design it.\n\n{{design_guide}}');
    expect(guideInText(text)).toBe(DEFAULT_DESIGN_GUIDE.trim());
  });
});
