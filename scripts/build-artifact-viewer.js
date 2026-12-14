/**
 * Builds the canvas viewer page the Artifacts view loads from the loopback
 * artifact server (#1370, src/main/artifacts/local/artifact-server.ts).
 *
 * The page is a browser script, not a main bundle, so it is built on its own:
 * `src/artifact-viewer/viewer.ts` to an IIFE beside its `index.html` and
 * `viewer.css`, in `.vite/build/artifact-viewer/`, which main serves at
 * `/viewer/` (`configureArtifactServer` in src/main/index.ts). The server's
 * policy allows only same-origin scripts and styles there, so the script and
 * the styles are files, never inline.
 *
 * One function, called by scripts/build.js and scripts/dev.js alike, so dev
 * never runs a viewer a past `npm run build` left behind
 * (tests/unit/artifact-viewer-build.test.ts pins both callers).
 */

const fs = require('node:fs');
const path = require('node:path');

const ARTIFACT_VIEWER = {
  sourceDir: 'src/artifact-viewer',
  entry: 'viewer.ts',
  /** Copied as they are. */
  staticFiles: ['index.html', 'viewer.css'],
  outDir: '.vite/build/artifact-viewer',
  outFile: 'viewer.js',
};

/**
 * The esbuild options for the viewer script, writing to `outfile`. The web demo's build
 * (demo/vite.config.mts) bundles the same page with these, so the demo runs the viewer the
 * desktop serves.
 */
function artifactViewerBuildOptions(projectDir, outfile, options = {}) {
  return {
    entryPoints: [path.join(projectDir, ARTIFACT_VIEWER.sourceDir, ARTIFACT_VIEWER.entry)],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome140',
    minify: options.minify ?? false,
    sourcemap: false,
    logLevel: 'silent',
  };
}

/**
 * Build the viewer into `<projectDir>/.vite/build/artifact-viewer/`, or into
 * `options.outDir` (the unit test builds into a temp folder).
 */
async function buildArtifactViewer(projectDir, options = {}) {
  // Required here, not at load, for the reason dev.js gives for its own
  // esbuild require: a shim loaded before a dependency reinstall would fail.
  const esbuild = require('esbuild');
  const sourceDir = path.join(projectDir, ARTIFACT_VIEWER.sourceDir);
  const outDir = options.outDir ?? path.join(projectDir, ARTIFACT_VIEWER.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  await esbuild.build(artifactViewerBuildOptions(projectDir, path.join(outDir, ARTIFACT_VIEWER.outFile), options));
  for (const file of ARTIFACT_VIEWER.staticFiles) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(outDir, file));
  }
  return outDir;
}

module.exports = { ARTIFACT_VIEWER, artifactViewerBuildOptions, buildArtifactViewer };
