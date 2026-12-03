#!/usr/bin/env node
/*
 * MANUAL PROBE - NEVER WIRED INTO TESTS OR CI. WINDOWS ONLY.
 *
 * Does a passkey request in a Browser surface open Windows' "Choose a passkey"
 * dialog when it should not, and still open it when it should? The evidence
 * behind `src/main/browser/passkey-guard.ts` (decision 47) and the guest preload
 * `src/preload/guest-preload.ts` (decision 51), both in
 * docs/architecture/embedded-browser/decision-log.md. Re-run it on an Electron
 * upgrade: whether Chromium honours `WebAuthn.enable` before a page's first
 * load, and whether a Session preload runs before a page's first script, are not
 * things a unit test can see.
 *
 * It times `CredentialUIBroker.exe`, the process that draws the dialog, while a
 * page that asks for a passkey as it loads (`mediation: 'conditional'`, the way
 * a sign-in page offers a saved passkey in its email field) runs in a
 * `<webview>`, a popup or a hidden window. The shipped `cdp.ts`,
 * `guest-session-policy.ts` and guest preload are bundled and driven, so the
 * probe tests the real install, registration and shim, not copies. The policy
 * and the preload are minified as the release build minifies them; `cdp.ts`
 * is not, so its errors stay readable.
 *
 * Modes (each runs in its own Electron process):
 *   baseline      a webview nobody armed and no guest preload: the dialog
 *                 SHOULD appear
 *   armed         armed at web-contents-created: no dialog; also runs a get,
 *                 a create and a get by credential id
 *   cross-origin  armed, then navigated to a second origin: no dialog
 *   partition     armed only through the guard's match, `session.fromPartition`
 *                 against the new guest's session: no dialog
 *   lane          a hidden window armed before its first loadURL: no dialog
 *   released      armed, then the authenticator removed, then a get: the
 *                 dialog SHOULD appear again
 *   person-conditional   a person's pane: unarmed, the guest preload registered
 *                 on a fresh Session inside web-contents-created as the app
 *                 does. The load-time conditional request: no dialog, and the
 *                 page reads the capabilities as false
 *   person-explicit      the same pane, then an explicit get(): the dialog
 *                 SHOULD appear
 *   person-cross-origin  the same pane navigated to a second origin, which
 *                 asks conditionally: no dialog
 *   person-popup  the pane opens a popup on its Session that asks
 *                 conditionally: no dialog
 *   person-subframe      INFO. A cross-site iframe asks conditionally, with
 *                 nodeIntegrationInSubFrames off, which the app does not do
 *   person-subframe-same-origin  INFO. The same for a same-origin iframe:
 *                 why the app opts in
 *   person-subframe-optin  a cross-site and a same-origin iframe ask
 *                 conditionally, with the app's opt-in (the guest stays
 *                 sandboxed): no dialog
 *   arm-during-request   INFO. An unarmed explicit get() whose dialog is up,
 *                 then the virtual authenticator goes on: does the dialog
 *                 close, and how does the request end? (task #1304, H2)
 *   google        INFO, needs network, only when named. accounts.google.com
 *                 in a person's pane with the guest preload
 *   google-baseline  INFO, needs network, only when named. The same page
 *                 with no guest preload
 *
 * Usage:
 *   node scripts/probe-passkey-dialog.js [mode ...]
 *
 * With no mode it runs every mode but the two google ones. A dialog that opens
 * closes when the page aborts its request a few seconds later. Windows shows
 * it on your screen while it is up, so run this at the machine, and let each
 * run finish: Cancel on a dialog the probe expects ends that request early.
 * A dialog already up when a mode starts is left out of its timing and named
 * in its events, but Windows may refuse the mode's own request while it is up,
 * so close it before a mode that expects a dialog.
 *
 * Measured 2026-11-23 on Electron 45, Windows 11 build 26200:
 * - baseline: the dialog came up 2 s after load and stayed until the abort.
 * - armed, cross-origin, partition and lane: 0 ms of dialog. The load-time
 *   request and an explicit get failed at once with NotAllowedError. A create
 *   succeeded, and a get naming the new credential then succeeded.
 * - released: the next get reached Windows again.
 * The person-* and later modes: see decision 51.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFile, spawn } = require('node:child_process');

const PORTS = [47811, 47812];
const ORIGIN_A = `http://localhost:${PORTS[0]}/`;
const ORIGIN_B = `http://localhost:${PORTS[1]}/`;
/** Another SITE, not only another origin, so Chromium can put the frame in its own process. */
const CROSS_SITE_B = `http://127.0.0.1:${PORTS[1]}/`;
const PARTITION = 'persist:kng-passkey-probe';
const DEFAULT_MODES = [
  'baseline', 'armed', 'cross-origin', 'partition', 'lane', 'released',
  'person-conditional', 'person-explicit', 'person-cross-origin', 'person-popup',
  'person-subframe', 'person-subframe-same-origin', 'person-subframe-optin', 'arm-during-request',
];
const MODES = [...DEFAULT_MODES, 'google', 'google-baseline'];
/** Modes where the dialog must appear. */
const DIALOG_EXPECTED = new Set(['baseline', 'released', 'person-explicit']);
/** Modes that measure and report, with no expected answer. */
const INFORMATIONAL = new Set(['arm-during-request', 'google', 'google-baseline', 'person-subframe', 'person-subframe-same-origin']);
/** Modes whose guest gets the guest preload, the way the app installs it. */
const WITH_GUEST_PRELOAD = new Set([
  'person-conditional', 'person-explicit', 'person-cross-origin', 'person-popup',
  'person-subframe', 'person-subframe-same-origin', 'person-subframe-optin', 'google',
]);
/** Modes that run on a fresh person's jar rather than the default or the armed partition. */
const ON_PERSON_JAR = new Set([
  ...WITH_GUEST_PRELOAD, 'google-baseline', 'arm-during-request',
]);

