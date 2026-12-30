/**
 * Who counts as an official build, and the release check that reads it back out of the packaged
 * app (GitHub #1401). Usage events and error reports are on by default only in an official build.
 * What is lost if these go: a copy someone packages from source that reports as an install, or a
 * release that reports nothing with every job green.
 *
 * The check runs against real asars, holding the real build-origin module bundled the way
 * scripts/build.js bundles it, so a minifier that folds the marker away fails here.
 *
 * Tier: Unit.
 */
import { createPackage } from '@electron/asar';
import { buildSync } from 'esbuild';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.join(__dirname, '..', '..');
const requireFromRepo = createRequire(path.join(REPO_ROOT, 'package.json'));
const { readBuildOrigin } = requireFromRepo('./build/verify-build-origin.js') as {
  readBuildOrigin: (asarPath: string) => 'official' | 'unofficial';
};
const { checkOfficialBuild } = requireFromRepo('./scripts/verify-official-build.js') as {
  checkOfficialBuild: (platform: string, outDirectory: string) => { checked: string[]; problems: string[] };
};
const { isOfficialBuild, announceBuildOrigin } = requireFromRepo('./scripts/build.js') as {
  isOfficialBuild: (env: Record<string, string | undefined>) => boolean;
  announceBuildOrigin: (env: Record<string, string | undefined>) => void;
};

const temporaryFolders: string[] = [];
afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function temporaryFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-build-origin-test-'));
  temporaryFolders.push(folder);
  return folder;
}

