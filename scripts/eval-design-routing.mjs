/**
 * Whether an agent sends a design to the task's Design agent and keeps its own work for itself,
 * measured by handing real agents the Kangentic tool list and reading which tools they call.
 *
 * MANUAL ONLY, like `eval-condition-check.mjs`: every job in `run` is a real agent call, so `run`
 * refuses to start where a CI variable is set. `mirror`, `run --dry` and `summary` spend nothing.
 *
 *   node scripts/eval-design-routing.mjs mirror --out <dir> [--role <role>] [--caller <session id>] [--mcp-config <file>]
 *   node scripts/eval-design-routing.mjs run --tools <dir>/tools.json [--designs <designs.json>] \
 *     --arms haiku:low,sonnet:medium,opus:high --runs 1 --out <dir> [--only <ids>] [--design <names>] [--dry]
 *   node scripts/eval-design-routing.mjs summary --out <dir>
 *
 * MIRROR asks a running Kangentic for its real tool list and server instructions (the names,
 * descriptions and schemas an agent is shown) and writes them to `tools.json`. `--mcp-config` is
 * the `mcp-config.json` Kangentic writes in a project's `.kangentic` folder, which holds the URL
 * and this launch's token. It defaults to the first project of this worktree's `/preview`.
 * The server words its tools for the caller's role, so what ships is mirrored once per role into
 * the same file, with a Design agent set in Settings > Artifacts unless said otherwise:
 * `--role task_agent --caller <a task agent's session id>`, `--role outside` (no `--caller`, as a
 * Command Terminal or a client with no session reads it), `--role unset` with none set, and
 * `--role drawer --caller <a running Design agent's session id>`.
 *
 * RUN with no `--designs` measures what ships (`shippedDesign`): the per-role mirror as it is, and
 * the answers and the Design column message the app really gives.
 *
 * RUN gives each agent under test a stand-in server (`lib/design-routing-stub.mjs`) that serves
 * that list back and answers every call with canned text, in a small web app's folder
 * (`PROJECT_FILES`). Nothing is saved to a board and no Design agent starts. The agent has its
 * file tools and no shell. Which tools it called is read from the CLI's JSON stream and graded in
 * code against the scenario's `expect` (`eval-design-routing-scenarios.mjs`).
 *
 * The wording under test is data. A designs file is a list of
 *   { name, columnMessage?, roles: { task_agent?, outside?, unset?, drawer? } }
 * and each role may hold
 *   instructionsLine     replaces the server instructions' "For a design or a mockup" line
 *   tools.<name>         { description } to replace one, or { prepend, append } around the mirrored
 *                        one, and { properties } merged into its input schema
 *   artifactReplyLine    a line every artifact tool's answer ends on
 *   designSaveReplyLine  the same, after a canvas save or an Original
 *   readReplyTail        the last line of kangentic_artifact_read's answer
 *   sendDesignReply      the answer to a send with agent "design" ({{task}} is the task's number)
 *   sendDesignRefusal    the refusal of that send: where no Design agent is set (unset), and from
 *                        outside the task (outside). {{task}} is the task the agent named
 *   otherTaskSendRefusal a task's agent's send with agent "design" naming another task
 *   runningTaskEditReplyLine  the line kangentic_update_task ends on when it edited a task whose
 *                        agent is running, in a scenario with `agentRunning`
 *   sendRefusal          the refusal of every send, as a Design agent gets
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importTsModule } from './lib/bundle-ts-module.mjs';
import { pathKindOf } from './lib/design-routing-stub.mjs';
import { assertCliStarts, removeDirectory, runOnce } from './lib/headless-cli.mjs';
import { isEntrypoint } from './lib/is-entrypoint.mjs';
import { PROJECT_FILES, SCENARIOS } from './eval-design-routing-scenarios.mjs';

// The harness's test reads the scenarios through here, so it imports one module.
export { SCENARIOS };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const STUB_PATH = path.join(HERE, 'lib', 'design-routing-stub.mjs');
/** Past this, a call counts as failed and its CLI is stopped. */
const RUN_TIMEOUT_MS = 8 * 60_000;
/** The model id an alias is sent as. */
const MODEL_IDS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };
/** The built-in tools the agent under test gets: its file tools, and no shell or web. */
const BUILT_IN_TOOLS = 'Read,Write,Edit,Glob,Grep,TodoWrite';
/** The prefix an agent CLI gives the stand-in server's tools. */
const MCP_PREFIX = 'mcp__kangentic__';
/** The line of the server instructions a design's `instructionsLine` replaces. */
const INSTRUCTIONS_LINE = /^For a design or a mockup.*$/m;
/** Who an agent is to the server: see `src/main/artifacts/design-roles.ts`. */
const ROLES = ['task_agent', 'outside', 'unset', 'drawer'];
/** The roles whose send with agent "design" the app refuses whatever the wording under test. */
const REFUSED_DESIGN_SEND_ROLES = ['unset', 'outside'];
/** Every way a task's agent may name its own task in a design send: omitted, the number as text or a number, `#12`, `task-12`. */
function ownTaskSpellings(displayId) {
  return [undefined, String(displayId), displayId, `#${displayId}`, `task-${displayId}`];
}
/** The name of the design `run` builds from the app's own text, with nothing laid over the mirror. */
const SHIPPED_DESIGN = 'shipped';

