/**
 * The saved install record (task #1565). It is written by three parties, so a
 * write that dropped another's field would lose the one-try mark (a failing
 * installer on every launch) or the trigger `update_outcome` sends.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PATHS } from '../../src/main/config/paths';
import { patchUpdateInstallRecord, readUpdateInstallRecord, updateTriggerFor } from '../../src/main/update-install-record';

const file = path.join(PATHS.configDir, 'update-install.json');

beforeEach(() => {
  fs.mkdirSync(PATHS.configDir, { recursive: true });
  fs.rmSync(file, { force: true });
});

describe('the update install record', () => {
  it('merges each write into what is saved', () => {
    patchUpdateInstallRecord({ downloadedVersion: '1.1.0' });
    patchUpdateInstallRecord({ triedAtLaunch: '1.1.0' });
    patchUpdateInstallRecord({ trigger: { word: 'quit', version: '1.1.0', startedAt: 5 } });
    expect(readUpdateInstallRecord()).toEqual({
      downloadedVersion: '1.1.0',
      triedAtLaunch: '1.1.0',
      trigger: { word: 'quit', version: '1.1.0', startedAt: 5 },
    });
  });

  it.each([['missing', null], ['torn', '{"downloadedVersion": "1.1'], ['not an object', 'null'], ['of the wrong types', '{"downloadedVersion": 11, "trigger": {"word": "other"}}']])(
    'reads a file that is %s as an empty record',
    (_label, content) => {
      if (content !== null) fs.writeFileSync(file, content);
      expect(readUpdateInstallRecord()).toEqual({});
    },
  );

  it('names the trigger only for the version it installed', () => {
    patchUpdateInstallRecord({ trigger: { word: 'restart', version: '1.1.0', startedAt: 5 } });
    expect(updateTriggerFor('1.1.0')).toBe('restart');
    expect(updateTriggerFor('1.2.0')).toBe('unknown');
  });
});
