const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');
const fs = require('fs');
const path = require('path');
const {
  verifyUnpackedWorkerModules,
  verifyEmbedRuntimeLoads,
  verifyRetrievalWorkerLoads,
  verifyPtyHostLoads,
  verifySpawnWorkerLoads,
  verifyRetrievalCheckpointThreadLoads,
  verifyTranscriptWorkerLoads,
  verifyPictureThreadLoads,
  DICTATION_WORKER_EXTERNALS,
  DICTATION_WORKER_PROBE_DEPENDENCIES,
  RETRIEVAL_WORKER_EXTERNALS,
  RETRIEVAL_WORKER_PROBE_DEPENDENCIES,
  PTY_HOST_EXTERNALS,
  PTY_HOST_PROBE_DEPENDENCIES,
} = require('./verify-unpacked-worker');
const { verifyNoSourceMaps } = require('./verify-no-source-maps');
const { readBuildOrigin } = require('./verify-build-origin');
const { installSpawnHelper } = require('./install-spawn-helper');
const { stageMsvcRuntime, verifyMsvcRuntimeBesideBinding } = require('./msvc-runtime');
const { writeLinuxBaseManifest } = require('./linux-base-manifest');
// The targets the local embedding model has no build for, shared with the app
// (src/shared/retrieval/embedding-runtime.ts), which reports the Knowledge Graph
// unavailable on them and never forks the embed worker there.
const EMBEDDING_RUNTIME_GAPS = require('../src/shared/retrieval/embedding-runtime-gaps.json');

