/**
 * The field catalog, and the prompt generated from it.
 *
 * These pin the properties that make the catalog worth having: that the prompt
 * table is GENERATED from it (so a new field cannot arrive undocumented or
 * unreadable), that a column carrying no signal is stated once rather than on
 * every row, and that the prompt is laid out for its own length.
 */

import { describe, it, expect } from 'vitest';
import {
  KNOWLEDGE_GRAPH_TASK_FIELDS,
  type KnowledgeGraphTaskFacts,
} from '../../src/shared/retrieval/knowledge-graph-task-fields';
import { buildAnswerPrompt, buildFollowUpPrompt, formatCodePassages, formatRelatedWork } from '../../src/main/retrieval/answer-prompt';
import {
  buildAnswerTaskTable,
  formatTaskFieldGlossary,
  formatTaskTable,
  summarizeTaskTable,
} from '../../src/main/retrieval/answer-tasks';
import type { KnowledgeGraphNode, KnowledgeGraphProjection } from '../../src/shared/types';
import { englishText } from '../../src/shared/i18n/english';

function node(overrides: Partial<KnowledgeGraphNode> & { docKey: string }): KnowledgeGraphNode {
  return {
    x: 0, y: 0, z: 0,
    chunkCount: 10,
    title: 'A task',
    sessionId: `session-${overrides.docKey}`,
    taskId: null,
    displayId: null,
    agent: null,
    model: null,
    effort: null,
    durationMs: null,
    costUsd: null,
    tokens: null,
    lastActivityMs: null,
    outcome: null,
    clusters: { coarse: 0, balanced: 0, fine: 0 },
    ...overrides,
  };
}

function projection(nodes: KnowledgeGraphNode[]): KnowledgeGraphProjection {
  return {
    nodes,
    edges: [],
    clusterings: [{
      granularity: 'balanced',
      regions: [{ id: 0, label: 'terminal / pty', size: nodes.length, x: 0, y: 0, z: 0 }],
    }],
  } as unknown as KnowledgeGraphProjection;
}

