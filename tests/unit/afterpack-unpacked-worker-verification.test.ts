/**
 * build/afterPack.js - the platform branch that computes `unpackedRoot`
 * (the `app.asar.unpacked` tree electron-builder just produced) and hands it
 * to `verifyUnpackedWorkerModules` (build/verify-unpacked-worker.js).
 *
 * Neither existing suite touches this wiring:
 * - tests/unit/verify-unpacked-worker.test.ts calls
 *   `verifyUnpackedWorkerModules` directly with a hand-built `unpackedRoot`,
 *   so it never exercises afterPack.js's own darwin-vs-Windows/Linux branch
 *   that COMPUTES that root.
 * - No other test imports build/afterPack.js at all.
 *
 * A wrong branch here (say, `Resources` on Windows, or a missing `.app/
 * Contents` segment on macOS) points the gate at a directory that does not
 * exist, so `verifyUnpackedWorkerModules` throws for the wrong reason (path
 * not found) or, worse, silently checks nothing if the path happens to
 * resolve elsewhere - either way the DESKTOP-H protection this file exists
 * for goes untested until a real release build fails.
 *
 * `@electron/fuses` interception: `vi.mock('@electron/fuses', ...)` does NOT
 * intercept afterPack.js's own `require('@electron/fuses')` call, for the
 * same reason documented in tests/unit/upload-native-debug-files.test.ts -
 * afterPack.js is loaded via vite-node's require/import interop as a plain
 * CJS module, and its top-level `require()` calls resolve through Node's own
 * module cache, not vitest's mock registry. The working technique is the same
 * one that file uses: pre-seed Node's OWN `require.cache`, at each
 * dependency's real resolved path, with a fake module BEFORE importing
 * afterPack.js, and re-import afterPack.js (via `vi.resetModules()` +
 * `import()`) for every test so its top-level `require()` calls re-run
 * against whichever fake is installed for that test.
 *
 * build/install-spawn-helper.js is faked the same way. The real one compiles
 * C with xcrun on darwin, and its own suite (tests/unit/install-spawn-helper.test.ts)
 * covers what it does; this file pins only that afterPack.js calls it with the
 * computed `unpackedRoot` and propagates its failure.
 *
 * Tier: Unit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import linuxMinimum from '../../src/shared/release/linux-minimum.json';
// The REAL enum and reader, through the ESM loader, which the require.cache fake below does not
// touch. The fake hands afterPack.js this same enum, so a fuse added to @electron/fuses is a fuse
// the config is checked against.
import { FuseV1Options as RealFuseV1Options, FuseVersion as RealFuseVersion, getCurrentFuseWire } from '@electron/fuses';

const require = createRequire(import.meta.url);
const ELECTRON_FUSES_RESOLVED_PATH = require.resolve('@electron/fuses');
const VERIFY_UNPACKED_WORKER_RESOLVED_PATH = require.resolve('../../build/verify-unpacked-worker.js');
const VERIFY_NO_SOURCE_MAPS_RESOLVED_PATH = require.resolve('../../build/verify-no-source-maps.js');
const VERIFY_BUILD_ORIGIN_RESOLVED_PATH = require.resolve('../../build/verify-build-origin.js');
const INSTALL_SPAWN_HELPER_RESOLVED_PATH = require.resolve('../../build/install-spawn-helper.js');
const MSVC_RUNTIME_RESOLVED_PATH = require.resolve('../../build/msvc-runtime.js');

interface FakeFlipFusesCall {
  electronBinaryPath: string;
}

interface FakeVerifyUnpackedWorkerCall {
  unpackedRoot: string;
  moduleNames?: string[];
  /** Set on the retrieval load probe's call: the Electron binary it runs. */
  loadProbeBinary?: string;
  /** Set on the pty host load probe's call: the Electron binary it runs. */
  ptyHostProbeBinary?: string;
  /** Set on the retrieval checkpoint thread probe's call: the Electron binary it runs. */
  checkpointThreadProbeBinary?: string;
  pictureThreadProbeBinary?: string;
  /** Set on the host spawn worker probe's call: the Electron binary it runs. */
  spawnWorkerProbeBinary?: string;
  /** Set on the host transcript worker probe's call: the Electron binary it runs. */
  transcriptWorkerProbeBinary?: string;
  /** Set on the embed runtime load probe's call: the Electron binary it runs. */
  embedRuntimeProbeBinary?: string;
}

/** electron-builder's AfterPackContext, narrowed to the fields afterPack.js
 *  actually reads. */
interface FakeAfterPackContext {
  packager: { appInfo: { productFilename: string; version: string }; executableName: string };
  electronPlatformName: 'darwin' | 'win32' | 'linux';
  appOutDir: string;
  arch: number;
}

function buildFakeContext(overrides: {
  platform: FakeAfterPackContext['electronPlatformName'];
  appOutDir: string;
  /** electron-builder's Arch enum value: 1 is x64 (the default), 3 is arm64. */
  arch?: number;
}): FakeAfterPackContext {
  return {
    packager: { appInfo: { productFilename: 'Kangentic', version: '1.2.3' }, executableName: 'kangentic' },
    electronPlatformName: overrides.platform,
    appOutDir: overrides.appOutDir,
    // 1 => 'x64' in afterPack.js's own archMap; a recognized arch keeps the
    // unrelated prebuild-stripping branch quiet (no "Unknown arch enum" warn).
    arch: overrides.arch ?? 1,
  };
}

/** Puts `fakeExports` at `resolvedPath` in Node's require cache, so a `require` of
 *  that module returns it. Returns the function that puts back what was there. */
function replaceCachedModule(resolvedPath: string, fakeExports: unknown): () => void {
  const originalCacheEntry = require.cache[resolvedPath];
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: fakeExports,
  } as unknown as NodeJS.Module;

  return () => {
    if (originalCacheEntry) {
      require.cache[resolvedPath] = originalCacheEntry;
    } else {
      delete require.cache[resolvedPath];
    }
  };
}

/** Installs a fake `@electron/fuses` export at its real resolved path in
 *  Node's require cache, so afterPack.js's `require('@electron/fuses')`
 *  returns it instead of the real package - the real `flipFuses` opens and
 *  rewrites an actual Electron binary, which no test here may touch.
 *  `restore()` must be called (a `finally` in every caller) to avoid leaking
 *  the fake into a sibling test. */
