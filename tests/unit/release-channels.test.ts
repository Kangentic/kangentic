import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// scripts/release-channels.js decides, on every release, what the Homebrew tap does for a tag.
// What a user loses without these: a re-run of an old tag moving the tap backwards (the
// v0.39.1 shape, where dnf downgraded and stayed green), a cask published with no hash, and a
// cask pointing at a filename the release does not carry, which breaks `brew install` with the
// release itself perfectly healthy.
//
// Tier: Unit.

const REPO_ROOT = path.resolve(__dirname, '../..');
const requireFromRepo = createRequire(path.join(REPO_ROOT, 'package.json'));

interface ChannelDecision {
  action: 'bump' | 'current' | 'older' | 'not-plain';
  version: string;
}

interface ReleaseAsset {
  name: string;
  digest?: string | null;
}

type FakeExecFile = (command: string, args: string[]) => string;

const channels = requireFromRepo('./scripts/release-channels.js') as {
  CASK_RELATIVE_PATH: string;
  parseArgs: (argv: string[]) => {
    channel: string | undefined;
    tag: string | undefined;
    repo: string;
    tapDirectory: string | null;
    dryRun: boolean;
  };
  writeJobOutput: (name: string, value: boolean | string) => void;
  caskAssetName: (version: string, arch: string) => string;
  decideChannelBump: (input: { tag: string; currentVersion: string | null }) => ChannelDecision;
  compareVersions: (left: string, right: string) => number;
  assetDigests: (assets: ReleaseAsset[], names: string[]) => Record<string, string>;
  caskAssetNames: (version: string) => string[];
  renderCask: (input: { version: string; repo: string; digests: Record<string, string> }) => string;
  readCaskVersion: (caskText: string | null) => string | null;
  runHomebrew: (
    options: { tag: string; repo: string; tapDirectory: string | null; dryRun: boolean },
    dependencies: { execFile: FakeExecFile },
  ) => { bump: boolean };
};

const { expectedReleaseAssets, MAC_ARCHES } = requireFromRepo('./scripts/release-assets.js') as {
  expectedReleaseAssets: (version: string) => string[];
  MAC_ARCHES: string[];
};

const REPO = 'Kangentic/kangentic';
const HEX_ONE = 'a'.repeat(64);
const HEX_TWO = 'b'.repeat(64);

function releaseAssets(version: string): ReleaseAsset[] {
  // A different digest per asset, so swapping two arches' hashes cannot pass.
  return expectedReleaseAssets(version).map((name, index) => ({
    name,
    digest: `sha256:${index.toString(16).padStart(64, '0')}`,
  }));
}

describe('decideChannelBump', () => {
  it.each([
    ['v0.56.0', '0.55.0', 'bump'],
    ['v0.56.0', null, 'bump'],
    // Numeric, not text: 0.100.0 sorts below 0.99.0 as a string.
    ['v0.100.0', '0.99.0', 'bump'],
    ['v1.0.0', '0.99.99', 'bump'],
    ['v0.55.0', '0.55.0', 'current'],
    // The v0.39.1 shape: a re-run of an old tag after a newer release shipped.
    ['v0.39.1', '0.40.0', 'older'],
    ['v0.99.0', '0.100.0', 'older'],
    ['v0.56.0-rc.1', '0.55.0', 'not-plain'],
    ['0.56.0', '0.55.0', 'not-plain'],
    ['nightly', null, 'not-plain'],
  ])('takes %s over a channel at %s to %s', (tag, currentVersion, expected) => {
    expect(channels.decideChannelBump({ tag, currentVersion }).action).toBe(expected);
  });

  it('refuses a channel version it cannot compare, rather than guessing a direction', () => {
    expect(() => channels.decideChannelBump({ tag: 'v0.56.0', currentVersion: 'latest' })).toThrow(/plain X\.Y\.Z/);
  });
});