describe('the prompt table is generated from the catalog', () => {
  it('carries every catalog field as a column, in catalog order', () => {
    // The property that makes adding a field one edit. The header used to be a
    // string literal beside eleven hand-written cell expressions, and that is
    // exactly how eleven columns went into the prompt while four came out on
    // the wire. The ticket is the ref column, so it is not repeated.
    const header = formatTaskTable(buildAnswerTaskTable(projection([
      node({ docKey: 'a', taskId: 't1' }),
    ]), 'balanced')).split('\n')[0];
    expect(header.split('|')).toEqual([
      'ref', 'task', ...KNOWLEDGE_GRAPH_TASK_FIELDS.filter((field) => field.key !== 'ticket').map((field) => field.key),
    ]);
  });

  it('leads each row with its ticket, and never an undefined one', () => {
    const table = buildAnswerTaskTable(projection([
      node({ docKey: 'a', taskId: 't1', displayId: 529, costUsd: 2 }),
      node({ docKey: 'b', taskId: 't2', displayId: null, costUsd: 1 }),
    ]), 'balanced');
    const refs = formatTaskTable(table).split('\n').slice(1).map((line) => line.split('|')[0]);
    // A task with no ticket is named by its position instead.
    expect(refs).toEqual(['#529', 'C2']);
    expect(refs.join('')).not.toMatch(/undefined|null/);
  });

  it('glosses the ref as the way to name a task, and never the retired T refs', () => {
    const glossary = formatTaskFieldGlossary();
    expect(glossary).toMatch(/^ref - .*#529/m);
    expect(glossary).not.toMatch(/\bT ref\b|\bT\d/);
  });

  it('leaves the Conversations cell empty when the count was never recorded, and still prints a recorded zero', () => {
    // The cell used to read `facts.sessions ?? 0`, so a task with no count read
    // as a task that ran no conversations, while its display read as unknown.
    const conversations = KNOWLEDGE_GRAPH_TASK_FIELDS.find((field) => field.key === 'sessions');
    if (!conversations) throw new Error('the catalog has no sessions field');
    const neverRecorded = {} as KnowledgeGraphTaskFacts;
    const explicitlyNull = { sessions: null } as unknown as KnowledgeGraphTaskFacts;
    const recordedZero = { sessions: 0 } as KnowledgeGraphTaskFacts;

    expect(conversations.cell(neverRecorded)).toBe('');
    expect(conversations.cell(explicitlyNull)).toBe('');
    // The cell and the display agree about what is unknown.
    expect(conversations.display(neverRecorded)).toBeNull();
    expect(conversations.display(explicitlyNull)).toBeNull();
    // A count of zero was recorded, so it is a number and not a hole.
    expect(conversations.cell(recordedZero)).toBe('0');
    expect(conversations.display(recordedZero)).toBe('0');
  });

  it('shows a pull request as "PR 417 merged", the state translatable and an unknown one as stored', () => {
    const pullRequest = KNOWLEDGE_GRAPH_TASK_FIELDS.find((field) => field.key === 'pr');
    if (!pullRequest) throw new Error('the catalog has no pr field');
    const displayOf = (prNumber: number | null, prState: string | null): string | null => {
      const text = pullRequest.display({ prNumber, prState } as KnowledgeGraphTaskFacts);
      return text === null ? null : englishText(text);
    };

    expect(displayOf(null, 'merged')).toBeNull();
    expect(displayOf(417, null)).toBe('PR 417');
    for (const state of ['open', 'draft', 'merged', 'closed']) {
      expect(displayOf(417, state)).toBe(`PR 417 ${state}`);
      // The display and the agent's cell read the same in English.
      expect(displayOf(417, state)).toBe(pullRequest.cell({ prNumber: 417, prState: state } as KnowledgeGraphTaskFacts));
    }
    // A state outside the four the connectors normalize to prints as stored.
    expect(displayOf(417, 'queued')).toBe('PR 417 queued');
    // A PR number is an identifier, so no locale groups its digits.
    expect(displayOf(1417, 'merged')).toBe('PR 1417 merged');
  });

  it('survives a facts object with holes in it', () => {
    // The wire does not have to match the type: an answer in flight across a
    // reload, or a detached window's older payload, arrives missing fields. A
    // `=== null` guard let one through and printed `#undefined` at the user.
    const holed = {} as KnowledgeGraphTaskFacts;
    for (const field of KNOWLEDGE_GRAPH_TASK_FIELDS) {
      expect(() => field.cell(holed)).not.toThrow();
      expect(() => field.display(holed)).not.toThrow();
      expect(field.cell(holed)).not.toContain('undefined');
      expect(field.display(holed) ?? '').not.toContain('undefined');
    }
  });
});

describe('the computed summary', () => {
  function tableOf(nodes: KnowledgeGraphNode[]) {
    return buildAnswerTaskTable(projection(nodes), 'balanced');
  }

  it('states a total that AGREES with the rows it summarizes', () => {
    // The measured failure this exists for: asked for total spend, the agent
    // summed 350 rows and answered $14,860.99 against a true $17,117.60 - 13%
    // wrong and completely confident. A summary carrying a total that disagrees
    // with its own table would be strictly worse than no summary, because the
    // agent would now be confidently wrong on our authority instead of its own.
    const nodes = [
      node({ docKey: 'a', taskId: 't1', costUsd: 10.5 }),
      node({ docKey: 'b', taskId: 't2', costUsd: 90.25 }),
      node({ docKey: 'c', taskId: 't3', costUsd: null }),
    ];
    const table = tableOf(nodes);
    const summary = summarizeTaskTable(table);
    const rowTotal = table.rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);

    expect(rowTotal).toBeCloseTo(100.75, 2);
    // Bare, matching the column's own format - the summary and the table have
    // to be readable as the same units or the agent has to reconcile them.
    expect(summary).toContain('cost_usd: total 100.75');
    // A metric NOTHING recorded reports no total at all rather than "total 0",
    // which would turn "never measured" into "measured as free" in the one
    // place the agent is being told to trust our arithmetic over its own.
    expect(summary).not.toMatch(/duration: total/);
  });

  it('names the corpus size, so a subset can never pass as the whole board', () => {
    const table = tableOf([
      node({ docKey: 'a', taskId: 't1' }),
      node({ docKey: 'b', taskId: 't2' }),
    ]);
    expect(summarizeTaskTable(table)).toContain('tasks: 2');
  });

  it('collapses a field that never varies, and drops its column', () => {
    // Measured on the real index: `agent` has ONE distinct value across 350
    // tasks, so the table spent 4,200 characters repeating "Claude Code".
    const nodes = [
      node({ docKey: 'a', taskId: 't1', agent: 'Claude Code', costUsd: 1 }),
      node({ docKey: 'b', taskId: 't2', agent: 'Claude Code', costUsd: 2 }),
    ];
    const table = tableOf(nodes);
    expect(summarizeTaskTable(table)).toContain('agent: Claude Code for all 2');
    // Stated once above, so it is not repeated per row below.
    expect(formatTaskTable(table).split('\n')[0]).not.toContain('agent');
  });

  it('keeps a field that DOES vary in the table', () => {
    const table = tableOf([
      node({ docKey: 'a', taskId: 't1', agent: 'Claude Code' }),
      node({ docKey: 'b', taskId: 't2', agent: 'Codex' }),
    ]);
    expect(formatTaskTable(table).split('\n')[0]).toContain('agent');
  });

  it('never loses the ticket, however uniform the board looks', () => {
    // Identity is how a row is NAMED. A one-task project would otherwise lose
    // the number the question asks about.
    const table = tableOf([node({ docKey: 'a', taskId: 't1', displayId: 529 })]);
    expect(formatTaskTable(table).split('\n')[1].startsWith('#529|')).toBe(true);
  });

  it('names the rare values of a dimension by ref', () => {
    // "Which tasks are still in progress" is answerable from the summary alone
    // when the answer is three rows out of hundreds, which is the real shape of
    // this board: 347 done against 3 active.
    const nodes = [
      node({ docKey: 'a', taskId: 't1', outcome: 'done', costUsd: 9 }),
      node({ docKey: 'b', taskId: 't2', outcome: 'done', costUsd: 8 }),
      node({ docKey: 'c', taskId: 't3', outcome: 'done', costUsd: 7 }),
      node({ docKey: 'd', taskId: 't4', outcome: 'done', costUsd: 6 }),
      node({ docKey: 'e', taskId: 't5', outcome: 'done', costUsd: 5 }),
      node({ docKey: 'f', taskId: 't6', displayId: 606, outcome: 'active', costUsd: 4 }),
    ];
    const summary = summarizeTaskTable(tableOf(nodes));
    expect(summary).toContain('done 5');
    expect(summary).toMatch(/active \(#606\)/);
  });

  it('ranks a measure so a superlative is a lookup, not a scan', () => {
    const nodes = [
      node({ docKey: 'a', taskId: 't1', displayId: 11, costUsd: 5 }),
      node({ docKey: 'b', taskId: 't2', displayId: 22, costUsd: 500 }),
      node({ docKey: 'c', taskId: 't3', displayId: 33, costUsd: 50 }),
    ];
    // The summary names the ranking by the same refs the table uses, so the
    // priciest is stated rather than left to a scan.
    expect(summarizeTaskTable(tableOf(nodes))).toContain('highest first #22 #33 #11');
  });

  it('says so plainly when there is nothing to summarize', () => {
    expect(summarizeTaskTable(tableOf([]))).toContain('No tasks');
  });
});

describe('the prompt is built for its own length', () => {
  const related = [{
    ref: '#529', title: 'Memory graph', strength: 1, matches: 12,
    firstMs: Date.UTC(2026, 7, 1), lastMs: Date.UTC(2026, 8, 20), passage: 'we lit the related set',
    facts: {
      displayId: 529, sessions: 3, costUsd: 136.74, durationMs: 280_740_000, tokens: null,
      outcome: 'active' as const, lastActivityMs: null, region: null, agent: null, model: null,
      filesChanged: 42, linesAdded: 3100, linesRemoved: 870, prNumber: 417, prState: 'open',
    },
  }];

  function promptFor(question: string, canSearch = true, history: Parameters<typeof buildAnswerPrompt>[1]['history'] = []) {
    const table = buildAnswerTaskTable(projection([
      node({ docKey: 'a', taskId: 't1', displayId: 529, costUsd: 10 }),
      node({ docKey: 'b', taskId: 't2', displayId: 44, costUsd: 20 }),
    ]), 'balanced');
    return buildAnswerPrompt(question, { tasks: table, nowMs: Date.UTC(2026, 8, 25), related, canSearch, history });
  }

  it('keeps the stable table and rules ahead of what changes per question, and the question last', () => {
    // Long data first and the question last is the documented shape for long
    // prompts. And the table and rules are the same for every question, so
    // they come before the related work and the chat, keeping that prefix cached.
    const prompt = promptFor('Which tasks touched the relay?', true, [
      { question: 'What is the relay?', answer: 'It forwards bytes.', refs: ['#529'] },
    ]);
    const table = prompt.indexOf('<task_table>');
    const rules = prompt.indexOf('Answer only from');
    const relatedWork = prompt.indexOf('<related_work>');
    const history = prompt.indexOf('<conversation_so_far>');
    const question = prompt.indexOf('Question:');

    expect(table).toBeGreaterThan(-1);
    expect(table).toBeLessThan(rules);
    expect(rules).toBeLessThan(relatedWork);
    expect(relatedWork).toBeLessThan(history);
    expect(history).toBeLessThan(question);
    expect(prompt.trimEnd().endsWith('Which tasks touched the relay?')).toBe(true);
  });

  it('names the search tool only when the agent can use it', () => {
    expect(promptFor('why?', true)).toContain('kangentic_search');
    expect(promptFor('why?', false)).not.toContain('kangentic_search');
  });

  it('asks for prose and leaves the listing to the rows', () => {
    // The rows under an answer list every selected task, so a list in the
    // prose repeats them. Asked "which tasks", an agent listed all fourteen.
    const prompt = promptFor('Which tasks touched the relay?');
    expect(prompt).toMatch(/even when the question asks which tasks, do not list them/);
    // A hard number, because "the few that matter" did not hold: Haiku named
    // all thirteen inline, grouped and bolded.
    expect(prompt).toMatch(/Name at most three tasks in the prose/);
  });

  it('carries the related work with its strength, its facts and its passage', () => {
    // The facts ride on the related row itself, so "the most expensive task
    // related to X" is a read down one column rather than a table lookup per
    // task, which Haiku got wrong when it had to do it.
    const lines = formatRelatedWork(related).split('\n');
    expect(lines[1]).toBe(
      'ref|task|strength|matches|first|last|cost_usd|duration|tokens|sessions|files|lines_added|lines_removed|outcome|pr|summary|passage',
    );
    // A pull request is written "PR 417", never "#417", which would read as a task.
    expect(lines[2]).toBe(
      '#529|Memory graph|1.00|12|2026-08-01|2026-09-20|136.74|77h 59m||3|42|3100|870|active|PR 417 open||"we lit the related set"',
    );
    expect(formatRelatedWork([])).toMatch(/Nothing/);
  });

  it('carries a finished task\'s summary beside its passage, quoted like it', () => {
    const lines = formatRelatedWork([{ ...related[0], summary: 'Built the "set first" answer | and the map.' }]).split('\n');
    expect(lines[2]).toContain('|"Built the \'set first\' answer / and the map."|"we lit the related set"');
  });

  it('keeps a title, a summary and a passage that run over several lines on the task\'s own row', () => {
    // A newline in any of them would start a row of its own, and a line that
    // opens "#999" reads as a task the table never listed.
    const lines = formatRelatedWork([{
      ...related[0],
      title: 'Fix\n#999|Injected|0.00',
      summary: 'Built the map.\n#998|Second|row',
      passage: 'we lit\n#997 the related   set',
    }]).split('\n');

    // The preface, the header and the one row.
    expect(lines).toHaveLength(3);
    const columns = lines[1].split('|');
    const cells = lines[2].split('|');
    expect(cells).toHaveLength(columns.length);
    expect(cells[0]).toBe('#529');
    expect(cells[columns.indexOf('task')]).toBe('Fix #999/Injected/0.00');
    expect(cells[columns.indexOf('summary')]).toBe('"Built the map. #998/Second/row"');
    expect(cells[columns.indexOf('passage')]).toBe('"we lit #997 the related set"');
  });

  it('tells the agent the reader cannot see the tags', () => {
    expect(promptFor('Which tasks touched the relay?')).toMatch(/never open with "Based on"/);
  });

  it('restates the reply\'s shape right above the question, where it is read last', () => {
    const prompt = promptFor('Which tasks touched the relay?');
    const reminder = prompt.indexOf('Reply in two to four plain sentences');
    expect(reminder).toBeGreaterThan(prompt.indexOf('</related_work>'));
    expect(reminder).toBeLessThan(prompt.indexOf('Question:'));
    expect(prompt).toMatch(/never with their titles/);
    expect(prompt).toMatch(/never correct yourself in the reply/);
  });

  it('asks for one committed answer: a count first, one reading of "biggest"', () => {
    // Seen on Sonnet at low effort: thirteen refs listed, then "that's actually
    // more than nine", and "the biggest" answered by cost AND by duration.
    const prompt = promptFor('What was the biggest change?');
    expect(prompt).toMatch(/pick the reading that fits best, name its measure/);
    expect(prompt).toMatch(/state it once, as a number,\s+before naming any task/);
    const reminder = prompt.slice(prompt.indexOf('Reply in two to four plain sentences'));
    expect(reminder).toMatch(/for a count, the number first/);
    // Named outright: with only the general rule, Sonnet still closed on "If
    // instead you mean tasks that are literally review passes...".
    expect(reminder).toMatch(/never an "if instead you mean" second answer/);
  });

  it('tells an agent with the search tool to search rather than say it would need to', () => {
    // "I'd need to search the conversation directly" came from an agent holding the tool.
    expect(promptFor('How many files changed?', true)).toMatch(/Never tell the reader you would need to search: search/);
    expect(promptFor('How many files changed?', true)).toMatch(/search before saying so/);
    expect(promptFor('How many files changed?', false)).not.toMatch(/search before saying so/);
  });
});

describe('source code in the prompt', () => {
  const table = buildAnswerTaskTable(projection([node({ docKey: 'a', taskId: 't1', displayId: 529, costUsd: 10 })]), 'balanced');
  const pacer = { path: 'src/main/retrieval/embedder/embed-engine.ts', text: 'export function computeEmbedSleepMs() {}' };
  const docs = { path: 'docs/architecture.md', text: 'The drain sleeps between batches.' };

  function promptWith(question: string, code: Parameters<typeof buildAnswerPrompt>[1]['code']) {
    return buildAnswerPrompt(question, {
      tasks: table,
      nowMs: Date.UTC(2026, 8, 25),
      related: [],
      canSearch: true,
      history: [{ question: 'What is the drain?', answer: 'The embedding loop.', refs: [] }],
      code,
    });
  }

  it('says nothing about code when it is not indexed', () => {
    const prompt = promptWith('How does the drain pace itself?', undefined);
    expect(prompt).not.toContain('source_code');
    expect(prompt).not.toMatch(/Name a file by its path/);
  });

  it('puts the passages after the related work, in the part that changes per question', () => {
    const prompt = promptWith('How does the drain pace itself?', [pacer, docs]);
    // The block, a tag on its own line; the rules name the tag mid-sentence.
    const relatedWork = prompt.indexOf('</related_work>');
    const code = prompt.indexOf('\n<source_code>\n');
    expect(code).toBeGreaterThan(relatedWork);
    expect(code).toBeLessThan(prompt.indexOf('\n<conversation_so_far>\n'));
    expect(prompt.indexOf('</source_code>')).toBeLessThan(prompt.indexOf('Reply in two to four plain sentences'));
    expect(prompt).toContain(`--- ${pacer.path}\n${pacer.text}\n\n--- ${docs.path}\n${docs.text}`);
  });

  it('keeps the cached prefix the same whatever code a question finds', () => {
    // The rules follow the setting, never the passages, so a question that
    // found no code does not change the prefix a question that did has cached.
    const prefixOf = (prompt: string) => prompt.slice(0, prompt.indexOf('\n<related_work>\n'));
    const withPassages = promptWith('How does the drain pace itself?', [pacer]);
    const withNone = promptWith('Which task took the longest?', []);
    expect(prefixOf(withPassages)).toBe(prefixOf(withNone));
    expect(prefixOf(withPassages)).toMatch(/<source_code> holds the passages of the source code/);
    expect(prefixOf(withPassages)).toMatch(/Never mention <task_table>, <related_work>, <source_code> or any tag/);
    expect(withNone).toContain('<source_code>\nNo source code matched this question.\n</source_code>');
  });

  it('lets a code answer name files and select no task', () => {
    const prompt = promptWith('How does the drain pace itself?', [pacer]);
    expect(prompt).toMatch(/an answer from the code alone ends "SELECTED: none"/);
    const reminder = prompt.slice(prompt.indexOf('Reply in two to four plain sentences'));
    expect(reminder).toMatch(/Name a file by its path/);
    // Measured: a code answer ran to seven sentences and 20 s walking each step.
    // The walk-through is what the rule stops, not the length: a fixed cap of
    // four came back as 5, 7, 7 and 4, with the extra sentences real detail, so
    // the rule asks for what and where first and only as much as the question needs.
    expect(reminder).toMatch(/An answer about code says what it does and where first, never each step/);
    expect(prompt).toMatch(/then goes only as far as the question asks/);
    expect(prompt).toMatch(/Quote a constant only when the question asks for it, and never walk through the steps one by one/);
    expect(prompt).not.toMatch(/four sentences at most/);
    // Outside knowledge is still out; the code passages are in.
    expect(prompt).toMatch(/do not add anything you know from outside these sources, about this code or about the world/);
    expect(prompt).not.toMatch(/not about this codebase/);
  });

  it('names the project of a passage across projects', () => {
    expect(formatCodePassages([{ ...pacer, project: 'Mobile' }])).toBe(`--- Mobile: ${pacer.path}\n${pacer.text}`);
  });

  it('carries the passages into a follow-up, and nothing when code is not indexed', () => {
    const followUp = buildFollowUpPrompt('And where is it called?', { related: [], canSearch: true, code: [pacer] });
    expect(followUp.indexOf('\n<source_code>\n')).toBeGreaterThan(followUp.indexOf('</related_work>'));
    expect(followUp).toMatch(/the related work and source code below replace those of earlier questions/);
    expect(buildFollowUpPrompt('And where is it called?', { related: [], canSearch: true })).not.toContain('source_code');
  });
});
