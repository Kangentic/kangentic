/**
 * Unit coverage for `buildAgentList` copying an adapter's pasted-image
 * capability fields (`pastedImageNativeExtensions`, `pastedImageReferenceTemplate`)
 * into the `AgentDetectionInfo` entry `listAgents()` returns, and deriving its
 * `supportsWorkflowAgent` flag from the adapter's read-only and session-id
 * capabilities.
 *
 * `agent-registry` is mocked with a single fake adapter whose `detect()`
 * resolves `found: false` so nothing spawns a real CLI, and no `probeAuth` /
 * `discoverCapabilities` are declared so those branches short-circuit too.
 * The mock shape mirrors `tests/unit/mcp-spawn-override-validation.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRegistryList = vi.fn(() => ['claude']);
const mockGetOrThrow = vi.fn();

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: () => mockRegistryList(),
    getOrThrow: (name: string) => mockGetOrThrow(name),
  },
}));

import { listAgents, resetAgentListForTests, setAgentListHooks } from '../../src/main/agent/agent-list';

const PASTED_IMAGE_NATIVE_EXTENSIONS = ['png', 'jpg'];
const PASTED_IMAGE_REFERENCE_TEMPLATE = 'Read this image: {path} ';

function buildFakeAdapter() {
  return {
    displayName: 'Fake Claude',
    permissions: [],
    defaultPermission: 'default',
    pastedImageNativeExtensions: PASTED_IMAGE_NATIVE_EXTENSIONS,
    pastedImageReferenceTemplate: PASTED_IMAGE_REFERENCE_TEMPLATE,
    invalidateDetectionCache: () => {},
    detect: async () => ({ found: false, path: null, version: null }),
    runtime: { reportsTurnEnd: true },
  };
}

beforeEach(() => {
  resetAgentListForTests();
  mockRegistryList.mockReturnValue(['claude']);
  mockGetOrThrow.mockReturnValue(buildFakeAdapter());
});

describe('listAgents - a capability read that lands late', () => {
  it('rebuilds on the next call, tells the windows, and subscribes to each adapter once', async () => {
    let tellInventory: () => void = () => undefined;
    const onCapabilitiesChanged = vi.fn((listener: () => void) => { tellInventory = listener; });
    const detect = vi.fn(async () => ({ found: false, path: null, version: null }));
    const onChanged = vi.fn();
    setAgentListHooks({ onChanged });
    mockGetOrThrow.mockReturnValue({ ...buildFakeAdapter(), detect, onCapabilitiesChanged });

    await listAgents({});
    await listAgents({});
    expect(detect).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();

    tellInventory();
    // The windows hold the list they last read, so an open picker reloads to offer what landed.
    expect(onChanged).toHaveBeenCalledTimes(1);
    await listAgents({});

    expect(detect).toHaveBeenCalledTimes(2);
    expect(onCapabilitiesChanged).toHaveBeenCalledTimes(1);
  });
});

describe('listAgents - pasted-image capability fields', () => {
  it('carries the adapter\'s pastedImageNativeExtensions and pastedImageReferenceTemplate onto the entry', async () => {
    const agents = await listAgents({});
    expect(agents).toHaveLength(1);
    const entry = agents[0];
    expect(entry.name).toBe('claude');
    expect(entry.pastedImageNativeExtensions).toEqual(PASTED_IMAGE_NATIVE_EXTENSIONS);
    expect(entry.pastedImageReferenceTemplate).toBe(PASTED_IMAGE_REFERENCE_TEMPLATE);
    expect(entry.supportsSummarize).toBe(false);
    // The runtime's turn-end capability rides the entry, for the column dialogs.
    expect(entry.reportsTurnEnd).toBe(true);
  });
});

// A column's permission dropdown reads the entry's list. An agent whose modes depend on the
// installed CLI names them in its capabilities, and the entry must show those, not the adapter's.
describe('listAgents - permission entries', () => {
  const ADAPTER_LIST = [{ mode: 'default', label: 'Ask for approval' }];
  const CLI_LIST = [...ADAPTER_LIST, { mode: 'auto', label: 'Approve for me' }];

  it('lists the entries the installed CLI reported in place of the adapter\'s own, and the adapter\'s when it reported none', async () => {
    const found = async () => ({ found: true, path: '/mock/bin/agent', version: '1.0.0' });
    const adaptersByName: Record<string, object> = {
      'cli-names-its-modes': { ...buildFakeAdapter(), permissions: ADAPTER_LIST, detect: found, discoverCapabilities: async () => ({ permissions: CLI_LIST }) },
      'cli-names-none': { ...buildFakeAdapter(), permissions: ADAPTER_LIST, detect: found, discoverCapabilities: async () => ({ models: ['alpha'] }) },
      'not-installed': { ...buildFakeAdapter(), permissions: ADAPTER_LIST },
    };
    mockRegistryList.mockReturnValue(Object.keys(adaptersByName));
    mockGetOrThrow.mockImplementation((name: string) => adaptersByName[name]);

    const agents = await listAgents({});

    const permissionsByName = Object.fromEntries(agents.map((entry) => [entry.name, entry.permissions]));
    expect(permissionsByName).toEqual({
      'cli-names-its-modes': CLI_LIST,
      'cli-names-none': ADAPTER_LIST,
      'not-installed': ADAPTER_LIST,
    });
  });
});

// Settings > Workflows offers only the agents the entry flags, so the flag has to
// be the adapter's own capabilities together, through the real build: Kangentic's
// MCP server per session, and a conversation it can resume. Read-only launch is
// not part of it.
describe('listAgents - supportsWorkflowAgent and kangenticMcp', () => {
  it('flags an agent that reaches the MCP server per session and can resume, and no other', async () => {
    const adaptersByName: Record<string, object> = {
      'chosen-id': { ...buildFakeAdapter(), kangenticMcp: 'per-session', supportsCallerSessionId: true },
      'captured-id': { ...buildFakeAdapter(), kangenticMcp: 'per-session', supportsCallerSessionId: false, capturesInteractiveSessionId: true },
      'not-read-only': { ...buildFakeAdapter(), kangenticMcp: 'per-session', supportsCallerSessionId: true, supportsReadOnlyLaunch: false },
      'no-session-id': { ...buildFakeAdapter(), kangenticMcp: 'per-session', supportsCallerSessionId: false },
      'no-tools-on-turn-one': { ...buildFakeAdapter(), kangenticMcp: 'per-session', supportsCallerSessionId: true, kangenticMcpMissesFirstTurn: true },
      'shared-folder': { ...buildFakeAdapter(), kangenticMcp: 'shared-folder', supportsCallerSessionId: true },
      'no-mcp': { ...buildFakeAdapter(), supportsCallerSessionId: true, supportsReadOnlyLaunch: true },
    };
    mockRegistryList.mockReturnValue(Object.keys(adaptersByName));
    mockGetOrThrow.mockImplementation((name: string) => adaptersByName[name]);

    const agents = await listAgents({});

    const flagByName = Object.fromEntries(agents.map((entry) => [entry.name, entry.supportsWorkflowAgent]));
    expect(flagByName).toEqual({
      'chosen-id': true,
      'captured-id': true,
      'not-read-only': true,
      'no-session-id': false,
      'no-tools-on-turn-one': false,
      'shared-folder': false,
      'no-mcp': false,
    });
    // The MCP delivery rides the entry as the adapter declares it.
    const mcpByName = Object.fromEntries(agents.map((entry) => [entry.name, entry.kangenticMcp]));
    expect(mcpByName['shared-folder']).toBe('shared-folder');
    expect(mcpByName['no-mcp']).toBeUndefined();
  });
});

// A Text match on the user's message is offered only for an agent the entry flags, and the flag
// is the same check the turn-end read makes (`canReadTurnUserMessages`): all three readers.
describe('listAgents - reportsUserMessages', () => {
  it('is true for an adapter with every reader and false for one without the queued-input reader', async () => {
    const readers = {
      parseTranscriptWindow: async () => ({}),
      locateSessionHistoryFile: async () => null,
      readQueuedUserMessages: async () => [],
    };
    const adaptersByName: Record<string, object> = {
      'all-readers': { ...buildFakeAdapter(), ...readers },
      'no-queued-reader': { ...buildFakeAdapter(), ...readers, readQueuedUserMessages: undefined },
    };
    mockRegistryList.mockReturnValue(Object.keys(adaptersByName));
    mockGetOrThrow.mockImplementation((name: string) => adaptersByName[name]);

    const agents = await listAgents({});

    const flagByName = Object.fromEntries(agents.map((entry) => [entry.name, entry.reportsUserMessages]));
    expect(flagByName).toEqual({ 'all-readers': true, 'no-queued-reader': false });
  });
});

// Settings > Artifacts shows the adapter's design effort as the Effort row's default, so the
// entry has to carry what the adapter declares and leave it absent for an adapter that declares none.
describe('listAgents - designModel and designEffort', () => {
  it('carries the adapter\'s declared design effort and model onto the entry, and none for an adapter that declares neither', async () => {
    const adaptersByName: Record<string, object> = {
      'declares-both': { ...buildFakeAdapter(), designModel: 'model-a', designEffort: 'level-b' },
      'silent': buildFakeAdapter(),
    };
    mockRegistryList.mockReturnValue(Object.keys(adaptersByName));
    mockGetOrThrow.mockImplementation((name: string) => adaptersByName[name]);

    const agents = await listAgents({});

    const entryByName = Object.fromEntries(agents.map((entry) => [entry.name, entry]));
    expect(entryByName['declares-both'].designEffort).toBe('level-b');
    expect(entryByName['declares-both'].designModel).toBe('model-a');
    expect(entryByName['silent'].designEffort).toBeUndefined();
    expect(entryByName['silent'].designModel).toBeUndefined();
  });
});

// A plan column's Plan approval offers Automatic only for an agent the entry
// flags. The flag is the adapter's own declaration as a strict boolean, so an
// adapter that does not declare it reads false rather than a missing key.
describe('listAgents - supportsPlanAutoApproval', () => {
  it('carries true for an adapter that declares it and false, not undefined, for one that does not', async () => {
    const adaptersByName: Record<string, object> = {
      'declares-it': { ...buildFakeAdapter(), supportsPlanAutoApproval: true },
      'declares-false': { ...buildFakeAdapter(), supportsPlanAutoApproval: false },
      'silent': buildFakeAdapter(),
    };
    mockRegistryList.mockReturnValue(Object.keys(adaptersByName));
    mockGetOrThrow.mockImplementation((name: string) => adaptersByName[name]);

    const agents = await listAgents({});

    const flagByName = Object.fromEntries(agents.map((entry) => [entry.name, entry.supportsPlanAutoApproval]));
    expect(flagByName['declares-it']).toBe(true);
    expect(flagByName['declares-false']).toBe(false);
    // `toBe(false)` rejects undefined: the stamp is `=== true`, not a pass-through.
    expect(flagByName['silent']).toBe(false);
  });
});
