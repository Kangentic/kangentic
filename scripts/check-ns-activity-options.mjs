#!/usr/bin/env node
/**
 * macOS only: check the App Nap activity's options value against the SDK's own
 * `NSProcessInfo.h`. `src/main/platform/app-nap-activity.ts` passes
 * `NSActivityUserInitiatedAllowingIdleSystemSleep` to `objc_msgSend` as a bare
 * number, since koffi cannot read a header. A wrong number would begin some
 * other activity, one that could keep the Mac awake or not opt out of App Nap
 * at all, and no test off a Mac could tell. So this compiles a one-line
 * Objective-C program against the installed SDK, prints the header's value, and
 * fails loudly when it differs from the number in the source.
 * `.github/workflows/package-smoke.yml` runs it on each macOS leg.
 *
 * Usage: node scripts/check-ns-activity-options.mjs
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_FILE = path.join(REPO_ROOT, 'src', 'main', 'platform', 'app-nap-activity.ts');

/** The options value the source passes, read from its one declaration. */
export function sourceOptionsValue(sourceText) {
  const match = /NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP\s*=\s*(0x[0-9A-Fa-f]+)/.exec(sourceText);
  if (!match) throw new Error('No NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP declaration in the source');
  return BigInt(match[1]);
}

export const PROGRAM = [
  '#import <Foundation/Foundation.h>',
  '#include <stdio.h>',
  'int main(void) {',
  '  printf("%llx\\n", (unsigned long long)NSActivityUserInitiatedAllowingIdleSystemSleep);',
  '  printf("%llx\\n", (unsigned long long)NSActivityIdleSystemSleepDisabled);',
  '  return 0;',
  '}',
  '',
].join('\n');

/**
 * `PROGRAM`'s two printed values, `NSActivityUserInitiatedAllowingIdleSystemSleep` then
 * `NSActivityIdleSystemSleepDisabled`. Throws unless it printed exactly two hex numbers.
 */
export function parseProgramOutput(stdout) {
  const values = stdout.trim().split(/\s+/);
  if (values.length !== 2 || !values.every((value) => /^[0-9a-f]+$/i.test(value))) {
    throw new Error(`The SDK check program printed ${JSON.stringify(stdout.slice(0, 200))}, not two hex values`);
  }
  const [allowingIdleSleep, idleSleepDisabled] = values.map((hex) => BigInt(`0x${hex}`));
  return { allowingIdleSleep, idleSleepDisabled };
}

function main() {
  if (process.platform !== 'darwin') throw new Error('This check needs the macOS SDK, so it runs on macOS only');
  const expected = sourceOptionsValue(fs.readFileSync(SOURCE_FILE, 'utf8'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-activity-options-'));
  try {
    const programPath = path.join(scratch, 'activity.m');
    const binaryPath = path.join(scratch, 'activity');
    fs.writeFileSync(programPath, PROGRAM);
    execFileSync('xcrun', ['clang', '-framework', 'Foundation', programPath, '-o', binaryPath], { stdio: 'inherit' });
    const { allowingIdleSleep, idleSleepDisabled } = parseProgramOutput(execFileSync(binaryPath, { encoding: 'utf8' }));
    const sdkPath = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
    console.log(`[ns-activity-options] SDK ${sdkPath}: NSActivityUserInitiatedAllowingIdleSystemSleep = 0x${allowingIdleSleep.toString(16)}, NSActivityIdleSystemSleepDisabled = 0x${idleSleepDisabled.toString(16)}; the source passes 0x${expected.toString(16)}`);
    if (allowingIdleSleep !== expected) {
      throw new Error(`The SDK's NSActivityUserInitiatedAllowingIdleSystemSleep is 0x${allowingIdleSleep.toString(16)}, but ${path.relative(REPO_ROOT, SOURCE_FILE)} passes 0x${expected.toString(16)}`);
    }
    if ((expected & idleSleepDisabled) !== 0n) {
      throw new Error('The source value keeps NSActivityIdleSystemSleepDisabled set, so a Mac with an agent working would never idle-sleep');
    }
    console.log('[ns-activity-options] the source value matches the SDK header, and idle sleep stays allowed');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
