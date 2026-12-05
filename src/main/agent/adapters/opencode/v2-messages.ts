import type { OpenCodeRemoteMessageEntry, OpenCodeRemotePart } from './remote-client';

/**
 * OpenCode 2 keeps a session's conversation as one record per message, in the
 * `session_message` table of the same `opencode.db` (`type` and a JSON `data`
 * column, ordered by `seq`), and prints the same records from
 * `opencode session export <id>`. Measured on 2.2.5:
 *
 *   user       { time, text, files }
 *   assistant  { time, agent, model: { id, providerID }, content: [...], finish, tokens }
 *                content: { type: 'text', text }
 *                         { type: 'reasoning', text }
 *                         { type: 'tool', id, name, state: { status, input, content: [{ type: 'text', text }] } }
 *                         a failed tool: state { status: 'error', input, error: { type, message } }, no content
 *   synthetic, agent-switched, idle, ...   (not conversation)
 *
 * From 2.4.0 the assistant's `content` is `[]` in the row and its blocks are in
 * `session_part` (`foldOpenCodeV2Parts`). `session export` and the server's
 * message route fold them back in, so only the database readers fold.
 *
 * OpenCode 1 kept a message and its parts apart (`message` / `part`), and its
 * server API and `export` return `{ info, parts }`. This turns an OpenCode 2
 * record into that `{ info, parts }` entry, so every reader keeps one mapper
 * (`mapOpenCodeRemoteEntries`) and one submit check for both majors.
 */
export function openCodeV2MessageEntry(
  id: string,
  type: string,
  createdMs: number,
  data: Record<string, unknown>,
): OpenCodeRemoteMessageEntry | null {
  const time = { created: createdMs };
  if (type === 'user') {
    const text = typeof data.text === 'string' ? data.text : '';
    return { info: { id, role: 'user', time }, parts: text ? [{ type: 'text', text }] : [] };
  }
  if (type !== 'assistant') return null;
  const model = isRecord(data.model) && typeof data.model.id === 'string' ? data.model.id : undefined;
  const parts: OpenCodeRemotePart[] = [];
  for (const block of Array.isArray(data.content) ? data.content : []) {
    if (!isRecord(block)) continue;
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') {
      parts.push({ type: block.type, text: block.text });
    } else if (block.type === 'tool') {
      const state = isRecord(block.state) ? block.state : {};
      parts.push({
        type: 'tool',
        callID: typeof block.id === 'string' ? block.id : '',
        tool: typeof block.name === 'string' ? block.name : 'tool',
        state: {
          input: state.input,
          output: contentText(state.content) ?? errorMessage(state.error) ?? state.output,
          status: typeof state.status === 'string' ? state.status : undefined,
        },
      });
    }
  }
  return {
    info: { id, role: 'assistant', time, ...(model ? { modelID: model } : {}), ...(isRecord(data.tokens) ? { tokens: data.tokens } : {}) },
    parts,
  };
}

/** A `session_message` row as the database readers select it. */
export interface OpenCodeV2MessageRow {
  id: string;
  type: string;
  time_created: number;
  data: string;
}

/**
 * A `session_part` row as the database readers select it. OpenCode 2.4.0 turned
 * on `experimental.part_rows`: an assistant message's content blocks are written
 * one per row here (`packages/core/src/session/projector.ts` at v2.4.5), keyed
 * by `(message_id, ordinal)`, and the message row keeps `content: []`. `data` is
 * the block itself; `type` is its own column too (`call_id` is a tool's `id`).
 */
export interface OpenCodeV2PartRow {
  message_id: string;
  ordinal: number;
  type: string;
  data: string;
}

/**
 * An assistant record with its `session_part` rows folded back into
 * `content`, as upstream's `SessionHistory.withParts`
 * (`packages/core/src/session/history.ts` at v2.4.5) does for every reader:
 * the parts in `ordinal` order, each with its row's `type` put back, then any
 * content still inline (a message written before 2.4). A record with no part
 * rows, or that is not an assistant message, is returned as it was. A part
 * whose `data` does not parse is skipped.
 */
export function foldOpenCodeV2Parts(
  type: string,
  data: Record<string, unknown>,
  partRows: ReadonlyArray<OpenCodeV2PartRow> | undefined,
): Record<string, unknown> {
  if (type !== 'assistant' || !partRows || partRows.length === 0) return data;
  const folded: unknown[] = [];
  for (const row of [...partRows].sort((left, right) => left.ordinal - right.ordinal)) {
    let part: unknown;
    try {
      part = JSON.parse(row.data);
    } catch {
      // report-ok: one unreadable block is left out of the conversation, as a message whose data does not parse is.
      continue;
    }
    if (isRecord(part)) folded.push({ ...part, type: row.type });
  }
  const inline = Array.isArray(data.content) ? data.content : [];
  return { ...data, content: [...folded, ...inline] };
}

/** Part rows grouped by their message, each group in `ordinal` order. */
export function groupOpenCodeV2Parts(rows: ReadonlyArray<OpenCodeV2PartRow>): Map<string, OpenCodeV2PartRow[]> {
  const byMessage = new Map<string, OpenCodeV2PartRow[]>();
  for (const row of rows) {
    const group = byMessage.get(row.message_id);
    if (group) group.push(row);
    else byMessage.set(row.message_id, [row]);
  }
  for (const group of byMessage.values()) group.sort((left, right) => left.ordinal - right.ordinal);
  return byMessage;
}

/**
 * `session_message` rows as `{ info, parts }` entries, without the rows that
 * are not conversation or whose `data` does not parse. `partsByMessage` holds
 * the rows' `session_part` rows (2.4 and later), folded in first.
 */
export function openCodeV2RowEntries(
  rows: ReadonlyArray<OpenCodeV2MessageRow>,
  partsByMessage?: ReadonlyMap<string, ReadonlyArray<OpenCodeV2PartRow>>,
): OpenCodeRemoteMessageEntry[] {
  return rows.flatMap((row) => {
    let data: unknown;
    try {
      data = JSON.parse(row.data);
    } catch {
      return [];
    }
    if (!isRecord(data)) return [];
    const entry = openCodeV2MessageEntry(row.id, row.type, row.time_created, foldOpenCodeV2Parts(row.type, data, partsByMessage?.get(row.id)));
    return entry ? [entry] : [];
  });
}

/** A record's own creation time, the `time.created` every OpenCode 2 message carries. */
export function openCodeV2CreatedMs(data: Record<string, unknown>, fallback: number): number {
  return isRecord(data.time) && typeof data.time.created === 'number' ? data.time.created : fallback;
}

/** The text of a tool result's `content` blocks, or undefined when it has none. */
function contentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const texts = value.filter(isRecord).filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text as string);
  return texts.length > 0 ? texts.join('\n') : undefined;
}

/** A failed tool's `error.message` (a rejected permission, bad arguments), or undefined. */
function errorMessage(value: unknown): string | undefined {
  return isRecord(value) && typeof value.message === 'string' ? value.message : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
