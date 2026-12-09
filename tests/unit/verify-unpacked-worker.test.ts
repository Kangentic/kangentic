/**
 * build/verify-unpacked-worker.js - the afterPack gate that loads the embed
 * worker's externals from the app.asar.unpacked tree electron-builder just
 * produced, with plain Node, fenced to that tree.
 *
 * The bug it exists for (DESKTOP-H): the packaged worker is forked from the
 * unpacked tree, so it resolves `@huggingface/transformers` and everything
 * that package requires by plain directory resolution. `onnxruntime-common`
 * and `sharp` shipped inside the asar only, so every packaged install's
 * worker died at module load with `Cannot find module`, on every fork, and
 * nothing in the build had ever tried the load.
 *
 * The CJS script is imported through `createRequire`, the way
 * tests/unit/upload-native-debug-files.test.ts imports scripts/build.js: a
 * plain CJS module's own `require` resolves through Node's cache, not vitest's
 * mock registry, so the spawn is injected as a parameter instead of mocked.
 *
 * Tier: Unit.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isEmbeddingRuntimeSupported } from '../../src/shared/retrieval/embedding-runtime';

const require = createRequire(import.meta.url);
const {
  verifyUnpackedWorkerModules,
  verifyRetrievalWorkerLoads,
  verifyPtyHostLoads,
  verifySpawnWorkerLoads,
  verifyRetrievalCheckpointThreadLoads,
  verifyTranscriptWorkerLoads,
  verifyPictureThreadLoads,
  verifyEmbedRuntimeLoads,
  buildEmbedRuntimeLoadScript,
  foreignMsvcRuntimeModules,
  buildProbeScript,
  buildRetrievalLoadScript,
  buildPtyHostLoadScript,
  buildSpawnWorkerLoadScript,
  EMBED_WORKER_EXTERNALS,
  EMBED_WORKER_PROBE_DEPENDENCIES,
  DICTATION_WORKER_EXTERNALS,
  DICTATION_WORKER_PROBE_DEPENDENCIES,
  RETRIEVAL_WORKER_EXTERNALS,
  RETRIEVAL_WORKER_PROBE_DEPENDENCIES,
  PTY_HOST_EXTERNALS,
} = require('../../build/verify-unpacked-worker.js');

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MOCK_ROOT = path.join(path.sep, 'mock', 'app.asar.unpacked');

/** Real process.report `sharedObjects` captures (tests/fixtures), one with the
 *  MSVC runtime loaded from System32 and one with it loaded beside the binding. */
interface ProcessReportFixture {
  systemRuntime: { bindingDir: string; sharedObjects: string[] };
  appLocalRuntime: { bindingDir: string; sharedObjects: string[] };
}

function loadProcessReportFixture(): ProcessReportFixture {
  const fixturePath = path.join(REPO_ROOT, 'tests', 'fixtures', 'process-report-shared-objects-win32.json');
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as ProcessReportFixture;
}

interface SpawnError extends Error {
  stderr?: string;
}

describe('verifyUnpackedWorkerModules (injected spawn)', () => {
  it('throws with the child stderr when a module fails to load, naming the module and the root', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = "Error: Cannot find module 'onnxruntime-common'\nRequire stack:\n- ~/x.js\n";
      throw error;
    });
    expect(() =>
      verifyUnpackedWorkerModules({
        unpackedRoot: MOCK_ROOT,
        moduleNames: ['@huggingface/transformers'],
        spawn,
        log: vi.fn(),
      }),
    ).toThrow(/@huggingface\/transformers does not load from the unpacked tree at [\s\S]*Cannot find module 'onnxruntime-common'/);
  });

  it('logs the verified branch and each resolved dependency on success', () => {
    const resolvedLine = `sharp -> ${path.join(MOCK_ROOT, 'node_modules', 'sharp', 'lib', 'index.js')}`;
    const spawn = vi.fn(() => `${resolvedLine}\n`);
    const log = vi.fn();
    verifyUnpackedWorkerModules({
      unpackedRoot: MOCK_ROOT,
      moduleNames: ['@huggingface/transformers'],
      spawn,
      log,
    });
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ['-e', expect.stringContaining('@huggingface/transformers')],
      expect.objectContaining({ encoding: 'utf8', timeout: 60_000 }),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^\[afterPack\] @huggingface\/transformers loads from the unpacked tree \(node v/),
    );
    expect(log).toHaveBeenCalledWith(`[afterPack]   ${resolvedLine}`);
  });

  it('defaults to the embed worker externals and probe dependencies', () => {
    const spawn = vi.fn(() => '');
    verifyUnpackedWorkerModules({ unpackedRoot: MOCK_ROOT, spawn, log: vi.fn() });
    expect(spawn).toHaveBeenCalledTimes(EMBED_WORKER_EXTERNALS.length);
    const [, [, script]] = spawn.mock.calls[0] as unknown as [string, [string, string]];
    for (const dependency of EMBED_WORKER_PROBE_DEPENDENCIES) expect(script).toContain(dependency);
  });

  it('builds a probe script that fences resolution to the unpacked root and drops the global lookup paths', () => {
    const script = buildProbeScript(MOCK_ROOT, 'pkg', ['dep']);
    expect(script).toContain('Module._nodeModulePaths = ');
    expect(script).toContain('candidate.startsWith(root)');
    expect(script).toContain('Module.globalPaths = [];');
    expect(script).toContain(JSON.stringify(MOCK_ROOT));
    expect(script).toContain(JSON.stringify('pkg'));
  });
});

