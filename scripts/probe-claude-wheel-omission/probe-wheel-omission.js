#!/usr/bin/env node
/*
 * Probe: does Claude Code's fullscreen renderer still leave rows blank when scrolling a long resumed conversation with the mouse wheel? anthropics/claude-code#83714
 * (closed stale) and #102800 (open). Windows only.
 *
 * Resumes an existing conversation (no prompt is sent, so no model turn) under node-pty with
 * Kangentic's renderer env, mirrors the output into @xterm/headless, injects SGR wheel
 * reports, and reads the screen back after every stop.
 *
 * Usage (from a Kangentic checkout, or pass --repo):
 *   node scripts/probe-claude-wheel-omission/probe-wheel-omission.js --session <id> --cwd <trusted dir> --claude <exe>
 *     [--cols 210] [--rows 48] [--fast-passes 4] [--fast-ms 25] [--slow-ms 600]
 *     [--up 150] [--slow-up 80] [--step 15] [--jumps 6] [--full-repaint 0|1]
 *     [--burst N] [--scroll-speed S] [--no-round-trip]
 *     [--phases fast,slow,jump] [--out <json>] [--dump <dir> [--dump-all]]
 *
 * Inputs: make-recipe-transcript.js writes #102800's recipe as a transcript into the trusted
 * folder's projects slug (no model turn). Checks: scan-dumps.js (blank runs, planted-band
 * self-test) and validate-recipe.js (row-by-row splice check of the recipe, planted-splice
 * self-test), each run over a --dump-all folder.
 *
 * Measured 2026-12-01, Claude Code 2.1.334, Windows 11 26200, node-pty 1.2.0-beta.18,
 * @xterm/headless 6.1.0-beta.338, CLAUDE_CODE_NO_FLICKER=1. Every run clean.
 *   Blank-band scan only (real transcripts, content unknown, so no splice check):
 *     a real session's resumed tail, full repaint on, 210x48: 63 screens, 36 slow round trips
 *       matched; a deep resumed history (session peaked at 1.8M context): 186 screens.
 *   Blank-band scan and validate-recipe.js (every row against the known transcript):
 *     20-round recipe x3 turns, 210x48: full repaint on 193 screens, off 193, bursts of 3 every
 *       16 ms 130, bursts of 3 at scroll speed 3 90;
 *     700-round recipe (35 turns, ~11k rows), full repaint off: fast 219, bursts of 3 219,
 *       bursts at scroll speed 3 210, bursts at 120x36 219. Every pass reached the top.
 *   1,473 recipe screens, ~60,700 rows. #102800 measured 13 bad screens in 210 notches on
 *   2.1.301 the same way.
 * On that evidence Kangentic dropped its repaint nudge, its paced mouse reports and its win32
 * full-repaint default (docs/architecture/sessions/output-streaming.md). Re-run this after a
 * Claude Code release before bringing any of them back.
 */
const path = require('node:path');
const fs = require('node:fs');

// It patches node-pty's ConPTY agent below, which exists only on Windows.
if (process.platform !== 'win32') {
  console.error('probe-wheel-omission.js runs on Windows only: it patches node-pty\'s ConPTY agent.');
  process.exit(2);
}

// The Kangentic checkout whose node-pty and @xterm/headless this runs (default: the current folder).
const repoIndex = process.argv.indexOf('--repo');
const REPO = repoIndex >= 0 ? process.argv[repoIndex + 1] : process.cwd();
const nodePtyDir = path.join(REPO, 'node_modules', 'node-pty');
const pty = require(nodePtyDir);
const { WindowsPtyAgent } = require(path.join(nodePtyDir, 'lib', 'windowsPtyAgent'));
WindowsPtyAgent.prototype._getConsoleProcessList = function consoleList() {
  return Promise.resolve(this._exitCode === undefined ? [this._innerPid] : []);
};
const { Terminal } = require(path.join(REPO, 'node_modules', '@xterm', 'headless'));

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