function installFakeElectronFuses(): {
  calls: FakeFlipFusesCall[];
  /** The fuse config afterPack.js passed, one per flipFuses call. */
  configs: Record<string, unknown>[];
  restore: () => void;
} {
  const calls: FakeFlipFusesCall[] = [];
  const configs: Record<string, unknown>[] = [];
  const fakeModule = {
    flipFuses: async (electronBinaryPath: string, fuseConfig: Record<string, unknown>): Promise<void> => {
      calls.push({ electronBinaryPath });
      configs.push(fuseConfig);
    },
    FuseVersion: RealFuseVersion,
    FuseV1Options: RealFuseV1Options,
  };

  return {
    calls,
    configs,
    restore: replaceCachedModule(ELECTRON_FUSES_RESOLVED_PATH, fakeModule),
  };
}

/** Installs a fake `verifyUnpackedWorkerModules` at
 *  build/verify-unpacked-worker.js's real resolved path, mirroring
 *  `installFakeElectronFuses` above. Records the `unpackedRoot` afterPack.js
 *  actually computed and passed in; `throwError`, when given, makes the fake
 *  throw it instead of returning, so a caller can prove afterPack.js
 *  propagates the verifier's failure rather than swallowing it.
 *  `onRetrievalLoadProbe`, when given, runs at the moment the retrieval load
 *  probe is called, so a test can look at the unpacked tree as that probe would
 *  see it. `onEmbedWorkerProbe` does the same for the embed worker's call (the
 *  one with no moduleNames). */
function installFakeVerifyUnpackedWorker(
  throwError?: Error,
  loadProbeError?: Error,
  onRetrievalLoadProbe?: () => void,
  onEmbedWorkerProbe?: () => void,
  checkpointThreadProbeError?: Error,
): {
  calls: FakeVerifyUnpackedWorkerCall[];
  restore: () => void;
} {
  const calls: FakeVerifyUnpackedWorkerCall[] = [];
  const fakeModule = {
    verifyUnpackedWorkerModules: ({ unpackedRoot, moduleNames }: { unpackedRoot: string; moduleNames?: string[] }): void => {
      calls.push(moduleNames ? { unpackedRoot, moduleNames } : { unpackedRoot });
      if (!moduleNames) onEmbedWorkerProbe?.();
      if (throwError) throw throwError;
    },
    verifyRetrievalWorkerLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, loadProbeBinary: electronBinaryPath });
      onRetrievalLoadProbe?.();
      if (loadProbeError) throw loadProbeError;
    },
    verifyRetrievalCheckpointThreadLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, checkpointThreadProbeBinary: electronBinaryPath });
      if (checkpointThreadProbeError) throw checkpointThreadProbeError;
    },
    verifyPictureThreadLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, pictureThreadProbeBinary: electronBinaryPath });
    },
    verifyPtyHostLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, ptyHostProbeBinary: electronBinaryPath });
    },
    verifySpawnWorkerLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, spawnWorkerProbeBinary: electronBinaryPath });
    },
    verifyTranscriptWorkerLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, transcriptWorkerProbeBinary: electronBinaryPath });
    },
    verifyEmbedRuntimeLoads: ({ unpackedRoot, electronBinaryPath }: { unpackedRoot: string; electronBinaryPath: string }): void => {
      calls.push({ unpackedRoot, embedRuntimeProbeBinary: electronBinaryPath });
    },
    // afterPack.js destructures these alongside verifyUnpackedWorkerModules
    // for its dictation and retrieval calls; a fake missing them would
    // silently pass `moduleNames: undefined` and make those calls
    // indistinguishable from the first in the recorded calls below.
    DICTATION_WORKER_EXTERNALS: ['sherpa-onnx-node'],
    DICTATION_WORKER_PROBE_DEPENDENCIES: [],
    RETRIEVAL_WORKER_EXTERNALS: ['better-sqlite3'],
    RETRIEVAL_WORKER_PROBE_DEPENDENCIES: [],
    PTY_HOST_EXTERNALS: ['node-pty'],
    PTY_HOST_PROBE_DEPENDENCIES: [],
  };

  return {
    calls,
    restore: replaceCachedModule(VERIFY_UNPACKED_WORKER_RESOLVED_PATH, fakeModule),
  };
}

interface FakeInstallSpawnHelperCall {
  unpackedRoot: string;
  platform: string;
}

/** Installs a fake `installSpawnHelper` at build/install-spawn-helper.js's
 *  real resolved path. The real one compiles C with xcrun on darwin, which no
 *  test here can do. `throwError` makes the fake throw, so a caller can prove
 *  afterPack.js propagates a failed spawn-helper gate. */
function installFakeInstallSpawnHelper(throwError?: Error): {
  calls: FakeInstallSpawnHelperCall[];
  restore: () => void;
} {
  const calls: FakeInstallSpawnHelperCall[] = [];
  const fakeModule = {
    installSpawnHelper: ({ unpackedRoot, platform }: FakeInstallSpawnHelperCall): void => {
      calls.push({ unpackedRoot, platform });
      if (throwError) throw throwError;
    },
  };

  return {
    calls,
    restore: replaceCachedModule(INSTALL_SPAWN_HELPER_RESOLVED_PATH, fakeModule),
  };
}

/** The asar paths afterPack.js handed the source map gate, for the current test. */
const verifyNoSourceMapsCalls: string[] = [];
/** When set, the fake source map gate throws it, as the real one does on a `.map`. */
let verifyNoSourceMapsError: Error | undefined;
let restoreVerifyNoSourceMaps: () => void = () => undefined;

/** Installs a fake `verifyNoSourceMaps` at build/verify-no-source-maps.js's real resolved
 *  path. A fake appOutDir holds no asar, so the real gate would refuse every test here;
 *  tests/unit/verify-no-source-maps.test.ts runs the real one against real asars. Installed
 *  for every test in this file, by the beforeEach below. */
function installFakeVerifyNoSourceMaps(): () => void {
  return replaceCachedModule(VERIFY_NO_SOURCE_MAPS_RESOLVED_PATH, {
    verifyNoSourceMaps: ({ asarPath }: { asarPath: string }): void => {
      verifyNoSourceMapsCalls.push(asarPath);
      if (verifyNoSourceMapsError) throw verifyNoSourceMapsError;
    },
  });
}

