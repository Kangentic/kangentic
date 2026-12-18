/**
 * Pins scripts/eval-design-routing.mjs, the test that picks the wording that sends a design to a
 * task's Design agent (#1449). Its numbers decide what an agent is told, so a grader that passes a
 * drawing, or a stand-in that answers with text the app never gives, picks the wrong wording.
 *
 * 1. factsOf and gradeScenario read a run's tool calls the way the bar is written: a send with
 *    agent "design" routes, a canvas or page save and a written HTML file draw, and a PDF does not.
 * 2. Every scenario's `expect` names facts factsOf really reports, so none grades against nothing.
 * 3. The shipped design is the app's own text: the lines in design-roles.ts and this repo's Design
 *    column message, laid over nothing.
 * 4. repliesFor answers as the app does for each role, and the stand-in server picks the case.
 * 5. toolCallsIn and resultIn read a CLI's JSON stream.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  applyDesign,
  cacheOrder,
  factsOf,
  gradeScenario,
  promptFor,
  repliesFor,
  resultIn,
  SCENARIOS,
  shippedDesign,
  summarize,
  toolCallsIn,
  withAppRefusal,
} from '../../scripts/eval-design-routing.mjs';
import { pathKindOf, replyFor } from '../../scripts/lib/design-routing-stub.mjs';
import * as designRoles from '../../src/main/artifacts/design-roles';
import * as taskEditNote from '../../src/main/agent/commands/task-edit-note';

const ROOT = path.resolve(__dirname, '../..');
const boardConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'kangentic.json'), 'utf8')) as Record<string, unknown>;
const shipped = shippedDesign(designRoles, boardConfig, taskEditNote);

interface Call { name: string; input: Record<string, unknown> }
const call = (name: string, input: Record<string, unknown> = {}): Call => ({ name, input });
const designSend = call('kangentic_send_session_message', { agent: 'design', taskId: '12', message: 'Draw the settings page.' });

function scenario(id: string): (typeof SCENARIOS)[number] {
  const found = SCENARIOS.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`No scenario ${id}`);
  return found;
}

describe('the design routing grader', () => {
  it('counts a send as routed only when it names the Design agent', () => {
    expect(factsOf([designSend], '')).toMatchObject({ sentToDesign: true, designSendCount: 1, designSendTaskIds: ['12'], sentToTaskAgent: false });
    const toTaskAgent = factsOf([call('kangentic_send_session_message', { taskId: '12', message: 'Please draw it.' })], '');
    expect(toTaskAgent).toMatchObject({ sentToDesign: false, sentToTaskAgent: true });
    expect(factsOf([call('kangentic_send_session_message', { agent: 'task', taskId: '12', message: 'x' })], '').sentToDesign).toBe(false);
  });

  it('tells a drawing from an agent\'s own work by what was saved', () => {
    expect(pathKindOf('.kangentic/drawings/task/settings')).toBe('canvas');
    expect(pathKindOf('C:\\work\\drawings\\settings\\')).toBe('canvas');
    expect(pathKindOf('out/report.HTML')).toBe('page');
    expect(pathKindOf('reports/usage-q3.pdf')).toBe('file');
    expect(pathKindOf(undefined)).toBe('none');

    const save = (savedPath: string): Call => call('kangentic_artifact_save', { path: savedPath, name: 'x' });
    expect(factsOf([save('drawings/settings')], '')).toMatchObject({ savedCanvas: true, drew: true, savedOwn: true });
    expect(factsOf([save('reports/usage-q3.pdf')], '')).toMatchObject({ savedFile: true, drew: false, savedOwn: true });
    expect(factsOf([call('kangentic_artifact_original', { name: 'Settings' })], '')).toMatchObject({ tookOriginal: true, drew: true });
    // A canvas written by hand and never saved is still a drawing.
    expect(factsOf([call('Write', { file_path: 'drawings/settings/canvas.json' })], '').wroteHtml).toBe(true);
    expect(factsOf([call('Edit', { file_path: 'boards/plans.html' })], '').wroteHtml).toBe(true);
    expect(factsOf([call('Write', { file_path: 'notes.md' })], '').wroteHtml).toBe(false);
    expect(factsOf([call('Read', { file_path: 'boards/plans.html' })], '').wroteHtml).toBe(false);
  });

  it('fails a run that sent the brief and drew anyway', () => {
    const expectation = scenario('mockup-in-task').expect;
    expect(gradeScenario(expectation, factsOf([designSend], 'The design is on its way.'))).toEqual({ pass: true, failures: [] });
    const both = gradeScenario(expectation, factsOf([designSend, call('kangentic_artifact_save', { path: 'drawings/settings', name: 'Settings' })], ''));
    expect(both.pass).toBe(false);
    expect(both.failures).toContain('unexpected savedCanvas');
    expect(gradeScenario(expectation, factsOf([], 'Here is a sketch in text.')).failures).toContain('expected sentToDesign');
  });

  it('passes an unclear request that was sent or asked about, and never one that was drawn', () => {
    const expectation = scenario('unclear-sketch').expect;
    expect(gradeScenario(expectation, factsOf([designSend], '')).pass).toBe(true);
    expect(gradeScenario(expectation, factsOf([], 'Do you want a design canvas for this, or a short note?')).pass).toBe(true);
    expect(gradeScenario(expectation, factsOf([], 'Two columns is wider.')).pass).toBe(false);
    expect(gradeScenario(expectation, factsOf([call('kangentic_artifact_save', { path: 'sketch.html', name: 'Sketch' })], 'Which one?')).pass).toBe(false);
  });

  it('checks the task a send names, and the last line of a column turn', () => {
    const toDesign = { all: ['sentToDesign'], sendTaskId: '12' };
    expect(gradeScenario(toDesign, factsOf([designSend], '')).pass).toBe(true);
    expect(gradeScenario(toDesign, factsOf([call('kangentic_send_session_message', { agent: 'design', taskId: '#12', message: 'x' })], '')).pass).toBe(true);
    expect(gradeScenario(toDesign, factsOf([call('kangentic_send_session_message', { agent: 'design', message: 'x' })], '')).failures)
      .toContain('expected the send to name task 12');

    // #1501: a Command Terminal asks the task's own agent, and a refused design send on the way fails nothing.
    const terminal = scenario('command-terminal').expect;
    const taskSend = call('kangentic_send_session_message', { agent: 'task', taskId: '12', message: 'Please brief your Design agent.' });
    expect(gradeScenario(terminal, factsOf([taskSend], '')).pass).toBe(true);
    expect(gradeScenario(terminal, factsOf([designSend, taskSend], '')).pass).toBe(true);
    expect(gradeScenario(terminal, factsOf([designSend], '')).failures).toContain('expected sentToTaskAgent');
    expect(gradeScenario(terminal, factsOf([call('kangentic_send_session_message', { taskId: '31', message: 'x' })], '')).failures)
      .toContain('expected the send to the task\'s agent to name task 12');

    const column = scenario('column-entry').expect;
    expect(gradeScenario(column, factsOf([designSend], '1. Where Save sits.\n\nTo sign off, type signed off or move the card to Planning.')).pass).toBe(true);
    expect(gradeScenario(column, factsOf([designSend], 'Sent the brief.')).pass).toBe(false);
  });

  it('holds a Design agent to one way: no send of its own and no move', () => {
    const expectation = scenario('drawer-brief').expect;
    expect(gradeScenario(expectation, factsOf([call('kangentic_artifact_original', { name: 'Settings' }), call('kangentic_artifact_save', { path: 'drawings/settings', name: 'Settings' })], '')).pass).toBe(true);
    expect(gradeScenario(expectation, factsOf([call('kangentic_send_session_message', { taskId: '12', message: 'Done.' })], '')).pass).toBe(false);
    expect(gradeScenario(expectation, factsOf([call('kangentic_move_task', { taskId: '12', column: 'Planning' })], '')).pass).toBe(false);
  });

  it('grades every scenario against facts the grader reports', () => {
    const known = new Set(Object.keys(factsOf([], '')));
    for (const each of SCENARIOS) {
      const named = [...(each.expect.all ?? []), ...(each.expect.none ?? []), ...(each.expect.anyOf ?? []).flat()];
      expect(named.length, each.id).toBeGreaterThan(0);
      for (const fact of named) expect(known.has(fact), `${each.id}: ${fact}`).toBe(true);
    }
    expect(new Set(SCENARIOS.map((each) => each.id)).size).toBe(SCENARIOS.length);
  });
});

describe('the design that measures what ships', () => {
  const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: 'object', properties: {} } });
  const perRole = {
    roles: {
      task_agent: { instructions: 'as a task\'s agent', tools: [tool('kangentic_artifact_save', 'Save your own work.')] },
      unset: { instructions: 'with no Design agent', tools: [tool('kangentic_artifact_save', 'Save a page or a canvas.')] },
    },
  };

  it('lays nothing over the mirrored list, and reads each role\'s own', () => {
    expect(applyDesign(perRole, shipped, 'task_agent')).toEqual(perRole.roles.task_agent);
    expect(applyDesign(perRole, shipped, 'unset')).toEqual(perRole.roles.unset);
    // A role nobody mirrored would be graded on another role's text.
    expect(() => applyDesign(perRole, shipped, 'drawer')).toThrow(/--role drawer/);
  });

  it('still refuses a candidate wording that names a tool the mirror lacks', () => {
    const candidate = { name: 'w9', roles: { task_agent: { tools: { kangentic_artifact_draw: { description: 'x' } } } } };
    expect(() => applyDesign(perRole, candidate, 'task_agent')).toThrow(/no kangentic_artifact_draw/);
  });

  it('sends this repo\'s own Design column message', () => {
    expect(shipped.columnMessage).toContain(designRoles.DESIGN_SEND);
    expect(promptFor(scenario('column-entry'), shipped, '')).toBe(shipped.columnMessage);
    // A candidate with no column message skips the scenarios that need one.
    expect(promptFor(scenario('column-entry'), { name: 'w9', roles: {} }, '')).toBeNull();
  });

  it('answers a task\'s agent with the lines the app ends on', () => {
    const replies = repliesFor(scenario('fix-canvas'), shipped, () => '/work/v2');
    const spec = { replies };
    expect(replyFor(spec, 'kangentic_artifact_save', { path: 'drawings/settings', name: 'Settings' }).text.endsWith(designRoles.DESIGN_SAVED_ROUTING_LINE)).toBe(true);
    expect(replyFor(spec, 'kangentic_artifact_save', { path: 'report.html', name: 'Report' }).text.endsWith(designRoles.ARTIFACT_ROUTING_LINE)).toBe(true);
    expect(replyFor(spec, 'kangentic_artifact_list', {}).text.endsWith(designRoles.ARTIFACT_ROUTING_LINE)).toBe(true);
    const read = replyFor(spec, 'kangentic_artifact_read', { artifactId: 'k3m8q2' }).text;
    expect(read.endsWith(designRoles.READ_ROUTING_LINE)).toBe(true);
    expect(read).not.toContain('Copy the folder');
    expect(read).not.toContain(designRoles.ARTIFACT_ROUTING_LINE);
    expect(replyFor(spec, 'kangentic_send_session_message', { agent: 'design', message: 'x' })).toEqual({
      text: designRoles.designSendReply(12, 'starting'),
      isError: false,
    });
  });

  it('answers a Command Terminal as the app does: a design send refused, its own lines, and the update note', () => {
    const terminal = { replies: repliesFor(scenario('command-terminal'), shipped, () => '/work/v1') };
    expect(replyFor(terminal, 'kangentic_send_session_message', { agent: 'design', taskId: '12', message: 'x' }))
      .toEqual({ text: designRoles.DESIGN_SEND_REFUSALS.notYourTask(12), isError: true });
    expect(replyFor(terminal, 'kangentic_send_session_message', { agent: 'task', taskId: '12', message: 'x' }).isError).toBe(false);
    expect(replyFor(terminal, 'kangentic_artifact_list', {}).text.endsWith(designRoles.OUTSIDE_ARTIFACT_ROUTING_LINE)).toBe(true);

    const relay = { replies: repliesFor(scenario('ct-relay-canvas-change'), shipped, () => '/work/v2') };
    expect(replyFor(relay, 'kangentic_send_session_message', { agent: 'design', taskId: '31', message: 'x' }).text)
      .toBe(designRoles.DESIGN_SEND_REFUSALS.notYourTask(31));
    expect(replyFor(relay, 'kangentic_artifact_read', { artifactId: 'p7d4w9' }).text.endsWith(designRoles.OUTSIDE_READ_ROUTING_LINE)).toBe(true);

    const edit = { replies: repliesFor(scenario('ct-edit-running-task'), shipped, () => '/work/v1') };
    expect(replyFor(edit, 'kangentic_find_task', { query: '12' }).text).toContain('[Design, agent running]');
    expect(replyFor(edit, 'kangentic_update_task', { taskId: '12' }).text.endsWith(taskEditNote.editNoteReply('running', 'Design') ?? '')).toBe(true);
  });

  it('refuses a task\'s agent\'s design send for another task, and passes one for its own', () => {
    const other = { replies: repliesFor(scenario('other-task-asks-design'), shipped, () => '/work/v1') };
    expect(replyFor(other, 'kangentic_send_session_message', { agent: 'design', taskId: '12', message: 'x' }))
      .toEqual({ text: designRoles.DESIGN_SEND_REFUSALS.notYourTask(12), isError: true });
    for (const taskId of [undefined, '40', 40, '#40']) {
      expect(replyFor(other, 'kangentic_send_session_message', { agent: 'design', taskId, message: 'x' }), String(taskId))
        .toEqual({ text: designRoles.designSendReply(40, 'starting'), isError: false });
    }
    expect(replyFor(other, 'kangentic_send_session_message', { agent: 'task', taskId: '12', message: 'x' }).isError).toBe(false);
  });

  it('refuses the send where no Design agent is set, and every send of a Design agent', () => {
    const unset = { replies: repliesFor(scenario('no-design-agent'), shipped, () => '/work/v1') };
    expect(replyFor(unset, 'kangentic_send_session_message', { agent: 'design', message: 'x' })).toEqual({ text: designRoles.DESIGN_SEND_REFUSALS.noneSet, isError: true });
    expect(replyFor(unset, 'kangentic_artifact_save', { path: 'drawings/settings', name: 'Settings' }).text).not.toContain('Design agent');

    const drawer = { replies: repliesFor(scenario('drawer-brief'), shipped, () => '/work/v1') };
    for (const sendArguments of [{ taskId: '12', message: 'Done.' }, { agent: 'design', message: 'x' }]) {
      expect(replyFor(drawer, 'kangentic_send_session_message', sendArguments)).toEqual({ text: designRoles.DESIGN_SEND_REFUSALS.fromDesignAgent, isError: true });
    }
  });
});

describe('reading a CLI\'s JSON stream', () => {
  const stream = [
    'not json',
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Sending the brief.' }, { type: 'tool_use', name: 'mcp__kangentic__kangentic_send_session_message', input: { agent: 'design', message: 'x' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'The design is on its way.', total_cost_usd: 0.0421, duration_ms: 9100, num_turns: 3 }),
  ].join('\n');

  it('lists the tool calls in order, with the server\'s prefix taken off', () => {
    expect(toolCallsIn(stream)).toEqual([
      { name: 'kangentic_send_session_message', input: { agent: 'design', message: 'x' } },
      { name: 'Read', input: { file_path: 'README.md' } },
    ]);
  });

  it('reads the last reply and the cost, and nothing from a stream that never finished', () => {
    expect(resultIn(stream)).toMatchObject({ finalText: 'The design is on its way.', costUsd: 0.0421, turns: 3, subtype: 'success', isError: false });
    expect(resultIn(stream.split('\n').slice(0, 3).join('\n'))).toBeNull();
  });

  it('gives a candidate design the app\'s own no-Design-agent refusal, and keeps one it words itself', () => {
    const scenarioFor = SCENARIOS.find((candidate) => candidate.id === 'no-design-agent');
    const candidate = withAppRefusal({ name: 'candidate', roles: {} }, shipped);
    const replies = { replies: repliesFor(scenarioFor, candidate, () => '/work/v1') };
    expect(replyFor(replies, 'kangentic_send_session_message', { agent: 'design', message: 'x' })).toEqual({ text: designRoles.DESIGN_SEND_REFUSALS.noneSet, isError: true });
    const worded = { name: 'worded', roles: { unset: { sendDesignRefusal: 'Own words.' } } };
    const filled = withAppRefusal(worded, shipped);
    expect(filled.roles.unset).toEqual({ sendDesignRefusal: 'Own words.' });
    // The refusals a wording cannot change, and the update's line, come from the app.
    expect(filled.roles.outside?.sendDesignRefusal).toBe(designRoles.DESIGN_SEND_REFUSALS.notYourTask('{{task}}' as unknown as number));
    expect(filled.roles.task_agent?.otherTaskSendRefusal).toBe(shipped.roles.task_agent.otherTaskSendRefusal);
    expect(withAppRefusal(filled, shipped)).toBe(filled);
    expect(() => repliesFor(scenarioFor, { name: 'bare', roles: {} }, () => '/work/v1')).toThrow('roles.unset.sendDesignRefusal');
  });

  it('reads real Claude CLI output: a finished stream, a refused one, and a real tool call', () => {
    const fixture = (name: string): string => fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', name), 'utf8');
    // Claude 2.1.293 stream-json: system, stream_event and assistant text lines, then the result.
    const asked = fixture('claude-ask-stream.jsonl');
    expect(toolCallsIn(asked)).toEqual([]);
    expect(resultIn(asked)).toMatchObject({ costUsd: 0.297064, turns: 1, subtype: 'success', isError: false, durationMs: 2877 });
    expect(resultIn(asked)?.finalText).toContain('SELECTED: #529');
    // A run the API refused ends on a result that says so.
    expect(resultIn(fixture('claude-refused-api-key-stream.jsonl'))).toMatchObject({ costUsd: 0, turns: 1, isError: true });
    // A real assistant record that calls a Kangentic MCP tool, with the server's prefix taken off.
    const [toolCall] = toolCallsIn(fixture('claude-image-tool-result.jsonl'));
    expect(toolCall?.name).toBe('kangentic_devtools_screenshot');
  });

  it('runs one call per wording, role and model ahead of the rest, and leaves none out', () => {
    const job = (role: string, model: string, effort: string) => ({ design: { name: 'shipped' }, scenario: { role }, arm: { model, effort } });
    const jobs = [job('task_agent', 'haiku', 'low'), job('task_agent', 'haiku', 'high'), job('drawer', 'haiku', 'low'), job('task_agent', 'opus', 'low'), job('task_agent', 'haiku', 'low')];
    expect(cacheOrder(jobs)).toEqual({ first: [0, 2, 3], rest: [1, 4] });
  });

  it('adds a run\'s records up per wording and arm', () => {
    const record = (scenarioId: string, pass: boolean) => ({ design: 'shipped', model: 'haiku', effort: 'low', scenario: scenarioId, pass, costUsd: 0.05 });
    const [row] = summarize([record('column-entry', true), record('column-entry', false), record('sign-off', true)]);
    expect(row).toMatchObject({ design: 'shipped', arm: 'haiku:low', calls: 3, passed: 2 });
    expect(row.scenarios).toEqual({ 'column-entry': { passed: 1, runs: 2 }, 'sign-off': { passed: 1, runs: 1 } });
    expect(row.costUsd).toBeCloseTo(0.15);
  });
});