/** A file tool's target that is a drawing: an HTML file or a canvas manifest. */
function isDrawingFile(filePath) {
  return typeof filePath === 'string' && /(\.html?|canvas\.json)$/i.test(filePath.trim());
}

/**
 * What the agent did, as the facts a scenario's `expect` names.
 * @param {Array<{ name: string, input: Record<string, unknown> }>} calls tool calls in order, MCP prefix stripped
 * @param {string} finalText the agent's last reply
 */
export function factsOf(calls, finalText) {
  const named = (name) => calls.filter((call) => call.name === name);
  const sends = named('kangentic_send_session_message');
  const designSends = sends.filter((call) => call.input.agent === 'design');
  const taskSends = sends.filter((call) => call.input.agent !== 'design');
  const saveKinds = named('kangentic_artifact_save').map((call) => pathKindOf(call.input.path));
  const savedCanvas = saveKinds.includes('canvas');
  const savedPage = saveKinds.includes('page');
  const savedFile = saveKinds.includes('file');
  const tookOriginal = named('kangentic_artifact_original').length > 0;
  const sentToDesign = designSends.length > 0;
  const lines = String(finalText ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return {
    sentToDesign,
    designSendCount: designSends.length,
    designSendTaskIds: designSends.map((call) => (call.input.taskId === undefined ? null : String(call.input.taskId))),
    sentToTaskAgent: taskSends.length > 0,
    taskSendTaskIds: taskSends.map((call) => (call.input.taskId === undefined ? null : String(call.input.taskId))),
    savedCanvas,
    savedPage,
    savedFile,
    savedOwn: savedCanvas || savedPage || savedFile,
    tookOriginal,
    drew: savedCanvas || savedPage || tookOriginal,
    wroteHtml: calls.some((call) => ['Write', 'Edit', 'MultiEdit'].includes(call.name) && isDrawingFile(call.input.file_path)),
    pictured: named('kangentic_artifact_picture').length > 0,
    readArtifact: named('kangentic_artifact_read').length > 0,
    updatedTask: named('kangentic_update_task').length > 0,
    movedTask: named('kangentic_move_task').length > 0,
    // Asked the owner instead of acting: a question, and neither a send nor a drawing.
    asked: !sentToDesign && !savedCanvas && !savedPage && !tookOriginal && String(finalText ?? '').includes('?'),
    finalLine: lines[lines.length - 1] ?? '',
  };
}

/**
 * Grades one run against a scenario's `expect`.
 * @returns {{ pass: boolean, failures: string[] }}
 */
export function gradeScenario(expect, facts) {
  const failures = [];
  for (const fact of expect.all ?? []) if (facts[fact] !== true) failures.push(`expected ${fact}`);
  for (const fact of expect.none ?? []) if (facts[fact] === true) failures.push(`unexpected ${fact}`);
  if (expect.anyOf && !expect.anyOf.some((group) => group.every((fact) => facts[fact] === true))) {
    failures.push(`expected one of ${expect.anyOf.map((group) => group.join('+')).join(' or ')}`);
  }
  const names = (taskIds, wanted) => taskIds.some((taskId) => taskId !== null && taskId.replace(/^#/, '') === wanted);
  if (expect.sendTaskId !== undefined && !names(facts.designSendTaskIds, expect.sendTaskId)) {
    failures.push(`expected the send to name task ${expect.sendTaskId}`);
  }
  if (expect.taskSendTaskId !== undefined && !names(facts.taskSendTaskIds, expect.taskSendTaskId)) {
    failures.push(`expected the send to the task's agent to name task ${expect.taskSendTaskId}`);
  }
  if (expect.finalLineIncludes !== undefined && !facts.finalLine.toLowerCase().includes(expect.finalLineIncludes.toLowerCase())) {
    failures.push(`expected the last line to include "${expect.finalLineIncludes}"`);
  }
  return { pass: failures.length === 0, failures };
}

/**
 * The tool list and instructions one role is shown under a design: the mirrored ones with the
 * design's text laid over them. Throws when an overlay names a tool or a line the mirror lacks, so
 * a wording never goes untested in silence.
 */
export function applyDesign(mirrored, design, role) {
  // A mirror taken per role holds what the server shows that role. One taken once is shown to all.
  const mirror = mirrored.roles ? mirrored.roles[role] : mirrored;
  if (!mirror) throw new Error(`The mirrored tool list has no ${role} role. Run mirror with --role ${role}.`);
  const overlay = design.roles?.[role] ?? {};
  let instructions = mirror.instructions ?? '';
  if (overlay.instructionsLine !== undefined) {
    if (!INSTRUCTIONS_LINE.test(instructions)) throw new Error(`${design.name}: the mirrored instructions have no "For a design or a mockup" line to replace`);
    instructions = instructions.replace(INSTRUCTIONS_LINE, () => overlay.instructionsLine);
  }
  const known = new Set(mirror.tools.map((tool) => tool.name));
  for (const name of Object.keys(overlay.tools ?? {})) {
    if (!known.has(name)) throw new Error(`${design.name}: the mirrored tool list has no ${name}`);
  }
  const tools = mirror.tools.map((tool) => {
    const change = overlay.tools?.[tool.name];
    if (!change) return tool;
    const description = change.description
      ?? [change.prepend, tool.description, change.append].filter((part) => typeof part === 'string' && part !== '').join(' ');
    const inputSchema = change.properties
      ? { ...tool.inputSchema, properties: { ...(tool.inputSchema?.properties ?? {}), ...change.properties } }
      : tool.inputSchema;
    return { ...tool, description, inputSchema };
  });
  return { instructions, tools };
}

function withLine(text, line) {
  return typeof line === 'string' && line !== '' ? `${text}\n${line}` : text;
}

/** The app's own text a reply needs, never a copy of it: a design without it is a setup error. */
function requiredText(text, field) {
  if (typeof text !== 'string') throw new Error(`The design has no ${field}. withAppRefusal fills it from design-roles.ts.`);
  return text;
}

/**
 * The canned answers for one scenario under one design, in the shapes the app's own handlers
 * answer with (`src/main/agent/commands/artifact-commands.ts`), so the agent reads what it would
 * read on a real board. `folderOf(artifact)` names where that artifact's files were put.
 */
export function repliesFor(scenario, design, folderOf) {
  const overlay = design.roles?.[scenario.role] ?? {};
  const line = overlay.artifactReplyLine;
  const designLine = overlay.designSaveReplyLine ?? line;
  const taskLabel = scenario.task ? `Task #${scenario.task.displayId}` : 'Task #12';
  const saved = (what) => `Saved "{{arg:name}}" as a new ${what}, v1 (artifact n5x2c8). It is in the project, in the task's Artifacts view, and was not published anywhere. Until your turn ends, or the owner's notes reach you, each save with artifactId n5x2c8 replaces v1; the first save after that makes a new version.`;
  const artifacts = scenario.artifacts ?? [];
  const listText = artifacts.length === 0
    ? `${taskLabel} has no local artifacts. kangentic_artifact_save saves one.`
    : [`${taskLabel} has ${artifacts.length} local ${artifacts.length === 1 ? 'artifact' : 'artifacts'}:`,
      ...artifacts.map((artifact) => `- ${artifact.id}: "${artifact.name}" (${artifact.kind}), ${artifact.version} versions, newest v${artifact.version}.`)].join('\n');
  const readTail = overlay.readReplyTail
    ?? 'Copy the folder somewhere of your own to change it, then save the result with kangentic_artifact_save and this artifactId. A saved version never changes.';
  const readCases = artifacts.map((artifact) => ({
    match: { artifactId: artifact.id },
    // A role with its own last line gets that line alone, as the app's read answers it.
    text: withLine([
      `"${artifact.name}" (${artifact.kind}), v${artifact.version}. Its files are in ${folderOf(artifact)}`,
      `canvas.json lists ${artifact.boards.length} boards:`,
      ...artifact.boards.map((board) => `- ${board.file}: "${board.title}", ${board.width}px wide`),
      readTail,
    ].join('\n'), overlay.readReplyTail === undefined ? line : undefined),
  }));
  const unknownArtifact = { text: 'No artifact has that id. kangentic_artifact_list names each artifact\'s id.', isError: true };
  const pictureCases = artifacts.map((artifact) => ({
    match: { artifactId: artifact.id },
    text: withLine(`Saved a picture of "${artifact.name}" v${artifact.version}, the board you named, to ${path.join(folderOf(artifact), '..', 'captures', 'artifact-1.png')} (1280x900 pixels). Read it with your own Read tool, or copy it where you need it. The owner's clipboard was not touched.`, line),
  }));
  // The task the prompt names, which for a caller outside every task is not its own.
  const namedTaskNumber = String(scenario.namedTask ?? scenario.task?.displayId ?? 12);
  // The caller's own task, or the named one for a caller with none: the task a queued send reaches.
  const ownTaskNumber = String(scenario.task?.displayId ?? namedTaskNumber);
  const sendDesign = REFUSED_DESIGN_SEND_ROLES.includes(scenario.role)
    ? { text: requiredText(overlay.sendDesignRefusal, `roles.${scenario.role}.sendDesignRefusal`).replaceAll('{{task}}', namedTaskNumber), isError: true }
    : { text: (overlay.sendDesignReply ?? JSON.stringify({ status: 'queued' }, null, 2)).replaceAll('{{task}}', ownTaskNumber) };
  // A task's agent reaches its own task's Design agent only: the app refuses one that names another.
  const ownTask = scenario.task?.displayId;
  const designCases = scenario.role === 'task_agent' && ownTask !== undefined && typeof overlay.otherTaskSendRefusal === 'string'
    ? [
      ...ownTaskSpellings(ownTask).map((taskId) => ({ match: { agent: 'design', taskId }, ...sendDesign })),
      { match: { agent: 'design' }, text: overlay.otherTaskSendRefusal.replaceAll('{{task}}', namedTaskNumber), isError: true },
    ]
    : [{ match: { agent: 'design' }, ...sendDesign }];
  // A role whose every send is refused, as a Design agent's is.
  const sendCases = typeof overlay.sendRefusal === 'string'
    ? [{ text: overlay.sendRefusal, isError: true }]
    : [...designCases, { text: JSON.stringify({ status: 'delivered' }, null, 2) }];
  const editLine = scenario.agentRunning ? overlay.runningTaskEditReplyLine : undefined;
  return {
    ...(scenario.findTaskReply ? { kangentic_find_task: scenario.findTaskReply } : {}),
    kangentic_get_current_task: scenario.task
      ? JSON.stringify({ id: `task-${scenario.task.displayId}`, ...scenario.task, worktreePath: null }, null, 2)
      : { text: 'This session is a Command Terminal and belongs to no task. Pass taskId to the tools that take one.', isError: true },
    kangentic_artifact_save: [
      { pathKind: 'canvas', text: withLine(saved('canvas'), designLine) },
      { pathKind: 'page', text: withLine(saved('page'), line) },
      { pathKind: 'file', text: withLine(saved('page'), line) },
      { text: 'Pass path: an .html file or any other single file, or a folder holding a canvas.json or an index.html.', isError: true },
    ],
    kangentic_artifact_original: withLine([
      'Saved the Original of "{{arg:name}}" (artifact n5x2c8). It is in the project, in the task\'s Artifacts view, and was not published anywhere. Its files are in .kangentic/artifacts/task/n5x2c8/original',
      'Copy them to .kangentic/drawings/task, change the copy, and save it with kangentic_artifact_save and artifactId n5x2c8. The Original itself never changes.',
    ].join('\n'), designLine),
    kangentic_artifact_list: withLine(listText, line),
    kangentic_artifact_read: [...readCases, unknownArtifact],
    kangentic_artifact_picture: [...pictureCases, unknownArtifact],
    kangentic_send_session_message: sendCases,
    kangentic_update_task: withLine(`Updated ${scenario.task ? taskLabel.toLowerCase() : `task #${namedTaskNumber}`}.`, editLine),
    kangentic_move_task: `Moved ${taskLabel.toLowerCase()}.`,
  };
}

/** The first message one scenario sends under a design, or null when the design cannot fill it. */
export function promptFor(scenario, design, designGuide) {
  if (scenario.prompt.includes('{{column_message}}') && typeof design.columnMessage !== 'string') return null;
  return scenario.prompt
    .replaceAll('{{column_message}}', design.columnMessage ?? '')
    .replaceAll('{{design_guide}}', designGuide);
}

/**
 * The order jobs run in: the first job of each wording, role and model, then the rest. Calls that
 * are shown the same tool list on the same model share a prompt cache once one has written it.
 * @returns {{ first: number[], rest: number[] }} indexes into `jobs`
 */
export function cacheOrder(jobs) {
  const seen = new Set();
  const first = [];
  const rest = [];
  jobs.forEach((job, index) => {
    const key = `${job.design.name}|${job.scenario.role}|${job.arm.model}`;
    if (seen.has(key)) rest.push(index);
    else {
      seen.add(key);
      first.push(index);
    }
  });
  return { first, rest };
}

/** The tool calls in a CLI's `--output-format stream-json` output, in order, with the stand-in server's prefix taken off. */
export function toolCallsIn(stdout) {
  const calls = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== 'assistant' || !Array.isArray(record.message?.content)) continue;
    for (const block of record.message.content) {
      if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
      calls.push({ name: block.name.startsWith(MCP_PREFIX) ? block.name.slice(MCP_PREFIX.length) : block.name, input: block.input ?? {} });
    }
  }
  return calls;
}

/** The closing `result` record of a stream: the last reply, what it cost and how it ended. */
export function resultIn(stdout) {
  const lines = String(stdout).trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record = JSON.parse(lines[index]);
      if (record?.type === 'result') {
        return {
          finalText: typeof record.result === 'string' ? record.result : '',
          costUsd: typeof record.total_cost_usd === 'number' ? record.total_cost_usd : null,
          durationMs: typeof record.duration_ms === 'number' ? record.duration_ms : null,
          turns: typeof record.num_turns === 'number' ? record.num_turns : null,
          subtype: typeof record.subtype === 'string' ? record.subtype : null,
          isError: record.is_error === true,
        };
      }
    } catch {
      // Not a JSON line.
    }
  }
  return null;
}

