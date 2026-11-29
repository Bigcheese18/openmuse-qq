// Drizzle schema for this space.
//
// This file declares the typed shape of your tables — the runtime view
// your action handlers query against. The SQL files under drizzle/ are
// the operations that, applied in order at build time, land app.db at
// that shape. Migrations are not auto-generated from this file (rename
// vs drop-and-create is ambiguous, and we keep migration semantics
// explicit), so when you change the schema you also write the
// corresponding SQL in a new migration.
//
// Workflow when adding a column:
//   1. Add the column here.
//   2. Call the `web_artifacts.new_migration` tool with `name: "add <thing>"`.
//   3. Edit the resulting drizzle/<NNNN>_*.sql with the ALTER TABLE that
//      lands app.db at the new shape. Multiple statements in one file?
//      Separate them with the literal drizzle marker on its own line.
//   4. Call the `web_artifacts.build` tool to apply the migration and rebuild.
//
// See https://orm.drizzle.team/docs/sql-schema-declaration for column types.

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One todo extracted from the monitored QQ groups (or added by hand in the
// page). `status` is the user's own bookkeeping: open / done / past
// (past = deadline already gone, kept to check nothing was missed).
// Items already written into the phone calendar count as done and carry
// in_calendar = 1.
export const todos = sqliteTable("todos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  detail: text("detail").notNull().default(""),
  // Structured notice fields as one JSON object, extracted by the sync
  // agent under the fixed template (docs: requestSync's judging rules)
  // instead of being folded into the one-line detail: event_time (the
  // event's own date/time text — the countdown NEVER uses it; due_date
  // is the action deadline), reward （学分/奖励）, location,
  // how_to_apply （报名方式/平台）, contacts （联系人/电话/QQ群）,
  // warnings （禁止事项）. Missing keys mean "the notice didn't say".
  // "{}" for manual rows and rows imported before this existed.
  fields: text("fields").notNull().default("{}"),
  // Calendar date "YYYY-MM-DD" (Asia/Shanghai), null when the notice gave
  // no fixed date.
  dueDate: text("due_date"),
  // Display text for the deadline, e.g. "12月7日", "本周内", "进行中".
  dueText: text("due_text").notNull().default(""),
  // Optional deadline time such as "23:59".
  dueTime: text("due_time"),
  groupName: text("group_name").notNull().default(""),
  // JSON array of short tag strings.
  tags: text("tags").notNull().default("[]"),
  status: text("status", { enum: ["open", "done", "past"] })
    .notNull()
    .default("open"),
  inCalendar: integer("in_calendar").notNull().default(0),
  // The phone-calendar event's own id, returned by the calendar tool
  // when the agent created the event and stored here via
  // confirmCalendar. Removal deletes by this id directly — no
  // whole-calendar title search, and no chance of deleting a different
  // same-title event. Null for events the user added to the phone
  // calendar by hand (removal of those falls back to a title search).
  calendarEventId: text("calendar_event_id"),
  source: text("source", { enum: ["listener", "manual"] })
    .notNull()
    .default("listener"),
  sortOrder: integer("sort_order").notNull().default(0),
  // When the original QQ message was sent to the group (the listener's
  // created_at from todos.json), shown on the card as "11月23日 21:22".
  // Null for manual rows and rows imported before this was tracked.
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

// QQ group id → real group name, resolved from OpenQQ's group list by
// the sync agent and persisted here so resolution is sticky: once a
// group's name is known, every row carrying that numeric id displays the
// name forever, even if a later sync passes only a partial map. The
// user's own stated mappings are seeded from code (KNOWN_GROUP_NAMES in
// actions.ts); rows here come only from the agent's OpenQQ lookups.
export const groupNames = sqliteTable("group_names", {
  groupId: text("group_id").primaryKey(),
  name: text("name").notNull(),
});

// Bookkeeping for the "更新最新监听内容" refresh. Single row (id = 1):
// `status` flips to "running" when a refresh is requested (button or
// schedule) and back to "idle" when the agent finishes importing.
// `lastSyncedAt` only moves when an import actually lands, so the page can
// tell "正在更新" apart from "上次更新成功".
// `messageCursor` is the openmuse-qq read cursor for the full-message
// sync (docs/SPACE.md「读取全部新消息（推荐）」): `node src/main.mjs new
// --since <cursor>` returns every message after it plus a fresh cursor,
// which importJudgedTodos stores here so the next sync continues exactly
// where the last one stopped. Null until the first full-message sync
// lands (that first read takes the last 24 hours).
export const syncState = sqliteTable("sync_state", {
  id: integer("id").primaryKey(),
  status: text("status", { enum: ["idle", "running"] })
    .notNull()
    .default("idle"),
  requestedAt: integer("requested_at", { mode: "timestamp_ms" }),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
  lastAdded: integer("last_added"),
  lastError: text("last_error"),
  messageCursor: text("message_cursor"),
});

// Tombstones of user-deleted todos. A deletion is final: the listener's
// todos.json still holds the original message fragment, so without a
// tombstone the next sync would happily re-import the very notice the
// user just deleted. The import dedupes against these rows with the same
// title-similarity + due-date matcher it uses for live rows, so a
// deleted notice can never come back (SPACE-UI.md §4 rule 1/2 applied
// to deletions). Only the fields the matcher needs are kept.
export const deletedTodos = sqliteTable("deleted_todos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  dueDate: text("due_date"),
  groupName: text("group_name").notNull().default(""),
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Cached copy of the listener's own state files from the ev box
// (data/status.json and data/groups.json of openmuse-qq). The page's
// backend cannot reach ev, so the sync agent writes what it read here
// via updateListenerState, and getListenerStatus / listGroups serve the
// cache. Single row (id = 1). `pendingWatch` is a JSON array of group
// ids the user saved on the page but the agent has not applied on ev
// yet (via `node src/main.mjs watch …`); it clears once a groups write
// arrives whose watched set matches it.
export const listenerState = sqliteTable("listener_state", {
  id: integer("id").primaryKey(),
  statusJson: text("status_json"),
  groupsJson: text("groups_json"),
  pendingWatch: text("pending_watch"),
  host: text("host"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
});

// Per-todo state of the REAL phone-calendar flow. The page's 加入日历 /
// 移出日历 buttons do not flip todos.in_calendar directly: requestCalendar
// records a pending row here and spawns the user's agent, which creates
// or deletes the actual event on the phone calendar and reports back
// through confirmCalendar — only then does in_calendar change. `state`
// is "pending" while the agent works (the button shows 正在加入… /
// 正在移出…), "failed" when the agent reported a failure (error holds
// the user-readable reason, shown on the card), and the row is deleted
// once an operation lands, so no row means "nothing in flight, nothing
// failed". One row per todo (todo_id is the primary key): only the
// latest operation matters.
export const calendarState = sqliteTable("calendar_state", {
  todoId: integer("todo_id").primaryKey(),
  op: text("op", { enum: ["add", "remove"] }).notNull(),
  state: text("state", { enum: ["pending", "failed"] }).notNull(),
  error: text("error"),
  requestedAt: integer("requested_at", { mode: "timestamp_ms" }),
  // Which worker has claimed this pending operation: the standby
  // agent's token (it polls pollAgentCommands and picks operations
  // up), or "dedicated" for the task requestCalendar spawned for this
  // operation alone. A claim keeps two agents from ever working the
  // same operation (and creating the event twice); a standby claim
  // goes stale after 45 s so a dead standby's operations can be
  // picked up again, while a "dedicated" claim is never stolen — that
  // operation resolves through its own task's report, failure, or the
  // 60-second timeout.
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  claimedBy: text("claimed_by"),
});

// Every agent task the backend spawns, with the daemon handle
// spawnTask returned. Until this table existed the handle was thrown
// away, so a task that died silently was indistinguishable from a
// slow one — the page could only wait for the 60 s calendar timeout
// or the 10-minute sync stale rule. Now refreshAgentTasks (in
// actions.ts) polls ctx.agent.status(task_id) for active rows and
// settles them: done / failed / lost, and a death immediately fails
// whatever the task was working on (pending calendar operations get
// the reason on their card, a running sync is closed, both logged).
// kind "standby" is the agent the page warms up on open: it boots
// immediately and then polls pollAgentCommands for calendar commands,
// so a tap is picked up by an already-awake agent instead of paying
// the 12–18 s cold start at tap time. Its row carries the poll token
// (only the newest standby's token is honored) and lastPollAt is its
// heartbeat — a standby counts as "waiting" only while its polls are
// fresh (≤ 25 s).
export const agentTasks = sqliteTable("agent_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: ["standby", "calendar", "calendar-batch", "sync", "watch-save"],
  }).notNull(),
  // Daemon handles from spawnTask; null when the spawn itself was
  // refused (the row is then recorded already failed).
  taskId: text("task_id"),
  agentId: text("agent_id"),
  // The todo a calendar task works on (batch tasks use todoIds, a
  // JSON array of numbers).
  todoId: integer("todo_id"),
  todoIds: text("todo_ids"),
  op: text("op", { enum: ["add", "remove"] }),
  // Standby poll token (standby kind only).
  token: text("token"),
  // The action the task must call to count as successful
  // (confirmCalendar / importJudgedTodos / updateListenerState), as
  // passed to spawnTask's expectsAction; null for the standby, whose
  // success is its polling, not one call.
  expectsAction: text("expects_action"),
  label: text("label").notNull().default(""),
  status: text("status", { enum: ["active", "done", "failed", "lost"] })
    .notNull()
    .default("active"),
  startedAt: integer("started_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
  lastPollAt: integer("last_poll_at", { mode: "timestamp_ms" }),
  detail: text("detail"),
});

// The backend's own run log (sync completions, watch-list changes,
// listener state changes), newest first when read. Written by the
// actions themselves — importListenerTodos on completion,
// updateListenerState when the state or the watched set changes.
export const syncLog = sqliteTable("sync_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  text: text("text").notNull(),
  internal: integer("internal").notNull().default(0),
});