describe('assetDigests', () => {
  it('returns the hex digest for each named asset', () => {
    expect(channels.assetDigests([{ name: 'a.dmg', digest: `sha256:${HEX_ONE}` }], ['a.dmg'])).toEqual({
      'a.dmg': HEX_ONE,
    });
  });

  it.each([
    ['null', null],
    ['absent', undefined],
    ['the wrong algorithm', `sha512:${HEX_ONE}`],
    ['truncated', 'sha256:abc'],
  ])('fails on a digest that is %s, and never reads it as no hash', (_label, digest) => {
    expect(() => channels.assetDigests([{ name: 'a.dmg', digest }], ['a.dmg'])).toThrow(/no SHA-256/);
  });

  it('fails when the asset is not on the release at all', () => {
    expect(() => channels.assetDigests([], ['a.dmg'])).toThrow(/no asset named a\.dmg/);
  });
});

describe('renderCask', () => {
  const version = '0.56.0';
  const digests = Object.fromEntries(
    channels.caskAssetNames(version).map((name, index) => [name, index === 0 ? HEX_ONE : HEX_TWO]),
  );
  const cask = channels.renderCask({ version, repo: REPO, digests });

  // The cask's url is a template Homebrew expands, so this expands it the same way and checks
  // the result against the manifest the release gate enforces. A rename in electron-builder.yml
  // or release-assets.js would otherwise leave every `brew install` a 404.
  it('expands, for every macOS arch, to an asset the release must carry', () => {
    const urlTemplate = cask.match(/^\s*url "(.+)"$/m)?.[1];
    if (!urlTemplate) throw new Error('The cask has no url stanza.');
    for (const arch of MAC_ARCHES) {
      const fileName = urlTemplate.replace(/#\{version\}/g, version).replace(/#\{arch\}/g, arch).split('/').pop();
      expect(expectedReleaseAssets(version)).toContain(fileName);
    }
  });

  it('declares every arch with its own hash', () => {
    expect(cask).toContain('arch arm: "arm64", intel: "x64"');
    expect(cask).toContain(`arm:   "${HEX_ONE}"`);
    expect(cask).toContain(`intel: "${HEX_TWO}"`);
  });

  // Without it, `brew upgrade` fights the in-app updater over the same install.
  it('stays auto_updates, which is what keeps it from fighting the in-app updater', () => {
    expect(cask).toMatch(/^\s*auto_updates true$/m);
  });

  it('round-trips its own version, which is how the next run reads the channel', () => {
    expect(channels.readCaskVersion(cask)).toBe(version);
  });

  it('refuses to overwrite a cask it cannot read a version from', () => {
    expect(() => channels.readCaskVersion('cask "kangentic" do\nend\n')).toThrow(/declares no version/);
  });

  // A fork or a renamed repo must download from itself, not from the default repo.
  it('downloads from the repo it was given, for every arch, as the whole url', () => {
    const forkRepo = 'example-org/example-app';
    const forkCask = channels.renderCask({ version, repo: forkRepo, digests });
    const urlTemplate = forkCask.match(/^\s*url "(.+)"$/m)?.[1];
    if (!urlTemplate) throw new Error('The cask has no url stanza.');
    for (const arch of MAC_ARCHES) {
      const expandedUrl = urlTemplate.replace(/#\{version\}/g, version).replace(/#\{arch\}/g, arch);
      expect(expandedUrl).toBe(
        `https://github.com/${forkRepo}/releases/download/v${version}/${channels.caskAssetName(version, arch)}`,
      );
    }
    expect(forkCask).not.toContain(REPO);
  });

  it('installs the app and cleans up after it', () => {
    expect(cask).toMatch(/^\s*app "Kangentic\.app"$/m);
    expect(cask).toMatch(/^\s*depends_on macos: :ventura$/m);
    expect(cask).toMatch(/^\s*uninstall quit: "com\.kangentic\.app"$/m);
    expect(cask).toContain('"~/Library/Application Support/kangentic"');
  });
});

describe('parseArgs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the channel, the tag and every flag', () => {
    expect(
      channels.parseArgs(['homebrew', 'v1.2.3', '--tap-dir', '/tmp/tap', '--repo', 'a/b', '--dry-run']),
    ).toEqual({ channel: 'homebrew', tag: 'v1.2.3', repo: 'a/b', tapDirectory: '/tmp/tap', dryRun: true });
  });

  it('falls back to GITHUB_REPOSITORY, then to the default repo, when --repo is absent', () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'example-org/example-app');
    expect(channels.parseArgs(['homebrew', 'v1.2.3']).repo).toBe('example-org/example-app');
    vi.stubEnv('GITHUB_REPOSITORY', '');
    expect(channels.parseArgs(['homebrew', 'v1.2.3']).repo).toBe('Kangentic/kangentic');
  });

  it('defaults to no tap directory and a real run', () => {
    const options = channels.parseArgs(['homebrew', 'v1.2.3']);
    expect(options.tapDirectory).toBeNull();
    expect(options.dryRun).toBe(false);
  });
});

