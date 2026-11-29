CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  requested_at INTEGER,
  last_synced_at INTEGER,
  last_added INTEGER,
  last_error TEXT
);
