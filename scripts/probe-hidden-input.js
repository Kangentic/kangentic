// Probe: does CDP input reach a hidden (covered or minimized) Electron page, and what helps?
//
// Backs the hidden-page note on the devtools input routes (`hiddenPageNote` in
// src/devtools/main/inspection-server.ts, task #1371). On Electron 45.6.1 every row landed
// click, type, keypress and a pointer drag in a covered and in a minimized window, on
// Windows 11, macOS 26 and Linux X11 (xvfb + openbox). Re-run it on an Electron upgrade: if
// a `none` row stops landing, the routes need a refusal again.
//
// Each row puts the target window in a state, applies one mitigation, sends the input the
// bridge sends (same CDP payloads, same 100 ms bounded mouse move) and prints one JSON line:
// what landed, `visibilityState` before, during and after, how many `visibilitychange`
// events fired, frames painted during the input, and timings.
//   none          the control: no mitigation
//   hold          capturePage(stayHidden: false) every 16 ms (flips visibility; breaks drags)
//   showinactive  restore without activating (still reported foreground; rejected)
//   throttle      setBackgroundThrottling(false)
//
// THIS PROBE TAKES THE FOREGROUND: covering a window needs a real focus change, and
// `showinactive` raises the window. Run it on a CI runner or a machine nobody is using.
//
// Usage: npx electron scripts/probe-hidden-input.js [--occlusion-off] [--states=covered,minimized] [--out=<file>]
//   --occlusion-off  disable-backgrounding-occluded-windows + CalculateNativeWinOcclusion off
//   On Linux: xvfb-run -a -s "-screen 0 1600x1000x24" bash -c 'openbox & sleep 2; npx electron --no-sandbox scripts/probe-hidden-input.js'
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');

const argumentList = process.argv;
const OCCLUSION_OFF = argumentList.includes('--occlusion-off');
const OUTPUT_FILE = (argumentList.find((argument) => argument.startsWith('--out=')) || '').slice(6) || null;
const STATES = ((argumentList.find((argument) => argument.startsWith('--states=')) || '').slice(9) || 'visible,covered,minimized').split(',');
const MITIGATIONS = ['none', 'hold', 'showinactive', 'throttle'];

if (OCCLUSION_OFF) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

// The page animates every frame, because a static page hangs a capture even while visible.
const TARGET_PAGE = `<!doctype html><html><body style="margin:0;font:14px sans-serif;background:#eee">
<div id=anim style="position:fixed;right:0;top:0;width:24px;height:24px"></div>
<button id=btn style="position:absolute;left:40px;top:40px;width:120px;height:40px">btn</button>
<input id=inp style="position:absolute;left:40px;top:120px;width:200px;height:30px">
<div id=src style="position:absolute;left:40px;top:200px;width:60px;height:60px;background:#c33"></div>
<div id=dst style="position:absolute;left:300px;top:200px;width:60px;height:60px;background:#33c"></div>
<script>
window.__probe = { counts: {}, visibilityChanges: 0, visibilityLog: [], dragged: false, frames: 0 };
const count = (name) => { __probe.counts[name] = (__probe.counts[name] || 0) + 1; };
for (const eventName of ['pointerdown','pointerup','click','keydown','keyup','input','pointermove'])
  addEventListener(eventName, (event) => { if (event.isTrusted) count(eventName); }, true);
document.addEventListener('visibilitychange', () => { __probe.visibilityChanges++; __probe.visibilityLog.push(document.visibilityState); });
let pressedOnSource = false;
document.getElementById('src').addEventListener('pointerdown', (event) => { if (event.isTrusted) pressedOnSource = true; });
addEventListener('pointerup', (event) => {
  if (pressedOnSource && event.isTrusted) {
    const box = document.getElementById('dst').getBoundingClientRect();
    if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) __probe.dragged = true;
  }
  pressedOnSource = false;
}, true);
let hue = 0;
(function frame() { hue = (hue + 3) % 360; __probe.frames++; document.getElementById('anim').style.background = 'hsl(' + hue + ',80%,50%)'; requestAnimationFrame(frame); })();
</script></body></html>`;

