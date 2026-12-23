// Probe: what a large artifact canvas costs in the viewer, and what a board's picture costs main
// (#1527). It serves the built viewer and one saved artifact's version folders on loopback, shows
// them in a <webview> in a window that is off every display and never focused, and prints the
// numbers docs/integrations/mcp-server/artifact-tools.md cites under "What a large canvas costs".
//
// Usage, from the repo root after `npm run build`:
//   npx electron scripts/probe-artifact-canvas.js --canvas=<artifact folder holding v1..vN>
//     [--open=<version N>] [--swaps=16,17,16] [--keep=0] [--idle=3000] [--spin=<board|off>]
//     [--gestures=0] [--picture=<board file>] [--wide=2954] [--viewer=<built viewer folder>]
//     [--width=1400] [--height=900]
//
// --keep=0 shows every version change the way the viewer did before boards were kept. The canvas
// folder is only read. A hidden or parked window throttles frames, which is why native occlusion
// is switched off here: the window draws at the display's rate with nothing on screen.
// Every argument is a switch because Electron exits with -1, before any script runs, when an
// argument follows one that reads as a URL, and `canvas=C:\folder` reads as one.
const { app, BrowserWindow, nativeImage, screen, session } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const esbuild = require('esbuild');

const options = Object.fromEntries(process.argv.slice(2).filter((argument) => /^--[a-z]+=/.test(argument)).map((argument) => [argument.slice(2, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)]));
const repoRoot = path.join(__dirname, '..');
const canvasDir = path.resolve(options.canvas || '');
const viewerDir = path.resolve(options.viewer || path.join(repoRoot, '.vite', 'build', 'artifact-viewer'));
const width = Number(options.width || 1400);
const height = Number(options.height || 900);
const idleMs = Number(options.idle || 3000);
const WORK_PREFIX = 'kng-canvas-probe-';
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), WORK_PREFIX));
const TOKEN = '0'.repeat(48);

// A run cannot delete its own profile while Chromium holds it, so each run clears the folders
// earlier runs left. One under an hour old may belong to a run that is still going.
for (const name of fs.readdirSync(os.tmpdir())) {
  const folder = path.join(os.tmpdir(), name);
  if (!name.startsWith(WORK_PREFIX) || folder === workDir) continue;
  try {
    if (Date.now() - fs.statSync(folder).mtimeMs > 60 * 60 * 1000) fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    // Another run holds it. The next run tries again.
  }
}

app.setPath('userData', path.join(workDir, 'userdata'));
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, places = 0) => Math.round(value * 10 ** places) / 10 ** places;
const elapsed = (startedAt) => Number(process.hrtime.bigint() - startedAt) / 1e6;
const bundle = (entry, extra) => esbuild.buildSync({ entryPoints: [path.join(repoRoot, entry)], bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', ...extra });
/** A page that never loads or a guest that never attaches would hold the run open for good. */
const RUN_MAX_MS = 5 * 60 * 1000;
setTimeout(() => done(1, `gave up after ${RUN_MAX_MS / 60000} minutes`), RUN_MAX_MS);
function done(code, reason) {
  if (reason) console.log(reason);
  // Chromium still holds files in the profile here, so a later run clears what cannot go yet.
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    console.log(`left ${workDir}`);
  }
  app.exit(code);
}

/** The viewer, the version folders with the height reporter added, and each version's digest. */
function serve() {
  const reporter = { exports: {} };
  new Function('module', 'exports', 'require', bundle('src/artifact-viewer/board-height-reporter.ts', { write: false }).outputFiles[0].text)(reporter, reporter.exports, require);
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  const filesUnder = (folder, prefix = '') => fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? filesUnder(path.join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const segments = new URL(request.url, origin).pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const versionDir = segments.length >= 3 ? path.join(canvasDir, segments[2].split('.')[0]) : '';
      if (segments[0] === 'd' && segments.length === 3 && fs.existsSync(versionDir)) {
        const files = Object.fromEntries(filesUnder(versionDir).map((file) => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(versionDir, file))).digest('hex')]));
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Cache-Control', 'no-store');
        response.end(JSON.stringify({ files }));
        return;
      }
      const root = segments[0] === 'viewer' ? viewerDir : segments[0] === 'a' && segments.length >= 4 ? versionDir : null;
      const file = root ? path.join(root, ...(segments[0] === 'viewer' ? segments.slice(1) : segments.slice(3))) : '';
      if (!root || !path.resolve(file).startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.statusCode = 404;
        response.end();
        return;
      }
      const type = types[path.extname(file)] || 'application/octet-stream';
      response.setHeader('Content-Type', type);
      response.setHeader('Access-Control-Allow-Origin', 'null');
      response.setHeader('Cache-Control', segments[0] === 'a' ? 'private, max-age=31536000, immutable' : 'no-store');
      const bytes = fs.readFileSync(file);
      response.end(segments[0] === 'a' && type.startsWith('text/html') ? reporter.exports.beforeBodyEnd(bytes.toString('utf8'), reporter.exports.boardHeightReporter(origin)) : bytes);
    });
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

