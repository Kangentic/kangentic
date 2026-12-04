/**
 * The low-memory census's earlier-agent count (Sentry DESKTOP-62). An earlier
 * session's processes are either an agent copy (a candidate to end) or a dev
 * server it started (kept). The host labels every earlier-session process, not
 * only each tag's five largest, and counts those whose label is an agent CLI's
 * own. If the label set shrinks back to the detail rows, an agent that is not
 * among the largest reads as no agent and the decision to end processes rests
 * on a wrong count. If a failed label reads as no agent, an unknown reads as none.
 */
import { describe, expect, it } from 'vitest';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { CENSUS_DETAIL_LIMIT, censusLabelTargets, labelIsAgent, sumCensus } from '../../src/main/pty/process-tag/memory-census';
import { labelProcess, splitWindowsCommandLine } from '../../src/main/pty/process-tag/process-label';
import { censusHostMemory } from '../../src/main/pty/process-tag/tagged-reap';
import type { ScannedProcess, TaggedProcessReader } from '../../src/main/pty/process-tag/process-scan';

const GB = 1024 ** 3;
const LIVE_TASK = 'bbbbbbbb-2222-4222-8222-222222222222';
const AGENT_NAMES = ['claude', '@anthropic-ai/claude-code'];

function row(pid: number, ppid: number, startedAtMs: number, extra: Partial<ScannedProcess> = {}): ScannedProcess {
  return { pid, ppid, startKey: `start-${pid}`, startedAtMs, tagValue: null, ...extra };
}

/**
 * A live task with its root (100), six processes an earlier session left
 * (201 to 206, largest first, the smallest 206) and one big process of this
 * session (300), so the five largest are 300 and 201 to 204.
 */
function earlierSessionTable(): ScannedProcess[] {
  return [
    row(10, 1, 1_000, { commitBytes: GB }),
    row(11, 10, 1_100, { commitBytes: GB }),
    row(100, 11, 2_000, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB }),
    row(201, 4_242, 1_500, { tagValue: LIVE_TASK, commitBytes: 5 * GB }),
    row(202, 4_242, 1_510, { tagValue: LIVE_TASK, commitBytes: 4 * GB }),
    row(203, 4_242, 1_520, { tagValue: LIVE_TASK, commitBytes: 3 * GB }),
    row(204, 4_242, 1_530, { tagValue: LIVE_TASK, commitBytes: 2 * GB }),
    row(205, 4_242, 1_540, { tagValue: LIVE_TASK, commitBytes: 1 * GB }),
    row(206, 4_242, 1_550, { tagValue: LIVE_TASK, commitBytes: 0.1 * GB }),
    row(300, 4_242, 2_500, { tagValue: LIVE_TASK, commitBytes: 9 * GB }),
  ];
}

const EARLIER_PIDS = [201, 202, 203, 204, 205, 206];

async function censusOver(
  describeTargets: (targets: readonly ScannedProcess[]) => Promise<Map<number, string>>,
) {
  const reader: TaggedProcessReader = {
    scan: async () => ({ processes: earlierSessionTable(), unreadableCount: 0 }),
    kill: async () => false,
    describe: describeTargets,
  };
  const result = await censusHostMemory({ electronPids: [10, 11], agentProcessNames: AGENT_NAMES }, {
    reader,
    liveRootPids: () => [100],
    liveRoots: () => [{ pid: 100, taskId: LIVE_TASK }],
    platform: 'win32',
  });
  const live = result.tagged.find((tagged) => tagged.taskId === LIVE_TASK);
  if (!live) throw new Error('the live task is missing from the census');
  return { result, live };
}