const sessionId = argument('session');
const cwd = argument('cwd');
const claudeExe = argument('claude');
const cols = Number(argument('cols', '210'));
const rows = Number(argument('rows', '48'));
const fastPasses = Number(argument('fast-passes', '4'));
const fastMs = Number(argument('fast-ms', '25'));
const slowMs = Number(argument('slow-ms', '600'));
const upNotches = Number(argument('up', '150'));
const slowUpNotches = Number(argument('slow-up', '80'));
const stepNotches = Number(argument('step', '15'));
const jumps = Number(argument('jumps', '6'));
const fullRepaint = argument('full-repaint', '0') === '1';
const phases = argument('phases', 'fast,slow,jump').split(',');
const outPath = argument('out');
const dumpDir = argument('dump');
const dumpAll = process.argv.includes('--dump-all');
const roundTrips = !process.argv.includes('--no-round-trip');
if (!sessionId || !cwd || !claudeExe) throw new Error('--session, --cwd and --claude are required');
if (dumpDir) fs.mkdirSync(dumpDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Kangentic strips the parent's CLAUDE_CODE_* keys and sets CLAUDE_CODE_NO_FLICKER. It set
// CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT=1 on Windows until 2026-12-01; --full-repaint 1 restores that.
const env = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) continue;
  env[key] = value;
}
env.DISABLE_AUTOUPDATER = '1';
env.CLAUDE_CODE_NO_FLICKER = '1';
if (fullRepaint) env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT = '1';
const scrollSpeed = argument('scroll-speed');
if (scrollSpeed) env.CLAUDE_CODE_SCROLL_SPEED = scrollSpeed;

const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
let lastDataAt = Date.now();
let totalBytes = 0;
const spawnedAt = Date.now();
const child = pty.spawn(claudeExe, ['--resume', sessionId, '--safe-mode'], { name: 'xterm-256color', cols, rows, cwd, env });
let exited = null;
child.onData((data) => {
  lastDataAt = Date.now();
  totalBytes += data.length;
  term.write(data);
});
child.onExit((event) => { exited = event; });

async function settle(quietMs = 300, maxMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(40);
    if (Date.now() - lastDataAt >= quietMs) break;
  }
  // let xterm finish parsing what it was handed
  await new Promise((resolve) => term.write('', resolve));
}

function screen() {
  const buffer = term.buffer.active;
  const lines = [];
  for (let y = 0; y < rows; y += 1) {
    const line = buffer.getLine(buffer.viewportY + y);
    lines.push(line ? line.translateToString(true) : '');
  }
  return lines;
}

const RULE = /^\s*[─━]{20,}/;
/** The first row of the bottom chrome (the prompt box's top rule), or rows when none. */
function chromeStart(lines) {
  let start = lines.length;
  for (let y = lines.length - 1; y >= Math.max(0, lines.length - 16); y -= 1) {
    if (RULE.test(lines[y])) start = y;
  }
  return start;
}

/** Runs of 3+ blank rows inside the transcript region with drawn rows on both sides. */
function blankBands(lines) {
  const end = chromeStart(lines);
  const bands = [];
  let runStart = -1;
  for (let y = 0; y < end; y += 1) {
    const blank = lines[y].trim() === '';
    if (blank && runStart < 0) runStart = y;
    if (!blank && runStart >= 0) {
      if (y - runStart >= 3 && runStart > 0) bands.push({ start: runStart, end: y - 1, length: y - runStart });
      runStart = -1;
    }
  }
  return bands;
}

function nonEmpty(lines) {
  const end = chromeStart(lines);
  return lines.slice(0, end).filter((line) => line.trim() !== '').length;
}

// Lines whose text changes on its own between two reads of the same place (spinner verbs,
// elapsed times, the dim last-prompt header) are left out of the round-trip comparison.
const VOLATILE = /(for \d+m? ?\d*s|\d+s ·|ago|tokens|esc to interrupt)/i;
function sameTranscript(first, second) {
  const end = Math.min(chromeStart(first), chromeStart(second));
  const differing = [];
  for (let y = 1; y < end; y += 1) {
    if (first[y] === second[y]) continue;
    if (VOLATILE.test(first[y]) || VOLATILE.test(second[y])) continue;
    differing.push(y);
  }
  return differing;
}

const wheelX = Math.floor(cols / 2);
const wheelY = Math.floor(rows / 3);
// --burst N writes N reports as one chunk, the way unpaced input coalesces into one pipe read.
const burst = Number(argument('burst', '1'));
function wheel(direction) {
  child.write(`\x1b[<${direction === 'up' ? 64 : 65};${wheelX};${wheelY}M`.repeat(burst));
}
async function wheelRun(direction, count, spacingMs) {
  for (let index = 0; index < count; index += 1) {
    wheel(direction);
    await sleep(spacingMs);
  }
}

const records = [];
let dumpCount = 0;
function dump(label, lines, extra) {
  if (!dumpDir) return;
  dumpCount += 1;
  const name = `${String(dumpCount).padStart(3, '0')}-${label}.txt`;
  const body = lines.map((line, y) => `${String(y).padStart(2, '0')}|${line}`).join('\n');
  fs.writeFileSync(path.join(dumpDir, name), `${JSON.stringify(extra)}\n${body}\n`);
}