const COVER_PAGE = '<!doctype html><html><body style="margin:0;background:#222;color:#ccc;font:20px sans-serif;padding:20px">probe cover window</body></html>';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let targetWindow;
let coverWindow;

async function evaluate(expression) {
  const result = await targetWindow.webContents.debugger.sendCommand('Runtime.evaluate', { expression, returnByValue: true });
  return result.result ? result.result.value : undefined;
}

async function waitFor(predicate, timeoutMilliseconds) {
  const start = Date.now();
  while (Date.now() - start < timeoutMilliseconds) {
    if (await predicate()) return Date.now() - start;
    await sleep(50);
  }
  return null;
}

const readVisibility = () => evaluate('document.visibilityState');

async function mouse(type, x, y, buttonOptions = {}) {
  const isMove = type === 'mouseMoved';
  await targetWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x, y, button: buttonOptions.button || (isMove ? 'none' : 'left'),
    ...(buttonOptions.buttons !== undefined ? { buttons: buttonOptions.buttons } : {}),
    clickCount: isMove ? 0 : 1,
  });
}

// The bridge's bounded move: race the ack against 100 ms, since a hidden page acks no move.
async function moveBounded(x, y, held = {}) {
  const acknowledged = mouse('mouseMoved', x, y, held).catch(() => {});
  await Promise.race([acknowledged, sleep(100)]);
}

async function click(x, y) {
  await moveBounded(x, y);
  await mouse('mousePressed', x, y);
  await mouse('mouseReleased', x, y);
}

async function typeText(text) {
  for (const character of text) {
    const upper = character.toUpperCase();
    const keyIdentity = { key: character, code: 'Key' + upper, windowsVirtualKeyCode: upper.charCodeAt(0) };
    await targetWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...keyIdentity, text: character, unmodifiedText: character });
    await targetWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...keyIdentity });
  }
}

async function drag() {
  const sourceX = 70; const sourceY = 230; const targetX = 330; const targetY = 230; const steps = 10;
  await mouse('mousePressed', sourceX, sourceY, { buttons: 1 });
  for (let stepIndex = 1; stepIndex <= steps; stepIndex++) {
    const fraction = stepIndex / steps;
    await moveBounded(sourceX + (targetX - sourceX) * fraction, sourceY + (targetY - sourceY) * fraction, { button: 'left', buttons: 1 });
  }
  await mouse('mouseReleased', targetX, targetY, { buttons: 0 });
}

function startSelfHold(contents) {
  let inFlight = 0;
  let settled = 0;
  let calls = 0;
  const hold = () => {
    if (inFlight >= 2 || contents.isDestroyed()) return;
    inFlight++;
    calls++;
    const release = () => { inFlight--; settled++; };
    contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: false, stayAwake: false }).then(release, release);
  };
  hold();
  const timer = setInterval(hold, 16);
  return { stop: () => clearInterval(timer), stats: () => ({ calls, settled }) };
}

async function enterState(state) {
  // Back to a known visible baseline first.
  if (targetWindow.isMinimized()) targetWindow.restore();
  coverWindow.hide();
  targetWindow.setAlwaysOnTop(true, 'floating');
  targetWindow.show();
  targetWindow.focus();
  await waitFor(async () => (await readVisibility()) === 'visible', 3000);
  await sleep(300);
  if (state === 'visible') return { reachedHidden: null };
  if (state === 'covered') {
    // A showInactive cover does not register as occlusion: it needs a real focus change.
    targetWindow.setAlwaysOnTop(false);
    coverWindow.setAlwaysOnTop(true, 'screen-saver');
    coverWindow.show();
    coverWindow.focus();
  } else if (state === 'minimized') {
    targetWindow.setAlwaysOnTop(false);
    targetWindow.minimize();
  }
  const millisecondsToHidden = await waitFor(async () => (await readVisibility()) === 'hidden', 5000);
  await sleep(300);
  return { reachedHidden: millisecondsToHidden !== null, millisecondsToHidden };
}

async function runActions() {
  const timings = {};
  let started = Date.now();
  await click(100, 60);
  timings.clickMilliseconds = Date.now() - started;
  const afterClick = await evaluate('JSON.parse(JSON.stringify(__probe.counts))');
  started = Date.now();
  await click(140, 135);
  await typeText('abc');
  timings.typeMilliseconds = Date.now() - started;
  const visibilityMidway = await readVisibility();
  started = Date.now();
  await drag();
  timings.dragMilliseconds = Date.now() - started;
  return { timings, afterClick, visibilityMidway };
}

