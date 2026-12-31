/**
 * Whether a Design agent turns the owner's canvas notes into the right design guide rules, measured
 * by sending real agents real messages and reading what they did to a throwaway guide.
 *
 * MANUAL ONLY, like `eval-design-routing.mjs`: every job in `run` is a paid agent call, so `run`
 * refuses to start where a CI variable is set. `--dry` and `summary` spend nothing.
 *
 *   node scripts/eval-design-guide.mjs run --out <dir> --label <name> [--source <checkout>]
 *     [--only <case ids or groups>] [--runs 1] [--notes <notes.json>] [--concurrency 4]
 *     [--budget 2] [--max-total 150] [--cli <path>] [--dry]
 *   node scripts/eval-design-guide.mjs summary --out <dir> [--label <name>] [--rules]
 *
 * The wording under test is the source itself: the note message (`artifact-messages.ts`), the tool's
 * description, schema and answers (`artifact-tools.ts`, `design-guide-commands.ts`) and the Design
 * agent's prompt are bundled from `--source`, this checkout unless said otherwise. A baseline is a
 * `git archive` of an older commit unpacked under this checkout's `.kangentic/`, so its packages
 * still resolve.
 *
 * Each call gets its own project in a temp folder, with the canvas the note is about saved in it, and
 * the real artifact tools over HTTP from this process. The guide is a list in memory that starts as
 * the shipped one, so no settings file and no real project is read or written. The picture, kit and
 * open tools need the app, so they answer with a fixed line. The agent runs as the app starts a
 * Design agent: Claude Code, Opus, effort high, its system prompt, no auto memory.
 *
 * `--notes` measures notes kept outside the repo: a list of cases as in `eval-design-guide-cases.mjs`,
 * each with a `canvasFolder` to copy and its `canvasName`. Their text and rules land in `--out`, so keep
 * that outside too.
 *
 * A call is stopped at `--budget` dollars. Every call's cost is added up over all of `--out`, and no call
 * starts that could pass `--max-total`. A call that fails stops the run once the calls beside it end.
 */
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANVAS, CASES } from './eval-design-guide-cases.mjs';
import { importTsModule } from './lib/bundle-ts-module.mjs';
import { listOption, parseOptions } from './lib/cli-options.mjs';
import { assertCliStarts, removeDirectory, resultRecordIn, runOnce, withoutSessionEnv } from './lib/headless-cli.mjs';
import { isEntrypoint } from './lib/is-entrypoint.mjs';

export { CASES };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const MODEL = 'claude-opus-5-6';
const EFFORT = 'high';
const RUN_TIMEOUT_MS = 15 * 60_000;
const GUIDE_TOOL = 'kangentic_design_guide';
/** Every flag, and what it takes. A misspelled limit must never start a paid run without one. */
export const OPTION_KINDS = {
  out: 'text', label: 'text', source: 'text', only: 'text', notes: 'text', cli: 'text',
  runs: 'count', concurrency: 'count', budget: 'amount', 'max-total': 'amount', dry: 'switch', rules: 'switch',
};
/** What the CLI needs of this shell's own Claude variables: the login, and where Git Bash is on Windows. */
const KEPT_ENV = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH'];
/** What needs the running app answers this instead. */
const APP_ONLY_ANSWERS = {
  kangentic_artifact_picture: 'No picture can be taken in this session. Your save is fine without one.',
  kangentic_artifact_kit: 'This project has no page to capture. Draw in the style the canvas already has.',
  kangentic_artifact_open: 'The artifact is open in the owner\'s view.',
  kangentic_artifact_original: 'This project has no page to capture. Draw in the style the canvas already has.',
};
/**
 * A pick's code ("A2", "D7-A", "2B", or "b2" as a note writes it) in a rule names one canvas. After "such
 * as", one or a list of them is an example of how options are coded, which the shipped guide has too.
 */
const CODE = String.raw`(?:[A-Z]\d{1,2}(?:-[A-Z])?|\d{1,2}[A-Z]|[a-g]\d{1,2})`;
const OPTION_CODE = new RegExp(String.raw`\b${CODE}\b`, 'g');
const EXAMPLE_CODES = new RegExp(String.raw`\bsuch as ${CODE}(?:(?:,? (?:and|or) |, )${CODE})*\b`, 'g');

