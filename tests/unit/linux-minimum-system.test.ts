/**
 * The oldest Linux the app runs on, read from the native files it ships. Until
 * Sentry DESKTOP-98 nothing named it, and Ubuntu 20.04 installed an app that
 * could not open its database. The packages, the npx launcher, the app and the
 * docs must all name the same one, so an upgrade that raises it fails here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compareVersions } from '../../src/shared/release/version-compare';
import linuxMinimum from '../../src/shared/release/linux-minimum.json';
import { isGlibcTooOld, systemGlibcVersion } from '../../src/main/platform/system-glibc';
import { electronBuilderEntries } from './helpers/electron-builder-entries';

const REPO_ROOT = path.resolve(__dirname, '../..');
const NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const { isUnsupportedGlibc, readGlibcVersion, MINIMUM_GLIBC } = createRequire(import.meta.url)('../../packages/launcher/bin/kangentic.js') as {
  isUnsupportedGlibc: (platform: string, glibcVersion: string | null) => boolean;
  readGlibcVersion: () => string | null;
  MINIMUM_GLIBC: string;
};

/**
 * The GCC whose libstdc++ first has a GLIBCXX version, which is how Debian and
 * Ubuntu number the libstdc++6 package. From GCC's ABI policy page,
 * https://gcc.gnu.org/onlinedocs/libstdc++/manual/abi.html. Add the row an
 * upgrade asks for after checking it there.
 */
const GCC_OF_GLIBCXX: Record<string, string> = { '3.4.29': '11' };

const SHT_GNU_VERNEED = 0x6ffffffe;

/** The symbol versions a 64-bit little-endian ELF file needs, such as `GLIBC_2.34`. Null for any other file. */
function versionNeedsOf(file: string): string[] | null {
  const descriptor = fs.openSync(file, 'r');
  const readAt = (position: number, length: number): Buffer => {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, fs.readSync(descriptor, buffer, 0, length, position));
  };
  try {
    const header = readAt(0, 64);
    if (header.length < 64 || header.toString('latin1', 0, 4) !== '\x7fELF' || header[4] !== 2 || header[5] !== 1) return null;
    const sectionSize = header.readUInt16LE(58);
    const sectionTable = readAt(Number(header.readBigUInt64LE(40)), sectionSize * header.readUInt16LE(60));
    const section = (index: number): { type: number; link: number; count: number; contents: () => Buffer } => {
      const entry = sectionTable.subarray(index * sectionSize, (index + 1) * sectionSize);
      return {
        type: entry.readUInt32LE(4),
        link: entry.readUInt32LE(40),
        count: entry.readUInt32LE(44),
        contents: () => readAt(Number(entry.readBigUInt64LE(24)), Number(entry.readBigUInt64LE(32))),
      };
    };
    const names: string[] = [];
    for (let index = 0; index < header.readUInt16LE(60); index += 1) {
      const needs = section(index);
      if (needs.type !== SHT_GNU_VERNEED) continue;
      const contents = needs.contents();
      const strings = section(needs.link).contents();
      for (let library = 0, libraryOffset = 0; library < needs.count; library += 1) {
        let versionOffset = libraryOffset + contents.readUInt32LE(libraryOffset + 8);
        for (let version = 0; version < contents.readUInt16LE(libraryOffset + 2); version += 1) {
          const nameStart = contents.readUInt32LE(versionOffset + 8);
          names.push(strings.toString('latin1', nameStart, strings.indexOf(0, nameStart)));
          versionOffset += contents.readUInt32LE(versionOffset + 12);
        }
        libraryOffset += contents.readUInt32LE(libraryOffset + 12);
      }
    }
    return names;
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Folders whose native files go into a Linux package. npm installs the scoped ones for this
 * computer's platform and CPU only, so CI's x64 unit tier never sees the arm64 ones. The nightly
 * arm64 leg of package-smoke.yml runs this file too.
 */
function shippedFolders(): string[] {
  const scoped = (scope: string, pattern: RegExp): string[] => {
    const folder = path.join(NODE_MODULES, scope);
    return fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => pattern.test(name)).map((name) => path.join(folder, name)) : [];
  };
  return [
    // `prebuilds` only: a `build` folder is this computer's own compile and never ships.
    path.join(NODE_MODULES, 'better-sqlite3', 'prebuilds'),
    path.join(NODE_MODULES, 'node-pty', 'prebuilds'),
    path.join(NODE_MODULES, 'onnxruntime-node', 'bin'),
    ...scoped('', /^(sherpa-onnx|sqlite-vec)-linux/),
    ...scoped('@koromix', /^koffi-linux/),
    ...scoped('@img', /^sharp-(libvips-)?linux/),
  ];
}