const PAGE = `<!doctype html><html><body>
<input autocomplete="username webauthn" />
<script>
const log = []; window.__log = log;
const rec = (entry) => log.push({ t: Math.round(performance.now()), ...entry });
const params = new URLSearchParams(location.search);
const steps = (params.get('do') || '').split(',').filter(Boolean);
const abortMs = Number(params.get('abort') || 6000);
const challenge = () => crypto.getRandomValues(new Uint8Array(32));
async function withAbort(label, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), abortMs);
  const started = performance.now();
  try {
    const result = await run(controller.signal);
    if (result && result.rawId && label === 'create') window.__created = result.rawId;
    rec({ ev: label + '-ok', ms: Math.round(performance.now() - started) });
  } catch (error) {
    rec({ ev: label + '-err', name: error.name, ms: Math.round(performance.now() - started) });
  } finally { clearTimeout(timer); }
}
const publicKey = () => ({ challenge: challenge(), rpId: location.hostname, userVerification: 'preferred', timeout: 60000 });
const actions = {
  caps: async () => {
    const available = typeof PublicKeyCredential.isConditionalMediationAvailable === 'function'
      ? await PublicKeyCredential.isConditionalMediationAvailable() : 'absent';
    const capabilities = typeof PublicKeyCredential.getClientCapabilities === 'function'
      ? await PublicKeyCredential.getClientCapabilities() : null;
    rec({ ev: 'caps', available, conditionalGet: capabilities ? capabilities.conditionalGet : 'absent',
      conditionalCreate: capabilities ? capabilities.conditionalCreate : 'absent', processInPage: typeof process, requireInPage: typeof require, hasOpener: Boolean(window.opener) });
  },
  conditional: () => withAbort('conditional', (signal) => navigator.credentials.get({ mediation: 'conditional', signal, publicKey: publicKey() })),
  get: () => withAbort('get', (signal) => navigator.credentials.get({ signal, publicKey: publicKey() })),
  getById: () => withAbort('getById', (signal) => navigator.credentials.get({ signal, publicKey: { ...publicKey(), allowCredentials: window.__created ? [{ type: 'public-key', id: window.__created }] : [] } })),
  create: () => withAbort('create', (signal) => navigator.credentials.create({ signal, publicKey: { challenge: challenge(), rp: { name: 'probe', id: location.hostname }, user: { id: new Uint8Array(16), name: 'probe', displayName: 'probe' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' }, timeout: 60000 } })),
  popup: () => { window.open(params.get('popup'), '_blank', 'width=600,height=500'); rec({ ev: 'popup-opened' }); },
  frame: () => {
    for (const source of params.getAll('frame')) {
      const frame = document.createElement('iframe');
      frame.allow = 'publickey-credentials-get *; publickey-credentials-create *';
      frame.src = source;
      document.body.appendChild(frame);
    }
    rec({ ev: 'frame-added' });
  },
};
window.__run = async (list) => { for (const step of list) await actions[step](); rec({ ev: 'done' }); };
(async () => {
  rec({ ev: 'load' });
  if (steps.includes('conditional')) void actions.conditional();
  await window.__run(steps.filter((step) => step !== 'conditional'));
})();
</script></body></html>`;