/** The asar paths afterPack.js read the build origin from, for the current test. */
const readBuildOriginCalls: string[] = [];
/** When set, the fake reader throws it, as the real one does when the marker cannot be read. */
let readBuildOriginError: Error | undefined;
let restoreReadBuildOrigin: () => void = () => undefined;

/** Installs a fake `readBuildOrigin` at build/verify-build-origin.js's real resolved path, for
 *  the reason above. tests/unit/verify-official-build.test.ts runs the real one against real
 *  asars. Installed for every test in this file, by the beforeEach below. */
function installFakeReadBuildOrigin(): () => void {
  return replaceCachedModule(VERIFY_BUILD_ORIGIN_RESOLVED_PATH, {
    readBuildOrigin: (asarPath: string): 'unofficial' => {
      readBuildOriginCalls.push(asarPath);
      if (readBuildOriginError) throw readBuildOriginError;
      return 'unofficial';
    },
  });
}

interface FakeMsvcRuntimeCall {
  step: 'stage' | 'verify';
  binaryDir: string;
  platform: string;
}

/** What afterPack.js asked of build/msvc-runtime.js, for the current test. */
const msvcRuntimeCalls: FakeMsvcRuntimeCall[] = [];
/** When set, the fake MSVC runtime gate throws it, as the real one does when a DLL is missing. */
let msvcRuntimeVerifyError: Error | undefined;
/** Runs when the fake stage step is called, so a test can order it against the probes. */
let onMsvcRuntimeStage: (() => void) | undefined;
let restoreMsvcRuntime: () => void = () => undefined;

/** Installs a fake build/msvc-runtime.js at its real resolved path. A fake tree's binding is
 *  not a PE image and the build machine's redist is not the test's to depend on;
 *  tests/unit/msvc-runtime.test.ts runs the real module. Installed for every test in this file,
 *  by the beforeEach below. */
function installFakeMsvcRuntime(): () => void {
  return replaceCachedModule(MSVC_RUNTIME_RESOLVED_PATH, {
    stageMsvcRuntime: ({ binaryDir, platform }: { binaryDir: string; platform: string }): void => {
      msvcRuntimeCalls.push({ step: 'stage', binaryDir, platform });
      onMsvcRuntimeStage?.();
    },
    verifyMsvcRuntimeBesideBinding: ({ binaryDir, platform }: { binaryDir: string; platform: string }): void => {
      msvcRuntimeCalls.push({ step: 'verify', binaryDir, platform });
      if (msvcRuntimeVerifyError) throw msvcRuntimeVerifyError;
    },
  });
}

/** afterPack.js's own default export, typed to only what these tests call. */
type AfterPackFunction = ((context: FakeAfterPackContext) => Promise<void>) & {
  stripBetterSqlitePrebuilds: (options: {
    unpackedRoot: string;
    platform: string;
    targetArch: string;
    log?: (line: string) => void;
  }) => void;
  stripOnnxruntimeCudaProviders: (options: {
    unpackedRoot: string;
    platform: string;
    targetArch: string;
    log?: (line: string) => void;
  }) => void;
  embedWorkerProbePlan: (options: {
    unpackedRoot: string;
    platform: string;
    targetArch: string;
    gaps?: string[];
    log?: (line: string) => void;
  }) => 'probe' | 'skip';
};

/** onnxruntime-node's binary directory for one target, where afterPack.js reads it. */
function onnxruntimeBinaryDir(unpackedRoot: string, platform: string, arch: string): string {
  return path.join(unpackedRoot, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', platform, arch);
}

/** Writes the onnxruntime-node binding the embed worker probe checks for, where a packed tree
 *  carries it, so afterPack runs that probe rather than skipping or refusing it. */
function writeOnnxBinding(unpackedRoot: string, platform: string, arch: string): void {
  const directory = onnxruntimeBinaryDir(unpackedRoot, platform, arch);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'onnxruntime_binding.node'), 'binding');
}

const temporaryOutDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryOutDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A throwaway appOutDir whose unpacked tree carries onnxruntime's binding for this target
 *  (unless `withBinding` is false). Removed after each test. */
function packedAppOutDir(platform: 'darwin' | 'win32' | 'linux', arch: 'x64' | 'arm64', withBinding = true): { appOutDir: string; unpackedRoot: string } {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-out-'));
  temporaryOutDirs.push(appOutDir);
  const unpackedRoot = platform === 'darwin'
    ? path.join(appOutDir, 'Kangentic.app', 'Contents', 'Resources', 'app.asar.unpacked')
    : path.join(appOutDir, 'resources', 'app.asar.unpacked');
  if (withBinding) writeOnnxBinding(unpackedRoot, platform, arch);
  return { appOutDir, unpackedRoot };
}

async function importAfterPack(): Promise<AfterPackFunction> {
  const imported = (await import('../../build/afterPack.js')) as unknown as {
    default: AfterPackFunction;
  };
  return imported.default;
}

beforeEach(() => {
  // Forces afterPack.js's top-level `require('@electron/fuses')` and
  // `require('./verify-unpacked-worker')` to re-run on the next import, so
  // each test's fakes (installed just before that import) are the ones
  // afterPack.js actually captures.
  vi.resetModules();
  verifyNoSourceMapsCalls.length = 0;
  verifyNoSourceMapsError = undefined;
  restoreVerifyNoSourceMaps = installFakeVerifyNoSourceMaps();
  readBuildOriginCalls.length = 0;
  readBuildOriginError = undefined;
  restoreReadBuildOrigin = installFakeReadBuildOrigin();
  msvcRuntimeCalls.length = 0;
  msvcRuntimeVerifyError = undefined;
  onMsvcRuntimeStage = undefined;
  restoreMsvcRuntime = installFakeMsvcRuntime();
});

afterEach(() => {
  restoreVerifyNoSourceMaps();
  restoreReadBuildOrigin();
  restoreMsvcRuntime();
});

