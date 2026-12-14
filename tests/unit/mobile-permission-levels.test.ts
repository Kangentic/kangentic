/**
 * The phone permission groups and presets (#1312). A verb added to the
 * protocol later fails here until someone picks its group and names it in
 * Settings, so a new verb can never be silently missing from the Edit phone
 * dialog or silently left out of View only.
 */
import { describe, it, expect } from 'vitest';
import { MOBILE_CAPABILITY_VERBS } from '../../src/shared/types';
import {
  MOBILE_CONTROL_VERBS,
  MOBILE_VIEW_VERBS,
  capabilitiesForLevel,
  levelForCapabilities,
} from '../../src/shared/mobile-bridge/mobile-permission-levels';
import { MOBILE_PERMISSION_LABELS } from '../../src/renderer/components/settings/tabs/mobile-permission-labels';

describe('phone permission groups', () => {
  it('split every capability verb between View and Control, each exactly once', () => {
    const grouped = [...MOBILE_VIEW_VERBS, ...MOBILE_CONTROL_VERBS];
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual([...MOBILE_CAPABILITY_VERBS].sort());
  });

  it('name and describe every verb', () => {
    expect(Object.keys(MOBILE_PERMISSION_LABELS).sort()).toEqual([...MOBILE_CAPABILITY_VERBS].sort());
  });
});

describe('levelForCapabilities', () => {
  it('reads each preset\'s own set as that preset, in any order', () => {
    expect(levelForCapabilities(capabilitiesForLevel('full'))).toBe('full');
    expect(levelForCapabilities([...capabilitiesForLevel('full')].reverse())).toBe('full');
    expect(levelForCapabilities(capabilitiesForLevel('view'))).toBe('view');
  });

  it('reads any other set as Custom, including View plus one Control verb and the empty set', () => {
    expect(levelForCapabilities([...MOBILE_VIEW_VERBS, 'move-task'])).toBe('custom');
    expect(levelForCapabilities(MOBILE_VIEW_VERBS.slice(1))).toBe('custom');
    expect(levelForCapabilities([])).toBe('custom');
  });
});
