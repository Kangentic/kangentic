/**
 * The eight run-state tags every Sentry event carries, nine on macOS (`run-state-tags.ts`): how
 * long ago the machine woke, the CPU speed limit, this run's uptime, the main
 * window's state, whether the app is focused, for how long it has not been and
 * for how long it has been,
 * and whether the App Nap opt-out was held, plus the thermal state on macOS. They exist so a timeout, a stall
 * or a missing frame says what the machine was doing on its first event
 * (Sentry DESKTOP-46 needed three releases to collect three of them). A wrong
 * value here misleads every investigation that reads it, and a throw would cost
 * the event, since they are read inside `beforeSend`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appUnfocusedSince, noteAppNapProcessFailure, registerThermalStateSource, runStateTags, setAppNapActivitySource, setRunStateSource, setThermalStateSource, type WindowStateReadable } from '../../src/main/analytics/run-state-tags';
import { initRunUptimeTracking, resetRunUptimeForTests } from '../../src/main/analytics/run-uptime';
import { noteCpuSpeedLimit, resetCpuSpeedLimitForTests } from '../../src/main/browser/cpu-speed-limit';
import { noteWake, resetWakeClockForTests } from '../../src/main/browser/wake-clock';
import { noteAppBlur, noteAppFocus, resetFocusClockForTests } from '../../src/main/analytics/focus-clock';

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

function windowIn(state: 'visible' | 'minimized' | 'hidden' | 'destroyed'): WindowStateReadable {
  return {
    isDestroyed: () => state === 'destroyed',
    isMinimized: () => state === 'minimized',
    isVisible: () => state === 'visible' || state === 'minimized',
  };
}

let temporaryDirectory: string;

beforeEach(() => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-tags-'));
  resetWakeClockForTests();
  resetCpuSpeedLimitForTests();
  resetRunUptimeForTests();
  resetFocusClockForTests();
  setRunStateSource(null);
  setAppNapActivitySource(null);
  setThermalStateSource(null);
});

afterEach(() => {
  resetRunUptimeForTests();
  setRunStateSource(null);
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

describe('runStateTags', () => {
  it('reads unknown, never a guess, before anything was recorded or registered', () => {
    expect(runStateTags(NOW)).toEqual({
      since_wake: 'none',
      cpu_speed_limit: 'unknown',
      run_uptime: 'unknown',
      main_window: 'unknown',
      app_focused: 'unknown',
      background_for: 'unknown',
      focused_for: 'unknown',
      app_nap_activity: 'unsupported',
    });
  });

  it('buckets the wake, the limit and the uptime, and reads the window and the focus', () => {
    noteWake(NOW - 10_000);
    noteCpuSpeedLimit(60);
    initRunUptimeTracking(path.join(temporaryDirectory, 'run.json'), NOW - 10 * 60_000);
    setRunStateSource({ mainWindow: () => windowIn('minimized'), appFocused: () => true });
    setAppNapActivitySource(() => 'held');

    expect(runStateTags(NOW)).toEqual({
      since_wake: 'under_30s',
      cpu_speed_limit: '50-74',
      run_uptime: '5-30m',
      main_window: 'minimized',
      app_focused: 'yes',
      background_for: 'focused',
      focused_for: 'unknown',
      app_nap_activity: 'held',
    });
  });

  it.each([
    ['visible', 'visible'],
    ['hidden', 'hidden'],
    ['minimized', 'minimized'],
    ['destroyed', 'none'],
  ] as const)('reads a %s main window as %s', (state, expected) => {
    setRunStateSource({ mainWindow: () => windowIn(state), appFocused: () => false });
    expect(runStateTags(NOW)).toMatchObject({ main_window: expected, app_focused: 'no' });
  });

  it('reads no window as none, which is not the same as unknown', () => {
    setRunStateSource({ mainWindow: () => null, appFocused: () => false });
    expect(runStateTags(NOW).main_window).toBe('none');
  });

  // The tags are read inside beforeSend, where a throw makes the SDK drop the event.
  it('never throws when a window read does, and says unknown for it', () => {
    setRunStateSource({
      mainWindow: () => { throw new Error('Object has been destroyed'); },
      appFocused: () => { throw new Error('Object has been destroyed'); },
    });
    expect(runStateTags(NOW)).toMatchObject({ main_window: 'unknown', app_focused: 'unknown' });
  });

  // Sentry DESKTOP-63 and DESKTOP-43 fired with the app in the background and could not say
  // for how long, which is what decides whether the OS was throttling it.
  describe('background_for', () => {
    it('reads focused while a window holds the focus, whatever the last blur', () => {
      noteAppBlur(NOW - 45 * 60_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(runStateTags(NOW).background_for).toBe('focused');
    });

    it.each([
      [10_000, '<1m'],
      [59_999, '<1m'],
      [60_000, '1-5m'],
      [4 * 60_000, '1-5m'],
      [5 * 60_000, '5-30m'],
      [29 * 60_000, '5-30m'],
      [30 * 60_000, '30m+'],
      [8 * 3_600_000, '30m+'],
    ] as const)('buckets a blur %i ms ago as %s', (sinceBlurMs, expected) => {
      noteAppBlur(NOW - sinceBlurMs);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(runStateTags(NOW).background_for).toBe(expected);
    });

    it('counts from the newest blur', () => {
      noteAppBlur(NOW - 40 * 60_000);
      noteAppBlur(NOW - 20_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(runStateTags(NOW).background_for).toBe('<1m');
    });

    it('reads never for an app that has not held the focus this run, as after a launch at login', () => {
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(runStateTags(NOW).background_for).toBe('never');
    });

    it('reads unknown when the focus cannot be read, never a bucket from a stale stamp', () => {
      noteAppBlur(NOW - 10_000);
      setRunStateSource({
        mainWindow: () => windowIn('visible'),
        appFocused: () => { throw new Error('Object has been destroyed'); },
      });
      expect(runStateTags(NOW)).toMatchObject({ app_focused: 'unknown', background_for: 'unknown' });
    });
  });

  // Sentry DESKTOP-4C: a Codex hook and a Claude start both landed within 3 s of the
  // window coming back after 2.5 minutes away, and `background_for=focused` hid that.
  describe('focused_for', () => {
    it('reads background while no window holds the focus, whatever the last focus', () => {
      noteAppFocus(NOW - 10_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(runStateTags(NOW).focused_for).toBe('background');
    });

    it.each([
      [3_000, '<1m'],
      [59_999, '<1m'],
      [60_000, '1-5m'],
      [5 * 60_000, '5-30m'],
      [30 * 60_000, '30m+'],
    ] as const)('buckets a focus %i ms ago as %s', (sinceFocusMs, expected) => {
      noteAppFocus(NOW - sinceFocusMs);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(runStateTags(NOW).focused_for).toBe(expected);
    });

    it('counts from the app coming back, not from the focus moving between its own windows', () => {
      noteAppFocus(NOW - 20 * 60_000);
      // The main window blurs and a pop-out takes the focus in the same moment.
      noteAppBlur(NOW - 5 * 60_000);
      noteAppFocus(NOW - 5 * 60_000 + 20);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(runStateTags(NOW).focused_for).toBe('5-30m');
    });

    describe('what counts as a hand-off between windows', () => {
      function focusedFor(): string {
        setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
        return runStateTags(NOW).focused_for;
      }

      it('keeps the earlier stamp for a focus 999 ms after a blur', () => {
        noteAppFocus(NOW - 20 * 60_000);
        noteAppBlur(NOW - 3_000);
        noteAppFocus(NOW - 3_000 + 999);
        expect(focusedFor()).toBe('5-30m');
      });

      it('restamps for a focus 1000 ms after a blur, which is the app coming back', () => {
        noteAppFocus(NOW - 20 * 60_000);
        noteAppBlur(NOW - 3_000);
        noteAppFocus(NOW - 3_000 + 1_000);
        expect(focusedFor()).toBe('<1m');
      });

      it('stamps the first focus of the run, with no blur before it', () => {
        expect(focusedFor()).toBe('unknown');
        noteAppFocus(NOW - 3_000);
        expect(focusedFor()).toBe('<1m');
      });

      it('restamps a second focus with no blur between, whatever blur came before the first', () => {
        const blurredAt = NOW - 60_350;
        noteAppBlur(blurredAt);
        noteAppFocus(blurredAt + 200);
        // The blur is older than the focus it led to, so this focus is not a hand-off.
        expect(focusedFor()).toBe('1-5m');
        noteAppFocus(blurredAt + 500);
        expect(focusedFor()).toBe('<1m');
      });

      it('restamps a focus with no blur since the last one, with none ever', () => {
        noteAppFocus(NOW - 20 * 60_000);
        noteAppFocus(NOW - 2_000);
        expect(focusedFor()).toBe('<1m');
      });
    });

    it('restarts when the app comes back from the background', () => {
      noteAppFocus(NOW - 20 * 60_000);
      noteAppBlur(NOW - 150_000);
      noteAppFocus(NOW - 3_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(runStateTags(NOW).focused_for).toBe('<1m');
    });

    it('reads unknown when the focus cannot be read, or a focused app has no stamp', () => {
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(runStateTags(NOW).focused_for).toBe('unknown');
      noteAppFocus(NOW - 10_000);
      setRunStateSource({
        mainWindow: () => windowIn('visible'),
        appFocused: () => { throw new Error('Object has been destroyed'); },
      });
      expect(runStateTags(NOW).focused_for).toBe('unknown');
    });
  });

  it.each(['held', 'none', 'failed'] as const)('reads a registered App Nap state of %s as is', (state) => {
    setAppNapActivitySource(() => state);
    expect(runStateTags(NOW).app_nap_activity).toBe(state);
  });

  it('reads failed once the pty host relayed an App Nap failure, whatever main holds', () => {
    setAppNapActivitySource(() => 'held');
    noteAppNapProcessFailure();
    expect(runStateTags(NOW).app_nap_activity).toBe('failed');
  });

  it('forgets a relayed host failure when the source is cleared, so a new source reads its own state', () => {
    noteAppNapProcessFailure();
    setAppNapActivitySource(null);
    setAppNapActivitySource(() => 'held');
    expect(runStateTags(NOW).app_nap_activity).toBe('held');
  });

  it('reads failed, and never throws, when the App Nap read does', () => {
    setAppNapActivitySource(() => { throw new Error('native call failed'); });
    expect(runStateTags(NOW).app_nap_activity).toBe('failed');
  });

  // Sentry DESKTOP-83: `cpu_speed_limit` reads unknown on every Mac event, so a Mac capture
  // timeout could not say whether the machine was throttled. The thermal state answers at any time.
  describe('thermal_state', () => {
    it.each(['nominal', 'fair', 'serious', 'critical'] as const)('reads %s from the powerMonitor on macOS', (state) => {
      registerThermalStateSource({ getCurrentThermalState: () => state }, 'darwin');
      expect(runStateTags(NOW).thermal_state).toBe(state);
    });

    it.each(['win32', 'linux'] as const)('leaves the tag off on %s, where Electron has no thermal read', (platform) => {
      registerThermalStateSource({ getCurrentThermalState: () => 'serious' }, platform);
      expect(runStateTags(NOW)).not.toHaveProperty('thermal_state');
    });

    it('reads it when the event is sent, not when it was registered', () => {
      let state = 'nominal';
      registerThermalStateSource({ getCurrentThermalState: () => state }, 'darwin');
      state = 'critical';
      expect(runStateTags(NOW).thermal_state).toBe('critical');
    });

    it('reads unknown, and never throws, when the read does or answers a word it does not know', () => {
      registerThermalStateSource({ getCurrentThermalState: () => { throw new Error('native call failed'); } }, 'darwin');
      expect(runStateTags(NOW).thermal_state).toBe('unknown');
      registerThermalStateSource({ getCurrentThermalState: () => 'Users/someone/path' }, 'darwin');
      expect(runStateTags(NOW).thermal_state).toBe('unknown');
    });

    // src/main/index.ts cannot be imported in a test, so the registration is read as text.
    it('is registered in main with the real powerMonitor and platform', () => {
      const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');
      expect(indexSource).toMatch(/registerThermalStateSource\(\s*powerMonitor\s*,\s*process\.platform\s*\)/);
    });
  });

  it('holds only fixed words, so nothing a user wrote can ride a tag', () => {
    registerThermalStateSource({ getCurrentThermalState: () => 'serious' }, 'darwin');
    noteWake(NOW - 5 * 60_000);
    noteCpuSpeedLimit(100);
    initRunUptimeTracking(path.join(temporaryDirectory, 'run.json'), NOW - 3 * 3_600_000);
    setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
    for (const value of Object.values(runStateTags(NOW))) {
      expect(value).toMatch(/^[a-z0-9_<+-]{1,12}$/);
    }
  });

  // Sentry DESKTOP-4R: a listed login that reached the agent's own home is counted, not reported,
  // only when no Kangentic window held the focus at any moment since the row last read its own
  // login. A true here for an app that took the focus in that window would hide a `/login` typed
  // in a Kangentic session.
  describe('appUnfocusedSince', () => {
    const OWN_READ = NOW - 3 * 60_000;

    it('is true when the app blurred before the read and has not held the focus since', () => {
      noteAppBlur(OWN_READ - 10 * 60_000);
      setRunStateSource({ mainWindow: () => null, appFocused: () => false });
      expect(appUnfocusedSince(OWN_READ)).toBe(true);
    });

    it('is true when the app blurred exactly at the read, since the focus ended with it', () => {
      noteAppBlur(OWN_READ);
      setRunStateSource({ mainWindow: () => null, appFocused: () => false });
      expect(appUnfocusedSince(OWN_READ)).toBe(true);
    });

    it('is false when the app blurred after the read, so it held the focus inside the window', () => {
      noteAppBlur(OWN_READ + 60_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(appUnfocusedSince(OWN_READ)).toBe(false);
    });

    it('is true when the app has not held the focus this run', () => {
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => false });
      expect(appUnfocusedSince(OWN_READ)).toBe(true);
    });

    it('is false while a window holds the focus, and when the focus cannot be read', () => {
      noteAppBlur(OWN_READ - 10 * 60_000);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => true });
      expect(appUnfocusedSince(OWN_READ)).toBe(false);
      setRunStateSource({ mainWindow: () => windowIn('visible'), appFocused: () => { throw new Error('Object has been destroyed'); } });
      expect(appUnfocusedSince(OWN_READ)).toBe(false);
      setRunStateSource(null);
      expect(appUnfocusedSince(OWN_READ)).toBe(false);
    });
  });

  // src/main/index.ts cannot be imported in a test, so the registration is read as text.
  // Without it nothing ever calls noteAppBlur, and every backgrounded report reads
  // `background_for: never`, which hides the Sentry DESKTOP-63 signal (a Mac app in the background).
  it('registers noteAppBlur on browser-window-blur in main, or background_for reads never on every report', () => {
    const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');
    expect(indexSource).toMatch(/app\.on\(\s*'browser-window-blur'\s*,\s*\(\)\s*=>\s*noteAppBlur\(\)\s*\)/);
  });

  // Without it every focused report reads `focused_for: unknown`.
  it('registers noteAppFocus on browser-window-focus in main, or focused_for reads unknown on every report', () => {
    const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');
    expect(indexSource).toMatch(/app\.on\(\s*'browser-window-focus'\s*,\s*\(\)\s*=>\s*noteAppFocus\(\)\s*\)/);
  });
});
