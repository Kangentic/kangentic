import { describe, it, expect } from 'vitest';
import {
  NOTES_DESCRIPTION,
  NOTES_TOOL,
  OUTSIDE_READ_ROUTING_LINE,
  READ_ROUTING_LINE,
  designInstructionsLine,
  designRoleOf,
  notesDescription,
  routesDesigns,
  type DesignRole,
} from '../../src/main/artifacts/design-roles';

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

// #1495: an owner's pick on a saved version goes back as a note on it, not as a new brief.
describe('the route for the owner\'s notes on a saved version', () => {
  it('is named to the task\'s own agent, in its instructions and at the end of a read', () => {
    for (const text of [designInstructionsLine('task_agent'), READ_ROUTING_LINE]) {
      expect(text).toContain(`Relay the owner's pick or notes on a saved version with ${NOTES_TOOL}.`);
      // A new brief still goes the design send's way, named in the same text.
      expect(text).toContain('kangentic_send_session_message with agent: "design"');
    }
  });

  it('is never named to a caller that cannot relay', () => {
    for (const role of ['drawer', 'unset', 'outside'] as const) expect(designInstructionsLine(role)).not.toContain(NOTES_TOOL);
    expect(OUTSIDE_READ_ROUTING_LINE).not.toContain(NOTES_TOOL);
  });

  it('is described in full only to the task\'s own agent, and sends a session outside the task to that agent', () => {
    expect(notesDescription('task_agent')).toBe(NOTES_DESCRIPTION);
    // #1501: never straight to a Design agent.
    expect(notesDescription('outside')).toContain('agent: "task"');
    expect(notesDescription('outside')).not.toContain('agent: "design"');
    for (const role of ['drawer', 'unset', undefined] as const) expect(notesDescription(role)).not.toContain('Design agent');
  });
});