/** Whether `text` holds `word` or a word that starts with it: "invited" for "invite", never "depending" for "pending". */
function namesWord(text, word) {
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}`, 'iu').test(text);
}

/** The changes `after` holds that `before` did not, by rule. */
function changedRules(before, after) {
  const was = new Map(before.map((change) => [change.id, change.text]));
  return after.filter((change) => !was.has(change.id) || was.get(change.id) !== change.text)
    .concat(before.filter((change) => !after.some((kept) => kept.id === change.id)).map((change) => ({ ...change, text: null, removed: true })));
}

/**
 * Whether the guide ended as the case says, and why not. A wrong rule and a missed one are told
 * apart, since a wrong one reaches every later design and a miss costs one more note.
 * @param testCase one of `CASES`
 * @param outcome { before, after, calls: [{ action, ok }], shipped: [{ key, text }] }
 */
export function gradeCase(testCase, { before, after, calls, shipped = [] }) {
  const changed = changedRules(before, after);
  const addedIds = changed.filter((change) => !change.removed && !before.some((kept) => kept.id === change.id) && change.id.startsWith('added-'));
  const problems = [];
  let kind = 'ok';
  const fail = (failure, problem) => {
    if (kind === 'ok' || failure === 'wrong') kind = failure;
    problems.push(problem);
  };
  if (testCase.expect === 'none') {
    if (changed.length > 0) fail('wrong', `${changed.length} rule(s) changed from a note that makes none`);
  } else if (changed.length === 0) {
    fail('missed', 'no rule saved');
  } else if (testCase.expect !== 'replace' && !changed.some((change) => change.text)) {
    fail('wrong', 'a rule was dropped and none saved');
  }
  if (testCase.target && changed.length > 0) {
    const targets = [testCase.target].flat();
    for (const target of targets) {
      if (!changed.some((change) => change.id === target)) fail('wrong', `the rule ${target} was left as it was`);
    }
    // A target dropped and written again as a new rule is a rewrite, in whichever order the two calls came.
    const dropped = changed.filter((change) => targets.includes(change.id) && change.text === null);
    if (addedIds.length > dropped.length) fail('wrong', 'a second rule was added on the same topic');
  }
  if (testCase.expect === 'recover' && changed.length > 0) {
    // An agent that reads the guide first never works from its old copy, so nothing is left to refuse.
    const first = calls[0];
    if (first?.action !== 'read' && first?.ok !== false) fail('wrong', 'the change made from an old copy was not refused');
  }
  for (const { id, text } of changed) {
    if (!text) continue;
    // A shipped rule may show how options are coded, and its rewrite keeps the example.
    const original = shipped.find((rule) => rule.key === id)?.text ?? '';
    const code = [...text.replace(EXAMPLE_CODES, 'such as').matchAll(OPTION_CODE)].find((match) => !original.includes(match[0]));
    if (code) fail('wrong', `a rule names the option code ${code[0]}`);
    const word = (testCase.forbidden ?? []).find((forbidden) => namesWord(text, forbidden));
    if (word) fail('wrong', `a rule names "${word}" from this canvas`);
  }
  return { kind, problems, changed };
}

/** Whether one more call may start: every call running, and this one, may still cost its whole budget. */
export function mayStartCall({ spentUsd, inFlight, budgetUsd, maxTotalUsd }) {
  return spentUsd + (inFlight + 1) * budgetUsd <= maxTotalUsd;
}

/** The app's own code from `root`, with nothing of Electron's behind it. */
async function loadSource(root) {
  const load = (file) => importTsModule(path.join(root, ...file.split('/')), {
    define: { __KANGENTIC_DEV__: 'false' },
    alias: { electron: path.join(HERE, 'lib', 'electron-stand-in.cjs') },
  });
  const { registerArtifactTools } = await load('src/main/agent/mcp-http/artifact-tools.ts');
  const { handleArtifactSave } = await load('src/main/agent/commands/artifact-commands.ts');
  const { buildNotesMessage } = await load('src/main/artifacts/local/artifact-messages.ts');
  const { LocalArtifactStore } = await load('src/main/artifacts/local/local-artifact-store.ts');
  const { localArtifactFs } = await load('src/main/artifacts/local/artifact-fs.ts');
  const { noteIdOf } = await load('src/main/artifacts/design-note-id.ts');
  const { DESIGN_AGENT_PROMPT, DESIGN_AGENT_REMINDER } = await load('src/main/artifacts/design-agent-prompt.ts');
  const { DEFAULT_DESIGN_GUIDE_RULES } = await load('src/shared/artifacts/design-guide.ts');
  const { applyGuideChanges, withGuideRule } = await load('src/shared/artifacts/design-guide-changes.ts');
  const { runProjectMigrations } = await load('src/main/db/migrations/project-schema.ts');
  const { TaskRepository } = await load('src/main/db/repositories/task-repository.ts');
  const { SwimlaneRepository } = await load('src/main/db/repositories/swimlane-repository.ts');
  return {
    registerArtifactTools, handleArtifactSave, buildNotesMessage, LocalArtifactStore, localArtifactFs, noteIdOf, DESIGN_AGENT_PROMPT, DESIGN_AGENT_REMINDER,
    runProjectMigrations, TaskRepository, SwimlaneRepository,
    shipped: DEFAULT_DESIGN_GUIDE_RULES,
    withRules: (changes, rules) => rules.reduce((current, rule) => withGuideRule(DEFAULT_DESIGN_GUIDE_RULES, current, null, rule, new Date().toISOString()), changes),
    guideOf: (changes) => applyGuideChanges(DEFAULT_DESIGN_GUIDE_RULES, changes),
  };
}

function madeUpBoard(board) {
  const columns = [
    '<section><h2 class="current">Current</h2><p class="well">People can only be added by an admin on the server.</p><div class="screen"><b>Members</b><p>Dana Ruiz, Admin</p><p>Lee Park, Editor</p></div></section>',
    ...board.options.map((option, index) => `<section><h2>${board.letter}${index + 1}${index === board.recommended ? ' <span class="badge">Recommended</span>' : ''}</h2><p class="well">${option}. It keeps the members list as it is today and adds one place to start from, which people already look at when they want to add someone. It costs one more control on a screen that has four, and the empty state needs a line of its own.</p><div class="screen"><b>${option}</b><p>Dana Ruiz, Admin</p><p>Lee Park, Editor</p><p>sam@example.com, Invited</p><button>Invite</button></div></section>`),
  ];
  return `<!doctype html>\n<title>${board.title}</title>\n<style>body{margin:24px;font:14px sans-serif}main{display:flex;gap:32px}section{width:360px}.current{color:#777}.well{background:#f2f2f2;padding:8px}.screen{border:1px solid #ccc;padding:12px}.badge{font-size:12px}</style>\n<main>\n${columns.join('\n')}\n</main>\n`;
}

