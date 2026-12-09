-- Reduced from PRAGMA table_info on a throwaway Hermes v0.23.6 profile.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  source TEXT NOT NULL,
  created_source TEXT,
  model TEXT,
  model_config TEXT,
  parent_session_id TEXT,
  started_at REAL NOT NULL,
  ended_at REAL,
  end_reason TEXT,
  message_count INTEGER DEFAULT 0,
  tool_call_count INTEGER DEFAULT 0,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  cache_write_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0,
  cwd TEXT,
  estimated_cost_usd REAL,
  actual_cost_usd REAL,
  last_activity_at REAL,
  profile_name TEXT,
  transport_profile TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT,
  tool_call_id TEXT,
  tool_calls TEXT,
  tool_name TEXT,
  timestamp REAL NOT NULL,
  token_count INTEGER,
  finish_reason TEXT,
  reasoning TEXT,
  reasoning_content TEXT,
  _compressed_summary INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  compacted INTEGER NOT NULL DEFAULT 0,
  display_kind TEXT,
  display_order INTEGER,
  message_uid TEXT
);

CREATE TABLE IF NOT EXISTS session_admissions (
  seq INTEGER PRIMARY KEY,
  target_session_id TEXT,
  intent TEXT,
  status TEXT,
  outcome TEXT
);

CREATE TABLE IF NOT EXISTS state_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gateway_routing (
  scope TEXT NOT NULL,
  session_key TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (scope, session_key)
);