describe('verifyUnpackedWorkerModules (real node child)', () => {
  let sandbox: string | null = null;

  afterEach(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
    sandbox = null;
  });

  function writePackage(root: string, name: string, indexSource: string): void {
    const directory = path.join(root, 'node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', main: 'index.js' }),
    );
    fs.writeFileSync(path.join(directory, 'index.js'), indexSource);
  }

  it('fails while a dependency exists only OUTSIDE the unpacked root (the repo node_modules false pass), and passes once it is inside', () => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-unpacked-gate-'));
    const unpackedRoot = path.join(sandbox, 'out', 'resources', 'app.asar.unpacked');
    writePackage(unpackedRoot, 'fake-worker-external', "module.exports = require('fake-transitive-dep');");
    // Where an unfenced upward walk from the unpacked tree would find it: a
    // node_modules above the root, exactly like the repo's own during a
    // local `npm run package`.
    writePackage(path.join(sandbox, 'out'), 'fake-transitive-dep', 'module.exports = 1;');

    expect(() =>
      verifyUnpackedWorkerModules({
        unpackedRoot,
        moduleNames: ['fake-worker-external'],
        probeDependencies: [],
        log: vi.fn(),
      }),
    ).toThrow(/Cannot find module 'fake-transitive-dep'/);

    writePackage(unpackedRoot, 'fake-transitive-dep', 'module.exports = 1;');
    const log = vi.fn();
    verifyUnpackedWorkerModules({
      unpackedRoot,
      moduleNames: ['fake-worker-external'],
      probeDependencies: ['fake-transitive-dep'],
      log,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('fake-worker-external loads from the unpacked tree'));
    const realUnpackedRoot = fs.realpathSync(unpackedRoot);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(path.join(realUnpackedRoot, 'node_modules', 'fake-transitive-dep', 'index.js')),
    );
  }, 30_000);
});

/** Pulls the `- "..."` (or `- ...`) entries out of a YAML list section, in
 *  order, with surrounding quotes stripped. Comment lines and sub-key entries
 *  (`- from: ...`) that don't start with a dash are ignored by the caller's
 *  section boundaries, not here. */
function parseYamlListEntries(section: string): string[] {
  return section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
    .map((entry) => entry.replace(/^["']|["']$/g, ''));
}

/** True when `filesEntries` actually places `asarUnpackEntry` inside the
 *  asar, either via a literal match or a broader glob that covers it (e.g.
 *  `.vite/build/**` covers `.vite/build/embed-worker.js`; `node_modules/foo/**`
 *  covers `node_modules/foo/prebuilds/**`). Mirrors electron-builder's own
 *  glob semantics closely enough for this parity check: a `**` entry matches
 *  every path under its directory. */
function isCoveredByFiles(asarUnpackEntry: string, filesEntries: string[]): boolean {
  if (filesEntries.includes(asarUnpackEntry)) return true;
  return filesEntries.some((filesEntry) => {
    if (!filesEntry.endsWith('/**')) return false;
    const directory = filesEntry.slice(0, -'/**'.length);
    return asarUnpackEntry.startsWith(`${directory}/`);
  });
}

describe('embed worker closure parity', () => {
  it('EMBED_WORKER_EXTERNALS is exactly the set of bare imports in embed-worker.ts, and every one is an esbuild external', () => {
    const workerSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'main', 'retrieval', 'embedder', 'embed-worker.ts'),
      'utf8',
    );
    const bareImports = [...workerSource.matchAll(/from\s+'([^'.][^']*)'/g)]
      .map((match) => match[1])
      .filter((specifier) => !specifier.startsWith('node:'));
    expect(new Set(bareImports)).toEqual(new Set(EMBED_WORKER_EXTERNALS));

    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externalMatch = buildSource.match(/external:\s*\[([^\]]*)\]/);
    expect(externalMatch).not.toBeNull();
    const externals = [...(externalMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    for (const name of EMBED_WORKER_EXTERNALS) expect(externals).toContain(name);
  });

  it('every probed dependency, and the rest of the runtime closure, is unpacked by electron-builder.yml', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpackStart = config.indexOf('asarUnpack:');
    const asarUnpackEnd = config.indexOf('extraResources:');
    expect(asarUnpackStart).toBeGreaterThan(-1);
    expect(asarUnpackEnd).toBeGreaterThan(asarUnpackStart);
    const asarUnpack = config.slice(asarUnpackStart, asarUnpackEnd);
    for (const name of [...EMBED_WORKER_PROBE_DEPENDENCIES, 'detect-libc', 'semver']) {
      expect(asarUnpack).toContain(`"node_modules/${name}/**"`);
    }
    expect(asarUnpack).toContain('"node_modules/@img/**"');
    expect(asarUnpack).toContain('"node_modules/@huggingface/transformers/**"');
  });

  it('every asarUnpack entry is actually placed in the asar by files: - unpacking a package that was never packed ships nothing', () => {
    // asarUnpack alone is not enough: a package listed there but missing from
    // `files:` is never copied into the asar in the first place, so there is
    // nothing for electron-builder to unpack and the packaged worker dies at
    // module load exactly like the pre-fix 0.38.0/0.39.0 build (DESKTOP-6,
    // DESKTOP-H). This asserts the real invariant - every asarUnpack entry is
    // covered by a files: entry - rather than hardcoding the five package
    // names, so it also guards node-pty's prebuilds/** (covered by the
    // broader node_modules/node-pty/** in files) and the .vite/build/*.js
    // worker bundles (covered by .vite/build/**) without special-casing them.
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const filesMatch = config.match(/\nfiles:\n([\s\S]*?)\nasar: /);
    const asarUnpackMatch = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/);
    expect(filesMatch).not.toBeNull();
    expect(asarUnpackMatch).not.toBeNull();

    const filesEntries = parseYamlListEntries(filesMatch?.[1] ?? '').filter((entry) => !entry.startsWith('!'));
    const asarUnpackEntries = parseYamlListEntries(asarUnpackMatch?.[1] ?? '');
    expect(filesEntries.length).toBeGreaterThan(0);
    expect(asarUnpackEntries.length).toBeGreaterThan(0);

    for (const asarUnpackEntry of asarUnpackEntries) {
      expect(
        isCoveredByFiles(asarUnpackEntry, filesEntries),
        `asarUnpack lists "${asarUnpackEntry}" but no files: entry copies it into the asar, so there is nothing to unpack`,
      ).toBe(true);
    }

    // The specific closure this change exists to protect: onnxruntime-common
    // and sharp shipped in the asar only (not unpacked) in 0.38.0/0.39.0, and
    // sharp's own runtime deps (@img/*, detect-libc, semver) have the same
    // requirement. Assert them by name too, so a future drift in the general
    // check's glob-coverage logic doesn't silently stop protecting the exact
    // packages this test was written for.
    for (const name of ['onnxruntime-common', 'sharp', 'detect-libc', 'semver']) {
      expect(filesEntries).toContain(`node_modules/${name}/**`);
    }
    expect(filesEntries).toContain('node_modules/@img/**');
  });
});