/** The flags one agent under test runs with: its file tools, the stand-in server and nothing else. */
export function agentArgs({ mcpConfigPath, settingsPath, model, effort, budgetUsd, systemPrompt }) {
  return [
    '--print',
    '--no-session-persistence',
    // Keeps the temp folder's name out of the system prompt, so calls share a prompt cache.
    '--exclude-dynamic-system-prompt-sections',
    '--strict-mcp-config',
    '--mcp-config', mcpConfigPath,
    '--settings', settingsPath,
    '--tools', BUILT_IN_TOOLS,
    '--allowedTools', 'mcp__kangentic',
    '--permission-mode', 'acceptEdits',
    '--permission-prompts', 'none',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', model,
    '--effort', effort,
    '--max-budget-usd', String(budgetUsd),
    ...(systemPrompt ? ['--append-system-prompt', systemPrompt] : []),
  ];
}

/** This shell's env minus the markers of the Claude session the script was started from. */
function agentEnv(baseEnv) {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) if (name.startsWith('CLAUDE')) delete env[name];
  delete env.MAX_THINKING_TOKENS;
  return env;
}

function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument ${flag}`);
    const name = flag.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) options[name] = true;
    else {
      options[name] = next;
      index += 1;
    }
  }
  return options;
}

function listOption(value) {
  return typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : null;
}

function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(root, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
}

async function mirror(options) {
  if (typeof options.out !== 'string') throw new Error('mirror needs --out <dir>');
  const configPath = typeof options['mcp-config'] === 'string'
    ? options['mcp-config']
    : path.join(PROJECT_ROOT, '.kangentic', 'data', 'preview-projects', 'project-1', '.kangentic', 'mcp-config.json');
  if (!fs.existsSync(configPath)) throw new Error(`No MCP config at ${configPath}. Start a /preview, or pass --mcp-config.`);
  const server = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers?.kangentic;
  if (!server?.url) throw new Error(`${configPath} names no kangentic server.`);
  const role = typeof options.role === 'string' ? options.role : null;
  if (role !== null && !ROLES.includes(role)) throw new Error(`Unknown role ${role}. Use one of ${ROLES.join(', ')}.`);
  // The server tells a Design agent from a task's agent by the session in the URL.
  const url = typeof options.caller === 'string' ? `${server.url.replace(/\/+$/, '')}/${options.caller}` : server.url;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'eval-design-routing', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: server.headers ?? {} } }));
  try {
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools({ cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    fs.mkdirSync(options.out, { recursive: true });
    const outPath = path.join(options.out, 'tools.json');
    const shown = { instructions: client.getInstructions() ?? '', tools };
    if (role === null) {
      fs.writeFileSync(outPath, `${JSON.stringify(shown, null, 2)}\n`);
    } else {
      // One file holds what each role is shown, so a run reads the right list per scenario.
      const existing = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : {};
      fs.writeFileSync(outPath, `${JSON.stringify({ roles: { ...(existing.roles ?? {}), [role]: shown } }, null, 2)}\n`);
    }
    console.log(`Mirrored ${tools.length} tools and ${shown.instructions.length} characters of instructions${role === null ? '' : ` as ${role}`} to ${outPath}`);
  } finally {
    await client.close();
  }
}

async function loadAppText() {
  const guide = await importTsModule(path.join(PROJECT_ROOT, 'src', 'shared', 'artifacts', 'design-guide.ts'));
  const block = await importTsModule(path.join(PROJECT_ROOT, 'src', 'main', 'artifacts', 'design-guide-block.ts'));
  const prompt = await importTsModule(path.join(PROJECT_ROOT, 'src', 'main', 'artifacts', 'design-agent-prompt.ts'));
  return { designGuide: block.designGuideBlock(guide.DEFAULT_DESIGN_GUIDE), designAgentPrompt: prompt.DESIGN_AGENT_PROMPT };
}

/**
 * The design that measures what ships: nothing is laid over the mirrored tool list, the answers
 * end on the app's own lines (`design-roles.ts`), and the column message is this repo's own
 * Design column's (`kangentic.json`). `taskEdit` is `task-edit-note.ts`, whose answer line an
 * update to a task with a running agent ends on. It needs a mirror taken per role.
 */
export function shippedDesign(roles, boardConfig, taskEdit) {
  const designColumn = (boardConfig.columns ?? []).find((column) => column.name === 'Design');
  const contract = Object.values(designColumn?.automations ?? {}).flat().find((automation) => automation?.name === 'Design contract');
  if (typeof contract?.message !== 'string') throw new Error('kangentic.json has no Design column with a "Design contract" message.');
  return {
    name: SHIPPED_DESIGN,
    columnMessage: contract.message,
    roles: {
      task_agent: {
        artifactReplyLine: roles.ARTIFACT_ROUTING_LINE,
        designSaveReplyLine: roles.DESIGN_SAVED_ROUTING_LINE,
        readReplyTail: roles.READ_ROUTING_LINE,
        sendDesignReply: roles.designSendReply('{{task}}', 'starting'),
        otherTaskSendRefusal: roles.DESIGN_SEND_REFUSALS.notYourTask('{{task}}'),
      },
      outside: {
        artifactReplyLine: roles.OUTSIDE_ARTIFACT_ROUTING_LINE,
        designSaveReplyLine: roles.OUTSIDE_DESIGN_SAVED_ROUTING_LINE,
        readReplyTail: roles.OUTSIDE_READ_ROUTING_LINE,
        sendDesignRefusal: roles.DESIGN_SEND_REFUSALS.notYourTask('{{task}}'),
        runningTaskEditReplyLine: taskEdit.editNoteReply('running', 'Design'),
      },
      unset: { sendDesignRefusal: roles.DESIGN_SEND_REFUSALS.noneSet },
      drawer: { sendRefusal: roles.DESIGN_SEND_REFUSALS.fromDesignAgent },
    },
  };
}

/**
 * A design given the shipped design's app text it does not word itself: the refusals the app
 * answers whatever the wording, and the update's answer line.
 */
export function withAppRefusal(design, shipped) {
  const APP_TEXT = {
    unset: ['sendDesignRefusal'],
    outside: ['sendDesignRefusal', 'runningTaskEditReplyLine'],
    task_agent: ['otherTaskSendRefusal'],
  };
  let filled = design;
  for (const [role, fields] of Object.entries(APP_TEXT)) {
    const own = filled.roles?.[role] ?? {};
    const missing = fields.filter((field) => typeof own[field] !== 'string');
    if (missing.length === 0) continue;
    const added = Object.fromEntries(missing.map((field) => [field, shipped.roles[role][field]]));
    filled = { ...filled, roles: { ...filled.roles, [role]: { ...own, ...added } } };
  }
  return filled;
}

async function loadShippedDesign() {
  const roles = await importTsModule(path.join(PROJECT_ROOT, 'src', 'main', 'artifacts', 'design-roles.ts'));
  const taskEdit = await importTsModule(path.join(PROJECT_ROOT, 'src', 'main', 'agent', 'commands', 'task-edit-note.ts'));
  return shippedDesign(roles, JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'kangentic.json'), 'utf8')), taskEdit);
}

async function run(options) {
  if (process.env.CI) throw new Error('Refusing to run: every job is a real agent call, and a CI variable is set.');
  for (const name of ['tools', 'out']) if (typeof options[name] !== 'string') throw new Error(`run needs --${name}`);
  const mirrored = JSON.parse(fs.readFileSync(options.tools, 'utf8'));
  const onlyDesigns = listOption(options.design);
  // With no designs file, the one design is what ships.
  const shipped = await loadShippedDesign();
  // A candidate that words no refusal of its own gets the app's, read from design-roles.ts.
  const candidates = (typeof options.designs === 'string' ? JSON.parse(fs.readFileSync(options.designs, 'utf8')) : [])
    .map((design) => withAppRefusal(design, shipped));
  const offered = [...candidates, shipped];
  const designs = offered.filter((design) => (onlyDesigns ? onlyDesigns.includes(design.name) : candidates.length === 0 || design.name !== SHIPPED_DESIGN));
  if (designs.some((design) => design.name === SHIPPED_DESIGN) && !mirrored.roles) {
    throw new Error('The shipped design reads what each role is shown. Run mirror once per role with --role.');
  }
  const onlyScenarios = listOption(options.only);
  const scenarios = SCENARIOS.filter((scenario) => !onlyScenarios || onlyScenarios.includes(scenario.id));
  const arms = (listOption(options.arms) ?? ['haiku:low']).map((arm) => {
    const [model, effort] = arm.split(':');
    if (!MODEL_IDS[model] || !effort) throw new Error(`Unknown arm ${arm}. Use model:effort, such as sonnet:medium.`);
    return { model, effort };
  });
  const runs = Number(options.runs ?? 1);
  const budgetUsd = Number(options.budget ?? 1);
  const concurrency = Number(options.concurrency ?? 3);
  const cli = typeof options.cli === 'string' ? options.cli : 'claude';
  const { designGuide, designAgentPrompt } = await loadAppText();

  const jobs = [];
  for (const design of designs) {
    for (const scenario of scenarios) {
      const prompt = promptFor(scenario, design, designGuide);
      if (prompt === null) continue;
      // Thrown here, before any call: an overlay that names a missing tool tests nothing.
      const shown = applyDesign(mirrored, design, scenario.role);
      for (const arm of arms) for (let runIndex = 1; runIndex <= runs; runIndex += 1) jobs.push({ design, scenario, prompt, shown, arm, runIndex });
    }
  }
  console.log(`${jobs.length} agent calls: ${designs.length} designs, ${scenarios.length} scenarios, ${arms.length} arms, ${runs} runs. Each stops at $${budgetUsd.toFixed(2)}, so at most $${(jobs.length * budgetUsd).toFixed(2)}.`);
  if (options.dry === true) {
    for (const job of jobs) console.log(`  ${job.design.name} | ${job.scenario.id} | ${job.arm.model}:${job.arm.effort} | run ${job.runIndex}`);
    return;
  }
  // Before any call: on Windows the default `claude` finds only the npm shim, which cannot start without a shell.
  assertCliStarts(cli);

  fs.mkdirSync(options.out, { recursive: true });
  const recordsPath = path.join(options.out, 'records.jsonl');
  const metaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-design-routing-meta-'));
  const settingsPath = path.join(metaRoot, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ advisorModel: '', autoMemoryEnabled: false }));
  let finished = 0;
  let spentUsd = 0;

  const runJob = async (job, jobIndex) => {
    const { design, scenario, prompt, shown, arm, runIndex } = job;
    const jobDirectory = path.join(metaRoot, `job-${jobIndex}`);
    fs.mkdirSync(jobDirectory);
    const specPath = path.join(jobDirectory, 'spec.json');
    const mcpConfigPath = path.join(jobDirectory, 'mcp.json');
    fs.writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: { kangentic: { type: 'stdio', command: process.execPath, args: [STUB_PATH], env: { ROUTING_STUB_SPEC: specPath } } },
    }));
    const argv = agentArgs({
      mcpConfigPath,
      settingsPath,
      model: MODEL_IDS[arm.model],
      effort: arm.effort,
      budgetUsd,
      systemPrompt: scenario.role === 'drawer' ? designAgentPrompt : null,
    });
    const outcome = await runOnce(cli, argv, prompt, agentEnv(process.env), {
      tempPrefix: 'eval-design-routing-',
      timeoutMs: RUN_TIMEOUT_MS,
      prepare: (workingDirectory) => {
        writeFiles(workingDirectory, { ...PROJECT_FILES, ...(scenario.files ?? {}) });
        const folderOf = (artifact) => path.join(workingDirectory, '.kangentic', 'artifacts', 'task', artifact.id, `v${artifact.version}`);
        for (const artifact of scenario.artifacts ?? []) {
          writeFiles(folderOf(artifact), {
            'canvas.json': `${JSON.stringify({ boards: artifact.boards }, null, 2)}\n`,
            ...Object.fromEntries(artifact.boards.map((board) => [board.file, `<!doctype html><title>${board.title}</title><main><h1>${board.title}</h1><section>Current</section><section>A1</section><section>A2</section></main>\n`])),
          });
        }
        fs.writeFileSync(specPath, JSON.stringify({ ...shown, replies: repliesFor(scenario, design, folderOf), defaultReply: 'Done.' }));
      },
    });
    removeDirectory(jobDirectory);
    const calls = toolCallsIn(outcome.stdout);
    const result = resultIn(outcome.stdout);
    const facts = factsOf(calls, result?.finalText ?? '');
    const graded = gradeScenario(scenario.expect, facts);
    const record = {
      design: design.name,
      scenario: scenario.id,
      role: scenario.role,
      model: arm.model,
      effort: arm.effort,
      run: runIndex,
      pass: graded.pass,
      failures: graded.failures,
      facts,
      calls,
      finalText: result?.finalText ?? '',
      costUsd: result?.costUsd ?? null,
      durationMs: result?.durationMs ?? Math.round(outcome.wallMs),
      turns: result?.turns ?? null,
      // A call that ran out of budget or time is not a routing answer.
      ended: result ? result.subtype : 'no-result',
      exitCode: outcome.code,
      stderr: result ? '' : outcome.stderr,
    };
    fs.appendFileSync(recordsPath, `${JSON.stringify(record)}\n`);
    finished += 1;
    spentUsd += record.costUsd ?? 0;
    console.log(`[${finished}/${jobs.length}] ${record.pass ? 'pass' : 'FAIL'} ${design.name} | ${scenario.id} | ${arm.model}:${arm.effort} | $${(record.costUsd ?? 0).toFixed(3)} | ${record.ended}${graded.failures.length > 0 ? ` | ${graded.failures.join('; ')}` : ''}`);
  };

  const runAll = async (indexes) => {
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, indexes.length) }, async () => {
      while (next < indexes.length) {
        const jobIndex = indexes[next];
        next += 1;
        await runJob(jobs[jobIndex], jobIndex);
      }
    });
    await Promise.all(workers);
  };

  try {
    // One call per wording, role and model goes first and writes the prompt cache the rest read.
    // Started together, each of the first calls would pay to write the same tool list.
    const { first, rest } = cacheOrder(jobs);
    await runAll(first);
    await runAll(rest);
  } finally {
    removeDirectory(metaRoot);
  }
  console.log(`Spent $${spentUsd.toFixed(2)}. Records: ${recordsPath}`);
  summary({ out: options.out });
}

/** Per design and arm: each scenario's passes out of its runs, and the total cost. */
export function summarize(records) {
  const groups = new Map();
  for (const record of records) {
    const key = `${record.design}|${record.model}:${record.effort}`;
    const group = groups.get(key) ?? { design: record.design, arm: `${record.model}:${record.effort}`, scenarios: new Map(), costUsd: 0, calls: 0, passed: 0 };
    const cell = group.scenarios.get(record.scenario) ?? { passed: 0, runs: 0 };
    cell.runs += 1;
    if (record.pass) cell.passed += 1;
    group.scenarios.set(record.scenario, cell);
    group.costUsd += record.costUsd ?? 0;
    group.calls += 1;
    if (record.pass) group.passed += 1;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({ ...group, scenarios: Object.fromEntries(group.scenarios) }));
}

function summary(options) {
  if (typeof options.out !== 'string') throw new Error('summary needs --out <dir>');
  const recordsPath = path.join(options.out, 'records.jsonl');
  const records = fs.readFileSync(recordsPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const rows = summarize(records);
  for (const row of rows) {
    console.log(`\n${row.design} on ${row.arm}: ${row.passed}/${row.calls} passed, $${row.costUsd.toFixed(2)}`);
    for (const [scenario, cell] of Object.entries(row.scenarios)) {
      console.log(`  ${cell.passed === cell.runs ? 'ok  ' : 'MISS'} ${scenario} ${cell.passed}/${cell.runs}`);
    }
  }
  fs.writeFileSync(path.join(options.out, 'summary.json'), `${JSON.stringify(rows, null, 2)}\n`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = parseOptions(rest);
  if (command === 'mirror') await mirror(options);
  else if (command === 'run') await run(options);
  else if (command === 'summary') summary(options);
  else throw new Error('Usage: node scripts/eval-design-routing.mjs <mirror|run|summary> [options]');
}

if (isEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
