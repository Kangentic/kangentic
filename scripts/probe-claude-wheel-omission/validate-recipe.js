// Checks every dumped screen of a recipe-transcript run row by row against what the transcript
// must draw, so a screen that lost rows ("closed up") or whole entries is caught as well as a
// blank band. The transcript (make-recipe-transcript.js) draws, per turn:
//   ❯ prompt  ->  twenty rounds of:
//     ● Write(...round-N.sh)  ->  ⎿  Wrote 12 lines to ...round-N.sh  ->  1 echo N-1 ... 10 echo N-10
//     ->  … +2 lines  ->  blank  ->  Ran 1 shell command  ->  blank
//   ->  ten city paragraphs in a fixed order, a blank between each.
// Rows cut by the top or bottom edge of the screen may start or end mid-sequence.
// Usage: node validate-recipe.js <dump dir>
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
if (!dir) {
  console.error('Usage: node validate-recipe.js <dump dir>');
  process.exit(2);
}
const RULE = /^\s*[─━]{20,}/;
const CITIES = ['Lisbon', 'Kyoto', 'Montreal', 'Nairobi', 'Oslo', 'Valparaiso', 'Hanoi', 'Edinburgh', 'Tbilisi', 'Perth'];
const CITY_TAIL = 'sits where its old harbor and its newest districts meet, and the walk between them takes an afternoon.';
const PROMPT = 'Do these twenty rounds, one tool call at a time, in order. In round N (N from 1 to 20): first Write the file round-N.sh in the current directory with exactly twelve lines, echo N-1 through echo N-12; then Bash: git log --oneline -6. After the twenty rounds, reply with ten short paragraphs, each one sentence about a different city.';

function parse(file) {
  return fs.readFileSync(path.join(dir, file), 'utf8').split('\n').slice(1).filter((line) => /^\d\d\|/.test(line)).map((line) => line.slice(3));
}
function chromeStart(lines) {
  let start = lines.length;
  for (let y = lines.length - 1; y >= Math.max(0, lines.length - 16); y -= 1) if (RULE.test(lines[y])) start = y;
  return start - 1; // the effort line one row above the rule is chrome too
}
// The scrolled-up hint is drawn over the middle of the last transcript row and hides the
// characters under it. The row's kind comes from the text left of the hint; on a prompt or city
// row, the text right of it must be a fragment of that same text.
const HINT = /\s*Jump to bottom \(ctrl\+End\) ↓?\s*/;
function classify(rawLine) {
  const hintMatch = rawLine.match(HINT);
  if (!hintMatch) return classifyText(rawLine);
  const left = rawLine.slice(0, hintMatch.index);
  const right = rawLine.slice(hintMatch.index + hintMatch[0].length).trim();
  if (left.trim() === '' && right === '') return { kind: 'hint' };
  const leftKind = classifyText(left);
  const fragmentOf = (whole, piece) => piece === '' || whole.includes(piece);
  if (leftKind.kind === 'prompt' && fragmentOf(PROMPT, right)) return leftKind;
  if ((leftKind.kind === 'city' || leftKind.kind === 'cityWrap') && fragmentOf(CITY_TAIL, right)) return leftKind;
  if (right === '') return leftKind;
  return { kind: 'other', text: `${left.trim()} [hint] ${right}`.slice(0, 60) };
}
function classifyText(rawLine) {
  const line = rawLine.trimEnd();
  const text = line.trim();
  let match;
  if (/Safe mode: all customizations are off|Restart without --safe-mode/.test(line)) return { kind: 'banner' };
  if (/[▐▛▝▜▘]|Claude Code v\d|Haiku \d|Claude Ultra|kangentic-model-probe$/.test(line) && !/Write|Wrote/.test(line)) return { kind: 'banner' };
  if ((match = line.match(/^● Write\(.*round-(\d+)\.sh\)$/))) return { kind: 'write', round: Number(match[1]) };
  if ((match = line.match(/^\s+⎿\s+Wrote 12 lines to .*round-(\d+)\.sh$/))) return { kind: 'wrote', round: Number(match[1]) };
  if ((match = line.match(/^\s+(\d+) echo (-?\d+)$/))) return { kind: 'diff', index: Number(match[1]), value: Number(match[2]) };
  if (/^\s+… \+2 lines/.test(line)) return { kind: 'more' };
  if (/^\s+Ran 1 shell command$/.test(line)) return { kind: 'ran' };
  if (text === '') return { kind: 'blank' };
  if ((match = text.match(/^(?:● )?(\w+) sits where/)) && CITIES.includes(match[1])) return { kind: 'city', city: CITIES.indexOf(match[1]) };
  if (text.length >= 6 && CITY_TAIL.includes(text)) return { kind: 'cityWrap' };
  const promptText = text.replace(/^❯\s*/, '').replace(/…$/, '').trim();
  if (promptText.length >= 6 && PROMPT.includes(promptText)) return { kind: 'prompt' };
  return { kind: 'other', text: text.slice(0, 60) };
}