describe('afterPack: the gates that read app.asar', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { platform: 'darwin' as const, arch: 'arm64' as const, archEnum: 3, resources: ['Kangentic.app', 'Contents', 'Resources'] },
    { platform: 'win32' as const, arch: 'x64' as const, archEnum: 1, resources: ['resources'] },
    { platform: 'linux' as const, arch: 'x64' as const, archEnum: 1, resources: ['resources'] },
  ])('reads the app.asar electron-builder packed on $platform', async ({ platform, arch, archEnum, resources }) => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir(platform, arch);
      await afterPack(buildFakeContext({ platform, appOutDir, arch: archEnum }));

      expect(verifyNoSourceMapsCalls).toEqual([path.join(appOutDir, ...resources, 'app.asar')]);
      expect(readBuildOriginCalls).toEqual([path.join(appOutDir, ...resources, 'app.asar')]);
      expect(console.log).toHaveBeenCalledWith('[afterPack] build origin: unofficial');
      // Without it a Linux package never starts an update from the home folder, and every update asks for a password.
      const baseManifest = path.join(appOutDir, ...resources, 'linux-base.json');
      expect(fs.existsSync(baseManifest)).toBe(platform === 'linux');
      if (platform === 'linux') {
        expect(JSON.parse(fs.readFileSync(baseManifest, 'utf-8'))).toEqual({ version: '1.2.3', revision: expect.any(Number), glibc: linuxMinimum.glibc });
      }
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('fails the package before any fuse flips when the build origin cannot be read', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    readBuildOriginError = new Error('no build origin marker');
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');

      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(readBuildOriginError);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('fails the package before any fuse flips when the source map gate throws', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    verifyNoSourceMapsError = new Error('source map in the package');
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');

      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(verifyNoSourceMapsError);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });
});

