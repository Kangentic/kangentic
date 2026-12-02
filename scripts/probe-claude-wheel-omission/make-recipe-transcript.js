// Writes a synthetic Claude Code transcript that replays anthropics/claude-code#102800's recipe:
// per turn, twenty rounds of Write round-N.sh (twelve echo lines) then Bash git log --oneline -6,
// then ten one-sentence paragraphs. Resuming it costs no model turn.
// Usage: node make-recipe-transcript.js <projects slug dir> <cwd> <turns>
// Pass <cwd> with forward slashes from Git Bash, which strips backslashes from arguments.
// The cwd must be a folder Claude already trusts; resume with --resume <printed id>.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const [slugDir, cwd, turnsArgument] = process.argv.slice(2);
const turns = Number(turnsArgument || '3');
const sessionId = crypto.randomUUID();
const version = '2.1.334';
let clock = Date.parse('2026-12-01T12:00:00.000Z');
const stamp = () => new Date((clock += 1500)).toISOString();
let parentUuid = null;
const out = [];

function base(type) {
  const uuid = crypto.randomUUID();
  const entry = { parentUuid, isSidechain: false, type, uuid, timestamp: stamp(), userType: 'external', entrypoint: 'cli', cwd, sessionId, version, gitBranch: 'main' };
  parentUuid = uuid;
  return entry;
}
function assistant(content, stopReason) {
  const entry = base('assistant');
  entry.message = {
    model: 'claude-haiku-5-5', id: `msg_${crypto.randomBytes(12).toString('hex')}`, type: 'message', role: 'assistant', content,
    stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 50 },
  };
  out.push(entry);
  return entry;
}
function userText(text) {
  const entry = base('user');
  entry.message = { role: 'user', content: text };
  out.push(entry);
}
function toolResult(toolUseId, text, toolUseResult, sourceUuid) {
  const entry = base('user');
  entry.message = { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content: text, is_error: false }] };
  entry.toolUseResult = toolUseResult;
  entry.sourceToolAssistantUUID = sourceUuid;
  out.push(entry);
}
const toolId = () => `toolu_${crypto.randomBytes(12).toString('base64url')}`;
const hash = () => crypto.randomBytes(4).toString('hex').slice(0, 7);
const subjects = ['add the round scripts', 'fix the echo order', 'rename the output folder', 'bump the shell check', 'drop the stale fixture', 'tidy the readme', 'split the long loop', 'note the exit codes'];
const cities = ['Lisbon', 'Kyoto', 'Montreal', 'Nairobi', 'Oslo', 'Valparaiso', 'Hanoi', 'Edinburgh', 'Tbilisi', 'Perth'];

for (let turn = 1; turn <= turns; turn += 1) {
  userText('Do these twenty rounds, one tool call at a time, in order. In round N (N from 1 to 20): first Write the file round-N.sh in the current directory with exactly twelve lines, echo N-1 through echo N-12; then Bash: git log --oneline -6. After the twenty rounds, reply with ten short paragraphs, each one sentence about a different city.');
  for (let round = 1; round <= 20; round += 1) {
    const filePath = path.join(cwd, `round-${round}.sh`);
    const content = `${Array.from({ length: 12 }, (_, index) => `echo ${round - 1 - index}`).join('\n')}\n`;
    const writeId = toolId();
    const writeEntry = assistant([{ type: 'tool_use', id: writeId, name: 'Write', input: { file_path: filePath, content } }], 'tool_use');
    toolResult(writeId, `File created successfully at: ${filePath}`, { type: 'create', filePath, content, structuredPatch: [], originalFile: null, userModified: false }, writeEntry.uuid);
    const bashId = toolId();
    const bashEntry = assistant([{ type: 'tool_use', id: bashId, name: 'Bash', input: { command: 'git log --oneline -6', description: 'Show the last six commits' } }], 'tool_use');
    const stdout = Array.from({ length: 6 }, (_, index) => `${hash()} ${subjects[(round + index) % subjects.length]}`).join('\n');
    toolResult(bashId, stdout, { stdout, stderr: '', interrupted: false, isImage: false }, bashEntry.uuid);
  }
  const paragraphs = cities.map((city) => `${city} sits where its old harbor and its newest districts meet, and the walk between them takes an afternoon.`).join('\n\n');
  assistant([{ type: 'text', text: paragraphs }], 'end_turn');
}

fs.writeFileSync(path.join(slugDir, `${sessionId}.jsonl`), `${out.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
console.log(sessionId, out.length);