// Returns the first violation on a screen, or null.
function violation(kinds) {
  let lastWriteRound = null;
  let lastCity = null;
  for (let y = 0; y < kinds.length; y += 1) {
    const current = kinds[y];
    const next = kinds[y + 1];
    const previous = kinds[y - 1];
    if (current.kind === 'other') return { row: y, why: `unknown row: ${current.text}` };
    // order across entries
    if (current.kind === 'write') {
      if (lastWriteRound !== null && current.round !== lastWriteRound + 1) return { row: y, why: `round ${current.round} after round ${lastWriteRound}` };
      if (lastCity !== null) return { row: y, why: 'a Write after the city paragraphs began' };
      lastWriteRound = current.round;
    }
    if (current.kind === 'city') {
      if (lastCity !== null && current.city !== lastCity + 1) return { row: y, why: `${CITIES[current.city]} after ${CITIES[lastCity]}` };
      if (lastCity === null && lastWriteRound !== null && lastWriteRound !== 20) return { row: y, why: `cities after round ${lastWriteRound}` };
      if (lastCity === null && lastWriteRound === null && current.city !== 0 && y > 2) return { row: y, why: `${CITIES[current.city]} opens a run of cities mid-screen` };
      lastCity = current.city;
    }
    if (current.kind === 'prompt') {
      if (lastCity !== null && lastCity !== CITIES.length - 1) return { row: y, why: `prompt after ${CITIES[lastCity]}` };
      if (lastCity === null && lastWriteRound !== null) return { row: y, why: `prompt after round ${lastWriteRound}, no cities` };
      lastWriteRound = null;
      lastCity = null;
    }
    if (!next || next.kind === 'hint') continue;
    // adjacency inside an entry
    switch (current.kind) {
      case 'write':
        if (!(next.kind === 'wrote' && next.round === current.round)) return { row: y, why: 'Write not followed by its Wrote line' };
        break;
      case 'wrote':
        if (!(next.kind === 'diff' && next.index === 1 && next.value === current.round - 1)) return { row: y, why: 'Wrote not followed by diff line 1' };
        break;
      case 'diff':
        if (current.index === 10 ? next.kind !== 'more' : !(next.kind === 'diff' && next.index === current.index + 1 && next.value === current.value - 1)) return { row: y, why: `diff line ${current.index} then ${next.kind}${next.index ? ` ${next.index}` : ''}` };
        break;
      case 'more':
      case 'ran':
      case 'city':
        if (!(next.kind === 'blank' || (current.kind === 'city' && next.kind === 'cityWrap'))) return { row: y, why: `${current.kind} not followed by a blank` };
        break;
      case 'blank':
        if (previous && previous.kind === 'more' && next.kind !== 'ran') return { row: y, why: `blank after the diff then ${next.kind}, not Ran` };
        if (previous && previous.kind === 'ran' && !['write', 'city'].includes(next.kind)) return { row: y, why: `blank after Ran then ${next.kind}` };
        if (previous && previous.kind === 'city' && !['city', 'prompt'].includes(next.kind)) return { row: y, why: `blank after a city then ${next.kind}` };
        if (next.kind === 'blank') return { row: y, why: 'two blank rows' };
        break;
      default:
        break;
    }
  }
  return null;
}
function screenKinds(lines) {
  return lines.slice(0, chromeStart(lines)).map(classify);
}

const files = fs.readdirSync(dir).filter((file) => file.includes('all-')).sort();
let broken = 0;
let rows = 0;
const examples = [];
for (const file of files) {
  const lines = parse(file);
  const kinds = screenKinds(lines);
  rows += kinds.length;
  const found = violation(kinds);
  if (found) {
    broken += 1;
    if (examples.length < 6) examples.push({ file, ...found, rows: lines.slice(Math.max(0, found.row - 1), found.row + 3).map((line) => line.trimEnd().slice(0, 90)) });
  }
}
console.log(JSON.stringify({ screens: files.length, rowsChecked: rows, brokenScreens: broken, examples }, null, 1));

// Self-tests on real screens from this run: each planted defect must be caught.
function caught(lines) { return violation(screenKinds(lines)) !== null; }
const withTwoWrites = files.map(parse).find((lines) => lines.filter((line) => /^● Write\(/.test(line)).length >= 3);
if (withTwoWrites) {
  const diffStart = withTwoWrites.findIndex((line) => /^\s+3 echo/.test(line));
  const spliced = withTwoWrites.slice(0, diffStart).concat(withTwoWrites.slice(diffStart + 2));
  const firstWrite = withTwoWrites.findIndex((line) => /^● Write\(/.test(line));
  const secondWrite = withTwoWrites.findIndex((line, y) => y > firstWrite && /^● Write\(/.test(line));
  const roundDropped = withTwoWrites.slice(0, firstWrite).concat(withTwoWrites.slice(secondWrite));
  // drop a middle round instead when the first one sits at the top edge
  const thirdWrite = withTwoWrites.findIndex((line, y) => y > secondWrite && /^● Write\(/.test(line));
  const middleDropped = withTwoWrites.slice(0, secondWrite).concat(withTwoWrites.slice(thirdWrite));
  console.log('self-test: unplanted clean', !caught(withTwoWrites), '| 2-row splice caught', caught(spliced), '| middle round dropped caught', caught(middleDropped), '| first round dropped caught', caught(roundDropped));
}
const withCities = files.map(parse).find((lines) => lines.filter((line) => / sits where /.test(line)).length >= 4);
if (withCities) {
  const kyoto = withCities.findIndex((line) => /Kyoto sits where/.test(line));
  const montreal = withCities.findIndex((line) => /Montreal sits where/.test(line));
  const cityDropped = withCities.slice(0, kyoto).concat(withCities.slice(montreal));
  console.log('self-test: city screen clean', !caught(withCities), '| city dropped caught', caught(cityDropped));
}