/** The real module and a use of its marker like the one in index.ts, minified. */
function bundleMain(officialValue: 'true' | 'false' | null): string {
  const result = buildSync({
    stdin: {
      contents: "import { BUILD_ORIGIN_MARKER, telemetryOnByDefault } from './src/main/analytics/build-origin';\n"
        + 'console.log(BUILD_ORIGIN_MARKER, telemetryOnByDefault(true));',
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    minify: true,
    write: false,
    define: officialValue === null ? {} : { __KANGENTIC_OFFICIAL_BUILD__: officialValue },
  });
  return result.outputFiles[0].text;
}

/** electron-builder's output folder for the Windows leg, holding one packaged app. */
async function packageApp(files: Record<string, string>): Promise<string> {
  const appFolder = temporaryFolder();
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(appFolder, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
  }
  const outDirectory = temporaryFolder();
  const resources = path.join(outDirectory, 'win-unpacked', 'resources');
  fs.mkdirSync(resources, { recursive: true });
  await createPackage(appFolder, path.join(resources, 'app.asar'));
  return outDirectory;
}

const asarIn = (outDirectory: string) => path.join(outDirectory, 'win-unpacked', 'resources', 'app.asar');

describe('the packaged app a release leg checks', () => {
  it('passes an app built as official', async () => {
    const outDirectory = await packageApp({ '.vite/build/index.js': bundleMain('true') });

    expect(checkOfficialBuild('windows', outDirectory)).toEqual({ checked: [asarIn(outDirectory)], problems: [] });
  });

  it('fails an app that is not official, and says what the build step must set', async () => {
    const outDirectory = await packageApp({ '.vite/build/index.js': bundleMain('false') });

    // Readable, so a local package passes afterPack. Only the release requires official.
    expect(readBuildOrigin(asarIn(outDirectory))).toBe('unofficial');
    const { checked, problems } = checkOfficialBuild('windows', outDirectory);
    expect(checked).toEqual([]);
    expect(problems.join('\n')).toMatch(/is marked unofficial[^]*KANGENTIC_OFFICIAL_BUILD: '1'/);
  });

  // The bundle then holds both strings, so a check for the official one alone would pass it.
  it('fails a bundle built without the constant', async () => {
    const outDirectory = await packageApp({ '.vite/build/index.js': bundleMain(null) });

    expect(checkOfficialBuild('windows', outDirectory).problems.join('\n')).toMatch(/carries both build origin markers/);
  });

  it('fails a bundle with no marker', async () => {
    const outDirectory = await packageApp({ '.vite/build/index.js': 'console.log("app")' });

    expect(checkOfficialBuild('windows', outDirectory).problems.join('\n')).toMatch(/carries no build origin marker/);
  });

  it('fails an asar with no main bundle, a missing asar, and a leg with no packaged app', async () => {
    const withoutBundle = await packageApp({ 'package.json': '{}' });
    expect(checkOfficialBuild('windows', withoutBundle).problems.join('\n')).toMatch(/has no readable \.vite\/build\/index\.js/);

    expect(checkOfficialBuild('windows', temporaryFolder()).problems.join('\n')).toMatch(/No app\.asar at/);
    expect(checkOfficialBuild('macos-arm64', temporaryFolder()).problems.join('\n')).toMatch(/No packaged resources folder found/);
  });
});

describe('what makes a build official', () => {
  it('is the variable in our own repository, and nothing else', () => {
    expect(isOfficialBuild({ KANGENTIC_OFFICIAL_BUILD: '1', GITHUB_REPOSITORY: 'Kangentic/kangentic' })).toBe(true);

    expect(isOfficialBuild({})).toBe(false);
    // What package-smoke.yml and every fork's CI look like.
    expect(isOfficialBuild({ CI: 'true', GITHUB_REPOSITORY: 'Kangentic/kangentic' })).toBe(false);
    expect(isOfficialBuild({ KANGENTIC_SENTRY_UPLOAD: '1', GITHUB_REPOSITORY: 'Kangentic/kangentic' })).toBe(false);
    expect(isOfficialBuild({ KANGENTIC_OFFICIAL_BUILD: '1' })).toBe(false);
    expect(isOfficialBuild({ KANGENTIC_OFFICIAL_BUILD: '1', GITHUB_REPOSITORY: 'example/kangentic' })).toBe(false);
    expect(isOfficialBuild({ KANGENTIC_OFFICIAL_BUILD: '0', GITHUB_REPOSITORY: 'Kangentic/kangentic' })).toBe(false);
  });
});

describe('what every build prints', () => {
  it.each([
    [{ KANGENTIC_OFFICIAL_BUILD: '1', GITHUB_REPOSITORY: 'Kangentic/kangentic' }, /Build origin: official \(/],
    [{}, /Build origin: unofficial \(KANGENTIC_OFFICIAL_BUILD is not 1;/],
    [{ KANGENTIC_OFFICIAL_BUILD: '1', GITHUB_REPOSITORY: 'example/kangentic' }, /Build origin: unofficial \(.*GITHUB_REPOSITORY is not Kangentic\/kangentic;/],
  ])('says which way it went, and why, for %j', (env, expected) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      announceBuildOrigin(env);
      expect(log.mock.calls).toEqual([[expect.stringMatching(expected)]]);
    } finally {
      log.mockRestore();
    }
  });
});

// index.ts cannot be imported here, and scripts/build.js builds only when run.
describe('the wiring no test can import', () => {
  const read = (relativePath: string) => fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');

  it('logs the marker at startup, which is what keeps it in the bundle', () => {
    expect(read('src/main/index.ts')).toMatch(/console\.log\([^;]*\$\{BUILD_ORIGIN_MARKER\}/);
  });

  it('defines the constant from isOfficialBuild in a build, and as false in dev', () => {
    expect(read('scripts/build.js')).toContain("'__KANGENTIC_OFFICIAL_BUILD__': isOfficialBuild(process.env) ? 'true' : 'false'");
    expect(read('scripts/dev.js')).toContain("'__KANGENTIC_OFFICIAL_BUILD__': 'false'");
  });

  it('reads the origin on every package, so a pull request finds a marker that cannot be read', () => {
    expect(read('build/afterPack.js')).toContain('readBuildOrigin(asarPath)');
  });
});