/**
 * The CUDA and TensorRT libraries onnxruntime-node may download on Linux x64.
 * build/afterPack.js deletes them, so what they need says nothing about the app.
 */
const NEVER_SHIPPED = /^libonnxruntime_providers_(cuda|shared|tensorrt)\.so$/;

interface NativeFile {
  name: string;
  needs: string[];
}

const nativeFiles: NativeFile[] = shippedFolders().flatMap((folder) => fs.readdirSync(folder, { recursive: true, encoding: 'utf-8' })
  .filter((name) => /\.node$|\.so(\.\d+)*$/.test(name) && !NEVER_SHIPPED.test(path.basename(name)))
  .flatMap((name) => {
    const file = path.join(folder, name);
    const needs = versionNeedsOf(file);
    return needs === null ? [] : [{ name: path.relative(NODE_MODULES, file).replaceAll('\\', '/'), needs }];
  }));

/** The highest version of one library any shipped file needs. */
function highestNeed(prefix: 'GLIBC' | 'GLIBCXX'): string {
  const versions = nativeFiles.flatMap(({ needs }) => needs)
    .flatMap((need) => new RegExp(`^${prefix}_(\\d+(?:\\.\\d+)+)$`).exec(need)?.[1] ?? [])
    .sort(compareVersions);
  return versions.at(-1) ?? 'none';
}

const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8').replace(/\r\n/g, '\n');

describe('the oldest Linux the app runs on', () => {
  it('is read from the native files of both CPUs', () => {
    // A scan that found nothing would agree with anything.
    expect(nativeFiles.map(({ name }) => name)).toEqual(expect.arrayContaining([
      'better-sqlite3/prebuilds/linux-x64.node',
      'better-sqlite3/prebuilds/linux-arm64.node',
    ]));
    expect({ glibc: highestNeed('GLIBC'), glibcxx: highestNeed('GLIBCXX') }).toEqual(linuxMinimum);
  });

  it('is read again on each CPU by the packaging workflow', () => {
    expect(read('.github/workflows/package-smoke.yml')).toContain(
      "if: runner.os == 'Linux'\n        run: npx vitest run tests/unit/linux-minimum-system.test.ts\n",
    );
  });

  it('is what the deb asks for before it replaces an older version', () => {
    const gcc = GCC_OF_GLIBCXX[linuxMinimum.glibcxx];
    if (!gcc) throw new Error(`GCC_OF_GLIBCXX has no row for GLIBCXX ${linuxMinimum.glibcxx}`);
    const entries = electronBuilderEntries('deb');
    const preDepends = entries.filter((_entry, index) => entries[index - 1] === '--deb-pre-depends');
    expect(preDepends).toEqual([`libc6 (>= ${linuxMinimum.glibc})`, `libstdc++6 (>= ${gcc})`]);
  });

  it('is what the rpm asks for', () => {
    expect(electronBuilderEntries('rpm')).toEqual(expect.arrayContaining([
      `libc.so.6(GLIBC_${linuxMinimum.glibc})(64bit)`,
      `libstdc++.so.6(GLIBCXX_${linuxMinimum.glibcxx})(64bit)`,
    ]));
  });

  it('is what the npx launcher asks for', () => {
    expect(MINIMUM_GLIBC).toBe(linuxMinimum.glibc);
  });

  it.each(['README.md', 'docs/user-guide/installation.md', 'packages/launcher/README.md'])('is stated in %s', (file) => {
    expect([...read(file).matchAll(/glibc (\d+\.\d+) or later/g)].map((match) => match[1])).toEqual([linuxMinimum.glibc]);
  });
});