describe('afterPack: computing unpackedRoot for verifyUnpackedWorkerModules', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('on darwin, points at <Product>.app/Contents/Resources/app.asar.unpacked - not the lowercase resources/ dir Windows and Linux use', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      // Apple silicon, the arch onnxruntime-node ships a macOS binding for.
      const { appOutDir } = packedAppOutDir('darwin', 'arm64');
      await afterPack(buildFakeContext({ platform: 'darwin', appOutDir, arch: 3 }));

      const unpackedRoot = path.join(
        appOutDir,
        'Kangentic.app',
        'Contents',
        'Resources',
        'app.asar.unpacked',
      );
      // Every gate runs against the same unpackedRoot: the embed worker
      // (default moduleNames), the dictation worker (DESKTOP-X), the
      // retrieval worker's resolution probe and load probe, and the pty
      // host's. The load probes run under the packaged binary, before its
      // fuses are flipped.
      const binary = path.join(appOutDir, 'Kangentic.app', 'Contents', 'MacOS', 'Kangentic');
      expect(fakeVerify.calls).toEqual([
        { unpackedRoot },
        { unpackedRoot, embedRuntimeProbeBinary: binary },
        { unpackedRoot, moduleNames: ['sherpa-onnx-node'] },
        { unpackedRoot, moduleNames: ['better-sqlite3'] },
        { unpackedRoot, loadProbeBinary: binary },
        { unpackedRoot, checkpointThreadProbeBinary: binary },
        { unpackedRoot, pictureThreadProbeBinary: binary },
        { unpackedRoot, moduleNames: ['node-pty'] },
        { unpackedRoot, ptyHostProbeBinary: binary },
        { unpackedRoot, spawnWorkerProbeBinary: binary },
        { unpackedRoot, transcriptWorkerProbeBinary: binary },
      ]);
      expect(fakeFuses.calls).toEqual([{ electronBinaryPath: binary }]);
      // Red-green: pass a hardcoded 'win32' (or drop the call) in afterPack.js and the platform
      // or the call itself differs here. The real module logs "not needed on darwin" and returns.
      const binaryDir = onnxruntimeBinaryDir(unpackedRoot, 'darwin', 'arm64');
      expect(msvcRuntimeCalls).toEqual([
        { step: 'stage', binaryDir, platform: 'darwin' },
        { step: 'verify', binaryDir, platform: 'darwin' },
      ]);
      // The spawn-helper replacement targets the same tree on the same platform.
      expect(fakeSpawnHelper.calls).toEqual([{ unpackedRoot, platform: 'darwin' }]);
      // Both verifiers passed, so packaging must still proceed to flipFuses.
      expect(fakeFuses.calls).toHaveLength(1);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('on win32, points directly at appOutDir/resources/app.asar.unpacked - no .app/Contents wrapper', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');
      await afterPack(buildFakeContext({ platform: 'win32', appOutDir }));

      const unpackedRoot = path.join(appOutDir, 'resources', 'app.asar.unpacked');
      expect(fakeVerify.calls).toEqual([
        { unpackedRoot },
        { unpackedRoot, embedRuntimeProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, moduleNames: ['sherpa-onnx-node'] },
        { unpackedRoot, moduleNames: ['better-sqlite3'] },
        { unpackedRoot, loadProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, checkpointThreadProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, pictureThreadProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, moduleNames: ['node-pty'] },
        { unpackedRoot, ptyHostProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, spawnWorkerProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
        { unpackedRoot, transcriptWorkerProbeBinary: path.join(appOutDir, 'Kangentic.exe') },
      ]);
      // Called on every platform so it can log that it does not apply; the
      // platform it receives is what makes it a no-op off darwin.
      expect(fakeSpawnHelper.calls).toEqual([{ unpackedRoot, platform: 'win32' }]);
      expect(fakeFuses.calls).toHaveLength(1);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // DESKTOP-38: the binding imports the MSVC runtime, which Electron does not provide. afterPack
  // stages it beside the binding and checks it is there before any embed probe runs.
  it('stages and checks the MSVC runtime in the target binding directory before the embed probes', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    let probesBeforeStage: number | undefined;
    onMsvcRuntimeStage = () => { probesBeforeStage = fakeVerify.calls.length; };
    try {
      const afterPack = await importAfterPack();
      const { appOutDir, unpackedRoot } = packedAppOutDir('win32', 'x64');
      await afterPack(buildFakeContext({ platform: 'win32', appOutDir }));

      const binaryDir = onnxruntimeBinaryDir(unpackedRoot, 'win32', 'x64');
      expect(msvcRuntimeCalls).toEqual([
        { step: 'stage', binaryDir, platform: 'win32' },
        { step: 'verify', binaryDir, platform: 'win32' },
      ]);
      expect(probesBeforeStage).toBe(0);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // Red-green: drop the verifyMsvcRuntimeBesideBinding call from afterPack.js, and the package
  // reaches flipFuses with a binding that fails ERR_DLOPEN_FAILED on a machine with no runtime.
  it('fails a Windows build whose MSVC runtime is not beside the binding, before any probe or fuse flip', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    msvcRuntimeVerifyError = new Error('[afterPack] MSVC runtime: msvcp140.dll not beside onnxruntime_binding.node');
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');

      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(msvcRuntimeVerifyError);
      expect(fakeVerify.calls).toEqual([]);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('propagates a failed spawn-helper gate and never reaches flipFuses, so a mac build whose terminals would leak crash ports cannot ship', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const spawnHelperError = new Error('[spawn-helper] failed the exception-port gate');
    const fakeSpawnHelper = installFakeInstallSpawnHelper(spawnHelperError);
    try {
      const afterPack = await importAfterPack();
      const appOutDir = path.join('afterpack-fake-out', 'mac-out-broken');

      await expect(afterPack(buildFakeContext({ platform: 'darwin', appOutDir }))).rejects.toBe(
        spawnHelperError,
      );

      expect(fakeSpawnHelper.calls).toHaveLength(1);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('propagates verifyUnpackedWorkerModules failure and never reaches flipFuses, so a broken unpacked tree cannot still ship a fuse-flipped, signed build', async () => {
    const fakeFuses = installFakeElectronFuses();
    const verificationError = new Error(
      '[afterPack] @huggingface/transformers does not load from the unpacked tree',
    );
    const fakeVerify = installFakeVerifyUnpackedWorker(verificationError);
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');

      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(
        verificationError,
      );

      expect(fakeVerify.calls).toEqual([
        { unpackedRoot: path.join(appOutDir, 'resources', 'app.asar.unpacked') },
      ]);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  it('propagates a failed retrieval load probe and never reaches flipFuses, so a build whose worker cannot open a database cannot ship', async () => {
    const fakeFuses = installFakeElectronFuses();
    const loadError = new Error("[afterPack] the retrieval worker's native modules do not load");
    const fakeVerify = installFakeVerifyUnpackedWorker(undefined, loadError);
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');
      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(loadError);
      expect(fakeVerify.calls.at(-1)).toEqual({
        unpackedRoot: path.join(appOutDir, 'resources', 'app.asar.unpacked'),
        loadProbeBinary: path.join(appOutDir, 'Kangentic.exe'),
      });
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // A thread that cannot checkpoint would leave every WAL checkpoint on the retrieval worker's
  // request loop, which is what got the worker killed (Sentry DESKTOP-4P).
  //
  // Red-green: drop the verifyRetrievalCheckpointThreadLoads call from afterPack.js and the
  // promise resolves instead of rejecting.
  it('propagates a failed checkpoint thread probe and never reaches flipFuses', async () => {
    const fakeFuses = installFakeElectronFuses();
    const threadError = new Error("[afterPack] the retrieval worker's checkpoint thread cannot checkpoint");
    const fakeVerify = installFakeVerifyUnpackedWorker(undefined, undefined, undefined, undefined, threadError);
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64');
      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir }))).rejects.toBe(threadError);
      expect(fakeVerify.calls.at(-1)).toEqual({
        unpackedRoot: path.join(appOutDir, 'resources', 'app.asar.unpacked'),
        checkpointThreadProbeBinary: path.join(appOutDir, 'Kangentic.exe'),
      });
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // onnxruntime-node ships no darwin x64 binding, so on the Intel leg the embed worker probe would
  // fail the package over a worker the app never forks there (src/shared/retrieval/embedding-runtime.ts).
  it('on Intel macOS, skips only the embed worker probe, says so, and still runs every other gate', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const afterPack = await importAfterPack();
      const { appOutDir, unpackedRoot } = packedAppOutDir('darwin', 'x64', false);
      await afterPack(buildFakeContext({ platform: 'darwin', appOutDir, arch: 1 }));

      const binary = path.join(appOutDir, 'Kangentic.app', 'Contents', 'MacOS', 'Kangentic');
      expect(fakeVerify.calls).toEqual([
        { unpackedRoot, moduleNames: ['sherpa-onnx-node'] },
        { unpackedRoot, moduleNames: ['better-sqlite3'] },
        { unpackedRoot, loadProbeBinary: binary },
        { unpackedRoot, checkpointThreadProbeBinary: binary },
        { unpackedRoot, pictureThreadProbeBinary: binary },
        { unpackedRoot, moduleNames: ['node-pty'] },
        { unpackedRoot, ptyHostProbeBinary: binary },
        { unpackedRoot, spawnWorkerProbeBinary: binary },
        { unpackedRoot, transcriptWorkerProbeBinary: binary },
      ]);
      expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/embed worker: onnxruntime-node ships no darwin-x64 binding.*Skipping the embed worker probe only/));
      // Red-green: hoist stageMsvcRuntime/verifyMsvcRuntimeBesideBinding out of the 'probe'
      // branch in afterPack.js and a skipped target is staged and checked against a binding
      // directory that does not exist.
      expect(msvcRuntimeCalls).toEqual([]);
      expect(fakeFuses.calls).toHaveLength(1);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // An arch id afterPack.js cannot name leaves the target unknown, so the plan has nothing to
  // look up. The probe then runs, the fail-safe direction: a gap in the arch map must not
  // quietly drop a gate. The tree carries no onnxruntime binding, so the plan would throw if it
  // were consulted for an unnamed arch; the probe running anyway is what shows it is not.
  //
  // Red-green: drop `!targetArch ||` from the embed worker condition in afterPack.js. The plan is
  // then asked about `linux-undefined`, `path.join` throws a TypeError on the undefined arch, and
  // afterPack rejects before it reaches any gate. Linux, because on Windows an unnamed arch has
  // no binding directory to stage the MSVC runtime beside and fails (the test below).
  it('on an arch it cannot name, still runs the embed worker probe, and does not say it skipped it', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const afterPack = await importAfterPack();
      const { appOutDir, unpackedRoot } = packedAppOutDir('linux', 'x64', false);
      fs.mkdirSync(path.join(appOutDir, 'resources'), { recursive: true });
      await afterPack(buildFakeContext({ platform: 'linux', appOutDir, arch: 99 }));

      // The unmapped branch is what ran.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Unknown arch enum 99/));
      // The embed worker's call (default moduleNames) is first, then every other gate.
      const binary = path.join(appOutDir, 'kangentic');
      expect(fakeVerify.calls).toEqual([
        { unpackedRoot },
        { unpackedRoot, embedRuntimeProbeBinary: binary },
        { unpackedRoot, moduleNames: ['sherpa-onnx-node'] },
        { unpackedRoot, moduleNames: ['better-sqlite3'] },
        { unpackedRoot, loadProbeBinary: binary },
        { unpackedRoot, checkpointThreadProbeBinary: binary },
        { unpackedRoot, pictureThreadProbeBinary: binary },
        { unpackedRoot, moduleNames: ['node-pty'] },
        { unpackedRoot, ptyHostProbeBinary: binary },
        { unpackedRoot, spawnWorkerProbeBinary: binary },
        { unpackedRoot, transcriptWorkerProbeBinary: binary },
      ]);
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Skipping the embed worker probe/));
      expect(fakeFuses.calls).toHaveLength(1);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });

  // Red-green: drop the `else if (platform === 'win32')` throw from afterPack.js. The embed
  // runtime probe then runs with nothing staged and, on a real build, fails blaming
  // build/msvc-runtime.js for a staging step that never ran.
  it('on Windows, fails an arch it cannot name before any probe or fuse flip, naming the arch map', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('win32', 'x64', false);
      await expect(afterPack(buildFakeContext({ platform: 'win32', appOutDir, arch: 99 })))
        .rejects.toThrow(/MSVC runtime: unknown arch enum 99.*archMap in build\/afterPack\.js/);
      expect(msvcRuntimeCalls).toEqual([]);
      expect(fakeVerify.calls).toEqual([]);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
      vi.restoreAllMocks();
    }
  });

  // The skip is not "no binding, so skip": a target the gaps file does not list fails, or a
  // packaging filter that dropped onnxruntime's binaries would read as a skip on every platform.
  it('fails a target with no onnxruntime binding that the gaps file does not list, before flipping fuses', async () => {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      const { appOutDir } = packedAppOutDir('linux', 'arm64', false);
      await expect(afterPack(buildFakeContext({ platform: 'linux', appOutDir, arch: 3 })))
        .rejects.toThrow(/onnxruntime-node has no linux-arm64 binding .* does not list linux-arm64/);
      expect(fakeVerify.calls).toEqual([]);
      expect(fakeFuses.calls).toEqual([]);
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });
});

describe('afterPack: embedWorkerProbePlan', () => {
  let unpackedRoot: string;

  beforeEach(() => {
    unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-embed-plan-'));
  });

  afterEach(() => {
    fs.rmSync(unpackedRoot, { recursive: true, force: true });
  });

  it('probes a target whose binding is there, even one the gaps file lists', async () => {
    // A listed target that gained a binding still gets the probe; embedding-runtime.test.ts is
    // what then fails, so the gap is lifted rather than left in place.
    const afterPack = await importAfterPack();
    writeOnnxBinding(unpackedRoot, 'darwin', 'x64');
    expect(afterPack.embedWorkerProbePlan({ unpackedRoot, platform: 'darwin', targetArch: 'x64', log: () => {} })).toBe('probe');
  });

  it('skips a listed target with no binding, and logs it at normal level', async () => {
    const afterPack = await importAfterPack();
    const lines: string[] = [];
    expect(afterPack.embedWorkerProbePlan({ unpackedRoot, platform: 'darwin', targetArch: 'x64', log: (line) => lines.push(line) })).toBe('skip');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('darwin-x64');
  });

  it('reads the gaps list the app reads', async () => {
    const afterPack = await importAfterPack();
    expect(() => afterPack.embedWorkerProbePlan({ unpackedRoot, platform: 'darwin', targetArch: 'x64', gaps: [], log: () => {} }))
      .toThrow(/does not list darwin-x64/);
    const appGaps = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'shared', 'retrieval', 'embedding-runtime-gaps.json'), 'utf8')) as string[];
    expect(appGaps).toContain('darwin-x64');
  });
});

