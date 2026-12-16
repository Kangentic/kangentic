/**
 * The canvas viewer page (#1370) is built by one function that both the
 * release build and `npm start` call, into the folder main serves it from.
 * Without the dev call, `npm start` would run whatever viewer a past
 * `npm run build` left behind, the stale-copy failure external-scripts-parity
 * names for the hook bridges.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { ARTIFACT_VIEWER_FILES, ARTIFACT_VIEWER_FOLDER } from '../../src/main/artifacts/local/artifact-server';

const projectDir = path.resolve(__dirname, '..', '..');
const requireScript = createRequire(__filename);
const { ARTIFACT_VIEWER, buildArtifactViewer } = requireScript('../../scripts/build-artifact-viewer.js') as {
  ARTIFACT_VIEWER: { outDir: string; outFile: string; staticFiles: string[] };
  buildArtifactViewer: (projectDir: string, options?: { outDir?: string; minify?: boolean }) => Promise<string>;
};

describe('artifact viewer build', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-viewer-build-'));
  afterAll(() => fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 3 }));

  it('builds into the folder main serves the viewer from', () => {
    expect(ARTIFACT_VIEWER.outDir).toBe(`.vite/build/${ARTIFACT_VIEWER_FOLDER}`);
  });

  it('writes exactly the files main reports when one is missing', () => {
    expect([...ARTIFACT_VIEWER_FILES.keys()].sort()).toEqual([...ARTIFACT_VIEWER.staticFiles, ARTIFACT_VIEWER.outFile].sort());
  });

  it('writes the page, its stylesheet and a script that defines the command object, and loads nothing inline', async () => {
    await buildArtifactViewer(projectDir, { outDir });
    const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    const script = fs.readFileSync(path.join(outDir, ARTIFACT_VIEWER.outFile), 'utf8');
    expect(fs.existsSync(path.join(outDir, 'viewer.css'))).toBe(true);
    expect(html).toContain('<script src="viewer.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="viewer.css">');
    // The viewer's policy allows same-origin scripts only: an inline one would not run.
    expect(html.match(/<script>/g)).toBeNull();
    expect(script).toContain('__kngViewer');
    // An IIFE for a plain browser page: no module syntax and no require.
    expect(script).not.toMatch(/^\s*import\s/m);
    expect(script).not.toContain('require(');
  });

  it('is called by both the release build and npm start', () => {
    for (const script of ['scripts/build.js', 'scripts/dev.js']) {
      const source = fs.readFileSync(path.join(projectDir, script), 'utf8');
      expect(source, script).toContain("require('./build-artifact-viewer')");
      expect(source, script).toMatch(/await buildArtifactViewer\(projectDir/);
    }
  });
});