describe('the census labels every earlier-session process', () => {
  it('counts an agent that is not among its tag\'s five largest', async () => {
    const { live } = await censusOver(async (targets) => new Map(targets.map((target) => [target.pid, target.pid === 206 ? 'claude' : 'node (vite)'])));

    expect(live.earlierSession.count).toBe(EARLIER_PIDS.length);
    // 206 is the smallest of seven, so it is no detail row: only the wider label set reaches it.
    expect(live.detail).toHaveLength(CENSUS_DETAIL_LIMIT);
    expect(live.earlierAgent).toEqual({ bytes: 0.1 * GB, count: 1 });
    expect(live.earlierUnlabeled).toEqual({ bytes: 0, count: 0 });
  });

  it('describes each pid once when a process is both a detail row and an earlier candidate', async () => {
    const described: number[] = [];
    await censusOver(async (targets) => {
      described.push(...targets.map((target) => target.pid));
      return new Map();
    });

    // 201 to 204 are detail rows and earlier candidates both; 205 and 206 only candidates; 300 only a detail row.
    expect(new Set(described).size).toBe(described.length);
    expect([...described].sort((first, second) => first - second)).toEqual([...EARLIER_PIDS, 300]);
  });

  it('returns the detail rows plus every candidate from censusLabelTargets, each pid once', () => {
    // 301 is a small parent-gone process of this session: no detail row, labeled only for the repeat count.
    const table = [...earlierSessionTable(), row(301, 4_242, 2_600, { tagValue: LIVE_TASK, commitBytes: 0.01 * GB })];
    const summed = sumCensus(table, { electronPids: new Set([10, 11]), liveRoots: [{ pid: 100, taskId: LIVE_TASK }] });
    const pids = censusLabelTargets(summed).map((target) => target.pid);

    expect(new Set(pids).size).toBe(pids.length);
    // 300 is a detail row and a parent-gone candidate both.
    expect([...pids].sort((first, second) => first - second)).toEqual([...EARLIER_PIDS, 300, 301]);
  });
});

describe('an earlier-session process with no label is unknown, never none', () => {
  it('puts every one in earlierUnlabeled when describe throws, and the census still stands', async () => {
    const { result, live } = await censusOver(async () => {
      throw new Error('describe failed');
    });

    expect(result.failed).toBe(false);
    expect(live.earlierAgent).toEqual({ bytes: 0, count: 0 });
    expect(live.earlierUnlabeled.count).toBe(EARLIER_PIDS.length);
    expect(live.earlierUnlabeled.bytes).toBeCloseTo(15.1 * GB);
  });

  it('puts only the process describe omitted in earlierUnlabeled', async () => {
    const { live } = await censusOver(async (targets) => new Map(targets.filter((target) => target.pid !== 203).map((target) => [target.pid, 'claude'])));

    expect(live.earlierUnlabeled).toEqual({ bytes: 3 * GB, count: 1 });
    expect(live.earlierAgent.count).toBe(EARLIER_PIDS.length - 1);
  });
});

describe('labelIsAgent', () => {
  it.each([
    ['CLAUDE', 'claude', true],
    ['python (aider.exe)', 'aider', true],
    ['Python (Aider.EXE)', 'aider', true],
    ['node (claude-helper)', 'claude', false],
    ['node (index.js)', 'claude', false],
  ] as const)('reads %s against %s as an agent: %s', (label, agentName, isAgent) => {
    expect(labelIsAgent(label, [agentName])).toBe(isAgent);
  });
});

