import { describe, it, expect } from 'vitest';
import { designRoleOf, routesDesigns, type DesignRole } from '../../src/main/artifacts/design-roles';

/**
 * Who a caller is when a project has a Design agent (#1449, #1501). Every MCP text an agent reads
 * (tool descriptions, instructions, answer endings) is chosen from this one answer, so a wrong
 * role sends a task's agent to draw its own design, a Design agent to message nobody, or a
 * Command Terminal straight to a Design agent past the agent that plans the task.
 */
describe('designRoleOf', () => {
  it.each<[boolean, boolean, boolean, DesignRole]>([
    // The Design agent's own session is the drawer, whether or not the setting is read as set.
    [true, true, true, 'drawer'],
    [true, false, false, 'drawer'],
    // A task's own agent briefs its Design agent.
    [false, true, true, 'task_agent'],
    // A session with no task of its own (a Command Terminal, a workflow agent) asks the task's agent.
    [false, true, false, 'outside'],
    // With none set every agent draws its own designs, as before #1449.
    [false, false, true, 'unset'],
    [false, false, false, 'unset'],
  ])('isDesignAgent=%s designAgentSet=%s hasOwnTask=%s is %s', (isDesignAgent, designAgentSet, hasOwnTask, expected) => {
    expect(designRoleOf({ isDesignAgent, designAgentSet, hasOwnTask })).toBe(expected);
  });

  it('routes designs away from both roles that never draw them', () => {
    expect(routesDesigns('task_agent')).toBe(true);
    expect(routesDesigns('outside')).toBe(true);
    expect(routesDesigns('drawer')).toBe(false);
    expect(routesDesigns('unset')).toBe(false);
  });
});