describe('dictation worker closure parity (DESKTOP-X)', () => {
  it('DICTATION_WORKER_EXTERNALS is exactly the bare imports in dictation-worker.ts (via engine-build.ts), and it is an esbuild external', () => {
    // dictation-worker.ts itself imports sherpa-onnx-node only transitively
    // (through engines/engine-build.ts -> the six engine implementations),
    // not as a bare `from 'sherpa-onnx-node'` in the worker entry file
    // itself, so this asserts the constant against the real esbuild
    // `external` list rather than re-deriving it from a source scan the way
    // the embed test does - the worker's own file has no bare import to scan.
    expect(DICTATION_WORKER_EXTERNALS).toEqual(['sherpa-onnx-node']);

    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externalMatch = buildSource.match(/external:\s*\[([^\]]*)\]/);
    expect(externalMatch).not.toBeNull();
    const externals = [...(externalMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    for (const name of DICTATION_WORKER_EXTERNALS) expect(externals).toContain(name);

    // And the module scope of every engine file the worker's module graph
    // reaches really does import it - the boundary this gate exists to
    // protect only holds if these two facts stay true together.
    const engineFiles = ['sherpa-online-engine.ts', 'sherpa-whisper-engine.ts', 'chunked-offline-engine.ts'];
    for (const engineFile of engineFiles) {
      const source = fs.readFileSync(
        path.join(REPO_ROOT, 'src', 'main', 'transcription', 'engines', engineFile),
        'utf8',
      );
      expect(source).toContain("from 'sherpa-onnx-node'");
    }
  });

  it('dictation-worker.js is unpacked, and sherpa-onnx-node (+ its platform sibling packages) are placed in the asar and unpacked via the sherpa-onnx-*/** glob', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpackMatch = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/);
    expect(asarUnpackMatch).not.toBeNull();
    const asarUnpack = asarUnpackMatch?.[1] ?? '';

    expect(asarUnpack).toContain('.vite/build/dictation-worker.js');
    // sherpa-onnx-node has no separate probe dependency (see the constant's
    // definition): its native binding resolves via a RELATIVE require to its
    // platform sibling package (sherpa-onnx-win-x64 etc), covered by the same
    // glob as the package itself, so one glob entry protects both halves.
    expect(DICTATION_WORKER_PROBE_DEPENDENCIES).toEqual([]);
    expect(asarUnpack).toContain('"node_modules/sherpa-onnx-*/**"');

    const filesMatch = config.match(/\nfiles:\n([\s\S]*?)\nasar: /);
    expect(filesMatch).not.toBeNull();
    const files = filesMatch?.[1] ?? '';
    expect(files).toContain('"node_modules/sherpa-onnx-node/**"');
    expect(files).toContain('"node_modules/sherpa-onnx-*/**"');
  });
});

