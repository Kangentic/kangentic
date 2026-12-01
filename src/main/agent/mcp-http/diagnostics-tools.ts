import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { getProcessMetrics } from '../../diagnostics/process-metrics';
import { PATHS } from '../../config/paths';
import { ROTATED_FILE_SUFFIX } from '../../diagnostics/async-file-queue';
import { enumerateWorktrees } from '../../git/worktree-list';
import { agentPathsOf } from '../../remote/host-paths';
import type { CommandContext } from '../commands';
import type { CrashRecord, IpcLogEntry, LogEntry } from '../../../shared/types';
import { PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';

/**
 * Product diagnostics MCP tools. These ship in every build and let any
 * agent connected to the kangentic MCP read crashes, persistent logs,
 * process metrics, IPC traffic recordings, and worktree state.
 *
 * The dev-only `kangentic_devtools_*` tools (separate file) wrap a richer
 * inspection bridge over these same on-disk artifacts plus screenshot,
 * DOM, and UI-driving capabilities; they are excluded from production
 * builds at compile time. See `src/devtools/mcp/preview-tools.ts`.
 *
 * Every tool here is a pure read of on-disk artifacts or a synchronous
 * snapshot, so all carry `READ_ONLY_ANNOTATIONS` (see ./annotations).
 */

export function registerDiagnosticsTools(server: McpServer, resolver: RequestResolver): void {
  // --- kangentic_tail_logs ---
  server.registerTool(
    'kangentic_tail_logs',
    {
      description:
        'Read recent lines from the kangentic console log at `<projectRoot>/.kangentic/logs/<YYYY-MM-DD>.log`, merged with the app\'s global config-dir fallback (`<configDir>/logs/<YYYY-MM-DD>.log`, where the log mirror writes while no project is open, so global subsystems such as the mobile bridge keep their trace across the gap). Errors and warnings are always captured; info/debug are captured only when Settings → Developer → Persist Console Logs is on. Useful for diagnosing "the action didn\'t work" or following up on a console.error trace. Pass `project` to read another project\'s logs.',
      inputSchema: z.object({
        date: z
          .string()
          .optional()
          .describe('Log date in `YYYY-MM-DD` format. Defaults to today (UTC).'),
        since: z
          .string()
          .optional()
          .describe('Return only entries with `ts >= since` (ISO 8601). Default: no lower bound.'),
        level: z
          .enum(['error', 'warn', 'info', 'debug', 'log'])
          .optional()
          .describe('Filter by log level.'),
        source: z
          .enum(['main', 'renderer', 'preload'])
          .optional()
          .describe('Filter by log source.'),
        limit: z
          .number()
          .int()
          .positive()
          .max(2000)
          .optional()
          .describe('Maximum number of entries to return. Default: 200, max: 2000.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ date, since, level, source, limit, project }) => {
      const resolved = resolver.resolveProject(project);
      if ('error' in resolved) {
        return errorResult(resolved.error);
      }
      // host-value-ok: Kangentic's own logs, on this computer and labeled local
      const projectPath = resolved.context.getProjectPath();
      const targetDate = date ?? today();
      // Two files: the per-project one (the normal case), and the app's
      // global config dir, where log-mirror.ts writes while no project is
      // open (the Welcome Screen, the gap between projects). Merged and
      // re-sorted by timestamp so neither location is a blind spot for this
      // tool, the same way kangentic_get_recent_crashes below merges its
      // crash directories - see log-mirror.ts's `resolveLogDirectory`.
      const filePath = path.join(projectPath, '.kangentic', 'logs', `${targetDate}.log`);
      const fallbackFilePath = path.join(PATHS.configDir, 'logs', `${targetDate}.log`);
      const sinceMs = parseSinceMs(since);
      if (sinceMs === null) return sinceError('since', since ?? '');
      const entries = [...readJsonLines<LogEntry>(filePath), ...readJsonLines<LogEntry>(fallbackFilePath)];
      entries.sort((left, right) => (left.ts < right.ts ? -1 : left.ts > right.ts ? 1 : 0));
      const filtered = entries.filter((entry) => {
        if (!isAtOrAfter(entry.ts, sinceMs)) return false;
        if (level && entry.level !== level) return false;
        if (source && entry.source !== source) return false;
        return true;
      });
      const tail = filtered.slice(-(limit ?? 200));
      if (tail.length === 0) {
        return localTextResult(
          resolved.context,
          `No log entries${date ? ` for ${date}` : ''}${since ? ` since ${since}` : ''} in ${filePath} or ${fallbackFilePath}.`,
          [],
        );
      }
      return localTextResult(resolved.context, tail.map(formatLogLine).join('\n'), tail);
    },
  );

  // --- kangentic_get_recent_crashes ---
  server.registerTool(
    'kangentic_get_recent_crashes',
    {
      description:
        'List recent crash records from `<projectRoot>/.kangentic/logs/crashes/`, merged with the app\'s global config-dir fallback (crash-capture.ts writes there when no project was open at crash time, e.g. at very first launch). Each record contains the timestamp, kind (main-uncaught-exception, render-process-gone, gpu-process-gone, preload-error, renderer-window-error, etc.), source-mapped stack, and version info captured at crash time. Always-on capture; no toggle required. Pass `project` to inspect another project\'s crashes.',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .positive()
          .max(50)
          .optional()
          .describe('Maximum number of crash records to return. Default: 10, max: 50.'),
        sinceTs: z
          .string()
          .optional()
          .describe('Return only crashes with `ts >= sinceTs` (ISO 8601). Default: no lower bound.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ limit, sinceTs, project }) => {
      const resolved = resolver.resolveProject(project);
      if ('error' in resolved) {
        return errorResult(resolved.error);
      }
      const sinceMs = parseSinceMs(sinceTs);
      if (sinceMs === null) return sinceError('sinceTs', sinceTs ?? '');
      // host-value-ok: Kangentic's own logs, on this computer and labeled local
      const projectPath = resolved.context.getProjectPath();
      // Two directories: the per-project one (the normal case), and the
      // app's global config dir, where crash-capture.ts falls back when no
      // project was open at crash time (e.g. a startup crash before any
      // project loaded). Merged so neither location is a blind spot for
      // this tool - see crash-capture.ts's `writeRecord`.
      const directories = [
        path.join(projectPath, '.kangentic', 'logs', 'crashes'),
        path.join(PATHS.configDir, 'logs', 'crashes'),
      ];
      const files: { directory: string; name: string }[] = [];
      for (const directory of directories) {
        try {
          for (const name of fs.readdirSync(directory)) {
            if (name.endsWith('.json')) files.push({ directory, name });
          }
        } catch {
          // Directory does not exist yet (no crash written there) - fine.
        }
      }
      if (files.length === 0) {
        return localTextResult(resolved.context, `No crashes recorded${project ? ` for project ${project}` : ''}.`, []);
      }
      // Filenames are derived from ISO timestamps with `:` and `.` swapped to
      // `-`. Lexicographic descending sort matches reverse-chronological,
      // and holds across the two directories since both use the same stamp
      // format - only the directory differs, never the naming.
      files.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      const records: CrashRecord[] = [];
      for (const { directory, name } of files) {
        if (records.length >= (limit ?? 10)) break;
        try {
          const raw = fs.readFileSync(path.join(directory, name), 'utf-8');
          const record = JSON.parse(raw) as CrashRecord;
          if (!isAtOrAfter(record.ts, sinceMs)) continue;
          records.push(record);
        } catch {
          // Corrupt file - skip.
        }
      }
      if (records.length === 0) {
        return localTextResult(resolved.context, 'No matching crashes.', []);
      }
      return localTextResult(resolved.context, JSON.stringify(records, null, 2), records);
    },
  );

  // --- kangentic_get_process_metrics ---
  server.registerTool(
    'kangentic_get_process_metrics',
    {
      description:
        'Snapshot of memory + CPU usage per Electron process (main, renderer, GPU, utility, etc.) plus version + uptime info. Useful when investigating "why is kangentic slow / heavy" or filing a bug report. Reads live state from the running app on the user\'s computer, never a remote host; not project-scoped.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const metrics = { location: 'local', ...getProcessMetrics() };
      return textResult(JSON.stringify(metrics, null, 2), metrics as unknown as Record<string, unknown>);
    },
  );

  // --- kangentic_get_ipc_log ---
  server.registerTool(
    'kangentic_get_ipc_log',
    {
      description:
        'Read recent IPC traffic from `<projectRoot>/.kangentic/logs/ipc-<YYYY-MM-DD>.jsonl`. Each entry has channel, args, result, durationMs, and (on failure) error. Inbound `ipcMain.handle` invocations (renderer -> main) leave `direction` absent; outbound `webContents.send` pushes (main -> renderer, e.g. `task:createdByAgent` board-invalidation events) set `direction: "out"` and, when the push was dropped because the window was destroyed, an `error` with name `PushDropped`. Only available when Settings → Developer → Record IPC Traffic is on. Channels carrying secrets (settings writes, MCP config, auth) are stored as `{ redacted: true, channel }`. An oversized args/result (e.g. a large list) is stored as `{ truncated: true, serializedChars, preview }` instead of the full payload; with `atLeast: true`, `serializedChars` is a lower bound, because the recorder stopped counting at its cap. Pass `project` to inspect another project.',
      inputSchema: z.object({
        date: z
          .string()
          .optional()
          .describe('Log date in `YYYY-MM-DD` format. Defaults to today (UTC).'),
        since: z
          .string()
          .optional()
          .describe('Return only entries with `ts >= since` (ISO 8601). Default: no lower bound.'),
        channel: z
          .string()
          .optional()
          .describe('Filter to a single IPC channel (e.g. `task:create`).'),
        limit: z
          .number()
          .int()
          .positive()
          .max(2000)
          .optional()
          .describe('Maximum number of entries to return. Default: 200, max: 2000.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ date, since, channel, limit, project }) => {
      const resolved = resolver.resolveProject(project);
      if ('error' in resolved) {
        return errorResult(resolved.error);
      }
      // host-value-ok: Kangentic's own logs, on this computer and labeled local
      const projectPath = resolved.context.getProjectPath();
      const sinceMs = parseSinceMs(since);
      if (sinceMs === null) return sinceError('since', since ?? '');
      const targetDate = date ?? today();
      const filePath = path.join(projectPath, '.kangentic', 'logs', `ipc-${targetDate}.jsonl`);
      // Read the rotated copy (older) before the primary (newer) so a fresh
      // rotation doesn't blank a recent-traffic query.
      const entries = [
        ...readJsonLines<IpcLogEntry>(filePath + ROTATED_FILE_SUFFIX),
        ...readJsonLines<IpcLogEntry>(filePath),
      ];
      const filtered = entries.filter((entry) => {
        if (!isAtOrAfter(entry.ts, sinceMs)) return false;
        if (channel && entry.channel !== channel) return false;
        return true;
      });
      const tail = filtered.slice(-(limit ?? 200));
      if (tail.length === 0) {
        return localTextResult(
          resolved.context,
          `No IPC entries${date ? ` for ${date}` : ''}${channel ? ` on channel ${channel}` : ''}. Settings -> Developer -> Record IPC Traffic must be on; the recorder writes only while the toggle is enabled.`,
          [],
        );
      }
      return localTextResult(resolved.context, tail.map((entry) => JSON.stringify(entry)).join('\n'), tail);
    },
  );

  // --- kangentic_list_worktrees ---
  server.registerTool(
    'kangentic_list_worktrees',
    {
      description:
        'Enumerate worktrees for one or every registered project. Each record carries path, branch, the base branch its work is based on (`baseRef`: the task\'s base, else the base it was cut from, else the project default; the main checkout included), dirty flag, commits ahead/behind that base (the branch\'s own upstream only when no base resolves), and last-commit timestamp. Pure read-only, never fetches - useful for finding a task\'s branch, locating dirty work, or checking whether a tree is behind the base it was cut from. Pass `project` to limit to one project; omit to enumerate every project.',
      inputSchema: z.object({
        project: z
          .string()
          .optional()
          .describe(
            `${PROJECT_SELECTOR_DESCRIPTION} When omitted, enumerates worktrees across every registered project.`,
          ),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ project }) => {
      let projectId: string | undefined;
      if (project) {
        const resolved = resolver.resolveProject(project);
        if ('error' in resolved) {
          return errorResult(resolved.error);
        }
        projectId = resolved.projectId;
      }
      const results = await enumerateWorktrees({
        ...(projectId ? { projectId } : {}),
        // The base a tree is based on lives in the task DB and the board /
        // config defaults; the resolver reaches both, the list module neither.
        resolveBaseRef: (input) => resolver.resolveWorktreeBaseRef(input),
      });
      return textResult(JSON.stringify(results, null, 2), { items: results });
    },
  );
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A `since` bound as epoch ms: undefined when none was given, null when it is not a time
 * `Date.parse` reads. Compared as a time, never as text (task #1278): as text, `16:45:40Z` dropped
 * the entry at `16:45:40.859Z` (`.` sorts before `Z`), and an offset other than `Z` compared wrong.
 */
export function parseSinceMs(since: string | undefined): number | undefined | null {
  if (since === undefined || since.trim() === '') return undefined;
  const parsed = Date.parse(since.trim());
  return Number.isNaN(parsed) ? null : parsed;
}

/** Whether an entry's `ts` is at or after the bound. An entry whose own `ts` does not parse is kept. */
export function isAtOrAfter(ts: string, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return true;
  const at = Date.parse(ts);
  return Number.isNaN(at) || at >= sinceMs;
}

/** The error an unreadable `since` gets, naming the shape a caller can send instead. */
function sinceError(name: string, value: string): ReturnType<typeof errorResult> {
  return errorResult(`\`${name}\` "${value}" is not a time. Send an ISO 8601 time, such as 2026-12-01T16:45:40Z or 2026-12-01T11:45:40-05:00.`);
}

/** What an agent on a host reads first from a tool about Kangentic itself. Nothing for a local project. */
function appLocationNote(context: CommandContext): string {
  return agentPathsOf(context).location === 'host' ? '[From Kangentic on the user\'s computer, not your host]\n' : '';
}

/** A local answer with both things an agent on a host needs: the note it reads and the label in the data. */
function localTextResult(context: CommandContext, text: string, items: unknown[]): ReturnType<typeof textResult> {
  return textResult(`${appLocationNote(context)}${text}`, { items, location: 'local' });
}

function readJsonLines<T>(filePath: string): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // Skip corrupt lines silently; the persistence path is best-effort
      // so partial writes can occur if the app was killed mid-flush.
    }
  }
  return out;
}

function formatLogLine(entry: LogEntry): string {
  const argsJoined = entry.args.join(' ');
  return `[${entry.ts}] [${entry.source}] [${entry.level}] ${argsJoined}`;
}

function textResult(
  text: string,
  structuredContent?: Record<string, unknown>,
): {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
} {
  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] };
}

function errorResult(message: string): {
  content: { type: 'text'; text: string }[];
  isError: true;
} {
  return { content: [{ type: 'text', text: message }], isError: true };
}
