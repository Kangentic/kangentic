/**
 * scripts/app-nap-probe.mjs, the manual macOS 27 probe behind
 * `.github/workflows/app-nap-probe.yml`. Its run needs a Mac, so this pins the
 * readers whose output its table is built from: a wrong priority parse would
 * report a clamp that is not there, or hide one that is. The `ps -M` and
 * `taskinfo` texts are shaped like macOS's own output.
 */
import { describe, expect, it } from 'vitest';
import { latenessByWindow, taskPolicyLines, threadPriorities } from '../../scripts/app-nap-probe.mjs';

const PS_M_OUTPUT = [
  'USER   PID   TT  %CPU STAT PRI     STIME     UTIME COMMAND',
  'runner 4242   ??    0.4 S    31T   0:00.20   0:01.10 /Users/runner/work/app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
  '       4242         0.0 S    31T   0:00.00   0:00.01',
  '       4242         0.0 S     4T   0:00.00   0:00.00',
  '       4242         0.0 S    20    0:00.00   0:00.00',
].join('\n');

describe('the App Nap probe readers', () => {
  it('reads one priority per thread, the clamp included, and not the header', () => {
    expect(threadPriorities(PS_M_OUTPUT)).toEqual([31, 31, 4, 20]);
  });

  it('does not read a capitalized user name as a state, nor the pid after it as a priority', () => {
    // Follows the documented `ps -M` column layout (USER PID TT %CPU STAT PRI STIME UTIME COMMAND), not a live capture.
    const output = [
      'USER   PID   TT  %CPU STAT PRI     STIME     UTIME COMMAND',
      'Sam   4242   ??    0.4 S    31T   0:00.20   0:01.10 /Applications/Electron.app/Contents/MacOS/Electron',
      '      4242         0.0 S     4T   0:00.00   0:00.00',
      'Root  4243   ??    0.1 Ss   20    0:00.00   0:00.00 /bin/sh',
    ].join('\n');
    expect(threadPriorities(output)).toEqual([31, 4, 20]);
  });

  it('reads nothing from a process ps no longer lists', () => {
    expect(threadPriorities('USER   PID   TT  %CPU STAT PRI     STIME     UTIME COMMAND\n')).toEqual([]);
  });

  it('takes the worst tick in each window, and reads a window with no tick as null, the clamp at its worst', () => {
    const ticks = [
      { at: 1_000, lateMs: 3 },
      { at: 2_000, lateMs: 40 },
      { at: 21_000, lateMs: 18_000 },
    ];
    expect(latenessByWindow([[0, 5_000], [5_000, 10_000], [10_000, 25_000]], ticks)).toEqual([40, null, 18_000]);
  });

  it('keeps only the role, QoS and App Nap lines of taskinfo', () => {
    const output = [
      'process: "Electron" [4242]',
      'effective role: TASK_DARWINBG_APPLICATION',
      'effective QoS clamp: THREAD_QOS_UTILITY',
      'req suppression (App Nap) behaviors: TASK_POLICY_SUPPRESSED',
      'pid suspended: no',
    ].join('\n');
    expect(taskPolicyLines(output)).toEqual([
      'effective role: TASK_DARWINBG_APPLICATION',
      'effective QoS clamp: THREAD_QOS_UTILITY',
      'req suppression (App Nap) behaviors: TASK_POLICY_SUPPRESSED',
    ]);
  });
});
