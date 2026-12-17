import type Database from 'better-sqlite3';

export function runGlobalMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      github_url TEXT,
      default_agent TEXT NOT NULL DEFAULT 'claude',
      last_opened TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS global_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Migration: create project_groups table
  const hasGroupsTable = (db.prepare(
    "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='project_groups'"
  ).get() as { c: number }).c > 0;
  if (!hasGroupsTable) {
    db.exec(`
      CREATE TABLE project_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        position INTEGER NOT NULL,
        is_collapsed INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  // Migration: add 'group_id' column to projects for group assignment
  const hasGroupIdColumn = (db.pragma('table_info(projects)') as Array<{ name: string }>)
    .some((col) => col.name === 'group_id');
  if (!hasGroupIdColumn) {
    db.exec('ALTER TABLE projects ADD COLUMN group_id TEXT DEFAULT NULL');
  }

  // Migration: add 'position' column for explicit project ordering
  const hasPositionColumn = (db.pragma('table_info(projects)') as Array<{ name: string }>)
    .some((col) => col.name === 'position');
  if (!hasPositionColumn) {
    db.exec('ALTER TABLE projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
    // Backfill: assign positions based on current last_opened DESC order (preserves visual order)
    const rows = db.prepare('SELECT id FROM projects ORDER BY last_opened DESC').all() as Array<{ id: string }>;
    const stmt = db.prepare('UPDATE projects SET position = ? WHERE id = ?');
    rows.forEach((row, index) => {
      stmt.run(index, row.id);
    });
  }

  // Migration: add 'default_model' / 'default_effort' columns for project-level
  // model/effort defaults (sibling to default_agent). Nullable - unlike
  // default_agent, NULL is a valid "no project preference" state that falls
  // through to the agent CLI's own default.
  const projectColumns = db.pragma('table_info(projects)') as Array<{ name: string }>;
  if (!projectColumns.some((col) => col.name === 'default_model')) {
    db.exec('ALTER TABLE projects ADD COLUMN default_model TEXT DEFAULT NULL');
  }
  if (!projectColumns.some((col) => col.name === 'default_effort')) {
    db.exec('ALTER TABLE projects ADD COLUMN default_effort TEXT DEFAULT NULL');
  }

  // Migration: dev-server port leases.
  //
  // GLOBAL rather than per-project on purpose: ports are a machine-wide
  // resource, so two projects both defaulting to 5173 is exactly the collision
  // a per-project table could not see. Deliberately NOT stored in the
  // worktree's `.kangentic/`, which is wiped when a preview exits.
  //
  // Keyed on task_id, never worktree_path: a Done round-trip nulls
  // `worktree_path` and removes the directory, so a path-keyed lease would
  // orphan on every round trip and slowly eat the range.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_ports (
      port INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      allocated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_dev_ports_project ON dev_ports(project_id);
  `);

  // Migration: a task may hold MORE THAN ONE port.
  //
  // The index started UNIQUE, from a design where Kangentic assigned each task a
  // single port. Real projects bind several (an API, a frontend, a mock server),
  // and they are reserved together so a sibling task cannot be handed one in
  // between - which a unique index makes impossible. Dropped and recreated
  // non-unique; `port` stays the primary key, so a PORT still cannot be held
  // twice.
  //
  // No RELEASED version ever had the unique index - `dev_ports` and this drop
  // land in the same change, verified against the real global database, which
  // has no dev_ports table at all. So this branch only ever fires on a database
  // built by an intermediate commit of that same change: a developer's own
  // preview, or a reviewer who ran the branch twice. Kept because it is four
  // idempotent lines and those databases are real; do not read it as evidence
  // that shipped data carries the old shape.
  const devPortIndexes = db.pragma('index_list(dev_ports)') as Array<{ name: string; unique: number }>;
  const taskIndex = devPortIndexes.find((index) => index.name === 'idx_dev_ports_task');
  if (taskIndex?.unique) {
    db.exec('DROP INDEX idx_dev_ports_task');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_dev_ports_task ON dev_ports(task_id)');

  // Migration: SSH hosts and remote projects (#913).
  //
  // GLOBAL because a host serves every project and must be addable with no project open. A host row
  // holds a destination and, at most, the path of a key file. Never a password and never key
  // material: the key is a file under Kangentic's own folder, deleted with the host.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ssh_hosts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      destination TEXT NOT NULL,
      key_path TEXT DEFAULT NULL,
      key_created INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  // A removed host keeps its row, with the time it was removed (UTC ISO 8601). Its projects are hidden,
  // not deleted, and adding the same address again restores this row, so they come back as they were.
  const sshHostColumns = db.pragma('table_info(ssh_hosts)') as Array<{ name: string }>;
  if (!sshHostColumns.some((column) => column.name === 'removed_at')) {
    db.exec('ALTER TABLE ssh_hosts ADD COLUMN removed_at TEXT DEFAULT NULL');
  }
  if (!sshHostColumns.some((column) => column.name === 'reveal_pending')) {
    db.exec('ALTER TABLE ssh_hosts ADD COLUMN reveal_pending INTEGER NOT NULL DEFAULT 0');
  }

  // A project on a host names it and the repo's folder there. Both are NULL for every project that
  // existed before this, which is every project on this computer: nothing is backfilled.
  const remoteProjectColumns = db.pragma('table_info(projects)') as Array<{ name: string }>;
  if (!remoteProjectColumns.some((col) => col.name === 'remote_host_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN remote_host_id TEXT DEFAULT NULL');
  }
  if (!remoteProjectColumns.some((col) => col.name === 'remote_path')) {
    db.exec('ALTER TABLE projects ADD COLUMN remote_path TEXT DEFAULT NULL');
  }

  // Migration: agent accounts (task #1057). GLOBAL because an account is a machine-wide login,
  // shared by every project. One row per account; `position` is the run order within its agent.
  // The `default` row is the agent's own home and has no folder of Kangentic's. Key-file rows hold
  // the PATH of the user's key file and the variable names in it, never a key.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_accounts (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('default', 'folder', 'key-file')),
      folder_path TEXT,
      key_file_path TEXT,
      key_names TEXT NOT NULL DEFAULT '[]',
      email TEXT,
      plan TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      position INTEGER NOT NULL,
      history_private INTEGER NOT NULL DEFAULT 0,
      last_usage_json TEXT,
      last_usage_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_accounts_agent ON agent_accounts(agent, position);
  `);

  // Migration: the organization of an account's login (task #1113). With the email it names one
  // login, so one email in two organizations stays two accounts. Null until a sign-in read fills it.
  const accountColumns = db.pragma('table_info(agent_accounts)') as Array<{ name: string }>;
  if (!accountColumns.some((column) => column.name === 'org_id')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN org_id TEXT DEFAULT NULL');
  }

  // Migration: the declared usage windows an account does not have at all (a Claude plan with no
  // 5h limit), as a JSON array of window ids. Written only by an idle usage read; null until one.
  if (!accountColumns.some((column) => column.name === 'absent_windows_json')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN absent_windows_json TEXT DEFAULT NULL');
  }

  // Migration: the provider refused a turn on the account for its plan (task #1278). `refused_at`
  // is a UTC ISO time; while it is set the account reads `no-subscription`, whatever a sign-in read
  // that still reports the lapsed plan writes to `status`. `refused_text` is the provider's first
  // sentence, shown on the row. Both null until a refusal; an answered check turn clears them.
  if (!accountColumns.some((column) => column.name === 'refused_at')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN refused_at TEXT DEFAULT NULL');
  }
  if (!accountColumns.some((column) => column.name === 'refused_text')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN refused_text TEXT DEFAULT NULL');
  }

  // Migration: the account Switch to picked under Automatic order (task #1279). `picked_at` is a UTC
  // ISO time, set on at most one row per agent; while it is set and the account has room, Automatic
  // order keeps that account first. Dropped by the first ranking that finds the account without
  // room (at its limit, refused, signed out), by a drag and while Order is Manual. A removed row
  // takes its pick with it.
  if (!accountColumns.some((column) => column.name === 'picked_at')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN picked_at TEXT DEFAULT NULL');
  }

  // Migration: the agent's own login removed from Settings > Accounts (task #1347). `hidden_at` is a
  // UTC ISO time, set only on a `default` row: that row cannot be deleted (it is the CLI's own home,
  // and it is what a spawn falls back on), so Remove hides it instead. A hidden row is not listed
  // and takes no session while another account can run. It comes back when its home takes another
  // login, when Add account signs in its login, or when it is the agent's only account again.
  if (!accountColumns.some((column) => column.name === 'hidden_at')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN hidden_at TEXT DEFAULT NULL');
  }

  // Migration: where the account's stored readings came from (task #1494, Sentry DESKTOP-4E).
  // `idle` once an idle usage read stored one, which proves the agent kept a usage cache in the home;
  // `live` when the first reading came from a running session's report and no idle read stored one
  // since. Never moves from `idle` back to `live`. Null on a row with no reading, and on every row
  // that held one before this column: that history is not known, so there is no backfill.
  if (!accountColumns.some((column) => column.name === 'usage_source')) {
    db.exec('ALTER TABLE agent_accounts ADD COLUMN usage_source TEXT DEFAULT NULL');
  }

  // Migration: the name of each account removed from Settings > Accounts (task #1248). A task's
  // artifact links record the account id they were published from, and that id keeps naming the
  // login that can open them after the account's row is gone. Local only, like the accounts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS removed_agent_accounts (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      name TEXT NOT NULL,
      removed_at TEXT NOT NULL
    );
  `);
}
