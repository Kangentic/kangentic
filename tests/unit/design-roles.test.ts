import { describe, it, expect } from 'vitest';
import { designRoleOf, type DesignRole } from '../../src/main/artifacts/design-roles';

/**
 * Who a caller is when a project has a Design agent (#1449). Every MCP text an agent reads
 * (tool descriptions, instructions, answer endings) is chosen from this one answer, so a wrong
 * role sends a task's agent to draw its own design, or a Design agent to message nobody.
 */
describe('designRoleOf', () => {
  it.each<[boolean, boolean, DesignRole]>([
    // The Design agent's own session is the drawer, whether or not the setting is read as set.
    [true, true, 'drawer'],
    [true, false, 'drawer'],
    // Any other caller in a project with a Design agent set sends its designs.
    [false, true, 'orchestrator'],
    // With none set every agent draws its own designs, as before #1449.
    [false, false, 'unset'],
  ])('isDesignAgent=%s designAgentSet=%s is %s', (isDesignAgent, designAgentSet, expected) => {
    expect(designRoleOf({ isDesignAgent, designAgentSet })).toBe(expected);
  });
});