// Every fuse is set explicitly, and flipFuses is told to refuse a binary carrying one it was not
// given (strictlyRequireAllFuses). Without that, a fuse a future Electron adds ships at whatever
// default it came with and the build stays green. The values are decisions, so they are pinned
// by name; the members are read from the REAL enum, so a fuse @electron/fuses learns about fails
// here until it is decided.
const DECIDED_FUSE_VALUES: Record<string, boolean> = {
  RunAsNode: false,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  // The next three are Electron's own defaults, read off the 44.5.1 binary's fuse wire.
  LoadBrowserProcessSpecificV8Snapshot: false,
  // Load-bearing: the renderer, its lazy chunks and the Monaco workers load over file://.
  GrantFileProtocolExtraPrivileges: true,
  WasmTrapHandlers: true,
};

/** Every fuse name the installed @electron/fuses knows (the enum's numeric members). */
function knownFuseNames(): string[] {
  return Object.keys(RealFuseV1Options).filter((key) => Number.isNaN(Number(key)));
}

describe('afterPack: fuse configuration', () => {
  async function flipFusesConfig(): Promise<Record<string, unknown>> {
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker();
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      await afterPack(buildFakeContext({ platform: 'win32', appOutDir: packedAppOutDir('win32', 'x64').appOutDir }));
      expect(fakeFuses.configs).toHaveLength(1);
      return fakeFuses.configs[0];
    } finally {
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  }

  it('sets every fuse @electron/fuses knows and asks flipFuses to refuse any it was not given', async () => {
    const config = await flipFusesConfig();
    expect(config.version).toBe(RealFuseVersion.V1);
    expect(config.strictlyRequireAllFuses).toBe(true);
    const unset = knownFuseNames().filter(
      (name) => typeof config[RealFuseV1Options[name as keyof typeof RealFuseV1Options]] !== 'boolean'
    );
    expect(unset, 'build/afterPack.js does not set these fuses; decide each one and add it to DECIDED_FUSE_VALUES too').toEqual([]);
  });

  it('keeps each fuse at its decided value, and decides no fuse the enum does not have', async () => {
    const config = await flipFusesConfig();
    expect(Object.keys(DECIDED_FUSE_VALUES).sort()).toEqual(knownFuseNames().sort());
    for (const [name, expected] of Object.entries(DECIDED_FUSE_VALUES)) {
      expect(config[RealFuseV1Options[name as keyof typeof RealFuseV1Options]], name).toBe(expected);
    }
  });

  // The installed Electron's own wire, read without writing. flipFuses with strictlyRequireAllFuses
  // already fails a PACKAGED build on a fuse it was not given, but packaging runs in the release
  // and package-smoke jobs only; this says so on the Electron bump itself.
  it('matches the installed Electron binary: no fuse there that @electron/fuses does not know', async () => {
    const electronBinaryPath = require('electron') as unknown as string;
    const wire = await getCurrentFuseWire(electronBinaryPath);
    const wireLength = Object.keys(wire).filter((key) => key !== 'version').length;
    expect(
      wireLength,
      `Electron's fuse wire has ${wireLength} fuses and @electron/fuses knows ${knownFuseNames().length}. ` +
        'Update @electron/fuses, then decide the new fuse in build/afterPack.js.'
    ).toBe(knownFuseNames().length);
  });
});