// DESKTOP-38: a build machine has the MSVC runtime in System32, so a load alone passes a package
// that lacks it. The probe reads where each runtime DLL actually loaded from.
describe('embed runtime gate', () => {
  const bindingDir = 'C:\\Program Files\\Kangentic\\resources\\app.asar.unpacked\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64';

  it('flags a runtime DLL loaded from System32, and passes one loaded from beside the binding', () => {
    const sharedObjects = [
      'C:\\WINDOWS\\System32\\msvcp_win.dll',
      `\\\\?\\${bindingDir}\\onnxruntime_binding.node`,
      `\\\\?\\${bindingDir.toUpperCase()}\\MSVCP140.dll`,
      `${bindingDir}\\vcruntime140_1.dll`,
      'C:\\WINDOWS\\SYSTEM32\\VCRUNTIME140.dll',
      'C:\\WINDOWS\\SYSTEM32\\MSVCP140_ATOMIC_WAIT.dll',
    ];
    // msvcp_win.dll is part of Windows, not the Visual C++ runtime, so it never counts.
    expect(foreignMsvcRuntimeModules(sharedObjects, bindingDir)).toEqual([
      'C:\\WINDOWS\\SYSTEM32\\VCRUNTIME140.dll',
      'C:\\WINDOWS\\SYSTEM32\\MSVCP140_ATOMIC_WAIT.dll',
    ]);
    expect(foreignMsvcRuntimeModules(sharedObjects.slice(0, 4), `${bindingDir}\\`)).toEqual([]);
  });

  // Real process.report captures, so the filter is proven on the shape Windows really reports.
  it('reads the captured process.report lists: the system runtime is foreign, the app-local one is not', () => {
    const fixture = loadProcessReportFixture();
    expect(foreignMsvcRuntimeModules(fixture.systemRuntime.sharedObjects, fixture.systemRuntime.bindingDir)).toEqual([
      'C:\\WINDOWS\\SYSTEM32\\MSVCP140.dll',
      'C:\\WINDOWS\\SYSTEM32\\VCRUNTIME140.dll',
      'C:\\WINDOWS\\SYSTEM32\\VCRUNTIME140_1.dll',
      'C:\\WINDOWS\\SYSTEM32\\MSVCP140_1.dll',
      'C:\\WINDOWS\\SYSTEM32\\MSVCP140_ATOMIC_WAIT.dll',
    ]);
    expect(foreignMsvcRuntimeModules(fixture.appLocalRuntime.sharedObjects, fixture.appLocalRuntime.bindingDir)).toEqual([]);
  });

  // The generated probe script itself, evaluated in a vm context with stubbed require and
  // process, so the win32 branch (which no other platform's real run reaches) runs here.
  describe('the generated probe script, evaluated', () => {
    const fixture = loadProcessReportFixture();
    // Chosen so the script's own bindingDir computation equals systemRuntime.bindingDir.
    const WIN_ROOT = 'C:\\Users\\dev\\kangentic';
    const WIN_BINDING_DIR = path.win32.join(WIN_ROOT, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64');

    class ExitSignal extends Error {
      constructor(readonly code: number) {
        super(`exit ${code}`);
      }
    }

    function runProbeScript(platform: string, sharedObjects: string[]): { exitCode: number | null; stdout: string; stderr: string } {
      let stdout = '';
      let stderr = '';
      const stubPath = platform === 'win32' ? path.win32 : path.posix;
      const root = platform === 'win32' ? WIN_ROOT : '/mock/kangentic';
      const stubRequire = (specifier: string): unknown => {
        if (specifier === 'module') return { _nodeModulePaths: () => [], globalPaths: ['x'] };
        if (specifier === 'path') return stubPath;
        if (specifier === 'fs') return { realpathSync: (value: string) => value };
        // The onnxruntime-node require: loading it is a no-op here.
        return {};
      };
      const stubProcess = {
        platform,
        arch: 'x64',
        report: { getReport: () => ({ sharedObjects }) },
        stdout: { write: (text: string) => { stdout += text; } },
        stderr: { write: (text: string) => { stderr += text; } },
        exit: (code: number) => { throw new ExitSignal(code); },
      };
      let exitCode: number | null = null;
      try {
        vm.runInNewContext(buildEmbedRuntimeLoadScript(root), { require: stubRequire, process: stubProcess });
      } catch (error) {
        if (!(error instanceof ExitSignal)) throw error;
        exitCode = error.code;
      }
      return { exitCode, stdout, stderr };
    }

    it('computes the binding directory the captured report is relative to', () => {
      expect(WIN_BINDING_DIR).toBe(fixture.systemRuntime.bindingDir);
    });

    // Red-green: delete the `foreign.length > 0` exit in the script and the system runtime passes.
    it('on win32 exits 1 naming the foreign runtime when the DLLs loaded from System32', () => {
      const result = runProbeScript('win32', fixture.systemRuntime.sharedObjects);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('the MSVC runtime loaded from outside');
      expect(result.stderr).toContain(WIN_BINDING_DIR);
      expect(result.stderr).toContain('C:\\WINDOWS\\SYSTEM32\\MSVCP140.dll');
      expect(result.stdout).toBe('');
    });

    // Red-green: compare against the wrong directory (or drop the normalization of the \\?\
    // prefix and case) and the app-local copies read as foreign.
    it('on win32 passes when the runtime loaded from beside the binding', () => {
      const relocated = fixture.appLocalRuntime.sharedObjects.map((entry) => entry.split(fixture.appLocalRuntime.bindingDir).join(WIN_BINDING_DIR));
      expect(relocated.some((entry) => entry.includes(WIN_BINDING_DIR))).toBe(true);
      const result = runProbeScript('win32', relocated);
      expect(result.exitCode).toBeNull();
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('MSVC runtime loaded from beside the binding');
    });

    // Red-green: drop the binding-loaded check and a package whose binding never loaded passes.
    it('exits 1 when onnxruntime_binding.node is not among the loaded modules', () => {
      const result = runProbeScript('win32', ['C:\\WINDOWS\\System32\\msvcp_win.dll']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('onnxruntime_binding.node is not among the loaded modules');
    });

    // Red-green: drop the platform guard and the foreign-runtime check runs on Linux and macOS.
    it.each(['linux', 'darwin'])('on %s prints that the MSVC runtime is not used and does not exit', (platform) => {
      const result = runProbeScript(platform, ['/mock/bin/onnxruntime_binding.node']);
      expect(result.exitCode).toBeNull();
      expect(result.stdout).toBe(`onnxruntime_binding.node loaded; MSVC runtime not used on ${platform}\n`);
    });
  });

  // The probe inlines its own regex because the function is serialized into the probe script.
  it('keeps the inlined runtime DLL regex in step with build/msvc-runtime.js', () => {
    const { MSVC_RUNTIME_DLL_PATTERN } = require('../../build/msvc-runtime.js') as { MSVC_RUNTIME_DLL_PATTERN: RegExp };
    expect(foreignMsvcRuntimeModules.toString()).toContain(MSVC_RUNTIME_DLL_PATTERN.source);
  });

  it('fails the probe when onnxruntime_binding.node is not among the loaded modules', () => {
    const unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-embed-no-binding-'));
    try {
      const packageDir = path.join(unpackedRoot, 'node_modules', 'onnxruntime-node');
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', version: '0.0.0', main: 'index.js' }));
      fs.writeFileSync(path.join(packageDir, 'index.js'), 'module.exports = {};\n');
      expect(() => verifyEmbedRuntimeLoads({ unpackedRoot, electronBinaryPath: process.execPath, log: vi.fn() }))
        .toThrow(/onnxruntime_binding\.node is not among the loaded modules/);
    } finally {
      fs.rmSync(unpackedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('runs the probe under the given Electron binary as Node, with the check inlined, and throws with its stderr', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'the MSVC runtime loaded from outside the binding: C:\\WINDOWS\\SYSTEM32\\MSVCP140.dll';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyEmbedRuntimeLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/onnxruntime-node's binding does not load[\s\S]*SYSTEM32\\MSVCP140\.dll/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining('const foreignMsvcRuntimeModules = function foreignMsvcRuntimeModules')],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
    const script = buildEmbedRuntimeLoadScript(MOCK_ROOT);
    expect(script).toContain('candidate.startsWith(root)');
    expect(script).toContain('Module.globalPaths = [];');
  });

  // The real script under this checkout's Electron, against the repo's node_modules. Off Windows
  // the load is the whole check. On Windows the repo has no runtime beside the binding, so the
  // probe must refuse: either the system copies loaded (what masked DESKTOP-38 on every build
  // machine) or there are none and the load itself failed.
  // A target with no onnxruntime binding (Intel macOS) has nothing to load.
  it.skipIf(!isEmbeddingRuntimeSupported(process.platform, process.arch))('loads the binding for real under this checkout\'s Electron, and on Windows refuses the system runtime', () => {
    const installRoot = path.dirname(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')));
    const electronBinary = require('electron') as unknown as string;
    const log = vi.fn();
    if (process.platform === 'win32') {
      expect(() => verifyEmbedRuntimeLoads({ unpackedRoot: installRoot, electronBinaryPath: electronBinary, log }))
        .toThrow(/MSVC runtime loaded from outside .*onnxruntime-node.*msvcp140|ERR_DLOPEN_FAILED|specified module could not be found/i);
    } else {
      verifyEmbedRuntimeLoads({ unpackedRoot: installRoot, electronBinaryPath: electronBinary, log });
      expect(log).toHaveBeenCalledWith(`[afterPack] embed runtime: onnxruntime_binding.node loaded; MSVC runtime not used on ${process.platform}`);
    }
  }, 60_000);
});

describe('retrieval worker gate', () => {
  it('runs the load probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: The module was compiled against a different Node.js version';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyRetrievalWorkerLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/retrieval worker's native modules do not load[\s\S]*compiled against a different Node\.js version/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining('vec_version()')],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
  });

  it('logs what the probe loaded on success', () => {
    const log = vi.fn();
    const spawn = vi.fn(() => 'better-sqlite3 opened, sqlite-vec v0.1.9 loaded\n');
    verifyRetrievalWorkerLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: 'electron', spawn, log });
    expect(log).toHaveBeenCalledWith('[afterPack] retrieval worker: better-sqlite3 opened, sqlite-vec v0.1.9 loaded');
  });

  it('fences the load probe to the unpacked root', () => {
    const script = buildRetrievalLoadScript(MOCK_ROOT);
    expect(script).toContain('candidate.startsWith(root)');
    expect(script).toContain('Module.globalPaths = [];');
    expect(script).toContain(JSON.stringify(MOCK_ROOT));
  });

  it('the load probe opens a database and loads sqlite-vec for real, under this checkout\'s Electron', () => {
    // The repo root has the same layout as the unpacked tree (node_modules
    // with better-sqlite3's prebuilt addon and the sqlite-vec platform
    // package), so the real script runs against it. The gate runs the
    // packaged binary so the addon is proven against the Electron that ships.
    // A worktree's node_modules can be a junction to the main checkout's, and
    // the fence compares real paths, so the root is where it really lives.
    const installRoot = path.dirname(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')));
    const electronBinary = require('electron') as unknown as string;
    const log = vi.fn();
    verifyRetrievalWorkerLoads({ unpackedRoot: installRoot, electronBinaryPath: electronBinary, log });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[afterPack\] retrieval worker: better-sqlite3 opened, sqlite-vec v\d/));
  }, 60_000);

  it('the worker imports only better-sqlite3 from outside the bundle, and it is unpacked with no addon loader beside it', () => {
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(RETRIEVAL_WORKER_EXTERNALS).toEqual(['better-sqlite3']);
    for (const name of RETRIEVAL_WORKER_EXTERNALS) expect(externals).toContain(name);
    // better-sqlite3 13 loads its own prebuilds; `bindings` and `file-uri-to-path`
    // left the tree with 12, so nothing else has to resolve beside it.
    expect(RETRIEVAL_WORKER_PROBE_DEPENDENCIES).toEqual([]);

    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('.vite/build/retrieval-worker.js');
    for (const name of [...RETRIEVAL_WORKER_EXTERNALS, ...RETRIEVAL_WORKER_PROBE_DEPENDENCIES]) {
      expect(asarUnpack).toContain(`"node_modules/${name}/**"`);
    }
    expect(asarUnpack).toContain('"node_modules/sqlite-vec-*/**"');
  });
});

describe('worktree copy worker', () => {
  it('is unpacked, because utilityProcess.fork cannot start a script inside the asar', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('.vite/build/worktree-copy-worker.js');
  });
});

describe('pty host gate', () => {
  it('runs the load probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: Cannot find module \'./build/Release/conpty.node\'';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyPtyHostLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/pty host cannot run a terminal[\s\S]*conpty\.node/);
    expect(() => verifyPtyHostLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/node-pty, koffi and @koromix\/koffi-\* in `asarUnpack`/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining('pty.spawn(')],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
  });

  it('fences the load probe to the packaged tree, and loads node-pty through the asar on macOS as the host does', () => {
    const script = buildPtyHostLoadScript(MOCK_ROOT);
    expect(script).toContain('candidate.startsWith(fence)');
    expect(script).toContain('Module.globalPaths = [];');
    expect(script).toContain(JSON.stringify(MOCK_ROOT));
    // node-pty's spawn-helper lookup rewrites app.asar to app.asar.unpacked,
    // so on macOS the host forks from the asar and the probe must load there.
    expect(script).toMatch(/process\.platform === 'darwin'.*'app\.asar\.unpacked'.*existsSync\(asarRoot\)/);
    expect(script).toContain("require(path.join(loadThroughAsar ? asarRoot : root, 'node_modules', 'node-pty'))");
    // koffi loads from the same place, on the two platforms whose readers use it.
    expect(script).toContain("require(path.join(loadThroughAsar ? asarRoot : root, 'node_modules', 'koffi'))");
    expect(script).toContain("if (process.platform === 'win32' || process.platform === 'darwin') {");
    expect(script).toContain('ownPid !== process.pid');
  });

  it('the load probe spawns a process, reads its output, and on Windows and macOS calls into koffi, for real under this checkout\'s Electron', () => {
    const installRoot = path.dirname(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')));
    const electronBinary = require('electron') as unknown as string;
    const log = vi.fn();
    verifyPtyHostLoads({ unpackedRoot: installRoot, electronBinaryPath: electronBinary, log });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[afterPack\] pty host: node-pty spawned a process and read its output/));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(process.platform === 'linux'
      ? /; koffi not used on linux, skipped$/
      : /; koffi loaded and its native call returned this process id$/));
  }, 60_000);

  it('the host imports node-pty and koffi from outside the bundle, and both, plus the host bundle, are unpacked', () => {
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(PTY_HOST_EXTERNALS).toEqual(['node-pty', 'koffi']);
    for (const name of PTY_HOST_EXTERNALS) expect(externals).toContain(name);

    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('.vite/build/pty-host.js');
    // The whole package, not only prebuilds/: the host resolves node-pty's JS
    // from the unpacked tree, and its ConPTY conout worker loads from there.
    expect(asarUnpack).toContain('"node_modules/node-pty/**"');
    // koffi finds its binary in the per-platform @koromix/koffi-* package by a
    // path relative to its own, so both trees unpack.
    expect(asarUnpack).toContain('"node_modules/koffi/**"');
    expect(asarUnpack).toContain('"node_modules/@koromix/koffi-*/**"');
  });
});