/** Runs in the viewer page: frame times, and one show timed until the version before is gone. */
function inViewer() {
  const probe = { frames: [], recording: false };
  let loopId = 0;
  probe.start = () => {
    probe.frames = [];
    probe.recording = true;
    loopId += 1;
    const mine = loopId;
    const loop = (time) => {
      if (!probe.recording || mine !== loopId) return;
      probe.frames.push(time);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return true;
  };
  probe.stop = () => {
    probe.recording = false;
    const gaps = probe.frames.slice(1).map((time, index) => time - probe.frames[index]).sort((first, second) => first - second);
    const span = probe.frames.length > 1 ? probe.frames[probe.frames.length - 1] - probe.frames[0] : 0;
    return { fps: span ? Math.round((gaps.length / span) * 1000) : 0, p95: gaps.length ? Math.round(gaps[Math.floor(gaps.length * 0.95)]) : 0 };
  };
  probe.show = (version) => new Promise((resolve) => {
    const layer = document.getElementById('layer');
    const startedAt = performance.now();
    const before = new Set(layer.querySelectorAll('iframe'));
    const marks = { loads: 0, peakFrames: 0 };
    const countLoad = (event) => {
      if (event.target instanceof HTMLIFrameElement) marks.loads += 1;
    };
    layer.addEventListener('load', countLoad, true);
    let seenLoading = false;
    window.__kngViewer.show({ version });
    const tick = () => {
      const state = document.documentElement.dataset.viewerState;
      marks.peakFrames = Math.max(marks.peakFrames, layer.querySelectorAll('iframe').length);
      if (state === 'loading') seenLoading = true;
      const drawn = seenLoading && (state === 'laid-out' || state === 'timed-out') && !layer.querySelector('.board[data-leaving]') && layer.style.opacity === '';
      if (!drawn && performance.now() - startedAt < 30000) {
        requestAnimationFrame(tick);
        return;
      }
      layer.removeEventListener('load', countLoad, true);
      const frames = [...layer.querySelectorAll('iframe')];
      resolve({ ...marks, ms: Math.round(performance.now() - startedAt), state, frames: frames.length, kept: frames.filter((frame) => before.has(frame)).length });
    };
    requestAnimationFrame(tick);
  });
  probe.tops = () => [...document.querySelectorAll('#layer .board:not([data-leaving])')].map((board) => ({ top: parseFloat(board.style.top) || 0, file: board.querySelector('iframe').src.split('/').pop() }));
  window.__probe = probe;
  return true;
}

/** Runs in every board: all its animations paused, and one test element in the corner. */
function placeInBoard(markup) {
  for (const animation of document.getAnimations()) animation.pause();
  document.getElementById('kng-probe-test')?.remove();
  const holder = document.createElement('div');
  holder.id = 'kng-probe-test';
  holder.style.cssText = 'position:fixed;top:12px;left:12px;z-index:99999';
  holder.innerHTML = markup;
  document.body.append(holder);
  return true;
}

const SPINNER = (attributes) => `<svg ${attributes} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="red" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
const SPINNER_TRIES = [
  ['nothing playing', ''],
  ['svg spinner', SPINNER('class="animate-spin"')],
  ['svg spinner in a zoom: 2 box', `<div style="zoom:2">${SPINNER('class="animate-spin"')}</div>`],
  ['svg spinner in a zoom: 1.5 box', `<div style="zoom:1.5">${SPINNER('class="animate-spin"')}</div>`],
  ['svg spinner in a transform: scale(2) box', `<div style="transform:scale(2);transform-origin:0 0">${SPINNER('class="animate-spin"')}</div>`],
  ['svg spinner in .kng-closeup-cut', `<div class="kng-closeup-cut">${SPINNER('class="animate-spin"')}</div>`],
  ['div spinner in a zoom: 2 box', '<div style="zoom:2"><div class="animate-spin" style="width:14px;height:14px;background:red"></div></div>'],
  ['zoom: 2, svg with will-change: transform', `<div style="zoom:2">${SPINNER('class="animate-spin" style="will-change:transform"')}</div>`],
  ['zoom: 2, svg with contain: strict', `<div style="zoom:2">${SPINNER('class="animate-spin" style="contain:strict"')}</div>`],
  ['zoom: 2, a span spins a still svg', `<div style="zoom:2"><span class="animate-spin" style="display:inline-flex">${SPINNER('')}</span></div>`],
];

/** The longest main went without running a 1 ms timer while `work` ran, and how long `work` took. */
async function stall(work) {
  let last = process.hrtime.bigint();
  let held = 0;
  const timer = setInterval(() => {
    held = Math.max(held, elapsed(last));
    last = process.hrtime.bigint();
  }, 1);
  const startedAt = process.hrtime.bigint();
  const value = await work();
  const total = elapsed(startedAt);
  await sleep(5);
  clearInterval(timer);
  return { value, total, held };
}

/** A board's picture as a PNG: Chromium's encoder on main against the picture thread. */
async function pictureCosts(origin, version, file) {
  const threadFile = path.join(workDir, 'artifact-picture-thread.js');
  bundle('src/main/artifacts/local/picture/picture-thread-entry.ts', { outfile: threadFile });
  bundle('src/main/artifacts/local/picture/picture-thread-client.ts', { outfile: path.join(workDir, 'client.js'), external: ['electron'] });
  const threads = require(path.join(workDir, 'client.js')).createPictureThreads((request) => new Worker(threadFile, { workerData: request }));
  const inThread = await new Promise((resolve) => new Worker('require("worker_threads").parentPort.postMessage(typeof require("electron"))', { eval: true }).once('message', resolve));
  console.log(`require('electron') in a worker thread is a ${inThread}, so nativeImage stays on main`);

  // The order Chromium holds a pixel in on this platform, read from one pure red pixel.
  const red = nativeImage.createFromBuffer(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP5z8AAAAMRAQTFzuHFAAAAAElFTkSuQmCC', 'base64')).toBitmap();
  const order = red[0] === 255 ? 'rgba' : 'bgra';
  console.log(`one red pixel reads ${[...red].join(',')}: ${order}`);
  const encode = (image) => threads.encode(image.toBitmap(), { ...image.getSize(), order });
  const differing = (first, second) => {
    const one = nativeImage.createFromBuffer(first).toBitmap();
    const other = nativeImage.createFromBuffer(second).toBitmap();
    let count = one.length === other.length ? 0 : -1;
    for (let index = 0; count >= 0 && index < one.length; index += 1) if (one[index] !== other[index]) count += 1;
    return count;
  };

  const page = new BrowserWindow({ show: false, width: 1968, height: 3000, webPreferences: { offscreen: true } });
  await page.loadURL(`${origin}/a/${TOKEN}/v${version}/${file}`);
  await sleep(1500);
  const drawn = await page.webContents.capturePage();
  page.destroy();
  // --wide gives the picture the width a board has on a scaled display (2954 for a 1.5x one).
  const captured = options.wide ? drawn.resize({ width: Number(options.wide), quality: 'best' }) : drawn;
  const size = captured.getSize();
  const fresh = () => nativeImage.createFromBitmap(captured.toBitmap(), size);
  const scale = Math.min(1, 2000 / Math.max(size.width, size.height));
  const sized = (image) => image.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale), quality: 'best' });
  console.log(`picture of ${file}: ${size.width} x ${size.height}`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const onMain = await stall(async () => {
      const image = fresh();
      return [image.toPNG(), sized(image).toPNG()];
    });
    const onThread = await stall(async () => {
      const image = fresh();
      return [await encode(image), await encode(sized(image))];
    });
    console.log(`  both PNGs on main ${onMain.total.toFixed(0)} ms, main held ${onMain.held.toFixed(0)} ms | on the thread ${onThread.total.toFixed(0)} ms, main held ${onThread.held.toFixed(0)} ms | channel values that differ: full ${differing(onMain.value[0], onThread.value[0])}, sized ${differing(onMain.value[1], onThread.value[1])}`);
  }
}

app.whenReady().then(async () => {
  if (!options.canvas || !fs.existsSync(canvasDir)) return done(1, '--canvas=<artifact folder holding v1..vN> is required');
  if (!fs.existsSync(path.join(viewerDir, 'index.html'))) return done(1, `no built viewer in ${viewerDir}: run npm run build, or pass --viewer=<folder>`);
  const versions = fs.readdirSync(canvasDir).map((name) => /^v(\d+)$/.exec(name)).filter(Boolean).map((match) => Number(match[1])).sort((first, second) => first - second);
  const firstVersion = Number(options.open || versions[versions.length - 1]);
  const swaps = (options.swaps === undefined ? [firstVersion - 1, firstVersion, firstVersion - 1, firstVersion] : options.swaps.split(',').filter(Boolean).map(Number)).filter((version) => versions.includes(version));
  const origin = await serve();
  await session.defaultSession.clearCache();

  const displays = screen.getAllDisplays();
  const window = new BrowserWindow({
    x: Math.min(...displays.map((display) => display.bounds.x)) - width - 400, y: screen.getPrimaryDisplay().bounds.y + 50,
    width, height, useContentSize: true, frame: false, show: false, focusable: false, skipTaskbar: true, webPreferences: { webviewTag: true },
  });
  const guestReady = new Promise((resolve) => app.on('web-contents-created', (_event, contents) => contents.getType() === 'webview' && resolve(contents)));
  const hostFile = path.join(workDir, 'host.html');
  fs.writeFileSync(hostFile, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#111}webview{position:fixed;left:0;top:0;width:100vw;height:100vh}</style><webview src="${origin}/viewer/index.html?a=${TOKEN}${options.keep === '0' ? '' : '&keep=1'}"></webview>`);
  await window.loadFile(hostFile);
  window.showInactive();
  const guest = await guestReady;
  if (guest.isLoading()) await new Promise((resolve) => guest.once('did-finish-load', resolve));

  // One CDP session per board frame, for each board's own style recalculation count.
  const cdp = guest.debugger;
  cdp.attach('1.3');
  const boardSessions = new Set();
  cdp.on('message', (_event, method, params) => {
    if (method === 'Target.attachedToTarget') {
      boardSessions.add(params.sessionId);
      cdp.sendCommand('Performance.enable', {}, params.sessionId).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') boardSessions.delete(params.sessionId);
  });
  await cdp.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const evaluate = async (expression) => {
    const answer = await cdp.sendCommand('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (answer.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(answer.exceptionDetails).slice(0, 300)}`);
    return answer.result.value;
  };
  const inBoards = (expression) => Promise.all([...boardSessions].map((sessionId) => cdp.sendCommand('Runtime.evaluate', { expression, returnByValue: true }, sessionId).catch(() => null)));
  const restyles = async () => {
    let total = 0;
    for (const sessionId of boardSessions) {
      const answer = await cdp.sendCommand('Performance.getMetrics', {}, sessionId).catch(() => null);
      total += answer ? answer.metrics.find((metric) => metric.name === 'RecalcStyleCount').value : 0;
    }
    return total;
  };
  // The boards share one process of their own, apart from the viewer page's.
  const boards = () => {
    const pids = new Set(guest.mainFrame.framesInSubtree.map((frame) => frame.osProcessId).filter((pid) => pid !== guest.getOSProcessId()));
    const mine = app.getAppMetrics().filter((metric) => pids.has(metric.pid));
    return { cpu: mine.reduce((sum, metric) => sum + (metric.cpu.cumulativeCPUUsage || 0), 0), megabytes: mine.reduce((sum, metric) => sum + (metric.memory.privateBytes || metric.memory.workingSetSize) / 1024, 0) };
  };
  const measured = async (run) => {
    const before = boards();
    const stylesBefore = await restyles();
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, boards().megabytes); }, 100);
    const value = await run();
    clearInterval(sampler);
    return { value, cpu: round(boards().cpu - before.cpu, 2), peak: round(Math.max(peak, boards().megabytes)), restyles: await restyles() - stylesBefore };
  };
  const show = async (version) => {
    const { value, cpu, peak } = await measured(() => evaluate(`window.__probe.show(${version})`));
    // A board goes on working after it is drawn: its arriving animations each asked for a measure.
    const { cpu: after } = await measured(() => sleep(2500));
    console.log(`show v${version}: ${value.ms} ms (${value.state}), ${value.loads} board loads, ${value.kept} of ${value.frames} frames kept, ${value.peakFrames} frames at the peak, boards process ${cpu} s of CPU to draw and ${after} s in the 2.5 s after, ${peak} MB at the peak`);
  };
  const gesture = async (name, count, deltaY, modifiers) => {
    await evaluate('window.__probe.start()');
    for (let index = 0; index < count; index += 1) {
      await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(width / 2), y: Math.round(height / 2), deltaX: 0, deltaY, modifiers, pointerType: 'mouse' });
      await sleep(16);
    }
    const frames = await evaluate('window.__probe.stop()');
    console.log(`${name}: ${frames.fps} frames a second of ${screen.getPrimaryDisplay().displayFrequency}, 95th percentile frame ${frames.p95} ms`);
  };

  await evaluate(`(${inViewer})()`);
  console.log(`canvas ${path.basename(canvasDir)}: versions ${versions[0]} to ${versions[versions.length - 1]}, view ${width} x ${height}, boards ${options.keep === '0' ? 'never kept' : 'kept when unchanged'}`);
  await show(firstVersion);
  for (const version of swaps) await show(version);

  // Every board in turn at the top of the view at 100%, with nothing moving but its own animations.
  if (idleMs > 0) {
    await evaluate('window.__kngViewer.reset(true)');
    await sleep(1500);
    const tops = await evaluate('window.__probe.tops()');
    for (const [index, board] of tops.entries()) {
      await evaluate(`window.__kngViewer.setView({ x: 0, y: ${-(board.top - 40)}, zoom: 1 })`);
      await sleep(1500);
      const { cpu, restyles: count } = await measured(() => sleep(idleMs));
      console.log(`idle on board ${index} (${board.file}): ${round(count / (idleMs / 1000))} restyles a second, boards process ${round((cpu / (idleMs / 1000)) * 100)}% of a core`);
    }
    // One spinner at a time on one board, so a count is that spinner's. A larger board costs more.
    if (options.spin !== 'off') {
      const board = tops[Number(options.spin || 0)] || tops[0];
      await evaluate(`window.__kngViewer.setView({ x: 0, y: ${-(board.top - 40)}, zoom: 1 })`);
      console.log(`one test element in the corner of ${board.file}:`);
      for (const [name, markup] of SPINNER_TRIES) {
        await inBoards(`(${placeInBoard})(${JSON.stringify(markup)})`);
        await sleep(700);
        const { cpu, restyles: count } = await measured(() => sleep(idleMs));
        console.log(`  ${name}: ${round(count / (idleMs / 1000))} restyles a second, boards process ${round((cpu / (idleMs / 1000)) * 100)}% of a core`);
      }
      await inBoards(`(() => { document.getElementById('kng-probe-test')?.remove(); for (const animation of document.getAnimations()) animation.play(); return true; })()`);
    }
  }
  if (options.gestures !== '0') {
    await evaluate('window.__kngViewer.fitWidth(true)');
    await sleep(1500);
    await gesture('zoom in from Fit width, 60 Ctrl+wheel steps', 60, -30, 2);
    await sleep(1000);
    await gesture('zoom back out, 60 Ctrl+wheel steps', 60, 30, 2);
    await evaluate('window.__kngViewer.reset(true)');
    await sleep(1500);
    await gesture('pan at 100%', 120, 100, 0);
  }
  if (options.picture) await pictureCosts(origin, firstVersion, options.picture);
  done(0);
}).catch((error) => done(1, `failed: ${error && error.stack || error}`));
