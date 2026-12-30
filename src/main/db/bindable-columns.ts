/**
 * The check a repository runs on the values it is about to bind.
 *
 * better-sqlite3 binds null, undefined, strings, numbers, bigints and byte arrays, and
 * throws a `TypeError` or `RangeError` for anything else that names neither the column nor
 * the value's type. Sentry DESKTOP-94 was that `TypeError` on a task save: the event could
 * not say which of 34 columns held what. The IPC types do not hold at run time, so the
 * check sits at the write, where every caller of that write passes. It covers the columns
 * the repository names in its bindings, and no other statement.
 */

import { dbReporter } from './db-report';

/**
 * What a column takes besides what SQLite binds:
 *
 *  - `value`: nothing more.
 *  - `flag`: a boolean, stored and read back as 1 or 0 (`Task.use_worktree`).
 *  - `boolean`: a boolean the write converts itself, since the row type holds a boolean.
 */
export type ColumnBinding = 'value' | 'flag' | 'boolean';

/** A value SQLite cannot store in a column. Names the column and the value's `typeof`, never the value. */
export class UnbindableColumnError extends Error {
  readonly column: string;
  readonly valueType: string;

  constructor(column: string, valueType: string) {
    super(`The ${column} column cannot store a value of type ${valueType}.`);
    this.name = 'UnbindableColumnError';
    this.column = column;
    this.valueType = valueType;
  }
}

function bindsAsIs(value: unknown): boolean {
  return value === null || value === undefined
    || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
    || ArrayBuffer.isView(value);
}

/**
 * `columns` with each `flag` boolean as 1 or 0. Throws `UnbindableColumnError`, reported by
 * column and type, for the first value of a type SQLite would refuse (a bigint past 64 bits
 * still throws in the driver). Keys `bindings` does not name are left alone, since they are not
 * bound as they are.
 */
export function bindableColumns<Columns extends object>(columns: Columns, bindings: Readonly<Record<string, ColumnBinding>>): Columns {
  const checked = { ...columns } as Columns & Record<string, unknown>;
  for (const [column, binding] of Object.entries(bindings)) {
    const value = checked[column];
    if (bindsAsIs(value)) continue;
    if (typeof value === 'boolean' && binding !== 'value') {
      if (binding === 'flag') Object.assign(checked, { [column]: value ? 1 : 0 });
      continue;
    }
    const error = new UnbindableColumnError(column, typeof value);
    dbReporter.report(error, { tags: { stage: 'unbindable_column', column, value_type: typeof value } });
    throw error;
  }
  return checked;
}
