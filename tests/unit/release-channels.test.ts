import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// scripts/release-channels.js decides, on every release, what Homebrew and winget do for a tag.
// What a user loses without these: a re-run of an old tag moving a channel backwards (the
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
  runWinget: (
    options: { tag: string; repo: string; dryRun: boolean },
    dependencies: { execFile: FakeExecFile },
  ) => { bump: boolean; installerUrl?: string; version?: string };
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

describe('runWinget', () => {
  /** Answers each `gh` call the way GitHub would. A throwing answer is a failed call. */
  function fakeGh(answers: { versions: string[] | Error; openPull?: string }): FakeExecFile {
    return (_command, args) => {
      if (args[0] === 'pr') return answers.openPull ?? '';
      if (args[1].includes('/releases/tags/')) return JSON.stringify(releaseAssets('0.56.0'));
      if (answers.versions instanceof Error) throw answers.versions;
      return answers.versions.join('\n');
    };
  }

  const options = { tag: 'v0.56.0', repo: REPO, dryRun: false };

  it('hands the job a URL for an installer the release carries', () => {
    const result = channels.runWinget(options, { execFile: fakeGh({ versions: ['0.55.0'] }) });
    expect(result.bump).toBe(true);
    expect(result.version).toBe('0.56.0');
    const fileName = result.installerUrl?.split('/').pop();
    expect(expectedReleaseAssets('0.56.0')).toContain(fileName);
    expect(result.installerUrl).toContain('/releases/download/v0.56.0/');
  });

  it('reads the newest version numerically, whatever order the listing comes in', () => {
    const result = channels.runWinget(options, { execFile: fakeGh({ versions: ['0.100.0', '0.9.0'] }) });
    expect(result.bump).toBe(false);
  });

  it('ignores listing entries that are not versions', () => {
    const result = channels.runWinget(options, { execFile: fakeGh({ versions: ['.validation', '0.55.0'] }) });
    expect(result.bump).toBe(true);
  });

  it('leaves the channel alone when this version is already merged', () => {
    const result = channels.runWinget(options, { execFile: fakeGh({ versions: ['0.56.0'] }) });
    expect(result.bump).toBe(false);
  });

  it('opens no second PR when one for this version is waiting for review', () => {
    const result = channels.runWinget(options, {
      execFile: fakeGh({ versions: ['0.55.0'], openPull: 'https://github.com/microsoft/winget-pkgs/pull/1' }),
    });
    expect(result.bump).toBe(false);
  });

  it('names incomplete setup when the package is not in winget-pkgs, not a bad token', () => {
    const notFound = Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
    expect(() => channels.runWinget(options, { execFile: fakeGh({ versions: notFound }) }))
      .toThrow(/first-time setup is incomplete/);
  });

  it('passes any other failure through rather than calling it setup', () => {
    const unavailable = Object.assign(new Error('gh failed'), { stderr: 'gh: Bad Gateway (HTTP 502)' });
    expect(() => channels.runWinget(options, { execFile: fakeGh({ versions: unavailable }) })).toThrow('gh failed');
  });
});