describe('pty host spawn worker gate', () => {
  it('runs the probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: Cannot find module \'pty-host-spawn-worker.js\'';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifySpawnWorkerLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/spawn worker cannot run a child[\s\S]*pty-host-spawn-worker\.js in `asarUnpack`[\s\S]*Cannot find module/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining('new Worker(workerPath')],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
    expect(buildSpawnWorkerLoadScript(MOCK_ROOT)).toContain("path.join(root, '.vite', 'build', 'pty-host-spawn-worker.js')");
  });

  it('starts the real worker bundle and runs a child through it, under this checkout\'s Electron', async () => {
    // The bundle is built the way scripts/build.js builds it, into a packaged layout.
    const esbuild = await import('esbuild');
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    const unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-spawn-worker-gate-'));
    try {
      await esbuild.build({
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        external: externals,
        conditions: ['require'],
        define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: '""', MAIN_WINDOW_VITE_NAME: '"main_window"', __KANGENTIC_DEV__: 'false' },
        entryPoints: [path.join(REPO_ROOT, 'src/main/pty/host/spawn-worker/spawn-worker-entry.ts')],
        outfile: path.join(unpackedRoot, '.vite', 'build', 'pty-host-spawn-worker.js'),
        logLevel: 'silent',
      });
      const electronBinary = require('electron') as unknown as string;
      const log = vi.fn();
      verifySpawnWorkerLoads({ unpackedRoot, electronBinaryPath: electronBinary, log });
      expect(log).toHaveBeenCalledWith('[afterPack] pty host spawn worker: the spawn worker started and ran a child');
    } finally {
      fs.rmSync(unpackedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('unpacks the worker bundle, which Node\'s own loader reads', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('".vite/build/pty-host-spawn-worker.js"');
    const afterPack = fs.readFileSync(path.join(REPO_ROOT, 'build', 'afterPack.js'), 'utf8');
    expect(afterPack).toContain('verifySpawnWorkerLoads({ unpackedRoot, electronBinaryPath });');
  });
});

