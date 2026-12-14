import type Database from 'better-sqlite3';
import type { PermissionMode } from '../../../shared/types';

export interface RemoteCommandTerminalRecord {
  sessionId: string;
  hostId: string;
  taskTag: string;
  slot: string;
  cwd: string;
  hostCwd: string;
  agentName: string;
  agentSessionId: string | null;
  branch: string | null;
  permissionMode: PermissionMode | null;
  used: number;
  cols: number | null;
  rows: number | null;
}

/** Ownership of live host PTYs, including terminals whose agent has no conversation id yet. */
export class RemoteCommandTerminalRepository {
  constructor(private readonly db: Database.Database) {}

  record(record: RemoteCommandTerminalRecord): void {
    this.db.prepare(`
      INSERT INTO remote_command_terminals
        (session_id, host_id, task_tag, slot, cwd, host_cwd, agent_name, agent_session_id, branch, permission_mode, used, cols, rows)
      VALUES (@sessionId, @hostId, @taskTag, @slot, @cwd, @hostCwd, @agentName, @agentSessionId, @branch, @permissionMode, @used, @cols, @rows)
    `).run(record);
  }

  list(): RemoteCommandTerminalRecord[] {
    return this.db.prepare(`
      SELECT session_id AS sessionId, host_id AS hostId, task_tag AS taskTag, slot,
             cwd, host_cwd AS hostCwd, agent_name AS agentName, agent_session_id AS agentSessionId,
             branch, permission_mode AS permissionMode, used, cols, rows
      FROM remote_command_terminals
    `).all() as RemoteCommandTerminalRecord[];
  }

  setConversation(sessionId: string, agentSessionId: string): void {
    this.db.prepare('UPDATE remote_command_terminals SET agent_session_id = ? WHERE session_id = ?').run(agentSessionId, sessionId);
  }

  end(sessionId: string): void {
    this.db.prepare('DELETE FROM remote_command_terminals WHERE session_id = ?').run(sessionId);
  }
}