async function runRow(state, mitigation) {
  const stateInfo = await enterState(state);
  if (mitigation === 'throttle') targetWindow.webContents.setBackgroundThrottling(false);
  await evaluate("__probe.counts = {}; __probe.visibilityChanges = 0; __probe.visibilityLog = []; __probe.dragged = false; document.getElementById('inp').value = ''; document.activeElement && document.activeElement.blur(); 0");
  const visibilityBefore = await readVisibility();
  const framesBefore = await evaluate('__probe.frames');
  let hold = null;
  let millisecondsToVisible = null;
  let restoredForeground = null;
  const started = Date.now();
  if (mitigation === 'hold') {
    hold = startSelfHold(targetWindow.webContents);
    millisecondsToVisible = await waitFor(async () => (await readVisibility()) === 'visible', 2000);
  } else if (mitigation === 'showinactive') {
    targetWindow.showInactive();
    millisecondsToVisible = await waitFor(async () => (await readVisibility()) === 'visible', 2000);
    restoredForeground = BrowserWindow.getFocusedWindow() === targetWindow;
  }
  let actions;
  let error = null;
  try {
    actions = await runActions();
  } catch (caught) {
    error = String((caught && caught.message) || caught);
  }
  const totalMilliseconds = Date.now() - started;
  if (hold) hold.stop();
  if (mitigation === 'showinactive' && state === 'minimized') targetWindow.minimize();
  await sleep(400);
  const page = await evaluate("({counts: __probe.counts, visibilityChanges: __probe.visibilityChanges, visibilityLog: __probe.visibilityLog, dragged: __probe.dragged, value: document.getElementById('inp').value, frames: __probe.frames})");
  const visibilityAfter = await readVisibility();
  if (mitigation === 'throttle') targetWindow.webContents.setBackgroundThrottling(true);
  const row = {
    state, mitigation, occlusionOff: OCCLUSION_OFF, ...stateInfo,
    visibilityBefore, visibilityMidway: actions && actions.visibilityMidway, visibilityAfter,
    landed: {
      click: Boolean(actions && actions.afterClick.click >= 1),
      type: page.value === 'abc',
      keydowns: page.counts.keydown || 0,
      drag: page.dragged,
      pointermoves: page.counts.pointermove || 0,
    },
    visibilityChanges: page.visibilityChanges, visibilityLog: page.visibilityLog.join(','),
    framesDuring: page.frames - framesBefore,
    millisecondsToVisible, restoredForeground,
    timings: actions && actions.timings, totalMilliseconds,
    hold: hold ? hold.stats() : null,
    error,
  };
  console.log(JSON.stringify(row));
  return row;
}

app.whenReady().then(async () => {
  targetWindow = new BrowserWindow({ x: 60, y: 60, width: 520, height: 420, show: false, title: 'probe target' });
  coverWindow = new BrowserWindow({ x: 0, y: 0, width: 900, height: 700, show: false, title: 'probe cover' });
  await targetWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(TARGET_PAGE));
  await coverWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(COVER_PAGE));
  targetWindow.webContents.debugger.attach('1.3');
  targetWindow.show();
  await sleep(500);
  const meta = { electron: process.versions.electron, chrome: process.versions.chrome, platform: process.platform, occlusionOff: OCCLUSION_OFF };
  console.log(JSON.stringify(meta));
  const rows = [];
  for (const state of STATES) {
    for (const mitigation of MITIGATIONS) {
      if (mitigation === 'showinactive' && state !== 'minimized') continue;
      rows.push(await runRow(state, mitigation));
    }
    // Re-run the control last, to catch a mitigation that leaks into later rows.
    if (state !== 'visible') rows.push(await runRow(state, 'none'));
  }
  if (OUTPUT_FILE) fs.writeFileSync(OUTPUT_FILE, JSON.stringify({ meta, rows }, null, 2));
  app.exit(0);
}).catch((error) => {
  console.error('PROBE FAILED', error);
  app.exit(1);
});
