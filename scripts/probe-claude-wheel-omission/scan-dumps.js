// Scans every dumped screen of a run: the longest blank run in the transcript region (edges
// included), how many distinct positions the stops covered, and a planted-band self-test.
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
if (!dir) {
  console.error('Usage: node scan-dumps.js <dump dir>');
  process.exit(2);
}
const RULE = /^\s*[─━]{20,}/;

function parse(file) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
  return text.slice(1).filter((line) => /^\d\d\|/.test(line)).map((line) => line.slice(3));
}
function chromeStart(lines) {
  let start = lines.length;
  for (let y = lines.length - 1; y >= Math.max(0, lines.length - 16); y -= 1) if (RULE.test(lines[y])) start = y;
  return start;
}
function longestBlank(lines) {
  // the effort line sits one row above the rule and is part of the chrome
  const end = chromeStart(lines) - 1;
  let longest = 0;
  let where = -1;
  let run = 0;
  for (let y = 0; y < end; y += 1) {
    if (lines[y].trim() === '') {
      run += 1;
      if (run > longest) { longest = run; where = y - run + 1; }
    } else run = 0;
  }
  return { longest, where };
}

const files = fs.readdirSync(dir).filter((file) => file.includes('all-')).sort();
const histogram = {};
const positions = new Set();
let worst = { longest: 0 };
for (const file of files) {
  const lines = parse(file);
  const result = longestBlank(lines);
  histogram[result.longest] = (histogram[result.longest] || 0) + 1;
  positions.add(lines.slice(0, 6).join('|'));
  if (result.longest > worst.longest) worst = { ...result, file };
}
console.log(JSON.stringify({ screens: files.length, distinctPositions: positions.size, longestBlankRunHistogram: histogram, worst }));

// Self-test: blank six rows in the middle of a real dumped screen, as #102800's first example did.
const sample = parse(files[Math.floor(files.length / 2)]);
const planted = sample.slice();
for (let y = 10; y < 16; y += 1) planted[y] = '';
console.log('planted band found:', longestBlank(planted).longest >= 6, 'unplanted longest:', longestBlank(sample).longest);
