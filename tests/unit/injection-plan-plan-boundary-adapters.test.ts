/**
 * The plan-boundary restart rule against the REAL registered adapters.
 *
 * injection-plan.test.ts proves the rule with a fake adapter. That cannot catch
 * the capability going missing from the adapter that needs it (Claude, whose
 * resume honors the stated --permission-mode) or appearing on one nobody probed.
 * This runs the real prepareInjectionPlan against every registered adapter, so
 * a live session moved across the plan boundary restarts exactly where the
 * adapter declares `statedPermissionModeWinsOnResume`.
 */
import { describe, it, expect } from 'vitest';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { prepareInjectionPlan } from '../../src/main/transition-engine/injection-plan';
import type { SessionRepository } from '../../src/main/db/repositories/session-repository';
import type { Swimlane } from '../../src/shared/types';

// Adapters whose resume was measured to honor the stated permission mode.
// Add a name here only after probing that agent's resume. Kilo: 7.8.40 on
// Windows, `--session` with `--agent plan` and `--agent code` each way, read
// back from each message's agent in kilo.db.
const PROBED_STATED_MODE_WINS = ['claude', 'kilo'];

function autoLane(): Swimlane {
  return {
    id: 'lane-auto',
    name: 'Executing',
    color: '#000',
    position: 0,
    role: null,
    auto_command: null,
    permission_mode: 'auto',
    agent_override: null,
    model_override: null,
    effort_override: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  } as Swimlane;
}

function restartReasonFor(adapterName: string): string | null | undefined {
  const adapter = agentRegistry.getOrThrow(adapterName);
  const sessionRepo = {
    getLatestForTask: () => ({ applied_model: null, applied_effort: null }),
    findByAnyId: () => ({ applied_model: null, applied_effort: null }),
  } as unknown as SessionRepository;
  const plan = prepareInjectionPlan({
    adapter,
    sessionRepo,
    task: { id: 't1', agent: adapterName, permission_mode: null },
    toLane: autoLane(),
    liveEffort: null,
    firstReportedEffort: null,
    planMode: { reported: true, globalPermissionMode: 'acceptEdits' },
  });
  return plan?.restartReason;
}

describe('plan-boundary restart against the registered adapters', () => {
  it('restarts a plan-mode session moved into an auto lane on the Claude adapter', () => {
    expect(restartReasonFor('claude')).toBe('plan-mode');
  });

  it('restarts on exactly the adapters that declare the capability, and only probed ones declare it', () => {
    const restarting = agentRegistry.list().filter((name) => restartReasonFor(name) === 'plan-mode');
    const declaring = agentRegistry.list().filter(
      (name) => agentRegistry.getOrThrow(name).statedPermissionModeWinsOnResume === true,
    );
    expect(restarting.sort()).toEqual(declaring.sort());
    expect(restarting.sort()).toEqual([...PROBED_STATED_MODE_WINS].sort());
  });
});