// The retrieval worker's checkpoint thread loads better-sqlite3 on a worker thread (Sentry
// DESKTOP-4P). A thread that cannot would leave every WAL checkpoint on the worker's request
// loop, which is what got the worker killed, so the build fails instead.
describe('retrieval checkpoint thread gate', () => {
  it('runs the probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: Cannot find module \'better-sqlite3\'';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyRetrievalCheckpointThreadLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/checkpoint thread cannot checkpoint[\s\S]*retrieval-checkpoint-thread\.js and better-sqlite3 in `asarUnpack`[\s\S]*Cannot find module/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining("path.join(root, '.vite', 'build', 'retrieval-checkpoint-thread.js')")],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
  });

  it('starts the real thread bundle and checkpoints a WAL through it, under this checkout\'s Electron', async () => {
    // The bundle is built the way scripts/build.js builds it, into a packaged layout whose
    // node_modules holds this checkout's better-sqlite3 (a junction, so nothing is copied).
    const esbuild = await import('esbuild');
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(externals).toContain('better-sqlite3');
    const unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-checkpoint-thread-gate-'));
    const linkPath = path.join(unpackedRoot, 'node_modules', 'better-sqlite3');
    try {
      await esbuild.build({
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        external: externals,
        conditions: ['require'],
        define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: '""', MAIN_WINDOW_VITE_NAME: '"main_window"', __KANGENTIC_DEV__: 'false' },
        entryPoints: [path.join(REPO_ROOT, 'src/main/retrieval/worker/checkpoint-thread/checkpoint-thread-entry.ts')],
        outfile: path.join(unpackedRoot, '.vite', 'build', 'retrieval-checkpoint-thread.js'),
        logLevel: 'silent',
      });
      fs.mkdirSync(path.join(unpackedRoot, 'node_modules'));
      fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'), linkPath, 'junction');
      const electronBinary = require('electron') as unknown as string;
      const log = vi.fn();
      verifyRetrievalCheckpointThreadLoads({ unpackedRoot, electronBinaryPath: electronBinary, log });
      expect(log).toHaveBeenCalledWith('[afterPack] retrieval checkpoint thread: the checkpoint thread loaded better-sqlite3 and checkpointed a WAL');
    } finally {
      // The link itself first, so the recursive removal can never reach the checkout's
      // own better-sqlite3 through it.
      if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
      fs.rmSync(unpackedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('unpacks the thread bundle and runs the probe from afterPack', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('".vite/build/retrieval-checkpoint-thread.js"');
    expect(asarUnpack).toContain('"node_modules/better-sqlite3/**"');
    const afterPack = fs.readFileSync(path.join(REPO_ROOT, 'build', 'afterPack.js'), 'utf8');
    expect(afterPack).toContain('verifyRetrievalCheckpointThreadLoads({ unpackedRoot, electronBinaryPath });');
  });
});