/** onnxruntime-node's binary directory for one target, in an unpacked tree. */
function onnxruntimeBinaryDir(unpackedRoot, platform, targetArch) {
  return path.join(unpackedRoot, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', platform, targetArch);
}

/**
 * Whether the embed worker probe can run on this target. The worker requires
 * onnxruntime-node at module scope, which loads
 * `bin/napi-v6/<platform>/<arch>/onnxruntime_binding.node`, and onnxruntime-node
 * ships no such binding for Intel macOS. There the probe would fail the package
 * over a worker the app never forks.
 *
 * Skips only a target that both lacks the binding AND is listed in
 * embedding-runtime-gaps.json, and says so. A target that lacks it without
 * being listed throws: packaging dropped onnxruntime-node's binaries, or a
 * version bump stopped shipping one, and either way the app would ship a
 * Knowledge Graph whose worker exits on every fork.
 *
 * @returns {'probe' | 'skip'}
 */
function embedWorkerProbePlan({ unpackedRoot, platform, targetArch, gaps = EMBEDDING_RUNTIME_GAPS, log = console.log }) {
  const target = `${platform}-${targetArch}`;
  const bindingPath = path.join(onnxruntimeBinaryDir(unpackedRoot, platform, targetArch), 'onnxruntime_binding.node');
  if (fs.existsSync(bindingPath)) return 'probe';
  if (gaps.includes(target)) {
    log(
      `[afterPack] embed worker: onnxruntime-node ships no ${target} binding, and ` +
        `src/shared/retrieval/embedding-runtime-gaps.json lists ${target}, so the app reports the Knowledge Graph ` +
        'unavailable here and never forks the worker. Skipping the embed worker probe only.',
    );
    return 'skip';
  }
  throw new Error(
    `[afterPack] embed worker: onnxruntime-node has no ${target} binding at ${bindingPath}, and ` +
      `src/shared/retrieval/embedding-runtime-gaps.json does not list ${target}. If packaging dropped it, check ` +
      "electron-builder.yml's files and asarUnpack for onnxruntime-node. If onnxruntime-node stopped " +
      'shipping it, list the target there so the Knowledge Graph reports itself unavailable.',
  );
}

/**
 * better-sqlite3 13 ships every platform's Node-API addon in one package
 * (`prebuilds/<platform>-<arch>.node`, plus `linuxmusl-*` for Alpine) and loads
 * the one matching the running process (`lib/binding.js`). Keep only the
 * target's: the rest are about 14 MB of binaries no installed copy can load.
 * Linux keeps the glibc build, since the deb and rpm targets are glibc systems.
 *
 * Throws when the target's prebuild is not there, rather than deleting every
 * prebuild and leaving the load probe to report a confusing failure later.
 * Logs which branch it took either way.
 *
 * A `build/` folder never ships either, with or without a `prebuilds/` folder
 * beside it. From 13.2.0 `lib/binding.js` loads a compiled addon under `build/`
 * ahead of the prebuilds, and the load probes cannot tell which one opened the
 * database. An npm older than 12 runs an implied `node-gyp rebuild` on install
 * (npm 12 skips it through `allowScripts`), which leaves the folder on a CI or
 * release runner, and a compile run on purpose leaves a binary in it. A package
 * left with no addon at all fails the load probes, which is the loud outcome.
 */
function stripBetterSqlitePrebuilds({ unpackedRoot, platform, targetArch, log = console.log }) {
  const packageDir = path.join(unpackedRoot, 'node_modules', 'better-sqlite3');
  const prebuildsDir = path.join(packageDir, 'prebuilds');
  if (!fs.existsSync(prebuildsDir)) {
    log(`[afterPack] better-sqlite3: no prebuilds directory at ${prebuildsDir}, nothing to strip`);
    removeCompiledBetterSqlite({ packageDir, log });
    return;
  }
  const keep = `${platform}-${targetArch}.node`;
  const entries = fs.readdirSync(prebuildsDir);
  if (!entries.includes(keep)) {
    throw new Error(
      `[afterPack] better-sqlite3 has no prebuild for ${platform}-${targetArch} in ${prebuildsDir} ` +
        `(found: ${entries.join(', ') || 'none'}). The packaged app could not open a database.`,
    );
  }
  const removed = entries.filter((entry) => entry !== keep);
  for (const entry of removed) {
    fs.rmSync(path.join(prebuildsDir, entry), { recursive: true, force: true });
  }
  log(`[afterPack] better-sqlite3: kept prebuilds/${keep}, removed ${removed.length} other prebuild(s)`);
  removeCompiledBetterSqlite({ packageDir, log });
}

/**
 * Removes better-sqlite3's `build/` folder, on both paths the strip above
 * returns by, and says so when it does. The third path throws and fails the
 * build, so nothing ships from it. `fs.rmSync` throws on any failure but a
 * missing path, so the log line never follows a folder that is still there.
 */
function removeCompiledBetterSqlite({ packageDir, log }) {
  const compiledDir = path.join(packageDir, 'build');
  if (!fs.existsSync(compiledDir)) return;
  fs.rmSync(compiledDir, { recursive: true, force: true });
  log('[afterPack] better-sqlite3: removed build/, which the loader takes ahead of a prebuild');
}

/**
 * The libraries onnxruntime-node's install script adds on Linux x64 for its CUDA and TensorRT
 * execution providers, downloaded from nuget.org (microsoft.ml.onnxruntime.gpu.linux). Nothing
 * loads them: on Linux the embed worker runs on WebGPU or CPU
 * (src/main/retrieval/embedder/embed-client.ts).
 */
const ONNXRUNTIME_CUDA_PROVIDER_LIBRARIES = [
  'libonnxruntime_providers_cuda.so',
  'libonnxruntime_providers_shared.so',
  'libonnxruntime_providers_tensorrt.so',
];

/**
 * Every workflow whose npm ci runs install scripts sets `ONNXRUNTIME_NODE_INSTALL: skip` (pinned by
 * tests/unit/ci-workflow-hygiene.test.ts), so a release build finds none of them. A tree installed
 * without the skip, such as a local `npm run make:linux`, would still ship them, so this removes
 * them from the target's binary directory, leaving the CPU runtime and the binding. Runs on every
 * target and logs which branch it took, so the build log shows what the package carries.
 */
function stripOnnxruntimeCudaProviders({ unpackedRoot, platform, targetArch, log = console.log }) {
  const target = `bin/napi-v6/${platform}/${targetArch}`;
  const binaryDir = onnxruntimeBinaryDir(unpackedRoot, platform, targetArch);
  const present =ONNXRUNTIME_CUDA_PROVIDER_LIBRARIES.filter((name) => fs.existsSync(path.join(binaryDir, name)));
  if (present.length === 0) {
    log(`[afterPack] onnxruntime-node: no CUDA provider libraries in ${target}, nothing to strip`);
    return;
  }
  for (const name of present) fs.rmSync(path.join(binaryDir, name), { force: true });
  log(`[afterPack] onnxruntime-node: removed ${present.join(', ')} from ${target}, which nothing loads`);
}

/** How long `flipFusesWhenBinaryIdle` waits for the binary to be released: 40 tries, 250 ms apart. */
const FUSE_FLIP_BUSY_ATTEMPTS = 40;
const FUSE_FLIP_BUSY_DELAY_MS = 250;

/**
 * `flipFuses`, for a binary a probe has just run.
 *
 * The load probes above run a real process under the packaged Electron binary, and
 * `flipFuses` then opens that same file for writing. On Linux a write-open of an
 * executable fails with ETXTBSY for as long as any process still has it mapped to
 * run, and the kernel can release it a few milliseconds after the probe reports its
 * child's exit. The pty host probe's last line and the failure were 10 ms apart on
 * ubuntu-24.04-arm, where the package smoke job passed and then failed twice in a
 * row on the same code.
 *
 * Retries ONLY ETXTBSY, for about ten seconds, and then throws that same error, so
 * a binary something still holds fails the package as it did before. Any other
 * error, a fuse this config does not set included, is thrown at once.
 */
async function flipFusesWhenBinaryIdle(binaryPath, config, {
  flip = flipFuses,
  attempts = FUSE_FLIP_BUSY_ATTEMPTS,
  delayMs = FUSE_FLIP_BUSY_DELAY_MS,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  log = console.log,
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await flip(binaryPath, config);
    } catch (error) {
      if (!error || error.code !== 'ETXTBSY' || attempt >= attempts) throw error;
      log(`[afterPack] ${binaryPath} is still busy after the probes (ETXTBSY), retrying (${attempt}/${attempts - 1})`);
      await sleep(delayMs);
    }
  }
}