// better-sqlite3 13 ships every platform's addon in one package.
const ALL_PREBUILDS = [
  'darwin-arm64.node',
  'darwin-x64.node',
  'linux-arm64.node',
  'linux-x64.node',
  'linuxmusl-arm64.node',
  'linuxmusl-x64.node',
  'win32-arm64.node',
  'win32-x64.node',
];

describe('afterPack: stripping better-sqlite3 prebuilds to the target', () => {
  // These run the real strip against a throwaway unpacked tree.
  let unpackedRoot: string;
  let prebuildsDir: string;

  beforeEach(() => {
    unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-prebuilds-'));
    prebuildsDir = path.join(unpackedRoot, 'node_modules', 'better-sqlite3', 'prebuilds');
    fs.mkdirSync(prebuildsDir, { recursive: true });
    for (const name of ALL_PREBUILDS) fs.writeFileSync(path.join(prebuildsDir, name), 'addon');
  });

  afterEach(() => {
    fs.rmSync(unpackedRoot, { recursive: true, force: true });
  });

  it('keeps only the target prebuild and says so', async () => {
    const afterPack = await importAfterPack();
    const lines: string[] = [];
    afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'win32', targetArch: 'x64', log: (line) => lines.push(line) });

    expect(fs.readdirSync(prebuildsDir)).toEqual(['win32-x64.node']);
    expect(lines).toEqual(['[afterPack] better-sqlite3: kept prebuilds/win32-x64.node, removed 7 other prebuild(s)']);
  });

  it('removes a build folder, which the loader would take ahead of the kept prebuild, and says so', async () => {
    // better-sqlite3 13.2.0's lib/binding.js tries build/Release before prebuilds/.
    const compiledDir = path.join(unpackedRoot, 'node_modules', 'better-sqlite3', 'build');
    fs.mkdirSync(path.join(compiledDir, 'Release'), { recursive: true });
    fs.writeFileSync(path.join(compiledDir, 'Release', 'better_sqlite3.node'), 'compiled on the runner');
    const afterPack = await importAfterPack();
    const lines: string[] = [];

    afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'win32', targetArch: 'x64', log: (line) => lines.push(line) });

    expect(fs.existsSync(compiledDir)).toBe(false);
    expect(fs.readdirSync(prebuildsDir)).toEqual(['win32-x64.node']);
    expect(lines).toEqual([
      '[afterPack] better-sqlite3: kept prebuilds/win32-x64.node, removed 7 other prebuild(s)',
      '[afterPack] better-sqlite3: removed build/, which the loader takes ahead of a prebuild',
    ]);
  });

  it('removes a build folder that has no prebuilds folder beside it, so a compiled addon never ships alone', async () => {
    // Packaging that dropped prebuilds/ would otherwise ship the addon compiled on
    // the runner. With it gone the package has no addon, and the load probes fail.
    fs.rmSync(prebuildsDir, { recursive: true, force: true });
    const compiledDir = path.join(unpackedRoot, 'node_modules', 'better-sqlite3', 'build');
    fs.mkdirSync(path.join(compiledDir, 'Release'), { recursive: true });
    fs.writeFileSync(path.join(compiledDir, 'Release', 'better_sqlite3.node'), 'compiled on the runner');
    const afterPack = await importAfterPack();
    const lines: string[] = [];

    afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'win32', targetArch: 'x64', log: (line) => lines.push(line) });

    expect(fs.existsSync(compiledDir)).toBe(false);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/no prebuilds directory.*nothing to strip/);
    expect(lines[1]).toBe('[afterPack] better-sqlite3: removed build/, which the loader takes ahead of a prebuild');
  });

  it('keeps the glibc build on Linux and drops the musl ones', async () => {
    const afterPack = await importAfterPack();
    afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'linux', targetArch: 'arm64', log: () => {} });

    expect(fs.readdirSync(prebuildsDir)).toEqual(['linux-arm64.node']);
  });

  it('throws without deleting anything when the target has no prebuild', async () => {
    const afterPack = await importAfterPack();
    expect(() => afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'linux', targetArch: 'armv7l', log: () => {} }))
      .toThrow(/no prebuild for linux-armv7l/);
    expect(fs.readdirSync(prebuildsDir).sort()).toEqual(ALL_PREBUILDS);
  });

  it('does nothing, and says so, when the unpacked tree has no better-sqlite3 prebuilds directory', async () => {
    fs.rmSync(path.join(unpackedRoot, 'node_modules'), { recursive: true, force: true });
    const afterPack = await importAfterPack();
    const lines: string[] = [];

    expect(() => afterPack.stripBetterSqlitePrebuilds({ unpackedRoot, platform: 'win32', targetArch: 'x64', log: (line) => lines.push(line) }))
      .not.toThrow();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no prebuilds directory.*nothing to strip/);
    expect(fs.existsSync(path.join(unpackedRoot, 'node_modules'))).toBe(false);
  });
});