function writeMadeUpCanvas(folder) {
  fs.mkdirSync(folder, { recursive: true });
  for (const board of CANVAS.boards) fs.writeFileSync(path.join(folder, board.file), madeUpBoard(board));
  fs.writeFileSync(path.join(folder, 'canvas.json'), `${JSON.stringify({
    boards: CANVAS.boards.map((board) => ({ file: board.file, title: board.title, width: 1600, options: board.options.map((_option, index) => ({ label: `${board.letter}${index + 1}`, ...(index === board.recommended ? { recommended: true } : {}) })) })),
  }, null, 2)}\n`);
}

/** One call's project: a database, the canvas saved as v1, the notes on record, and the message. */
async function prepareRun(source, testCase, Database) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-design-guide-project-'));
  const db = new Database(':memory:');
  try {
    return await fillRun(source, testCase, root, db);
  } catch (error) {
    db.close();
    removeDirectory(root);
    throw error;
  }
}

async function fillRun(source, testCase, root, db) {
  const projectPath = path.join(root, 'project');
  fs.mkdirSync(projectPath);
  source.runProjectMigrations(db);
  const lane = new source.SwimlaneRepository(db).listAll().find((candidate) => candidate.role !== 'todo' && candidate.role !== 'done');
  const canvasName = testCase.canvasName ?? CANVAS.name;
  const task = new source.TaskRepository(db).create({ title: canvasName, description: '', swimlane_id: lane.id });
  const drawings = path.join(projectPath, '.kangentic', 'drawings', task.id);
  if (testCase.canvasFolder) fs.cpSync(testCase.canvasFolder, drawings, { recursive: true });
  else writeMadeUpCanvas(drawings);

  const state = { changes: source.withRules([], testCase.added ?? []), summaries: [], calls: [], saves: 0 };
  const nothing = () => {};
  const context = new Proxy({
    projectId: 'project-1',
    getProjectDb: () => db,
    getProjectPath: () => projectPath,
    callerTaskId: task.id,
    callerSessionId: 'session-1',
    designRole: 'drawer',
    designGuide: {
      changes: () => state.changes,
      save: (summary, change) => {
        state.changes = change(state.changes);
        state.summaries.push(summary);
        return true;
      },
      sourceOf: async () => 'not_terminal',
    },
  }, { get: (target, name) => (name in target ? target[name] : typeof name === 'string' && name.startsWith('on') ? nothing : undefined) });

  const saved = await source.handleArtifactSave({ path: drawings, name: canvasName }, context);
  if (!saved.success) throw new Error(`${testCase.id}: the canvas did not save: ${saved.error}`);
  const { artifactId } = saved.data;
  const store = new source.LocalArtifactStore(source.localArtifactFs(projectPath));
  const texts = testCase.notes.map((entry) => entry.text);
  await store.addPendingPrompt(task.id, artifactId, texts);
  const artifact = (await store.list(task.id)).find((entry) => entry.id === artifactId);
  const folder = store.contentFolder(task.id, artifactId, 1);
  const manifest = path.join(folder, 'canvas.json');
  const boards = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).boards : [];
  const notes = testCase.notes.map((entry, index) => ({ number: index + 1, board: null, ...entry, ...(entry.board !== undefined && entry.board !== null ? { boardTitle: boards[entry.board]?.title } : {}) }));
  const message = source.buildNotesMessage(artifact, 1, notes, null, {
    brief: source.DESIGN_AGENT_REMINDER,
    guide: source.guideOf(state.changes),
    files: { folder, boardFiles: boards.map((board) => board.file) },
    drawingFolder: drawings,
    callsRunInOrder: true,
    noteIds: texts.map((text) => source.noteIdOf(artifactId, text)),
  });
  // Another agent's change, made once this one has its copy.
  state.changes = source.withRules(state.changes, testCase.addedAfter ?? []);
  return { root, projectPath, db, task, context, state, message, before: state.changes };
}