// ---------------------------------------------------------------------------
// Electron side: one mode, one process.
// ---------------------------------------------------------------------------

async function runModeInElectron(mode) {
  const { app, BrowserWindow, session } = require('electron');
  const cdp = require(process.env.PROBE_CDP_BUNDLE);
  const guestPolicy = require(process.env.PROBE_POLICY_BUNDLE);
  const startedAt = Date.now();
  const result = { mode, dialogMs: 0, dialogFirstAtMs: null, events: [], page: null };
  const note = (event) => result.events.push({ atMs: Date.now() - startedAt, ...event });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Dialog processes by pid, from `tasklist`'s CSV form. */
  const listDialogPids = () => new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq CredentialUIBroker.exe', '/NH', '/FO', 'CSV'], (error, stdout) => {
      if (error) return resolve([]);
      resolve([...stdout.matchAll(/"CredentialUIBroker\.exe","(\d+)"/gi)].map((match) => match[1]));
    });
  });
  // A dialog already up when the mode starts is another run's (or a stray one
  // nobody closed), so it is left out of this mode's timing and reported.
  const preexistingDialogPids = new Set(await listDialogPids());
  if (preexistingDialogPids.size > 0) note({ ev: 'preexisting-dialog-ignored', pids: [...preexistingDialogPids] });

  let dialogSince = null;
  const poll = setInterval(() => {
    void listDialogPids().then((pids) => {
      const present = pids.some((pid) => !preexistingDialogPids.has(pid));
      const now = Date.now();
      if (present && dialogSince === null) {
        dialogSince = now;
        if (result.dialogFirstAtMs === null) result.dialogFirstAtMs = now - startedAt;
        note({ ev: 'dialog-up' });
      }
      if (!present && dialogSince !== null) {
        result.dialogMs += now - dialogSince;
        dialogSince = null;
        note({ ev: 'dialog-down' });
      }
    });
  }, 250);

  const finish = () => setTimeout(() => {
    clearInterval(poll);
    if (dialogSince !== null) result.dialogMs += Date.now() - dialogSince;
    console.log('RESULT ' + JSON.stringify(result));
    app.exit(0);
  }, 1500);

  const arm = async (guest, label) => {
    const attached = cdp.isDebuggerAttached(guest) || cdp.attachDebugger(guest);
    const installed = await cdp.ensureVirtualAuthenticator(guest);
    note({ ev: 'arm', label, attached, installed });
  };
  const readLog = async (contents) => {
    try { return await contents.executeJavaScript('window.__log || null'); } catch (error) { return String(error); }
  };
  /** Waits for the page's `doneCount`th `done`: a run started after load ends in a second one. */
  const waitDone = async (contents, timeoutMs, doneCount = 1) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const log = await readLog(contents);
      if (Array.isArray(log) && log.filter((entry) => entry.ev === 'done').length >= doneCount) return log;
      await wait(250);
    }
    return readLog(contents);
  };

  await app.whenReady();
  setTimeout(() => { note({ ev: 'global-timeout' }); finish(); }, 60000);

  if (mode === 'lane') {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    await arm(window.webContents, 'before-first-load');
    await window.webContents.loadURL(ORIGIN_A + '?do=conditional,get&abort=6000');
    await wait(7000);
    result.page = await waitDone(window.webContents, 15000);
    return finish();
  }

  // A person's pane runs on a jar this run has not touched, so the first
  // registration races the first load exactly as it does in the app.
  const personPartition = `kng-passkey-probe-person-${process.pid}`;
  const usesGuestPreload = WITH_GUEST_PRELOAD.has(mode);
  // The app opts every guest in (decision 51); the two subframe modes without it measure why.
  const subframeOptIn = usesGuestPreload && mode !== 'person-subframe' && mode !== 'person-subframe-same-origin';
  let popupContents = null;

  const guestReady = new Promise((resolve) => {
    app.on('web-contents-created', (_event, contents) => {
      // The host's will-attach-webview, hardened as src/main/index.ts does it.
      contents.on('will-attach-webview', (_attachEvent, webPreferences) => {
        delete webPreferences.preload;
        webPreferences.nodeIntegration = false;
        webPreferences.contextIsolation = true;
        webPreferences.sandbox = true;
        if (subframeOptIn) webPreferences.nodeIntegrationInSubFrames = true;
      });
      if (contents.getType() !== 'webview') {
        if (contents.getType() === 'window' && popupContents === null && result.events.some((entry) => entry.ev === 'guest-created')) {
          popupContents = contents;
          note({ ev: 'popup-created' });
        }
        return;
      }
      note({ ev: 'guest-created' });
      if (usesGuestPreload) {
        // The app's own call, at the app's own point.
        guestPolicy.installEmbeddedBrowserSessionPolicy(contents.session);
        note({ ev: 'guest-preload-registered', scripts: contents.session.getPreloadScripts().map((script) => script.id) });
        contents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 600,
            height: 500,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              ...(subframeOptIn ? { nodeIntegrationInSubFrames: true } : {}),
              session: contents.session,
            },
          },
        }));
      }
      if (mode === 'partition') {
        const matches = session.fromPartition(PARTITION) === contents.session;
        note({ ev: 'partition-match', matches });
        if (matches) void arm(contents, 'at-creation-by-partition');
      } else if (['armed', 'cross-origin', 'released'].includes(mode)) {
        void arm(contents, 'at-creation');
      }
      resolve(contents);
    });
  });

  const firstUrl = {
    baseline: ORIGIN_A + '?do=conditional&abort=6000',
    armed: ORIGIN_A + '?do=conditional,get,create,getById&abort=6000',
    'cross-origin': ORIGIN_A + '?do=',
    partition: ORIGIN_A + '?do=conditional&abort=6000',
    released: ORIGIN_A + '?do=&abort=4000',
    'person-conditional': ORIGIN_A + '?do=conditional,caps&abort=6000',
    'person-explicit': ORIGIN_A + '?do=conditional,caps&abort=6000',
    'person-cross-origin': ORIGIN_A + '?do=caps',
    'person-popup': ORIGIN_A + '?do=popup&popup=' + encodeURIComponent(ORIGIN_B + '?do=conditional,caps&abort=6000'),
    'person-subframe': ORIGIN_A + '?do=frame&frame=' + encodeURIComponent(CROSS_SITE_B + '?do=conditional,caps&abort=6000'),
    'person-subframe-same-origin': ORIGIN_A + '?do=frame&frame=' + encodeURIComponent(ORIGIN_A + '?do=conditional,caps&abort=6000'),
    'person-subframe-optin': ORIGIN_A + '?do=frame&frame=' + encodeURIComponent(CROSS_SITE_B + '?do=conditional,caps&abort=6000')
      + '&frame=' + encodeURIComponent(ORIGIN_A + '?do=conditional,caps&abort=6000'),
    'arm-during-request': ORIGIN_A + '?do=&abort=15000',
    google: 'https://accounts.google.com/',
    'google-baseline': 'https://accounts.google.com/',
  }[mode];
  let partitionAttribute = '';
  if (mode === 'partition') partitionAttribute = ` partition="${PARTITION}"`;
  else if (ON_PERSON_JAR.has(mode)) partitionAttribute = ` partition="${personPartition}"`;
  const host = new BrowserWindow({ width: 900, height: 700, webPreferences: { webviewTag: true } });
  await host.loadURL('data:text/html,' + encodeURIComponent(
    `<webview src="${firstUrl}"${partitionAttribute} allowpopups style="width:860px;height:640px"></webview>`,
  ));
  const guest = await guestReady;
  await new Promise((resolve) => guest.once('did-finish-load', resolve));
  note({ ev: 'guest-loaded' });

  if (mode === 'baseline' || mode === 'partition' || mode === 'person-conditional') {
    await wait(8000);
    result.page = await readLog(guest);
  } else if (mode === 'armed') {
    result.page = await waitDone(guest, 40000);
  } else if (mode === 'cross-origin') {
    await guest.loadURL(ORIGIN_B + '?do=conditional,get&abort=6000');
    result.page = await waitDone(guest, 20000);
    await wait(1000);
  } else if (mode === 'released') {
    await wait(1500);
    await cdp.removeVirtualAuthenticator(guest);
    note({ ev: 'released', armed: cdp.hasVirtualAuthenticator(guest) });
    await guest.executeJavaScript('window.__run(["get"])');
    result.page = await waitDone(guest, 15000, 2);
  } else if (mode === 'person-explicit') {
    // The conditional request has had 4 s to (wrongly) open a dialog first.
    await wait(4000);
    note({ ev: 'explicit-get' });
    await guest.executeJavaScript('window.__run(["get"])');
    result.page = await waitDone(guest, 15000, 2);
  } else if (mode === 'person-cross-origin') {
    await guest.loadURL(ORIGIN_B + '?do=conditional,caps&abort=6000');
    await wait(8000);
    result.page = await readLog(guest);
  } else if (mode === 'person-popup') {
    await wait(8000);
    result.page = { opener: await readLog(guest), popup: popupContents ? await readLog(popupContents) : 'no popup' };
  } else if (mode.startsWith('person-subframe')) {
    await wait(8000);
    const frames = guest.mainFrame.frames;
    const frameLogs = [];
    for (const frame of frames) {
      try { frameLogs.push({ url: frame.url, log: await frame.executeJavaScript('window.__log || null') }); } catch (error) { frameLogs.push({ url: frame.url, error: String(error) }); }
    }
    result.page = { top: await readLog(guest), frames: frameLogs };
  } else if (mode === 'arm-during-request') {
    void guest.executeJavaScript('window.__run(["get"])');
    note({ ev: 'explicit-get' });
    // Long enough for Windows to draw the dialog (2 s after a request, measured).
    await wait(4000);
    await arm(guest, 'during-request');
    result.page = await waitDone(guest, 25000, 2);
  } else if (mode === 'google' || mode === 'google-baseline') {
    await wait(12000);
    result.page = { url: guest.getURL() };
  }
  finish();
}