describe('afterPack: running the better-sqlite3 prebuild strip on the packed tree', () => {
  // The describe above calls the strip directly. Every afterPack() test before it
  // passes an appOutDir that does not exist, so the strip returns at "no prebuilds
  // directory" there and a call that was deleted, or moved, would change nothing.
  // These run afterPack() over a real tree holding every platform's prebuild.
  let appOutDir: string;
  let prebuildsDir: string;

  beforeEach(() => {
    appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-packed-tree-'));
    // win32 and linux share this layout: a lowercase resources/ under appOutDir.
    prebuildsDir = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'prebuilds');
    fs.mkdirSync(prebuildsDir, { recursive: true });
    for (const name of ALL_PREBUILDS) fs.writeFileSync(path.join(prebuildsDir, name), 'addon');
    // Both targets below get the embed worker probe, as their real packed trees would.
    const unpackedRoot = path.join(appOutDir, 'resources', 'app.asar.unpacked');
    writeOnnxBinding(unpackedRoot, 'win32', 'x64');
    writeOnnxBinding(unpackedRoot, 'linux', 'arm64');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(appOutDir, { recursive: true, force: true });
  });

  it.each([
    { platform: 'win32', arch: 1, kept: 'win32-x64.node' },
    { platform: 'linux', arch: 3, kept: 'linux-arm64.node' },
  ] as const)(
    'leaves only $kept, and has done so by the time the retrieval load probe runs, so the probe proves the addon that ships',
    async ({ platform, arch, kept }) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      let prebuildsSeenByLoadProbe: string[] = [];
      const fakeFuses = installFakeElectronFuses();
      const fakeVerify = installFakeVerifyUnpackedWorker(undefined, undefined, () => {
        prebuildsSeenByLoadProbe = fs.readdirSync(prebuildsDir);
      });
      const fakeSpawnHelper = installFakeInstallSpawnHelper();
      try {
        const afterPack = await importAfterPack();
        await afterPack(buildFakeContext({ platform, appOutDir, arch }));

        expect(prebuildsSeenByLoadProbe).toEqual([kept]);
        expect(fs.readdirSync(prebuildsDir)).toEqual([kept]);
      } finally {
        fakeFuses.restore();
        fakeVerify.restore();
        fakeSpawnHelper.restore();
      }
    },
  );
});

/** What onnxruntime-node's Linux x64 directory holds after an install that did not skip the CUDA
 *  download: the two files the package ships, and the three its install script adds. */
const ONNXRUNTIME_SHIPPED = ['libonnxruntime.so.1', 'onnxruntime_binding.node'];
const ONNXRUNTIME_CUDA_DOWNLOADED = [
  'libonnxruntime_providers_cuda.so',
  'libonnxruntime_providers_shared.so',
  'libonnxruntime_providers_tensorrt.so',
];

function writeOnnxruntimeLinuxBinaries(unpackedRoot: string, names: string[]): string {
  const binaryDir = onnxruntimeBinaryDir(unpackedRoot, 'linux', 'x64');
  fs.mkdirSync(binaryDir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(binaryDir, name), 'binary');
  return binaryDir;
}

describe('afterPack: stripping onnxruntime-node CUDA provider libraries', () => {
  // Every workflow skips the download, so these cover a tree installed without the skip, such as
  // a local `npm run make:linux`. They run the real strip against a throwaway unpacked tree.
  let unpackedRoot: string;

  beforeEach(() => {
    unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-onnxruntime-'));
  });

  afterEach(() => {
    fs.rmSync(unpackedRoot, { recursive: true, force: true });
  });

  it('removes the three CUDA libraries, keeps the CPU runtime and the binding, and names what it removed', async () => {
    const binaryDir = writeOnnxruntimeLinuxBinaries(unpackedRoot, [...ONNXRUNTIME_SHIPPED, ...ONNXRUNTIME_CUDA_DOWNLOADED]);
    const afterPack = await importAfterPack();
    const lines: string[] = [];
    afterPack.stripOnnxruntimeCudaProviders({ unpackedRoot, platform: 'linux', targetArch: 'x64', log: (line) => lines.push(line) });

    expect(fs.readdirSync(binaryDir).sort()).toEqual(ONNXRUNTIME_SHIPPED);
    expect(lines).toEqual([
      `[afterPack] onnxruntime-node: removed ${ONNXRUNTIME_CUDA_DOWNLOADED.join(', ')} from bin/napi-v6/linux/x64, which nothing loads`,
    ]);
  });

  it('touches nothing, and says so, when the install skipped the download', async () => {
    const binaryDir = writeOnnxruntimeLinuxBinaries(unpackedRoot, ONNXRUNTIME_SHIPPED);
    const afterPack = await importAfterPack();
    const lines: string[] = [];
    afterPack.stripOnnxruntimeCudaProviders({ unpackedRoot, platform: 'linux', targetArch: 'x64', log: (line) => lines.push(line) });

    expect(fs.readdirSync(binaryDir).sort()).toEqual(ONNXRUNTIME_SHIPPED);
    expect(lines).toEqual(['[afterPack] onnxruntime-node: no CUDA provider libraries in bin/napi-v6/linux/x64, nothing to strip']);
  });

  it('runs on afterPack\'s packed Linux x64 tree before the embed worker probe, so the probe proves the tree that ships', async () => {
    const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterpack-onnxruntime-packed-'));
    temporaryOutDirs.push(appOutDir);
    const packedRoot = path.join(appOutDir, 'resources', 'app.asar.unpacked');
    const binaryDir = writeOnnxruntimeLinuxBinaries(packedRoot, [...ONNXRUNTIME_SHIPPED, ...ONNXRUNTIME_CUDA_DOWNLOADED]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let seenByEmbedProbe: string[] = [];
    const fakeFuses = installFakeElectronFuses();
    const fakeVerify = installFakeVerifyUnpackedWorker(undefined, undefined, undefined, () => {
      seenByEmbedProbe = fs.readdirSync(binaryDir).sort();
    });
    const fakeSpawnHelper = installFakeInstallSpawnHelper();
    try {
      const afterPack = await importAfterPack();
      await afterPack(buildFakeContext({ platform: 'linux', appOutDir, arch: 1 }));

      expect(seenByEmbedProbe).toEqual(ONNXRUNTIME_SHIPPED);
      expect(fs.readdirSync(binaryDir).sort()).toEqual(ONNXRUNTIME_SHIPPED);
    } finally {
      vi.restoreAllMocks();
      fakeFuses.restore();
      fakeVerify.restore();
      fakeSpawnHelper.restore();
    }
  });
});