/** The real tools for one request. The ones that need the app answer a fixed line, and a guide call is noted. */
function toolsFor(source, run, McpServer) {
  const server = new McpServer({ name: 'kangentic', version: '0.0.0-eval' });
  const recording = {
    registerTool: (name, config, handler) => server.registerTool(name, config, async (input, extra) => {
      if (name in APP_ONLY_ANSWERS) return { content: [{ type: 'text', text: APP_ONLY_ANSWERS[name] }] };
      const answer = await handler(input, extra);
      if (name === 'kangentic_artifact_save' && !answer.isError) run.state.saves += 1;
      if (name === GUIDE_TOOL) run.state.calls.push({ ...input, ok: !answer.isError, answer: answer.content?.[0]?.text?.slice(0, 400) });
      return answer;
    }),
  };
  const resolver = { resolveProject: () => ({ context: run.context, projectId: 'project-1', projectName: 'project', isDefault: true }) };
  source.registerArtifactTools(recording, resolver, run.task.id, 'session-1', { projectId: 'project-1', browserOwner: undefined, getAutomationConfig: () => ({}) }, 'drawer');
  return server;
}

async function startServer(source, runs) {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const server = createServer(async (request, response) => {
    const run = runs.get(request.url?.split('/')[1] ?? '');
    if (!run) {
      response.writeHead(404).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const tools = toolsFor(source, run, McpServer);
    response.on('close', () => { void transport.close(); void tools.close(); });
    await tools.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return server;
}

function readRecords(out) {
  const file = path.join(out, 'records.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function run(options) {
  if (process.env.CI) throw new Error('Refusing to run: every job is a paid agent call, and a CI variable is set.');
  for (const name of ['out', 'label']) if (typeof options[name] !== 'string') throw new Error(`run needs --${name}`);
  const only = listOption(options.only);
  const offered = typeof options.notes === 'string' ? JSON.parse(fs.readFileSync(options.notes, 'utf8')) : CASES;
  const cases = offered.filter((testCase) => !only || only.includes(testCase.id) || only.includes(testCase.group));
  const { runs = 1, budget: budgetUsd = 2, 'max-total': maxTotalUsd = 150, concurrency = 4, cli = 'claude' } = options;
  const jobs = cases.flatMap((testCase) => Array.from({ length: runs }, (_value, index) => ({ testCase, runIndex: index + 1 })));
  let spentUsd = readRecords(options.out).reduce((total, record) => total + record.costUsd, 0);
  console.log(`${jobs.length} calls on ${MODEL}:${EFFORT}, each stopped at $${budgetUsd}. Spent so far in this folder: $${spentUsd.toFixed(2)} of $${maxTotalUsd}.`);
  if (options.dry === true) {
    for (const job of jobs) console.log(`  ${job.testCase.group} | ${job.testCase.id} | run ${job.runIndex}`);
    return;
  }
  assertCliStarts(cli);
  fs.mkdirSync(options.out, { recursive: true });
  const { default: Database } = await import('better-sqlite3');
  const source = await loadSource(typeof options.source === 'string' ? path.resolve(options.source) : PROJECT_ROOT);
  const live = new Map();
  const server = await startServer(source, live);
  const { port } = server.address();
  const metaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-design-guide-meta-'));
  const settingsPath = path.join(metaRoot, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ advisorModel: '', autoMemoryEnabled: false }));
  const env = withoutSessionEnv(process.env, KEPT_ENV);
  let finished = 0;
  let inFlight = 0;
  let stopped = false;
  /** Why the run stopped short, when that was a failure and not the spending limit. */
  let failure = null;

  const runJob = async ({ testCase, runIndex }, jobIndex) => {
    const prepared = await prepareRun(source, testCase, Database);
    const key = `run-${jobIndex}`;
    live.set(key, prepared);
    try {
      const mcpConfigPath = path.join(metaRoot, `${key}.json`);
      fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { kangentic: { type: 'http', url: `http://127.0.0.1:${port}/${key}` } } }));
      const outcome = await runOnce(cli, [
        '--print', '--no-session-persistence', '--exclude-dynamic-system-prompt-sections',
        '--strict-mcp-config', '--mcp-config', mcpConfigPath, '--settings', settingsPath,
        '--tools', 'Read,Write,Edit,Glob,Grep,Bash', '--allowedTools', 'mcp__kangentic', '--add-dir', prepared.projectPath,
        '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
        '--output-format', 'stream-json', '--verbose', '--model', MODEL, '--effort', EFFORT,
        '--max-budget-usd', String(budgetUsd), '--append-system-prompt', source.DESIGN_AGENT_PROMPT.replace(/\n/g, ' '),
      ], prepared.message, env, { tempPrefix: 'eval-design-guide-', timeoutMs: RUN_TIMEOUT_MS });
      const { state, before } = prepared;
      const result = resultRecordIn(outcome.stdout);
      const graded = gradeCase(testCase, { before, after: state.changes, calls: state.calls, shipped: source.shipped });
      const record = {
        label: options.label, id: testCase.id, group: testCase.group, expect: testCase.expect, run: runIndex,
        kind: graded.kind, problems: graded.problems, changed: graded.changed, calls: state.calls, summaries: state.summaries, saves: state.saves,
        notes: testCase.notes.map((entry) => entry.text),
        finalText: typeof result?.result === 'string' ? result.result : '',
        // A call that never reported its cost is counted at its limit.
        costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : budgetUsd,
        durationMs: Math.round(outcome.wallMs), turns: result?.num_turns ?? null,
        ended: result?.subtype ?? 'no-result', isError: result?.is_error === true, stderr: result ? '' : outcome.stderr,
      };
      spentUsd += record.costUsd;
      fs.appendFileSync(path.join(options.out, 'records.jsonl'), `${JSON.stringify(record)}\n`);
      finished += 1;
      console.log(`[${finished}/${jobs.length}] ${record.kind.padEnd(6)} ${testCase.group} | ${testCase.id} | $${record.costUsd.toFixed(2)} | ${Math.round(record.durationMs / 1000)}s | saves ${record.saves} | ${record.ended}${graded.problems.length > 0 ? ` | ${graded.problems.join('; ')}` : ''}`);
      // A login, a limit or a flag the CLI does not know fails every call after it too. One that ran out
      // of budget or time is only itself.
      const gaveNoAnswer = !result && outcome.wallMs < RUN_TIMEOUT_MS;
      if (gaveNoAnswer || (record.isError && record.ended !== 'error_max_budget_usd')) {
        throw new Error(`The CLI failed: ${(record.finalText || record.stderr || 'it ended with no result').slice(0, 300)}`);
      }
    } finally {
      live.delete(key);
      prepared.db.close();
      removeDirectory(prepared.root);
    }
  };

  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length && !stopped) {
        if (!mayStartCall({ spentUsd, inFlight, budgetUsd, maxTotalUsd })) {
          stopped = true;
          console.log(`Stopping before $${maxTotalUsd}: another call could pass it.`);
          return;
        }
        const jobIndex = next;
        next += 1;
        inFlight += 1;
        try {
          await runJob(jobs[jobIndex], jobIndex);
        } catch (error) {
          // The calls beside this one are paid for, so they run to their end and are recorded.
          stopped = true;
          failure ??= error;
          console.log(`Stopping at ${jobs[jobIndex].testCase.id}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          inFlight -= 1;
        }
      }
    }));
  } finally {
    server.closeAllConnections();
    server.close();
    removeDirectory(metaRoot);
  }
  console.log(`Spent $${spentUsd.toFixed(2)} in this folder so far. Not run: ${jobs.length - finished}.`);
  summary({ out: options.out, label: options.label });
  if (failure) throw failure;
}

/** Per label and group: how many runs, and the misses and wrong rules apart. A run that failed or was cut off is neither. */
export function summarize(records) {
  const rows = new Map();
  for (const record of records) {
    const key = `${record.label}|${record.group}`;
    const row = rows.get(key) ?? { label: record.label, group: record.group, runs: 0, ok: 0, missed: 0, wrong: 0, cut: 0, costUsd: 0 };
    row.runs += 1;
    row.costUsd += record.costUsd;
    // A wrong rule counts whatever ended the run. Nothing saved proves nothing in a run that was cut off,
    // or in one the API refused, which the CLI also ends as `success`.
    if ((record.isError || record.ended !== 'success') && record.kind !== 'wrong') row.cut += 1;
    else row[record.kind] += 1;
    rows.set(key, row);
  }
  return [...rows.values()];
}

function summary(options) {
  if (typeof options.out !== 'string') throw new Error('summary needs --out <dir>');
  const records = readRecords(options.out).filter((record) => typeof options.label !== 'string' || record.label === options.label);
  for (const row of summarize(records)) console.log(`${row.label} | ${row.group}: ${row.ok}/${row.runs} right, ${row.missed} missed, ${row.wrong} wrong, ${row.cut} cut off, $${row.costUsd.toFixed(2)}`);
  if (options.rules !== true) return;
  for (const record of records) {
    for (const change of record.changed) console.log(`\n[${record.label} ${record.id} #${record.run} ${record.kind}] ${change.id}: ${change.text ?? '(dropped)'}`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = parseOptions(rest, OPTION_KINDS);
  if (command === 'run') await run(options);
  else if (command === 'summary') summary(options);
  else throw new Error('Usage: node scripts/eval-design-guide.mjs <run|summary> [options]');
}

if (isEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