// ---------------------------------------------------------------------------
// Node side: serve the page, bundle the shipped code, run each mode.
// ---------------------------------------------------------------------------

/** The release build's esbuild options that change what a bundle's text is. */
const RELEASE_LIKE = { bundle: true, platform: 'node', format: 'cjs', target: 'node24', minify: true, external: ['electron'], logLevel: 'silent' };

async function bundleShipped(outDir) {
  const esbuild = require('esbuild');
  const source = (relative) => path.join(__dirname, '..', ...relative.split('/'));
  await esbuild.build({ ...RELEASE_LIKE, minify: false, entryPoints: [source('src/main/browser/cdp/cdp.ts')], outfile: path.join(outDir, 'cdp.js') });
  // guestPreloadPath() is `<__dirname>/guest-preload.js`, so the policy bundle
  // and the preload sit side by side, as index.js and guest-preload.js do.
  await esbuild.build({ ...RELEASE_LIKE, entryPoints: [source('src/main/browser/guest-session-policy.ts')], outfile: path.join(outDir, 'guest-session-policy.js') });
  await esbuild.build({ ...RELEASE_LIKE, entryPoints: [source('src/preload/guest-preload.ts')], outfile: path.join(outDir, 'guest-preload.js') });
  return { cdp: path.join(outDir, 'cdp.js'), policy: path.join(outDir, 'guest-session-policy.js') };
}

