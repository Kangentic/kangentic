#!/usr/bin/env node
/**
 * Hermes v0.23.6 classic chat fixture. Only the signed OSC contains the
 * authoritative conversation id. The printed banner shows its short prefix.
 */
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('Hermes Agent v0.23.6 (mock)');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('  -m, --model MODEL       Model to use\n'
    + '  --reasoning LEVEL       Reasoning effort for this session: none, minimal, low, medium, high, xhigh, max, or ultra. Overrides the configured level.');
  process.exit(0);
}
if (args[0] !== 'chat' || !args.includes('--cli')) {
  console.error('Expected Hermes classic chat');
  process.exit(2);
}

const profileHome = process.env.HERMES_HOME;
if (!profileHome) {
  console.error('Set HERMES_HOME to a disposable test directory');
  process.exit(2);
}
const resumeIndex = args.indexOf('--resume');
const isResume = resumeIndex >= 0;
const sessionId = isResume ? args[resumeIndex + 1] : `local-${randomBytes(32).toString('hex')}`;
if (!/^local-[a-f0-9]{64}$/.test(sessionId ?? '')
    || (isResume && args.some((arg) => /^(?:--yolo|-m|--model|--reasoning)(?:=|$)/.test(arg)))) {
  console.error('Error: Resume retains gateway session policy; creation overrides are unsupported on resume.');
  process.exit(2);
}

fs.mkdirSync(profileHome, { recursive: true });
const database = new DatabaseSync(path.join(profileHome, 'state.db'));
database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
database.exec(fs.readFileSync(path.join(__dirname, 'hermes-0.23.6-state-schema.sql'), 'utf8'));
if (isResume && !database.prepare('SELECT id FROM sessions WHERE id = ? AND cwd = ?').get(sessionId, process.cwd())) {
  console.error('Cannot find the requested conversation in this working directory');
  process.exit(2);
}
const now = () => Date.now() / 1000;
database.prepare('INSERT OR IGNORE INTO sessions (id, source, model, started_at, cwd) VALUES (?, ?, ?, ?, ?)')
  .run(sessionId, 'local', 'mock-model', now(), process.cwd());
if (!isResume) {
  const route = `mock:${sessionId}`;
  database.prepare('INSERT INTO state_meta (key, value) VALUES (?, ?)').run(
    `gateway.local_policy.v1:${sessionId}`, JSON.stringify({
      session_id: sessionId, route, entry: { session_id: sessionId },
      policy: { request_json: JSON.stringify({ yolo: args.includes('--yolo') }) },
    }),
  );
  database.prepare("INSERT INTO gateway_routing (scope, session_key, entry_json) VALUES ('', ?, ?)").run(
    route, JSON.stringify({ session_id: sessionId, yolo: false, yolo_toggle: null }),
  );
}
const insertMessage = database.prepare('INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES (?, ?, ?, ?, ?)');
const insertReceipt = database.prepare('INSERT INTO session_admissions (target_session_id, intent, status, outcome) VALUES (?, ?, ?, ?)');

function status(state) {
  process.stdout.write(`\x1b]7501;state=${state}${state === 'clear' ? '' : ':app=hermes'}\x1b\\`);
}

const token = process.env.OSC7577_TOKEN;
delete process.env.OSC7577_TOKEN;
function programResume(field) {
  if (!token) return;
  const body = `pid=${process.pid}:time=${Math.floor(now())}:${field}`;
  const mac = createHash('sha256').update(`${body}:${token}`).digest('hex');
  process.stdout.write(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
}

console.log(`Session: ${sessionId.slice(6, 14)}`);
status('idle');
const resumeArgv = ['hermes', '--cli', '--resume', sessionId].map((part) => Buffer.from(part).toString('base64'));
programResume(`argv=${resumeArgv.join(',')}`);
console.log(`MOCK_HERMES_${isResume ? 'RESUMED' : 'SESSION'}:${sessionId}`);

const pendingTurns = new Set();
function completeTurn(prompt) {
  status('working');
  console.log(`MOCK_HERMES_PROMPT:${JSON.stringify(prompt)}`);
  insertMessage.run(sessionId, 'user', prompt, now(), null);
  // Native Hermes stores the reply and completion before announcing the end.
  const timer = setTimeout(() => {
    pendingTurns.delete(timer);
    insertMessage.run(sessionId, 'assistant', 'Finished.\n\nVerdict: Pass', now(), 'stop');
    insertReceipt.run(sessionId, 'queue', 'terminal', 'completed');
    status('done');
    console.log('MOCK_HERMES_TURN_DONE');
    if (args.includes('--oneshot')) exit();
  }, 100);
  pendingTurns.add(timer);
}

const promptIndex = args.indexOf('-q');
const fileIndex = args.indexOf('--query-file');
const inlinePrompt = args.find((arg) => arg.startsWith('--query='));
if (promptIndex >= 0) completeTurn(args[promptIndex + 1]);
else if (inlinePrompt !== undefined) completeTurn(inlinePrompt.slice('--query='.length));
else if (fileIndex >= 0) completeTurn(fs.readFileSync(args[fileIndex + 1], 'utf8'));

function exit() {
  for (const timer of pendingTurns) clearTimeout(timer);
  database.close();
  status('clear');
  programResume('clear=1');
  process.exit(0);
}
process.on('SIGINT', exit);
process.on('SIGTERM', exit);
process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', (data) => {
  if (data.includes('\x03')) return exit();
  input += data;
  const lines = input.split(/[\r\n]+/);
  input = lines.pop() ?? '';
  for (const line of lines) {
    if (line.trim() === '/exit') return exit();
    if (line.trim()) completeTurn(line);
  }
});
process.stdin.resume();