// The pty host's transcript worker loads better-sqlite3 on a worker thread (Sentry DESKTOP-43). One
// that cannot would put every transcript write back on the terminal thread, where a slow open froze
// every terminal, so the build fails instead.
describe('pty host transcript worker gate', () => {
  it('runs the probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: Cannot find module \'better-sqlite3\'';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyTranscriptWorkerLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/transcript worker cannot write a transcript[\s\S]*pty-host-transcript-worker\.js and better-sqlite3 in `asarUnpack`[\s\S]*Cannot find module/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining("path.join(root, '.vite', 'build', 'pty-host-transcript-worker.js')")],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
  });

  it('starts the real worker bundle and writes a chunk through it, under this checkout\'s Electron', async () => {
    // Built the way scripts/build.js builds it, into a packaged layout whose node_modules holds
    // this checkout's better-sqlite3 (a junction, so nothing is copied).
    const esbuild = await import('esbuild');
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    const unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-transcript-worker-gate-'));
    const linkPath = path.join(unpackedRoot, 'node_modules', 'better-sqlite3');
    try {
      await esbuild.build({
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        external: externals,
        conditions: ['require'],
        define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: '""', MAIN_WINDOW_VITE_NAME: '"main_window"', __KANGENTIC_DEV__: 'false' },
        entryPoints: [path.join(REPO_ROOT, 'src/main/pty/host/transcript-worker/transcript-worker-entry.ts')],
        outfile: path.join(unpackedRoot, '.vite', 'build', 'pty-host-transcript-worker.js'),
        logLevel: 'silent',
      });
      fs.mkdirSync(path.join(unpackedRoot, 'node_modules'));
      fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'), linkPath, 'junction');
      const electronBinary = require('electron') as unknown as string;
      const log = vi.fn();
      verifyTranscriptWorkerLoads({ unpackedRoot, electronBinaryPath: electronBinary, log });
      expect(log).toHaveBeenCalledWith('[afterPack] pty host transcript worker: the transcript worker loaded better-sqlite3 and wrote a chunk');
    } finally {
      // The link itself first, so the recursive removal can never reach the checkout's
      // own better-sqlite3 through it.
      if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
      fs.rmSync(unpackedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('unpacks the worker bundle and runs the probe from afterPack', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('".vite/build/pty-host-transcript-worker.js"');
    const afterPack = fs.readFileSync(path.join(REPO_ROOT, 'build', 'afterPack.js'), 'utf8');
    expect(afterPack).toContain('verifyTranscriptWorkerLoads({ unpackedRoot, electronBinaryPath });');
  });
});