async function stop(phase, pass, label, { roundTrip }) {
  await settle();
  const lines = screen();
  const bands = blankBands(lines);
  const firstLine = (lines.find((line) => line.trim() !== '') || '').trim().slice(0, 80);
  const record = { phase, pass, label, bands, nonEmpty: nonEmpty(lines), chromeStart: chromeStart(lines), firstLine };
  if (dumpAll) dump(`all-${phase}-p${pass}-${label}`, lines, { bands });
  if (roundTrip) {
    // A slow one-notch round trip back to the same place, as ground truth for this stop.
    await sleep(800);
    wheel('up');
    await sleep(800);
    await settle(300, 3000);
    wheel('down');
    await sleep(800);
    await settle(300, 3000);
    const again = screen();
    const differing = sameTranscript(lines, again);
    record.roundTripDiffers = differing.length;
    record.roundTripBands = blankBands(again);
    if (differing.length > 0) dump(`${phase}-p${pass}-${label}-after`, again, { differing });
  }
  if (bands.length > 0 || record.roundTripDiffers > 0) dump(`${phase}-p${pass}-${label}`, lines, record);
  records.push(record);
  return record;
}

async function scrollPass(phase, pass, up, spacingMs) {
  await wheelRun('up', up, spacingMs);
  await stop(phase, pass, 'top', { roundTrip: false });
  let remaining = up;
  let step = 0;
  while (remaining > 0) {
    const count = Math.min(stepNotches, remaining);
    await wheelRun('down', count, spacingMs);
    remaining -= count;
    step += 1;
    await stop(phase, pass, `down${step}`, { roundTrip: roundTrips && remaining > 0 });
  }
}

async function main() {
  // Ready: the alternate screen is up and the transcript has drawn, then quiet.
  const readyDeadline = Date.now() + 180000;
  while (Date.now() < readyDeadline) {
    await sleep(500);
    if (exited) throw new Error(`claude exited during startup: ${JSON.stringify(exited)}`);
    if (term.buffer.active.type === 'alternate' && nonEmpty(screen()) > 5 && Date.now() - lastDataAt > 3000) break;
  }
  const readyLines = screen();
  const readyAt = Date.now();
  dump('ready', readyLines, { readyMs: readyAt - spawnedAt, buffer: term.buffer.active.type });
  const bytesAtReady = totalBytes;

  // Anything streaming for 5 s after ready would mean a model turn or a recap started.
  await sleep(5000);
  const idleCheckBytes = totalBytes - bytesAtReady;

  if (phases.includes('fast')) {
    for (let pass = 1; pass <= fastPasses; pass += 1) await scrollPass('fast', pass, upNotches, fastMs);
  }
  if (phases.includes('slow')) await scrollPass('slow', 1, slowUpNotches, slowMs);
  if (phases.includes('jump')) {
    for (let jump = 1; jump <= jumps; jump += 1) {
      child.write('\x1b[1;5H'); // Ctrl+Home
      await sleep(200);
      await stop('jump', jump, 'home', { roundTrip: false });
      child.write('\x1b[1;5F'); // Ctrl+End
      await sleep(200);
      await stop('jump', jump, 'end', { roundTrip: false });
    }
  }

  const summary = {
    claudeVersion: null,
    cols, rows, fastMs, slowMs, fullRepaint,
    readyMs: readyAt - spawnedAt,
    bytesWhileIdleAfterReady: idleCheckBytes,
    perPhase: {},
  };
  for (const phase of ['fast', 'slow', 'jump']) {
    const phaseRecords = records.filter((record) => record.phase === phase);
    if (phaseRecords.length === 0) continue;
    summary.perPhase[phase] = {
      stops: phaseRecords.length,
      stopsWithBands: phaseRecords.filter((record) => record.bands.length > 0).length,
      roundTripChecks: phaseRecords.filter((record) => record.roundTripDiffers !== undefined).length,
      roundTripMismatches: phaseRecords.filter((record) => record.roundTripDiffers > 0).length,
      minNonEmpty: Math.min(...phaseRecords.map((record) => record.nonEmpty)),
    };
  }
  summary.records = records;
  child.kill();
  const exitDeadline = Date.now() + 10000;
  while (!exited && Date.now() < exitDeadline) await sleep(100);
  summary.exit = exited;
  const text = JSON.stringify(summary, null, 2);
  if (outPath) fs.writeFileSync(outPath, text);
  console.log(JSON.stringify({ readyMs: summary.readyMs, bytesWhileIdleAfterReady: idleCheckBytes, perPhase: summary.perPhase, exit: exited }, null, 2));
}

main().catch((error) => {
  console.error(error);
  try { child.kill(); } catch { /* already gone */ }
  process.exitCode = 1;
});
