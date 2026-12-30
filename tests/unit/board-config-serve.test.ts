/**
 * The project's serve command in `kangentic.json` (#1495): what a task's Design
 * agent captures the app from. BoardConfigManager's getServeForPath reads it by
 * path, since a Design agent can start in a project that is not the active one,
 * and `kangentic.local.json` replaces it whole.
 *
 * buildBoardConfigFromDb rebuilds the file wholesale, so the key must be carried
 * across it, or the first column edit deletes the team's command. A file that
 * names one is stamped format 6, so a format 5 build refuses to write it back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { listHome = () => this.listAll(); listForBoard = () => this.listAll(); listAll = () => []; },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class { listAll = () => []; },
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { buildBoardConfigFromDb } from '../../src/main/config/board-config/build-config';
import { FORMAT_WITH_SERVE, LOCAL_FILE, TEAM_FILE, fileFormatVersionFor, mergeBoardConfigs, readServeConfig } from '../../src/main/config/board-config/config-helpers';
import type { BoardConfig } from '../../src/shared/types';

interface ManagerInternals {
  activeProjectPath: string | null;
}

const TEAM_SERVE = { command: 'npm run dev -- --port {{port}}', url: 'http://127.0.0.1:{{port}}/' };

let projectPath: string;
let manager: BoardConfigManager;

function writeTeam(content: object): void {
  fs.writeFileSync(path.join(projectPath, TEAM_FILE), JSON.stringify(content));
}

function writeLocal(content: object): void {
  fs.writeFileSync(path.join(projectPath, LOCAL_FILE), JSON.stringify(content));
}

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-serve-config-'));
  manager = new BoardConfigManager({ ephemeral: false });
  // Not the active project, so every read goes to the files, as a Design agent
  // starting in a background project does.
  (manager as unknown as ManagerInternals).activeProjectPath = null;
});

afterEach(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe('the serve command in kangentic.json', () => {
  it('reads none with no file, and with no key', () => {
    expect(manager.getServeForPath(projectPath)).toBeNull();

    writeTeam({ version: 1, columns: [] });
    expect(manager.getServeForPath(projectPath)).toBeNull();
  });

  it('reads the team\'s command and URL, trimmed', () => {
    writeTeam({ version: 6, columns: [], serve: { command: '  npm run dev  ', url: ' http://127.0.0.1:{{port}}/ ' } });

    expect(manager.getServeForPath(projectPath)).toEqual({ command: 'npm run dev', url: 'http://127.0.0.1:{{port}}/' });
  });

  it('lets the local file replace it whole', () => {
    writeTeam({ version: 6, columns: [], serve: TEAM_SERVE });
    writeLocal({ serve: { command: 'make serve PORT={{port}}', url: 'http://localhost:{{port}}/app' } });

    expect(manager.getServeForPath(projectPath)).toEqual({ command: 'make serve PORT={{port}}', url: 'http://localhost:{{port}}/app' });
  });

  it('reads a local command with no kangentic.json', () => {
    writeLocal({ serve: TEAM_SERVE });

    expect(manager.getServeForPath(projectPath)).toEqual(TEAM_SERVE);
  });

  it('reads a command or URL that is missing, blank or not a string as none', () => {
    for (const serve of [
      'npm run dev',
      { command: 'npm run dev' },
      { url: 'http://127.0.0.1:{{port}}/' },
      { command: '   ', url: 'http://127.0.0.1:{{port}}/' },
      { command: 'npm run dev', url: 7 },
      null,
    ]) {
      writeTeam({ version: 6, columns: [], serve });
      expect(manager.getServeForPath(projectPath), JSON.stringify(serve)).toBeNull();
    }
  });

  it('merges local over team whole, never key by key', () => {
    const merged = mergeBoardConfigs(
      { version: 6, columns: [], serve: TEAM_SERVE },
      { serve: { command: 'make serve', url: 'http://localhost:{{port}}/' } },
    );
    expect(merged.serve).toEqual({ command: 'make serve', url: 'http://localhost:{{port}}/' });
    expect(mergeBoardConfigs({ version: 6, columns: [], serve: TEAM_SERVE }, {}).serve).toEqual(TEAM_SERVE);
  });

  it('survives a column edit rebuilding the file from the database, stamped format 6', () => {
    const rebuilt = buildBoardConfigFromDb({
      projectId: 'proj-1',
      existingTeamConfig: { version: 6, columns: [], serve: TEAM_SERVE },
      fingerprint: 'fingerprint',
    });

    expect(rebuilt.serve).toEqual(TEAM_SERVE);
    expect(rebuilt.version).toBe(FORMAT_WITH_SERVE);
  });

  it('leaves a board with no serve command at the format its columns need', () => {
    const rebuilt = buildBoardConfigFromDb({
      projectId: 'proj-1',
      existingTeamConfig: { version: 1, columns: [] },
      fingerprint: 'fingerprint',
    });

    expect(rebuilt).not.toHaveProperty('serve');
    expect(rebuilt.version).toBe(1);
  });

  it('stamps format 6 for a serve that names a command and a URL', () => {
    expect(fileFormatVersionFor([], undefined, { command: 'x', url: 'y' })).toBe(6);
  });

  it('keeps a serve that starts nothing below format 6, so a typo moves no file to it', () => {
    for (const serve of ['npm run dev', { command: '', url: 'y' }, { command: 'x' }]) {
      expect(fileFormatVersionFor([], undefined, serve), JSON.stringify(serve)).toBeLessThan(FORMAT_WITH_SERVE);
      expect(fileFormatVersionFor([], undefined, serve), JSON.stringify(serve)).toBe(1);
    }
  });

  it('carries a malformed serve across a rebuild as written, at the lower format', () => {
    for (const serve of ['npm run dev', { command: '', url: 'y' }, { command: 'x' }]) {
      const rebuilt = buildBoardConfigFromDb({
        projectId: 'proj-1',
        existingTeamConfig: { version: 1, columns: [], serve } as unknown as BoardConfig,
        fingerprint: 'fingerprint',
      });

      expect(rebuilt.serve, JSON.stringify(serve)).toEqual(serve);
      expect(rebuilt.version, JSON.stringify(serve)).toBe(1);
    }
  });

  it('reads a serve trimmed on both values, and none for anything that starts nothing', () => {
    expect(readServeConfig({ command: '  npm run dev  ', url: '\thttp://127.0.0.1:{{port}}/\n' }))
      .toEqual({ command: 'npm run dev', url: 'http://127.0.0.1:{{port}}/' });
    expect(readServeConfig({ command: 'x', url: '   ' })).toBeNull();
    expect(readServeConfig(undefined)).toBeNull();
    expect(readServeConfig(['x', 'y'])).toBeNull();
  });
});