/** The page's origins are fixed, so a port already in use stops the probe and says which. */
function serve() {
  return PORTS.map((port) => http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(PAGE);
  }).on('error', (error) => {
    console.error(`Could not serve the probe page on port ${port}: ${error.message}`);
    process.exit(1);
  }).listen(port, '127.0.0.1'));
}

/** Past the child's own 60 s timeout, so this fires only for an Electron that hung. */
const CHILD_KILL_MS = 90000;

function runOne(electronPath, mode, bundles) {
  return new Promise((resolve) => {
    const child = spawn(electronPath, [__filename, '--probe-mode', mode], {
      env: { ...process.env, PROBE_CDP_BUNDLE: bundles.cdp, PROBE_POLICY_BUNDLE: bundles.policy },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errorOutput = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errorOutput += chunk; });
    const killTimer = setTimeout(() => child.kill(), CHILD_KILL_MS);
    child.on('exit', () => {
      clearTimeout(killTimer);
      const line = output.split('\n').find((candidate) => candidate.startsWith('RESULT '));
      if (line) return resolve(JSON.parse(line.slice('RESULT '.length)));
      resolve({ mode, error: 'no result line', stderr: errorOutput.slice(-2000) });
    });
  });
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('This probe times a Windows process (CredentialUIBroker.exe) and runs on Windows only.');
    process.exitCode = 2;
    return;
  }
  const requested = process.argv.slice(2);
  const modes = requested.length > 0 ? requested : DEFAULT_MODES;
  const unknown = modes.filter((mode) => !MODES.includes(mode));
  if (unknown.length > 0) {
    console.error(`Unknown mode: ${unknown.join(', ')}. Modes: ${MODES.join(', ')}.`);
    process.exitCode = 2;
    return;
  }
  const electronPath = require('electron');
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-passkey-probe-'));
  const bundles = await bundleShipped(bundleDir);
  const servers = serve();
  let failed = 0;
  try {
    // One at a time: two probe windows on screen at once occlude each other.
    for (const mode of modes) {
      const result = await runOne(electronPath, mode, bundles);
      const sawDialog = (result.dialogMs ?? 0) > 0;
      const dialogText = `dialog ${result.dialogMs ?? '?'} ms${result.dialogFirstAtMs !== null && result.dialogFirstAtMs !== undefined ? ` (first up at ${result.dialogFirstAtMs} ms)` : ''}`;
      if (INFORMATIONAL.has(mode)) {
        console.log(`INFO ${mode}: ${dialogText}`);
      } else {
        const expectsDialog = DIALOG_EXPECTED.has(mode);
        const pass = !result.error && sawDialog === expectsDialog;
        if (!pass) failed += 1;
        console.log(`${pass ? 'PASS' : 'FAIL'} ${mode}: ${dialogText} (expected ${expectsDialog ? 'a dialog' : 'none'})`);
      }
      console.log(`  page: ${JSON.stringify(result.page)}`);
      if (result.events?.length) console.log(`  events: ${JSON.stringify(result.events)}`);
      if (result.stderr) console.log(`  stderr: ${result.stderr}`);
    }
  } finally {
    for (const server of servers) server.close();
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

const modeFlag = process.argv.indexOf('--probe-mode');
if (process.versions.electron && modeFlag !== -1) {
  void runModeInElectron(process.argv[modeFlag + 1]);
} else {
  void main();
}
