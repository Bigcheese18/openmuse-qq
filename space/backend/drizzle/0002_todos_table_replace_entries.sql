DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  due_date TEXT,
  due_text TEXT NOT NULL DEFAULT '',
  due_time TEXT,
  group_name TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  in_calendar INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'listener',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