describe('a real Windows command line reads as an agent or not, through labelProcess', () => {
  const NODE_IMAGE = 'C:\\Program Files\\nodejs\\node.exe';
  const NPM_MODULES = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules';

  function quoted(...parts: string[]): string {
    return parts.map((part) => `"${part}"`).join(' ');
  }

  // Every row was read off a real Windows install (paths rewritten) except npm Claude and pip
  // Aider, which follow each CLI's published install shape.
  const CASES: Array<{ name: string; imagePath: string; commandLine: string; isAgent: boolean }> = [
    { name: 'native Claude', imagePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe', commandLine: `"C:\\Users\\dev\\.local\\bin\\claude.exe" --resume x`, isAgent: true },
    { name: 'native Codex', imagePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', commandLine: quoted('C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe'), isAgent: true },
    { name: 'npm Gemini', imagePath: NODE_IMAGE, commandLine: quoted(NODE_IMAGE, `${NPM_MODULES}\\@google\\gemini-cli\\bundle\\gemini.js`), isAgent: true },
    { name: 'npm Qwen', imagePath: NODE_IMAGE, commandLine: quoted(NODE_IMAGE, `${NPM_MODULES}\\@qwen-code\\qwen-code\\cli-entry.js`), isAgent: true },
    { name: 'npm OpenCode', imagePath: `${NPM_MODULES}\\opencode-ai\\bin\\opencode.exe`, commandLine: quoted(`${NPM_MODULES}\\opencode-ai\\bin\\opencode.exe`), isAgent: true },
    { name: 'WinGet Copilot', imagePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GitHub.Copilot\\copilot.EXE', commandLine: quoted('C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GitHub.Copilot\\copilot.EXE'), isAgent: true },
    { name: 'native Droid', imagePath: 'C:\\Users\\dev\\bin\\droid.exe', commandLine: quoted('C:\\Users\\dev\\bin\\droid.exe'), isAgent: true },
    { name: 'native Grok', imagePath: 'C:\\Users\\dev\\.grok\\bin\\grok.exe', commandLine: quoted('C:\\Users\\dev\\.grok\\bin\\grok.exe'), isAgent: true },
    { name: 'native Antigravity', imagePath: 'C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe', commandLine: quoted('C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe'), isAgent: true },
    { name: 'native Kimi', imagePath: 'C:\\Users\\dev\\.local\\bin\\kimi.exe', commandLine: quoted('C:\\Users\\dev\\.local\\bin\\kimi.exe'), isAgent: true },
    { name: 'npm Claude', imagePath: NODE_IMAGE, commandLine: quoted(NODE_IMAGE, `${NPM_MODULES}\\@anthropic-ai\\claude-code\\cli.js`), isAgent: true },
    { name: 'pip Aider', imagePath: 'C:\\Python312\\python.exe', commandLine: quoted('C:\\Python312\\python.exe', 'C:\\Users\\dev\\AppData\\Roaming\\Python\\Python312\\Scripts\\aider.exe'), isAgent: true },
    {
      name: 'Cursor (bundled node)',
      imagePath: 'C:\\Users\\dev\\AppData\\Local\\cursor-agent\\versions\\2026.10.22-abc123\\node.exe',
      commandLine: quoted('C:\\Users\\dev\\AppData\\Local\\cursor-agent\\versions\\2026.10.22-abc123\\node.exe', 'C:\\Users\\dev\\AppData\\Local\\cursor-agent\\versions\\2026.10.22-abc123\\index.js'),
      isAgent: false,
    },
    { name: 'Warp', imagePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Warp\\warp.exe', commandLine: quoted('C:\\Users\\dev\\AppData\\Local\\Programs\\Warp\\warp.exe'), isAgent: false },
    { name: 'Ollama server', imagePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Ollama\\ollama.exe', commandLine: `"C:\\Users\\dev\\AppData\\Local\\Programs\\Ollama\\ollama.exe" serve`, isAgent: false },
    { name: 'a dev server', imagePath: NODE_IMAGE, commandLine: quoted(NODE_IMAGE, 'C:\\Users\\dev\\project\\node_modules\\vite\\bin\\vite.js'), isAgent: false },
  ];

  it.each(CASES)('$name: agent is $isAgent', async ({ imagePath, commandLine, isAgent }) => {
    const argv = splitWindowsCommandLine(commandLine);
    // Only the script argument of an interpreter is a file here.
    const label = await labelProcess({ executablePath: imagePath, argv, isFile: async (candidate) => candidate === argv[1] });

    expect(labelIsAgent(label, agentRegistry.agentProcessNames())).toBe(isAgent);
  });
});

describe('the agent registry\'s process names', () => {
  // Each of these shares its image with something that is not an agent run: ollama is also
  // its server, Cursor runs a bundled node.exe, and warp.exe is also the terminal app.
  const DECLARES_NONE = ['ollama', 'cursor', 'warp'];

  it('lists each name once', () => {
    const names = agentRegistry.agentProcessNames();

    expect(new Set(names).size).toBe(names.length);
  });

  it('has every adapter declare names, except the three that cannot', () => {
    for (const adapterName of agentRegistry.list()) {
      const processNames = agentRegistry.get(adapterName)?.processNames ?? [];
      if (DECLARES_NONE.includes(adapterName)) expect(processNames, adapterName).toEqual([]);
      else expect(processNames.length, adapterName).toBeGreaterThan(0);
    }
    for (const adapterName of DECLARES_NONE) expect(agentRegistry.has(adapterName), adapterName).toBe(true);
  });
});
