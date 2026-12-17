/**
 * `invalidThrottleInput` (src/main/agent/mcp-http/browser-tools.ts) is the
 * second check the throttle tool makes after zod: a value that reaches the
 * body as NaN, Infinity or a non-whole number, or one a schema bound let
 * through, must come back as a sentence naming the field, never reach the
 * guest. zod catches most of these first, so the tool-level tests never hit
 * this function with them. This drives it directly.
 *
 * Importing browser-tools pulls in the driver graph, so the same leaf stubs
 * `mcp-server-config-gating.test.ts` uses keep it loadable under node.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: () => null },
  app: { getPath: () => '/tmp', isPackaged: false },
}));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: {} }));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: vi.fn(() => null),
}));
vi.mock('../../src/main/search/search-core', () => ({ runSearchEverything: vi.fn() }));
vi.mock('../../src/main/diagnostics/process-metrics', () => ({ getProcessMetrics: vi.fn() }));
vi.mock('../../src/main/git/worktree-list', () => ({ enumerateWorktrees: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-driver', () => ({
  withGuest: vi.fn(),
  validateNavigationUrl: vi.fn(),
}));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: { list: () => [] },
}));
vi.mock('../../src/main/browser/cdp/cdp', () => ({}));
vi.mock('../../src/main/browser/cdp/screenshot', () => ({}));
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));

import { invalidThrottleInput } from '../../src/main/agent/mcp-http/browser-tools';
import {
  MAX_CPU_SLOWDOWN,
  MAX_NETWORK_KBPS,
  MAX_NETWORK_LATENCY_MS,
  MAX_REQUEST_HOLD_MS,
  MAX_REQUEST_HOLD_RULES,
} from '../../src/main/browser/throttle';

type ThrottleInput = Parameters<typeof invalidThrottleInput>[0];

const VALID_FULL_INPUT: ThrottleInput = {
  latencyMs: 150,
  downloadKbps: 1600,
  uploadKbps: 750,
  cpuSlowdown: 4,
  delays: [{ urlContains: '/mock/api/', delayMs: 1500 }],
};

const REJECTED_CASES: { name: string; input: ThrottleInput; field: string }[] = [
  { name: 'NaN latencyMs', input: { latencyMs: Number.NaN }, field: 'latencyMs' },
  { name: 'Infinity latencyMs', input: { latencyMs: Number.POSITIVE_INFINITY }, field: 'latencyMs' },
  { name: 'latencyMs above the maximum', input: { latencyMs: MAX_NETWORK_LATENCY_MS + 1 }, field: 'latencyMs' },
  { name: 'negative latencyMs', input: { latencyMs: -1 }, field: 'latencyMs' },
  { name: 'downloadKbps of 0', input: { downloadKbps: 0 }, field: 'downloadKbps' },
  { name: 'negative downloadKbps', input: { downloadKbps: -5 }, field: 'downloadKbps' },
  { name: 'NaN downloadKbps', input: { downloadKbps: Number.NaN }, field: 'downloadKbps' },
  { name: 'uploadKbps above the maximum', input: { uploadKbps: MAX_NETWORK_KBPS + 1 }, field: 'uploadKbps' },
  { name: 'uploadKbps of 0', input: { uploadKbps: 0 }, field: 'uploadKbps' },
  { name: 'cpuSlowdown below 1', input: { cpuSlowdown: 0.5 }, field: 'cpuSlowdown' },
  { name: 'cpuSlowdown above the maximum', input: { cpuSlowdown: MAX_CPU_SLOWDOWN + 1 }, field: 'cpuSlowdown' },
  { name: 'NaN cpuSlowdown', input: { cpuSlowdown: Number.NaN }, field: 'cpuSlowdown' },
  {
    name: 'more delays than the maximum',
    input: {
      delays: Array.from({ length: MAX_REQUEST_HOLD_RULES + 1 }, () => ({ urlContains: '/mock/', delayMs: 100 })),
    },
    field: 'delays',
  },
  { name: 'an empty urlContains', input: { delays: [{ urlContains: '', delayMs: 100 }] }, field: 'urlContains' },
  { name: 'a fractional delayMs', input: { delays: [{ urlContains: '/mock/', delayMs: 1.5 }] }, field: 'delayMs' },
  { name: 'a delayMs of 0', input: { delays: [{ urlContains: '/mock/', delayMs: 0 }] }, field: 'delayMs' },
  {
    name: 'a delayMs above the maximum',
    input: { delays: [{ urlContains: '/mock/', delayMs: MAX_REQUEST_HOLD_MS + 1 }] },
    field: 'delayMs',
  },
  {
    name: 'a NaN delayMs',
    input: { delays: [{ urlContains: '/mock/', delayMs: Number.NaN }] },
    field: 'delayMs',
  },
];

describe('invalidThrottleInput', () => {
  it.each(REJECTED_CASES)('refuses $name with a message naming $field', ({ input, field }) => {
    const message = invalidThrottleInput(input);

    expect(message).not.toBeNull();
    expect(message).toContain(field);
  });

  it('accepts a valid full input', () => {
    expect(invalidThrottleInput(VALID_FULL_INPUT)).toBeNull();
  });

  it('accepts an empty input and the exact bounds', () => {
    expect(invalidThrottleInput({})).toBeNull();
    expect(
      invalidThrottleInput({
        latencyMs: 0,
        downloadKbps: MAX_NETWORK_KBPS,
        uploadKbps: 1,
        cpuSlowdown: MAX_CPU_SLOWDOWN,
        delays: Array.from({ length: MAX_REQUEST_HOLD_RULES }, () => ({
          urlContains: '/mock/',
          delayMs: MAX_REQUEST_HOLD_MS,
        })),
      }),
    ).toBeNull();
  });
});