describe('the npx launcher on Linux', () => {
  it('refuses a glibc below the minimum, by number and not by text', () => {
    expect(isUnsupportedGlibc('linux', '2.31')).toBe(true);
    expect(isUnsupportedGlibc('linux', '2.9')).toBe(true);
    expect(isUnsupportedGlibc('linux', '1.99')).toBe(true);
  });

  it('allows the minimum and later', () => {
    expect(isUnsupportedGlibc('linux', '2.34')).toBe(false);
    expect(isUnsupportedGlibc('linux', '2.100')).toBe(false);
    expect(isUnsupportedGlibc('linux', '3.0')).toBe(false);
  });

  it('refuses nothing it cannot read, and no other platform', () => {
    for (const unreadable of [null, '', 'unknown']) expect(isUnsupportedGlibc('linux', unreadable)).toBe(false);
    expect(isUnsupportedGlibc('darwin', '2.31')).toBe(false);
    expect(isUnsupportedGlibc('win32', '2.31')).toBe(false);
  });
});

describe('reading the system glibc', () => {
  // Node 24 has the property and its published types do not.
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork: boolean };
  const originalExcludeNetwork = report.excludeNetwork;

  afterEach(() => {
    vi.restoreAllMocks();
    report.excludeNetwork = originalExcludeNetwork;
  });

  const reportHeader = (header: object): void => {
    vi.spyOn(process.report, 'getReport').mockReturnValue({ header } as unknown as ReturnType<typeof process.report.getReport>);
  };

  it('takes it from the process report, in the app and the launcher alike', () => {
    reportHeader({ glibcVersionRuntime: '2.31' });
    expect([systemGlibcVersion(), readGlibcVersion()]).toEqual(['2.31', '2.31']);
  });

  it('has none on musl, Windows and macOS, or when the report fails', () => {
    reportHeader({});
    expect([systemGlibcVersion(), readGlibcVersion()]).toEqual([null, null]);
    vi.spyOn(process.report, 'getReport').mockImplementation(() => { throw new Error('no report'); });
    expect([systemGlibcVersion(), readGlibcVersion()]).toEqual([null, null]);
  });

  // The network part of a report looks up host names, which can block.
  it.each([
    ['returns', () => ({ header: {} })],
    ['throws', () => { throw new Error('no report'); }],
  ])('leaves the network out of a report that %s, and the app puts the switch back', (_name, outcome) => {
    // Recorded and asserted outside the mock: both readers catch whatever it throws.
    const seen: boolean[] = [];
    vi.spyOn(process.report, 'getReport').mockImplementation(() => {
      seen.push(report.excludeNetwork);
      return outcome() as unknown as ReturnType<typeof process.report.getReport>;
    });
    for (const earlier of [false, true]) {
      report.excludeNetwork = earlier;
      systemGlibcVersion();
      expect(report.excludeNetwork).toBe(earlier);
    }
    // The launcher exits soon after, so it does not put the switch back.
    report.excludeNetwork = false;
    readGlibcVersion();
    expect(seen).toEqual([true, true, true]);
  });

  it('calls only a known, lower version too old', () => {
    expect([isGlibcTooOld('2.31', '2.34'), isGlibcTooOld('2.34', '2.34'), isGlibcTooOld(null, '2.34')]).toEqual([true, false, false]);
  });
});