// Main turns a TIFF or HEIC added to an artifact into a PNG on a worker thread that loads
// libheif-js (LGPL, shipped unbundled) from the unpacked tree. A thread that cannot would show
// every HEIC as its card with no error anywhere, so the build fails instead.
describe('artifact picture thread gate', () => {
  it('runs the probe under the given Electron binary as Node, and throws with its stderr on failure', () => {
    const spawn = vi.fn(() => {
      const error: SpawnError = new Error('Command failed');
      error.stderr = 'Error: Cannot find module \'libheif-js/wasm-bundle\'';
      throw error;
    });
    const binary = path.join(path.sep, 'mock', 'Kangentic.exe');
    expect(() => verifyPictureThreadLoads({ unpackedRoot: MOCK_ROOT, electronBinaryPath: binary, spawn, log: vi.fn() }))
      .toThrow(/picture thread cannot decode an HEIC[\s\S]*artifact-picture-thread\.js and libheif-js in `asarUnpack`[\s\S]*Cannot find module/);
    expect(spawn).toHaveBeenCalledWith(
      binary,
      ['-e', expect.stringContaining("path.join(root, '.vite', 'build', 'artifact-picture-thread.js')")],
      expect.objectContaining({ env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }) }),
    );
  });

  it('starts the real thread bundle and decodes an HEIC through it, under this checkout\'s Electron', async () => {
    // Built the way scripts/build.js builds it, with its externals, into a packaged layout whose
    // node_modules holds only this checkout's libheif-js (a junction), so a bundle that inlined it
    // or reached for anything else would fail here.
    const esbuild = await import('esbuild');
    const buildSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build.js'), 'utf8');
    const externals = [...(buildSource.match(/external:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(externals).toContain('libheif-js');
    const unpackedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-picture-thread-gate-'));
    const linkPath = path.join(unpackedRoot, 'node_modules', 'libheif-js');
    try {
      const result = await esbuild.build({
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        external: externals,
        conditions: ['require'],
        define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: '""', MAIN_WINDOW_VITE_NAME: '"main_window"', __KANGENTIC_DEV__: 'false' },
        entryPoints: [path.join(REPO_ROOT, 'src/main/artifacts/local/picture/picture-thread-entry.ts')],
        outfile: path.join(unpackedRoot, '.vite', 'build', 'artifact-picture-thread.js'),
        metafile: true,
        logLevel: 'silent',
      });
      // LGPL: libheif is loaded beside the bundle, never inlined into it. And the thread runs in
      // main's own process, so nothing else stays external: no native module, no Electron.
      expect(Object.keys(result.metafile.inputs).some((input) => input.includes('libheif-js'))).toBe(false);
      const leftExternal = Object.values(result.metafile.outputs).flatMap((output) => output.imports.filter((entry) => entry.external).map((entry) => entry.path));
      expect(leftExternal.filter((entry) => !entry.startsWith('node:'))).toEqual(['libheif-js/wasm-bundle']);
      fs.mkdirSync(path.join(unpackedRoot, 'node_modules'));
      fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'libheif-js'), linkPath, 'junction');
      const electronBinary = require('electron') as unknown as string;
      const log = vi.fn();
      verifyPictureThreadLoads({ unpackedRoot, electronBinaryPath: electronBinary, log });
      expect(log).toHaveBeenCalledWith('[afterPack] artifact picture thread: the picture thread loaded libheif-js and decoded an HEIC to a 64x48 PNG');
    } finally {
      // The link itself first, so the recursive removal can never reach the checkout's own package.
      if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
      fs.rmSync(unpackedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('ships libheif-js unpacked beside the thread and runs the probe from afterPack', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const asarUnpack = config.match(/\nasarUnpack:\n([\s\S]*?)\nextraResources:/)?.[1] ?? '';
    expect(asarUnpack).toContain('".vite/build/artifact-picture-thread.js"');
    expect(asarUnpack).toContain('"node_modules/libheif-js/**"');
    const afterPack = fs.readFileSync(path.join(REPO_ROOT, 'build', 'afterPack.js'), 'utf8');
    expect(afterPack).toContain('verifyPictureThreadLoads({ unpackedRoot, electronBinaryPath });');
  });
});
