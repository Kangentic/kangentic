/**
 * The guest preload's main-world shim (decision 51): a page's passkey AUTOFILL
 * request (`mediation: 'conditional'`) never reaches the browser, so Electron
 * cannot hand it to Windows, which drew "Choose a passkey" on every sign-in
 * page a person opened in the pane. An explicit request must still pass through
 * untouched, or a person's own passkey and phone sign-ins break.
 *
 * `contextBridge.executeInMainWorld` sends the function to the page as SOURCE
 * TEXT, so each case runs it rebuilt from its text in a fresh `vm` world, never
 * the imported closure: once from the TypeScript source, and once from the
 * guest preload bundled with the release build's options (minified), which is
 * what catches a bundler helper the text would reference and the page lacks.
 * The bundle options are checked against `esbuildCommon` in `scripts/build.js`
 * (target, format, minify), so a change to the release options fails here
 * instead of leaving the "minified like the release" claim stale.
 */
import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { suppressConditionalMediation } from '../../src/preload/passkey-conditional-shim';

const REPO_ROOT = path.join(__dirname, '..', '..');

interface RecordedCall {
  method: 'get' | 'create';
  receiver: unknown;
  callArguments: unknown[];
}

interface FakeWorld {
  calls: RecordedCall[];
  container: { get: (...callArguments: unknown[]) => Promise<unknown>; create: (...callArguments: unknown[]) => Promise<unknown> };
  publicKeyCredential: Record<string, unknown>;
  containerPrototype: object;
}

