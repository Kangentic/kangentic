import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SHIPPED_LOCALES } from '../../src/shared/i18n/locales';

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));
vi.mock('../../src/main/updater', () => ({ manifestExists: vi.fn(), manifestPath: vi.fn(), updaterLogger: {} }));
vi.mock('../../src/main/analytics/handled-report', () => ({ createChokepointReporter: () => ({ report: vi.fn() }) }));

import { REOPEN_NOTE_NAME } from '../../src/main/updater-launch-install';

// build/installer.nsh writes "Updating Kangentic..." into the installer's window during an update
// (task #1565), from electron-builder's customCheckAppRunning hook. Defining that hook replaces the
// template's own check for a running app, so ours must end by running it, and it relies on parts of
// the template no build error would name. These pins fail when an electron-builder bump moves one.

// The same file opens the new version when Kangentic was opened during a quit's silent install, and
// that start copies the template's.

const REPO_ROOT = path.resolve(__dirname, '../..');
const TEMPLATES = path.join(REPO_ROOT, 'node_modules', 'app-builder-lib', 'templates', 'nsis');

function read(...parts: string[]): string {
  return fs.readFileSync(path.join(...parts), 'utf8').replace(/\r\n/g, '\n');
}

const installerScript = read(REPO_ROOT, 'build', 'installer.nsh');
const installSection = read(TEMPLATES, 'installSection.nsh');
const runningCheck = read(TEMPLATES, 'include', 'allowOnlyOneInstallerInstance.nsh');

/** The code of `!macro <name>`, without comment lines. */
function macroBody(script: string, name: string): string {
  const match = script.match(new RegExp(`^!macro ${name}\\s*\\n([\\s\\S]*?)^!macroend`, 'm'));
  if (!match) throw new Error(`No !macro ${name}`);
  return match[1].split('\n').filter((line) => !/^\s*[;#]/.test(line)).join('\n');
}

/** What the template runs, in order, when no custom hook is defined. */
function templateDefaultCheck(): string[] {
  const elseBranch = macroBody(runningCheck, 'CHECK_APP_RUNNING').split('!else')[1] ?? '';
  return [...elseBranch.matchAll(/!insertmacro (\S+)/g)].map((match) => match[1]);
}

describe('the installer names an update', () => {
  const body = macroBody(installerScript, 'customCheckAppRunning');

  it('still runs the whole check for a running app that its hook replaces', () => {
    expect(templateDefaultCheck()).toEqual(['IS_POWERSHELL_AVAILABLE', '_CHECK_APP_RUNNING']);
    const afterText = body.slice(body.lastIndexOf('!endif'));
    expect([...afterText.matchAll(/!insertmacro (\S+)/g)].map((match) => match[1])).toEqual(templateDefaultCheck());
  });

  it('writes only in the installer, only during an update whose window shows', () => {
    expect(body).toMatch(/!ifndef BUILD_UNINSTALLER\s+\$\{ifNot\} \$\{Silent\}\s+\$\{andIf\} \$\{isUpdated\}/);
  });

  it('writes to the line the template writes, before the hook runs', () => {
    const lookup = ['FindWindow $0 "#32770" "" $hwndparent\n', 'FindWindow $0 "#32770" "" $hwndparent $0\n', 'GetDlgItem $0 $0 1000\n'];
    for (const line of lookup) {
      expect(installSection).toContain(line);
      expect(body).toContain(line);
    }
    expect(installSection.indexOf('STR:$(installing)')).toBeGreaterThan(0);
    expect(installSection.indexOf('STR:$(installing)')).toBeLessThan(installSection.indexOf('CHECK_APP_RUNNING'));
  });

  it('has a line for every language the app ships but English, which is the fallback', () => {
    const windowsLanguageIds: Record<string, number> = {
      'zh-CN': 2052, 'zh-TW': 1028, fr: 1036, de: 1031, it: 1040, es: 3082, ja: 1041, ko: 1042,
      ru: 1049, 'pt-BR': 1046, tr: 1055, pl: 1045, cs: 1029, hu: 1038,
    };
    const cases = new Set([...body.matchAll(/\$\{Case2?\} ([\d ]+)/g)].flatMap((match) => match[1].trim().split(' ').map(Number)));
    for (const locale of SHIPPED_LOCALES.filter((candidate) => candidate !== 'en')) {
      expect(windowsLanguageIds[locale], `${locale}: add its Windows language id here and a line in build/installer.nsh`).toBeDefined();
      expect(cases, `${locale} has no line in build/installer.nsh`).toContain(windowsLanguageIds[locale]);
    }
    expect(body).toMatch(/\$\{CaseElse\}\s+StrCpy \$1 "Updating \$\{PRODUCT_NAME\}\.\.\."/);
  });
});

describe('the installer opens Kangentic after a quit update it was opened during', () => {
  const body = macroBody(installerScript, 'openAfterQuitUpdate');

  it('reads and removes the note the app leaves, and only when the template opens nothing itself', () => {
    expect(body).toContain(`\${FileExists} "$EXEDIR\\${REOPEN_NOTE_NAME}"`);
    expect(body).toContain(`Delete "$EXEDIR\\${REOPEN_NOTE_NAME}"`);
    expect(body).toMatch(/\$\{if\} \$\{isUpdated\}\s+\$\{andIfNot\} \$\{isForceRun\}/);
  });

  it('starts the app the way the template does, once the files and the link to it are in place', () => {
    expect(macroBody(read(TEMPLATES, 'common.nsh'), 'StartApp')).toContain('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$startAppArgs"');
    expect(body).toContain('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"');
    const steps = ['!insertmacro installApplicationFiles', 'StrCpy $launchLink', '!insertmacro customInstall'].map((step) => installSection.indexOf(step));
    expect(steps[0]).toBeGreaterThan(0);
    expect(steps).toEqual([...steps].sort((first, second) => first - second));
    // Last in customInstall, after the grant the new version may need to start.
    expect(macroBody(installerScript, 'customInstall').trimEnd()).toMatch(/!insertmacro openAfterQuitUpdate$/);
  });
});