describe('writeJobOutput', () => {
  let outputDirectory: string;

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(outputDirectory, { recursive: true, force: true });
  });

  // The push step gates on `steps.cask.outputs.bump == 'true'`, so the line has to be exact.
  it('appends name=value and a newline to the GITHUB_OUTPUT file', () => {
    outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-output-'));
    const outputFile = path.join(outputDirectory, 'output');
    vi.stubEnv('GITHUB_OUTPUT', outputFile);
    channels.writeJobOutput('bump', true);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('bump=true\n');
  });

  it('writes nothing and does not throw when there is no GITHUB_OUTPUT', () => {
    outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-output-'));
    vi.stubEnv('GITHUB_OUTPUT', '');
    expect(() => channels.writeJobOutput('bump', true)).not.toThrow();
    expect(fs.readdirSync(outputDirectory)).toEqual([]);
  });
});

describe('release-channels.js as the workflow runs it', () => {
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'release-channels.js');
  let workDirectory: string;

  function runScript(args: string[]): { status: number | null; stderr: string; jobOutput: string | null } {
    workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-cli-'));
    const outputFile = path.join(workDirectory, 'github-output');
    const result = spawnSync(process.execPath, [scriptPath, ...args.map((arg) => arg.replace('<work>', workDirectory))], {
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
      encoding: 'utf8',
    });
    return {
      status: result.status,
      stderr: result.stderr,
      jobOutput: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : null,
    };
  }

  afterEach(() => {
    fs.rmSync(workDirectory, { recursive: true, force: true });
  });

  it('exits 0 with bump=false for an older tag, without needing gh', () => {
    // The tap lives inside the work directory the helper creates, so the cask is written first.
    workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-cli-seed-'));
    const tapDirectory = path.join(workDirectory, 'tap');
    const caskPath = path.join(tapDirectory, channels.CASK_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(caskPath), { recursive: true });
    const digests = channels.assetDigests(releaseAssets('0.56.0'), channels.caskAssetNames('0.56.0'));
    fs.writeFileSync(caskPath, channels.renderCask({ version: '0.56.0', repo: REPO, digests }));
    const outputFile = path.join(workDirectory, 'github-output');

    const result = spawnSync(process.execPath, [scriptPath, 'homebrew', 'v0.55.0', '--tap-dir', tapDirectory], {
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('bump=false\n');
  });

  it('exits 1 naming the error and that the release stands when --tap-dir is missing', () => {
    const result = runScript(['homebrew', 'v0.55.0']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::');
    expect(result.stderr).toContain('The release stands');
    expect(result.jobOutput).toBeNull();
  });

  it.each([
    ['no tag', ['homebrew']],
    ['another channel', ['winget', 'v0.55.0', '--tap-dir', '<work>']],
  ])('prints the usage and exits 1 for %s', (_label, args) => {
    const result = runScript(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage:');
  });
});

describe('runHomebrew', () => {
  let tapDirectory: string;
  const execFileFor = (version: string): FakeExecFile => () => JSON.stringify(releaseAssets(version));

  function makeTap(caskText: string | null): void {
    tapDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-tap-'));
    if (caskText === null) return;
    const caskPath = path.join(tapDirectory, channels.CASK_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(caskPath), { recursive: true });
    fs.writeFileSync(caskPath, caskText);
  }

  function readCask(): string {
    return fs.readFileSync(path.join(tapDirectory, channels.CASK_RELATIVE_PATH), 'utf8');
  }

  function renderedFor(version: string): string {
    const digests = channels.assetDigests(releaseAssets(version), channels.caskAssetNames(version));
    return channels.renderCask({ version, repo: REPO, digests });
  }

  afterEach(() => {
    fs.rmSync(tapDirectory, { recursive: true, force: true });
  });

  it('writes the first cask into an empty tap', () => {
    makeTap(null);
    const result = channels.runHomebrew(
      { tag: 'v0.56.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: execFileFor('0.56.0') },
    );
    expect(result.bump).toBe(true);
    expect(channels.readCaskVersion(readCask())).toBe('0.56.0');
  });

  it('moves an older cask forward', () => {
    makeTap(renderedFor('0.55.0'));
    const result = channels.runHomebrew(
      { tag: 'v0.56.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: execFileFor('0.56.0') },
    );
    expect(result.bump).toBe(true);
    expect(channels.readCaskVersion(readCask())).toBe('0.56.0');
  });

  it('leaves a newer cask alone on a re-run of an old tag, and never asks the release', () => {
    const newest = renderedFor('0.56.0');
    makeTap(newest);
    const result = channels.runHomebrew(
      { tag: 'v0.55.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: () => { throw new Error('an older tag must not read the release'); } },
    );
    expect(result.bump).toBe(false);
    expect(readCask()).toBe(newest);
  });

  it('does nothing on a re-run at the same version with the same hashes', () => {
    const current = renderedFor('0.56.0');
    makeTap(current);
    const result = channels.runHomebrew(
      { tag: 'v0.56.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: execFileFor('0.56.0') },
    );
    expect(result.bump).toBe(false);
    expect(readCask()).toBe(current);
  });

  // A same-version cask carrying another hash would fail every `brew install`, and "already
  // current" would have reported that as success.
  it('rewrites a cask at the same version whose hash disagrees with the release', () => {
    const staleCask = renderedFor('0.56.0').replace(/arm:\s+"[0-9a-f]{64}"/, `arm:   "${'c'.repeat(64)}"`);
    expect(staleCask).not.toBe(renderedFor('0.56.0'));
    makeTap(staleCask);
    const result = channels.runHomebrew(
      { tag: 'v0.56.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: execFileFor('0.56.0') },
    );
    expect(result.bump).toBe(true);
    expect(readCask()).toBe(renderedFor('0.56.0'));
  });

  it.each([
    ['an existing cask', () => renderedFor('0.55.0')],
    ['an empty tap', () => null],
  ])('leaves %s alone for a tag that is not a plain release, and never reads the release', (_label, caskFor) => {
    const existingCask = caskFor();
    makeTap(existingCask);
    const result = channels.runHomebrew(
      { tag: 'v0.56.0-rc.1', repo: REPO, tapDirectory, dryRun: false },
      { execFile: () => { throw new Error('a pre-release tag must not read the release'); } },
    );
    expect(result.bump).toBe(false);
    const caskPath = path.join(tapDirectory, channels.CASK_RELATIVE_PATH);
    if (existingCask === null) expect(fs.existsSync(caskPath)).toBe(false);
    else expect(readCask()).toBe(existingCask);
  });

  // tests/fixtures/github-release-assets-v0.55.0.json is a real capture of
  // `gh api repos/Kangentic/kangentic/releases/tags/v0.55.0 --jq '[.assets[] | select(.name | endswith(".dmg"))]'`,
  // so the digest field has the shape GitHub really returns.
  it('writes the hashes from a real release API capture onto the right arch keys', () => {
    makeTap(null);
    const capturedAssets = fs.readFileSync(
      path.join(REPO_ROOT, 'tests', 'fixtures', 'github-release-assets-v0.55.0.json'),
      'utf8',
    );
    const result = channels.runHomebrew(
      { tag: 'v0.55.0', repo: REPO, tapDirectory, dryRun: false },
      { execFile: () => capturedAssets },
    );
    expect(result.bump).toBe(true);
    const cask = readCask();
    expect(cask).toContain('arm:   "f9192a03d843d4889549df17d75a04cb44eb783145785afcc7be9d2e43389545"');
    expect(cask).toContain('intel: "e98f7268d9c12f88f3d8225e933e1bb073e85f7ebea38a9d888e52f20ba066b8"');
  });

  it('writes nothing on a dry run', () => {
    makeTap(null);
    const result = channels.runHomebrew(
      { tag: 'v0.56.0', repo: REPO, tapDirectory, dryRun: true },
      { execFile: execFileFor('0.56.0') },
    );
    expect(result.bump).toBe(false);
    expect(fs.existsSync(path.join(tapDirectory, channels.CASK_RELATIVE_PATH))).toBe(false);
  });
});