/** A page's globals as far as the shim reads them, then the shim run from `source`. */
function runInFakeWorld(
  source: string,
  options: { withCapabilities?: boolean; withConditionalCheck?: boolean; withoutPublicKeyCredential?: boolean; withoutCredentialsContainer?: boolean } = {},
): FakeWorld {
  const calls: RecordedCall[] = [];
  const containerPrototype = {};
  for (const method of ['get', 'create'] as const) {
    // Non-enumerable, as on a real prototype, so the descriptor check means something.
    Object.defineProperty(containerPrototype, method, {
      value: function (this: unknown, ...callArguments: unknown[]) {
        calls.push({ method, receiver: this, callArguments });
        return Promise.resolve(`browser-${method}`);
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  const publicKeyCredential: Record<string, unknown> = {};
  if (options.withConditionalCheck !== false) publicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(true);
  if (options.withCapabilities !== false) {
    // A regular function that, like the browser's, refuses a call whose receiver is not
    // PublicKeyCredential, so the shim's `originalCapabilities.call(this)` is pinned.
    publicKeyCredential.getClientCapabilities = function getClientCapabilities(this: unknown) {
      if (this !== publicKeyCredential) return Promise.reject(new TypeError('Illegal invocation'));
      return Promise.resolve({ conditionalGet: true, conditionalCreate: true, hybridTransport: true, userVerifyingPlatformAuthenticator: true });
    };
  }
  const globals: Record<string, unknown> = { DOMException };
  if (!options.withoutCredentialsContainer) globals.CredentialsContainer = { prototype: containerPrototype };
  if (!options.withoutPublicKeyCredential) globals.PublicKeyCredential = publicKeyCredential;
  const world = vm.createContext(globals);
  vm.runInContext(`(${source})()`, world);
  const container = Object.create(containerPrototype) as FakeWorld['container'];
  return { calls, container, publicKeyCredential, containerPrototype };
}

/** 'pending' if the promise has not settled within a few ticks. */
async function settledState(promise: Promise<unknown>): Promise<'resolved' | 'rejected' | 'pending'> {
  return Promise.race([
    promise.then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 25)),
  ]);
}

/** The shim's text as the guest preload's minified bundle hands it to `executeInMainWorld`. */
async function shimTextFromBundledPreload(): Promise<string> {
  const output = await build({
    entryPoints: [path.join(REPO_ROOT, 'src', 'preload', 'guest-preload.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    external: ['electron'],
    write: false,
    logLevel: 'silent',
  });
  const bundleText = output.outputFiles[0].text;
  let captured: unknown = null;
  const fakeElectron = { contextBridge: { executeInMainWorld: (script: { func: unknown }) => { captured = script.func; } } };
  const bundleModule = { exports: {} };
  vm.runInNewContext(bundleText, {
    module: bundleModule,
    exports: bundleModule.exports,
    require: (name: string) => {
      if (name === 'electron') return fakeElectron;
      throw new Error(`the guest preload bundle required ${name}`);
    },
  });
  if (typeof captured !== 'function') throw new Error('the guest preload never called executeInMainWorld with a function');
  return Function.prototype.toString.call(captured);
}

// One esbuild run for the whole file, however many cases read the bundled text.
let bundledShimTextPromise: Promise<string> | null = null;
function bundledShimText(): Promise<string> {
  bundledShimTextPromise ??= shimTextFromBundledPreload();
  return bundledShimTextPromise;
}

describe('the bundle options this test builds with', () => {
  // The test copies three release options. If the release changes them, the "minified like
  // the release" claim above is stale, so read them back from scripts/build.js.
  it('match esbuildCommon in scripts/build.js', () => {
    const buildScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const commonBlock = buildScript.match(/const esbuildCommon = \{[\s\S]*?\n\};/)?.[0];
    expect(commonBlock, 'esbuildCommon block found in scripts/build.js').toBeDefined();
    expect(commonBlock).toContain("target: 'node24'");
    expect(commonBlock).toContain("format: 'cjs'");
    expect(commonBlock).toContain('minify: true');
  });
});

const sources: Array<[string, () => Promise<string>]> = [
  ['its own source text', async () => suppressConditionalMediation.toString()],
  ['the minified guest preload bundle', bundledShimText],
];

describe.each(sources)('the passkey autofill shim, run from %s', (_label, readSource) => {
  it('reports conditional mediation as unavailable', async () => {
    const world = runInFakeWorld(await readSource());
    const check = world.publicKeyCredential.isConditionalMediationAvailable as () => Promise<boolean>;
    expect(await check()).toBe(false);
  });

  it('turns off conditionalGet and conditionalCreate and keeps every other capability', async () => {
    const world = runInFakeWorld(await readSource());
    // A method call, so `this` is PublicKeyCredential, as a page calls it.
    const capabilities = await (world.publicKeyCredential as { getClientCapabilities: () => Promise<Record<string, boolean>> }).getClientCapabilities();
    expect(capabilities).toEqual({ conditionalGet: false, conditionalCreate: false, hybridTransport: true, userVerifyingPlatformAuthenticator: true });
  });

  it('adds no capability method a runtime does not have', async () => {
    const world = runInFakeWorld(await readSource(), { withCapabilities: false, withConditionalCheck: false });
    expect('getClientCapabilities' in world.publicKeyCredential).toBe(false);
    expect('isConditionalMediationAvailable' in world.publicKeyCredential).toBe(false);
  });

  it('never sends a conditional get or create to the browser, and holds it until the page aborts', async () => {
    const world = runInFakeWorld(await readSource());
    for (const method of ['get', 'create'] as const) {
      const controller = new AbortController();
      const request = world.container[method]({ mediation: 'conditional', signal: controller.signal, publicKey: {} });
      expect(await settledState(request), `${method} settled before the abort`).toBe('pending');
      const reason = new DOMException('The page moved on.', 'AbortError');
      controller.abort(reason);
      await expect(request).rejects.toBe(reason);
    }
    expect(world.calls).toEqual([]);
  });

  it('rejects with an AbortError when the signal aborts without a reason of its own', async () => {
    const world = runInFakeWorld(await readSource());
    const signal = { aborted: false, reason: undefined, listener: null as (() => void) | null,
      addEventListener(_type: string, listener: () => void) { this.listener = listener; } };
    const request = world.container.get({ mediation: 'conditional', signal });
    signal.aborted = true;
    signal.listener?.();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects at once for a signal that was already aborted', async () => {
    const world = runInFakeWorld(await readSource());
    const controller = new AbortController();
    controller.abort();
    const request = world.container.get({ mediation: 'conditional', signal: controller.signal });
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.calls).toEqual([]);
  });

  it('never settles a conditional request that has no signal, as Chrome does when nothing is picked', async () => {
    const world = runInFakeWorld(await readSource());
    expect(await settledState(world.container.get({ mediation: 'conditional' }))).toBe('pending');
    expect(world.calls).toEqual([]);
  });

  it('passes an explicit request through with the same receiver and arguments', async () => {
    const world = runInFakeWorld(await readSource());
    const getOptions = { publicKey: { challenge: new Uint8Array(1) } };
    const createOptions = { mediation: 'required', publicKey: { challenge: new Uint8Array(1) } };
    expect(await world.container.get(getOptions)).toBe('browser-get');
    expect(await world.container.create(createOptions, 'extra')).toBe('browser-create');
    expect(await world.container.get()).toBe('browser-get');
    expect(world.calls).toEqual([
      { method: 'get', receiver: world.container, callArguments: [getOptions] },
      { method: 'create', receiver: world.container, callArguments: [createOptions, 'extra'] },
      { method: 'get', receiver: world.container, callArguments: [] },
    ]);
  });

  it('passes a get with null options through to the browser', async () => {
    const world = runInFakeWorld(await readSource());
    expect(await world.container.get(null)).toBe('browser-get');
    expect(world.calls).toEqual([{ method: 'get', receiver: world.container, callArguments: [null] }]);
  });

  it('does not throw when the page has no PublicKeyCredential, and still holds a conditional get', async () => {
    const source = await readSource();
    let world: FakeWorld | undefined;
    expect(() => { world = runInFakeWorld(source, { withoutPublicKeyCredential: true }); }).not.toThrow();
    expect(await settledState(world!.container.get({ mediation: 'conditional' }))).toBe('pending');
    expect(world!.calls).toEqual([]);
  });

  it('does not throw when the page has no CredentialsContainer, and still patches PublicKeyCredential', async () => {
    const source = await readSource();
    let world: FakeWorld | undefined;
    expect(() => { world = runInFakeWorld(source, { withoutCredentialsContainer: true }); }).not.toThrow();
    const check = world!.publicKeyCredential.isConditionalMediationAvailable as () => Promise<boolean>;
    expect(await check()).toBe(false);
  });

  it('keeps the prototype methods non-enumerable and replaceable, as the originals were', async () => {
    const world = runInFakeWorld(await readSource());
    for (const method of ['get', 'create']) {
      const descriptor = Object.getOwnPropertyDescriptor(world.containerPrototype, method);
      expect(descriptor).toMatchObject({ enumerable: false, writable: true, configurable: true });
      expect((descriptor?.value as { name: string }).name).toBe(method);
    }
  });
});