module.exports = async function afterPack(context) {
  const productFilename = context.packager.appInfo.productFilename;
  const platform = context.electronPlatformName;
  let electronBinaryPath;
  if (platform === 'darwin') {
    electronBinaryPath = path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename);
  } else if (platform === 'win32') {
    electronBinaryPath = path.join(context.appOutDir, `${productFilename}.exe`);
  } else {
    // Linux: executable name comes from package.json "name" (lowercase),
    // not productName. electron-builder exposes it as executableName.
    const linuxExeName = context.packager.executableName;
    electronBinaryPath = path.join(context.appOutDir, linuxExeName);
  }

  // Resolve the framework directory (contains resources/, LICENSES.chromium.html, etc.)
  // macOS: <name>.app/Contents/  (resources dir is capitalized "Resources")
  // Windows/Linux: appOutDir directly (resources dir is lowercase "resources")
  const frameworkDir = platform === 'darwin'
    ? path.join(context.appOutDir, `${productFilename}.app`, 'Contents')
    : context.appOutDir;
  const resourcesDirName = platform === 'darwin' ? 'Resources' : 'resources';
  const unpackedRoot = path.join(frameworkDir, resourcesDirName, 'app.asar.unpacked');

  // First, since it only reads the asar header, and a package that fails it should
  // not spend the load probes below. Throws on any .map, which fails the package.
  const asarPath = path.join(frameworkDir, resourcesDirName, 'app.asar');
  verifyNoSourceMaps({ asarPath });
  // Either origin passes here. It throws when the marker cannot be read, so package-smoke.yml
  // finds that before a release does: on a pull request its path filter matches, or in its
  // nightly run on main. The release legs require `official` (scripts/verify-official-build.js).
  console.log(`[afterPack] build origin: ${readBuildOrigin(asarPath)}`);

  // Strip cross-platform prebuilds and PDB debug symbols from node-pty
  const archMap = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64' };
  const targetArch = archMap[context.arch];
  if (!targetArch) {
    console.warn(`[afterPack] Unknown arch enum ${context.arch}, skipping prebuild stripping`);
  }
  const prebuildsDir = path.join(unpackedRoot, 'node_modules', 'node-pty', 'prebuilds');
  if (targetArch && fs.existsSync(prebuildsDir)) {
    for (const entry of fs.readdirSync(prebuildsDir)) {
      const entryPath = path.join(prebuildsDir, entry);
      if (!fs.statSync(entryPath).isDirectory()) continue;
      // Keep only the directory matching target platform-arch
      if (entry !== `${platform}-${targetArch}`) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        console.log(`[afterPack] Removed prebuild: ${entry}`);
      } else {
        // Remove PDB debug symbols from the target directory
        for (const file of fs.readdirSync(entryPath)) {
          if (file.endsWith('.pdb')) {
            fs.unlinkSync(path.join(entryPath, file));
            console.log(`[afterPack] Removed PDB: ${entry}/${file}`);
          }
        }
      }
    }
  }

  // Before the retrieval and pty-host load probes below, so they load the
  // prebuild that was kept.
  if (targetArch) {
    stripBetterSqlitePrebuilds({ unpackedRoot, platform, targetArch });
  }

  // Before the embed worker probe below, so it proves the worker loads from the
  // tree that ships.
  if (targetArch) {
    stripOnnxruntimeCudaProviders({ unpackedRoot, platform, targetArch });
  }

  // Replace node-pty's macOS spawn-helper with Kangentic's build, which clears
  // the inherited mach exception ports before it execs a terminal's program,
  // and prove it on this host before the build is signed. It also writes the
  // helper 755, which covers node-pty 1.1.0 shipping it as 644 and asar
  // unpacking stripping +x. Throws on darwin when it cannot; logs that it does
  // not apply elsewhere. See build/install-spawn-helper.js.
  installSpawnHelper({ unpackedRoot, platform });

  // The packaged embed worker must be able to load its externals from the
  // unpacked tree, or it exits 1 on every fork (DESKTOP-H). Throws on failure,
  // which fails the package; see build/verify-unpacked-worker.js. Skipped, with
  // a log line, only on a target the local model has no build for, where the
  // app never forks the worker (embedWorkerProbePlan).
  //
  // On Windows the binding and onnxruntime.dll import the MSVC runtime, which
  // Electron does not provide (it links its C runtime statically), so it is
  // copied beside the binding from this machine's Visual Studio redist and
  // checked there (DESKTOP-38; build/msvc-runtime.js). Then the binding is
  // loaded under the packaged Electron, which on Windows also proves the runtime
  // came from beside it and not from System32.
  if (!targetArch || embedWorkerProbePlan({ unpackedRoot, platform, targetArch }) === 'probe') {
    if (targetArch) {
      const binaryDir = onnxruntimeBinaryDir(unpackedRoot, platform, targetArch);
      stageMsvcRuntime({ binaryDir, platform, targetArch });
      verifyMsvcRuntimeBesideBinding({ binaryDir, platform });
    } else if (platform === 'win32') {
      // With no arch there is no binding directory or redist arch to stage
      // from, and the probe below would blame a staging step that never ran.
      throw new Error(
        `[afterPack] MSVC runtime: unknown arch enum ${context.arch}, so there is no binding directory to stage ` +
          'the runtime beside. Add the arch to archMap in build/afterPack.js.',
      );
    }
    verifyUnpackedWorkerModules({ unpackedRoot });
    verifyEmbedRuntimeLoads({ unpackedRoot, electronBinaryPath });
  }

  // Same gate for the dictation (sherpa-onnx) worker added for DESKTOP-X: a
  // packaging regression here would re-ship the DESKTOP-H shape for
  // sherpa-onnx-node instead of transformers.js.
  verifyUnpackedWorkerModules({
    unpackedRoot,
    moduleNames: DICTATION_WORKER_EXTERNALS,
    probeDependencies: DICTATION_WORKER_PROBE_DEPENDENCIES,
  });

  // The retrieval worker opens the project databases with better-sqlite3 and
  // loads sqlite-vec into them. Resolution first, then a real load under the
  // packaged Electron binary, which only works before the fuses below turn
  // ELECTRON_RUN_AS_NODE off.
  verifyUnpackedWorkerModules({
    unpackedRoot,
    moduleNames: RETRIEVAL_WORKER_EXTERNALS,
    probeDependencies: RETRIEVAL_WORKER_PROBE_DEPENDENCIES,
  });
  verifyRetrievalWorkerLoads({ unpackedRoot, electronBinaryPath });
  // The worker runs its WAL checkpoints on a worker thread that loads
  // better-sqlite3 itself: start it the same way and checkpoint one WAL.
  verifyRetrievalCheckpointThreadLoads({ unpackedRoot, electronBinaryPath });
  // Main decodes an HEIC added to an artifact on a worker thread that
  // loads libheif-js from the unpacked tree: start it the same way and decode one.
  verifyPictureThreadLoads({ unpackedRoot, electronBinaryPath });

  // The pty host runs every terminal from the unpacked tree: resolve node-pty
  // there, then spawn a real process with it under the packaged Electron
  // binary, before the fuses below turn ELECTRON_RUN_AS_NODE off.
  verifyUnpackedWorkerModules({
    unpackedRoot,
    moduleNames: PTY_HOST_EXTERNALS,
    probeDependencies: PTY_HOST_PROBE_DEPENDENCIES,
  });
  verifyPtyHostLoads({ unpackedRoot, electronBinaryPath });
  // The host starts every child process on its spawn worker thread, off the
  // thread that carries terminal I/O: start it the same way and run one child.
  verifySpawnWorkerLoads({ unpackedRoot, electronBinaryPath });
  // And it writes the raw transcripts on its transcript worker thread, which
  // loads better-sqlite3 itself: start that the same way and write one chunk.
  verifyTranscriptWorkerLoads({ unpackedRoot, electronBinaryPath });

  // What this package can start from the home folder, for its own updates.
  writeLinuxBaseManifest({
    resourcesFolder: path.join(frameworkDir, resourcesDirName),
    platform,
    version: context.packager.appInfo.version,
  });

  // strictlyRequireAllFuses makes flipFuses throw when the binary carries a fuse
  // this config does not set, so an Electron upgrade that adds one fails the
  // build instead of shipping the new fuse at whatever default it came with.
  // Every fuse is therefore set explicitly, the last three at the defaults read
  // off Electron 45.8.2's own wire (`electron-fuses read`). The nine fuses and
  // their defaults are unchanged from 44.5.1 through 45.8.2.
  await flipFusesWhenBinaryIdle(electronBinaryPath, {
    version: FuseVersion.V1,
    strictlyRequireAllFuses: true,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    // Default. No browser-process-specific V8 snapshot is built or shipped.
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
    // Default, and load-bearing: every window loads the renderer over file://
    // through loadFile, lazy chunks and the Monaco ?worker workers included.
    // Turning this off needs a protocol.handle migration first.
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: true,
    // Default. V8's WebAssembly trap handlers, which Electron enables.
    [FuseV1Options.WasmTrapHandlers]: true,
  });
};

module.exports.flipFusesWhenBinaryIdle = flipFusesWhenBinaryIdle;
module.exports.stripBetterSqlitePrebuilds = stripBetterSqlitePrebuilds;
module.exports.stripOnnxruntimeCudaProviders = stripOnnxruntimeCudaProviders;
module.exports.embedWorkerProbePlan = embedWorkerProbePlan;
