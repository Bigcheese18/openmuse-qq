// Actions for this artifact. One file, one exported `Actions` map.
//
// The todos live in the `todos` table. `seedTodos` imports the 18 todos
// from the 2026-11-27 listener snapshot exactly once (only when the table
// is empty); after that every change goes through the CRUD actions below
// and is never overwritten by code.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, lt } from "drizzle-orm";
import * as schema from "./schema";

// --- Group names --------------------------------------------------------
// The listener's todos.json identifies groups by numeric QQ group id,
// and older imports stored that raw id as the row's group_name — the page
// then showed "来自：871157115", which tells the user nothing. A group id
// must NEVER reach the page as digits. Resolution order:
//   1. KNOWN_GROUP_NAMES — mappings the user stated outright.
//   2. The persisted group_names table — names the sync agent fetched
//      from OpenQQ's group list on ev during earlier syncs. Persisting
//      them makes resolution sticky: one sync that passes the full list
//      fixes every row for good, instead of each sync having to re-pass
//      a complete map before anything improves.
//   3. Names passed to importListenerTodos with the current batch.
//   4. Display fallback "QQ群" for a still-unresolved id (the stored id
//      is kept so a later sync can still resolve it) — never the digits.
const KNOWN_GROUP_NAMES: Record<string, string> = {
  "871157115": "模电群",
};

function isGroupId(s: string): boolean {
  return /^\d+$/.test(s.trim());
}

// Keeps only sane map entries (numeric id keys, non-empty non-numeric
// names) from a raw record.
function saneGroupEntries(
  extra: Record<string, string> | undefined,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [id, name] of Object.entries(extra ?? {})) {
    const cleanId = id.trim();
    const cleanName = name.trim();
    if (isGroupId(cleanId) && cleanName && !isGroupId(cleanName)) {
      out.push([cleanId, cleanName]);
    }
  }
  return out;
}

async function loadPersistedGroupNames(ctx: Ctx): Promise<Map<string, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.groupNames);
  return new Map(rows.map((r) => [r.groupId, r.name]));
}

// The full resolution map: built-in < persisted < freshly supplied.
async function buildGroupNameMap(
  ctx: Ctx,
  extra: Record<string, string> | undefined,
): Promise<Map<string, string>> {
  const map = new Map<string, string>(Object.entries(KNOWN_GROUP_NAMES));
  for (const [id, name] of await loadPersistedGroupNames(ctx)) {
    map.set(id, name);
  }
  for (const [id, name] of saneGroupEntries(extra)) {
    map.set(id, name);
  }
  return map;
}

// The group name to STORE for an incoming value: a known id becomes its
// name; an unknown id stays an id in storage (resolvable later) — the
// display layer below is what guarantees digits never render.
function storedGroupName(
  raw: string,
  nameMap: Map<string, string>,
): string {
  const value = raw.trim();
  if (isGroupId(value)) return nameMap.get(value) ?? value;
  return value;
}

// The group name to SHOW: never a pure numeric id. `nameMap` is the
// full resolution map (built-in + persisted + fresh); without one, only
// the built-in mappings apply and the rest fall back to "QQ群".
function displayGroupName(
  stored: string,
  nameMap?: Map<string, string>,
): string {
  const value = stored.trim();
  if (!value) return "";
  if (isGroupId(value)) {
    return nameMap?.get(value) ?? KNOWN_GROUP_NAMES[value] ?? "QQ群";
  }
  return value;
}

// The listener's created_at for a message: may arrive as an ISO string
// or epoch seconds/milliseconds depending on the export. Unparseable →
// null (the card simply shows no send time rather than a wrong one).
function parseCreatedAt(raw: string | number | null | undefined): Date | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const text = raw.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return parseCreatedAt(Number(text));
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d;
}

// The structured notice fields (stored as one JSON object in
// todos.fields). The sync agent extracts them under the fixed template
// in requestSync's judging rules; the card renders them as labeled
// rows instead of one long summary sentence. Every key is always
// present on the wire ("" = the notice didn't say) so the page never
// has to guess at the shape.
const fieldsShape = z.object({
  // The event's own date/time as display text ("12月9日–12月11日
  // 12:00–17:30"). due_date stays the ACTION deadline (the date the
  // countdown runs against); this is never used for the countdown.
  event_time: z.string(),
  reward: z.string(),
  location: z.string(),
  how_to_apply: z.string(),
  contacts: z.string(),
  warnings: z.string(),
});

type TodoFields = z.infer<typeof fieldsShape>;

const EMPTY_FIELDS: TodoFields = {
  event_time: "",
  reward: "",
  location: "",
  how_to_apply: "",
  contacts: "",
  warnings: "",
};

const FIELD_KEYS = Object.keys(EMPTY_FIELDS) as Array<keyof TodoFields>;

function parseFields(json: string): TodoFields {
  const out: TodoFields = { ...EMPTY_FIELDS };
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed !== null && typeof parsed === "object") {
      for (const key of FIELD_KEYS) {
        const value = (parsed as Record<string, unknown>)[key];
        if (typeof value === "string") out[key] = value;
      }
    }
  } catch {
    // A corrupt blob reads as "no fields" rather than breaking the list.
  }
  return out;
}

// Only the non-empty fields are stored, so "{}" stays the common case.
function serializeFields(fields: TodoFields): string {
  const out: Partial<TodoFields> = {};
  for (const key of FIELD_KEYS) {
    if (fields[key]) out[key] = fields[key];
  }
  return JSON.stringify(out);
}

const todoShape = z.object({
  id: z.number(),
  title: z.string(),
  detail: z.string(),
  fields: fieldsShape,
  due_date: z.string().nullable(),
  due_text: z.string(),
  due_time: z.string().nullable(),
  group_name: z.string(),
  tags: z.array(z.string()),
  status: z.enum(["open", "done", "past"]),
  in_calendar: z.boolean(),
  // The phone-calendar event's id once the agent has created it (null
  // for hand-added events). Removal deletes by this id directly.
  calendar_event_id: z.string().nullable(),
  // Real phone-calendar flow state: while the agent is creating or
  // deleting the actual calendar event in the background,
  // calendar_pending is true and calendar_op says which way it is
  // going (the card already shows the target state — the update is
  // optimistic — and rolls back if the operation fails). After a
  // failed attempt calendar_error carries the reason for the card.
  calendar_pending: z.boolean(),
  calendar_op: z.enum(["add", "remove"]).nullable(),
  calendar_error: z.string().nullable(),
  source: z.enum(["listener", "manual"]),
  sent_at: z.number().nullable(),
});

type TodoRow = typeof schema.todos.$inferSelect;

interface CalendarInfo {
  pending: boolean;
  op: "add" | "remove" | null;
  error: string | null;
}

const NO_CALENDAR_INFO: CalendarInfo = {
  pending: false,
  op: null,
  error: null,
};

function toTodo(
  row: TodoRow,
  nameMap?: Map<string, string>,
  cal: CalendarInfo = NO_CALENDAR_INFO,
): z.infer<typeof todoShape> {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tags);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    fields: parseFields(row.fields),
    due_date: row.dueDate,
    due_text: row.dueText,
    due_time: row.dueTime,
    group_name: displayGroupName(row.groupName, nameMap),
    tags,
    status: row.status,
    in_calendar: row.inCalendar === 1,
    calendar_event_id: row.calendarEventId ?? null,
    calendar_pending: cal.pending,
    calendar_op: cal.op,
    calendar_error: cal.error,
    source: row.source,
    sent_at: row.sentAt ? row.sentAt.getTime() : null,
  };
}

const okResponse = z.object({ ok: z.literal(true) });

// The page's Group shape (SPACE-UI.md §3), normalized from the raw
// data/groups.json entries cached in listener_state.
const groupShape = z.object({
  id: z.string(),
  name: z.string(),
  memberCount: z.number().nullable(),
  watched: z.boolean(),
  lastMessageAt: z.string().nullable(),
});

// --- Duplicate detection for listener imports -------------------------
// The listener's todos.json holds raw message fragments: long unedited
// titles and numeric group ids. The rows already on the page are the
// curated versions of the SAME notices (short titles, named groups), so
// an exact title+date+group key almost never matches and a sync used to
// re-add every old notice as a fresh "open" todo, burying the user's
// checked-off and edited rows under duplicates. Matching is therefore
// similarity-based: normalized-title bigram overlap plus due-date
// proximity. A sync must only ever ADD genuinely new notices — anything
// that looks like a notice already on the page is skipped, and existing
// rows are never touched.

function normalizeTitle(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

// Overlap coefficient of the two titles' bigram sets (shared bigrams over
// the smaller set), 0..1. Containment of one normalized title in the
// other counts as a perfect match.
function titleSimilarity(a: string, b: string): number {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length >= 6 && nb.length >= 6 && (na.includes(nb) || nb.includes(na)))
    return 1;
  const ba = bigrams(na);
  const bb = bigrams(nb);
  const smaller = ba.size <= bb.size ? ba : bb;
  const larger = ba.size <= bb.size ? bb : ba;
  if (smaller.size === 0) return 0;
  let shared = 0;
  for (const g of smaller) if (larger.has(g)) shared += 1;
  return shared / smaller.size;
}

function dateDiffDays(a: string, b: string): number {
  const ms = Math.abs(
    new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime(),
  );
  return Math.round(ms / 86_400_000);
}

type NoticeLike = { title: string; dueDate: string | null };

// True when `incoming` is the same notice as `existing`. The thresholds
// are tuned so successive homeworks ("模电第2次作业" vs "模电第3次作业",
// bigram overlap 0.67 but due three weeks apart) stay distinct, while a
// raw fragment of an already-tracked notice (same due date, or one day
// off because the agent read "下周四" loosely) is caught.
function isSameNotice(incoming: NoticeLike, existing: NoticeLike): boolean {
  const sim = titleSimilarity(incoming.title, existing.title);
  if (sim >= 0.999) return true;
  if (sim < 0.55) return false;
  if (incoming.dueDate && existing.dueDate) {
    return dateDiffDays(incoming.dueDate, existing.dueDate) <= 1;
  }
  // One or both sides have no fixed date: title similarity alone decides.
  return true;
}

// --- Summarization ------------------------------------------------------
// What the listener extracts is raw message text: whole sentences with
// @全体成员, links and [图片] markers. Pasted in as a title, a fragment
// like that tells the user nothing ("这我知道个什么呀"). So every
// listener item is summarized server-side before it lands on the page:
// a short title that says what the todo actually is, a one-line detail
// carrying the key facts from the original (who sent it, what to hand
// in, links kept verbatim), and 1–3 tags. Summarizing BEFORE the
// similarity dedupe also makes dedupe far more reliable — a summarized
// "模电第二次作业补交" matches the curated row of the same name, while
// the raw fragment never did. If inference is unavailable the import
// still lands, with a mechanically cleaned-up fragment as the fallback.

const fragmentSummaryBatch = z.object({
  items: z.array(
    z.object({
      title: z.string().trim().min(1).max(40),
      detail: z.string().trim().max(300),
      tags: z.array(z.string().trim().min(1).max(12)).max(3),
    }),
  ),
});

type FragmentInput = { raw: string; groupName: string; dueText: string };
type FragmentSummary = { title: string; detail: string; tags: string[] };

function cleanFragmentFallback(raw: string): FragmentSummary {
  const urlMatch = raw.match(/https?:\/\/\S+/);
  const url = urlMatch ? urlMatch[0] : null;
  const text = raw
    .replace(/@全体成员/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*\[图片\]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    title: text.length > 30 ? `${text.slice(0, 30)}…` : text || "群通知",
    detail: url ? `原文链接：${url}` : "",
    tags: [],
  };
}

async function summarizeFragments(
  ctx: Ctx,
  inputs: FragmentInput[],
): Promise<FragmentSummary[]> {
  if (inputs.length === 0) return [];
  const fallback = inputs.map((i) => cleanFragmentFallback(i.raw));
  try {
    const lines = inputs.map(
      (inp, i) =>
        `${i + 1}. [来自：${inp.groupName || "未知群"}${inp.dueText ? `；截止：${inp.dueText}` : ""}] ${inp.raw}`,
    );
    const result = await ctx.inference.complete(
      [
        "你是待办整理助手。下面是大学班级、课程 QQ 群里抓到的原始通知片段，每条一行、带编号。请把每条总结成一条待办，按编号一一对应输出，条数必须和输入完全一致。",
        "title：不超过 18 个字的简短标题，点明这条待办到底是什么事（例如「模电第二次作业补交」「合唱排练报名表填写」「大创项目报名」）。不要照抄原句，不要带 @全体成员、链接、[图片] 这类字样。",
        "detail：用一句话补上原文里的关键信息——谁发的、要做什么、交到哪、有什么注意事项；原文里有链接就原样保留在 detail 里。原文没提到的信息不要编。",
        "tags：1 到 3 个短标签，例如 作业、报名、填表、活动、缴费、材料。",
        "「来自」后面如果是一串纯数字，那是群编号，不是人名，不要把它写进 detail 里当成发送者。",
        "只依据原文总结；原文实在看不出是什么事时，title 就写原文能确定的最具体的说法。",
        "",
        ...lines,
      ].join("\n"),
      { schema: fragmentSummaryBatch, timeout_secs: 90 },
    );
    if (result.items.length !== inputs.length) return fallback;
    return result.items.map((s, i) => {
      const fb = fallback[i];
      const inp = inputs[i];
      let detail = s.detail || (fb ? fb.detail : "");
      // A numeric groupName is a group id, not a person. The prompt
      // already says so, but enforce it mechanically too: never let
      // "871157115提醒，…" stand as if the number sent the notice.
      if (inp && /^\d+$/.test(inp.groupName)) {
        detail = detail.replace(
          new RegExp(`${inp.groupName}(提醒|通知|分享了|发布|说)`, "g"),
          "群里$1",
        );
      }
      return {
        title: s.title,
        detail,
        tags: s.tags,
      };
    });
  } catch {
    return fallback;
  }
}

// --- Semantic fragment→row pairing --------------------------------------
// Title similarity alone under-matches in both directions: the page
// holds summarized titles while the listener file holds raw fragments,
// and a re-summarized fragment often drifts just enough ("魏老师作业
// 打印提交" vs the stored "魏老师的作业（本周）", bigram overlap 0.43)
// to fall under the dedupe gate. Left alone, such a fragment is either
// skipped without its send time ever landing, or — worse — inserted as
// a duplicate of a notice the page already has. So fragments that
// similarity cannot settle get a semantic pairing pass: the model
// matches each one to the page row that is the same notice. Pairing is
// conservative by instruction (same notice only, never merely the same
// kind — successive homeworks stay distinct), each fragment and each
// row pair at most once. On any inference failure the pass simply pairs
// nothing and the caller falls back to the similarity verdict.

const fragmentPairing = z.object({
  pairs: z.array(
    z.object({
      item: z.number().int().min(0),
      rowId: z.number().int(),
    }),
  ),
});

type PairingFragment = { raw: string; groupName: string; dueText: string };
type PairingRow = {
  id: number;
  title: string;
  detail: string;
  groupName: string;
  dueText: string;
};

async function pairFragmentsToRows(
  ctx: Ctx,
  items: PairingFragment[],
  rows: PairingRow[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (items.length === 0 || rows.length === 0) return out;
  try {
    const lines = [
      "你在把 QQ 群通知原文片段和页面上已有的待办条目配对：每条片段都是某一条待办的原始群消息。判断片段和条目说的是不是同一件事（同一项作业、同一场报名、同一份材料……），片段编号从 0 开始。",
      "只配对有把握的：必须是同一件事，只是同类但不是同一件的不要配（例如「模电第2次作业」和「模电第3次作业」是两件事）。拿不准就不要配，漏配比错配好。",
      "每个片段最多配一条条目，每条条目最多被一个片段配中。",
      "",
      "片段：",
      ...items.map(
        (it, i) =>
          `${i}. [群：${it.groupName || "未知"}${it.dueText ? `；截止：${it.dueText}` : ""}] ${it.raw}`,
      ),
      "",
      "条目：",
      ...rows.map(
        (r) =>
          `id=${r.id} [群：${r.groupName || "未知"}${r.dueText ? `；截止：${r.dueText}` : ""}] ${r.title}${r.detail ? `——${r.detail}` : ""}`,
      ),
    ];
    const result = await ctx.inference.complete(lines.join("\n"), {
      schema: fragmentPairing,
      timeout_secs: 90,
    });
    const rowIds = new Set(rows.map((r) => r.id));
    const usedRows = new Set<number>();
    for (const p of result.pairs) {
      if (p.item >= items.length || out.has(p.item)) continue;
      if (!rowIds.has(p.rowId) || usedRows.has(p.rowId)) continue;
      out.set(p.item, p.rowId);
      usedRows.add(p.rowId);
    }
  } catch {
    return out;
  }
  return out;
}

// --- Duplicate-row detection for the repair pass ------------------------
// Title similarity misses same-notice pairs whose two summaries were
// worded differently （提交历史活动导入材料 vs 提交纸质版签字材料 — same
// group, same link in the detail, bigram overlap 0.25). One conservative
// inference call over the surviving rows finds them: it returns
// [duplicateId, keepId] pairs where keepId is always the OLDER row.
// Same-notice only, never merely same-kind; on any failure it returns
// nothing and the repair keeps every row.

const duplicateRowPairs = z.object({
  pairs: z.array(
    z.object({
      duplicateId: z.number().int(),
      keepId: z.number().int(),
    }),
  ),
});

type DupCandidateRow = {
  id: number;
  title: string;
  detail: string;
  groupName: string;
  dueText: string;
};

async function findDuplicateRowPairs(
  ctx: Ctx,
  rows: DupCandidateRow[],
): Promise<Array<[number, number]>> {
  const out: Array<[number, number]> = [];
  if (rows.length < 2) return out;
  try {
    const lines = [
      "下面是待办页面上的条目，每条带 id。有些条目其实是同一条群通知被重复收录了两次，只是两次的标题总结措辞不同。请找出这些重复对：同一件事（同一项作业、同一份材料、同一场报名……）出现了两条。",
      "只报有把握的：必须是同一件事，只是同类但不是同一件的不要报（例如「模电第2次作业」和「模电第3次作业」是两件事；不同日期的同名作业也不要报）。细节里的链接相同、群相同、内容指向同一件事，才算重复。拿不准就不要报，漏报比错报好。",
      "每对里 duplicateId 填较新的那条（id 较大），keepId 填较老的那条（id 较小）。每条最多出现在一个对里。",
      "",
      "条目：",
      ...rows.map(
        (r) =>
          `id=${r.id} [群：${r.groupName || "未知"}${r.dueText ? `；截止：${r.dueText}` : ""}] ${r.title}${r.detail ? `——${r.detail}` : ""}`,
      ),
    ];
    const result = await ctx.inference.complete(lines.join("\n"), {
      schema: duplicateRowPairs,
      timeout_secs: 90,
    });
    const ids = new Set(rows.map((r) => r.id));
    const used = new Set<number>();
    for (const p of result.pairs) {
      if (p.duplicateId === p.keepId) continue;
      if (!ids.has(p.duplicateId) || !ids.has(p.keepId)) continue;
      if (used.has(p.duplicateId) || used.has(p.keepId)) continue;
      // The kept row must be the older one regardless of what the
      // model returned.
      const keepId = Math.min(p.duplicateId, p.keepId);
      const dupId = Math.max(p.duplicateId, p.keepId);
      used.add(dupId);
      used.add(keepId);
      out.push([dupId, keepId]);
    }
  } catch {
    return out;
  }
  return out;
}

function todayInShanghai(): string {  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// --- Run log ------------------------------------------------------------
// The backend's own log (SPACE-UI.md: listsynclog). Entries are written
// by the actions themselves at the moments the doc names: a sync
// completing (importListenerTodos), the watch list changing and the
// listener state changing (both detected in updateListenerState, where
// the freshly read ev state lands). Pruned to the newest 200 rows.

async function appendSyncLog(
  ctx: Ctx,
  text: string,
  internal = false,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.syncLog).values({
    text,
    internal: internal ? 1 : 0,
  });
  const rows = await db
    .select({ id: schema.syncLog.id })
    .from(schema.syncLog)
    .orderBy(desc(schema.syncLog.id))
    .limit(1)
    .offset(200);
  const cutoff = rows[0];
  if (cutoff) {
    // Ids are monotonic: everything at or below the 201st newest goes.
    await db
      .delete(schema.syncLog)
      .where(lt(schema.syncLog.id, cutoff.id + 1));
  }
}

// --- Listener state cache ------------------------------------------------
// The page's optional panels (listener status, group picker, run log)
// read state that lives on the ev box (openmuse-qq's data/status.json
// and data/groups.json). The backend cannot reach ev, so the sync agent
// carries the files' contents in through updateListenerState and the
// read actions serve this cache. Host is whatever the agent reports
// ("ev" for this deployment).

type ListenerStateRow = typeof schema.listenerState.$inferSelect;

async function readListenerState(ctx: Ctx): Promise<ListenerStateRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.listenerState)
    .where(eq(schema.listenerState.id, 1))
    .limit(1);
  return rows[0] ?? null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function parseJsonArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// The watched group ids inside a raw groups array (entries shaped like
// data/groups.json items: { id, watched, … }).
function watchedIdsOf(groups: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const g of groups) {
    if (g === null || typeof g !== "object") continue;
    const rec = g as Record<string, unknown>;
    if (rec.watched === true && rec.id !== undefined && rec.id !== null) {
      out.add(String(rec.id));
    }
  }
  return out;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

// Normalizes one raw groups.json entry into the page's Group shape
// (SPACE-UI.md §3). Returns null for entries without a usable id.
function normalizeGroup(raw: unknown): {
  id: string;
  name: string;
  memberCount: number | null;
  watched: boolean;
  lastMessageAt: string | null;
} | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (rec.id === undefined || rec.id === null || String(rec.id) === "") {
    return null;
  }
  return {
    id: String(rec.id),
    name: typeof rec.name === "string" ? rec.name : "",
    memberCount:
      typeof rec.memberCount === "number" && Number.isFinite(rec.memberCount)
        ? Math.trunc(rec.memberCount)
        : null,
    watched: rec.watched === true,
    lastMessageAt:
      typeof rec.lastMessageAt === "string" ? rec.lastMessageAt : null,
  };
}

// --- Listener refresh -------------------------------------------------
// The page cannot reach the QQ listener (it runs on the user's InstaBox
// ev box with no public endpoint), so a refresh works like this:
// requestSync marks the sync row "running" and spawns the user's own
// agent, which reads the new messages on ev and imports the todos it
// judged from them. The import dedupes against existing rows and never
// touches rows the user edited, checked off, or added by hand.
//
// Since 2026-11-29 the sync follows the route the user picked in
// openmuse-qq's docs/SPACE.md —「读取全部新消息（推荐）」— instead of
// importing the listener's keyword-filtered data/todos.json: the agent
// runs `node src/main.mjs new --since <cursor> --text` on ev, which
// returns EVERY message since the stored cursor (the listener no longer
// pre-filters anything), and the agent itself judges message by message
// which ones are notices / homework / activities and summarizes them
// into todos — so a notice the keyword rules would miss (a spaced date
// like「12 月 2 日」, a screenshot-only announcement, 课设/实训 wording)
// is still caught. Consecutive messages from one sender about one thing
// merge into a single todo, and relative dates（下周三）resolve against
// the day the message was SENT. The read's new cursor comes back with
// the import (importJudgedTodos) and is stored on the sync_state row,
// so the next sync continues exactly where this one stopped; the cursor
// only ever advances when an import actually lands.
//
// Extraction template (2026-11-29, user: the old cards took the EVENT
// date as the deadline — 青春集市 showed 12/9 while the real action
// node was 交材料 by 12/3 — and crammed time/materials/credits/QQ group
// into one unreadable sentence, dropping the registration platform,
// contacts and prohibitions, and keeping forwarding prefixes): the
// judging rules in requestSync now split a notice's time points
// (action deadline → dueDate/countdown; event time → fields.event_time),
// denoise (forwarding prefixes, greetings, filler), convert notices
// addressed to 学院负责人 into the action a student takes, and fill a
// fixed field template (event_time / reward / location / how_to_apply /
// contacts / warnings in todos.fields) that the card renders as
// labeled, folded rows instead of one long detail sentence.

const STALE_RUNNING_MS = 10 * 60 * 1000;

async function readSyncState(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.id, 1))
    .limit(1);
  return rows[0] ?? null;
}

const syncStatusResponse = z.object({
  status: z.enum(["idle", "running"]),
  requestedAt: z.number().nullable(),
  lastSyncedAt: z.number().nullable(),
  lastAdded: z.number().nullable(),
  lastError: z.string().nullable(),
  // The stored openmuse-qq message cursor (see schema.ts): the next
  // full-message sync continues from here. Null before the first one.
  messageCursor: z.string().nullable(),
});

type SyncStatus = z.infer<typeof syncStatusResponse>;

type SyncStateRow = typeof schema.syncState.$inferSelect;

function toSyncStatus(row: SyncStateRow | null): SyncStatus {
  if (!row) {
    return {
      status: "idle",
      requestedAt: null,
      lastSyncedAt: null,
      lastAdded: null,
      lastError: null,
      messageCursor: null,
    };
  }
  // A refresh that never reported back (agent died, ev unreachable) must
  // not wedge the button forever: after 10 minutes it counts as idle.
  const stale =
    row.status === "running" &&
    row.requestedAt !== null &&
    Date.now() - row.requestedAt.getTime() > STALE_RUNNING_MS;
  return {
    status: stale ? "idle" : row.status,
    requestedAt: row.requestedAt ? row.requestedAt.getTime() : null,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.getTime() : null,
    lastAdded: row.lastAdded,
    lastError: stale
      ? (row.lastError ?? "上次更新没完成，请再试一次。")
      : row.lastError,
    messageCursor: row.messageCursor ?? null,
  };
}

async function markSyncRunning(ctx: Ctx): Promise<SyncStatus> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const existing = await readSyncState(ctx);
  if (existing) {
    await db
      .update(schema.syncState)
      .set({ status: "running", requestedAt: now, lastError: null })
      .where(eq(schema.syncState.id, 1));
  } else {
    await db.insert(schema.syncState).values({
      id: 1,
      status: "running",
      requestedAt: now,
    });
  }
  return toSyncStatus(await readSyncState(ctx));
}

// --- Real phone-calendar flow ------------------------------------------
// The 加入日历 button must put a REAL event on the user's phone
// calendar, not just flip a flag. The backend cannot reach the phone
// calendar either, so — exactly like the listener refresh and the
// watch-list save — requestCalendar records a pending row in
// calendar_state and spawns the user's own agent; the agent creates or
// deletes the event on the phone calendar and reports back through
// confirmCalendar. Only a successful report flips todos.in_calendar
// in storage; a failure leaves the stored flag untouched and stores
// the reason on the calendar_state row so the card can show it. The
// PAGE, however, is optimistic: it shows the target state the moment
// the tap lands and rolls back when a failure lands — display first,
// truth enforced by the rollback, never a fake success. A successful
// add also stores the created event's id (todos.calendar_event_id),
// so a later removal deletes by id with no title search at all.
//
// A pending operation that gets no report within
// CALENDAR_TIMEOUT_MS is judged dead — waiting longer never healed
// one (the spawned task dies silently: no error, no report, and the
// old 10-minute display-only stale rule left the user staring at
// 同步中 for minutes with nothing recorded anywhere). The judgment
// is MATERIALIZED, not just computed for display: the next read of
// calendar state (loadCalendarInfo is the single choke point — the
// page's poller hits getCalendarState every second or two, so this
// fires within a poll of the deadline) flips the row to failed with
// the timeout reason AND writes a run-log line recording the tap,
// the wait and the missing report, so the next silent death is
// visible in the log instead of invisible. The row keeps its
// original requestedAt, and confirmCalendar still honors a LATE
// report that answers a timed-out row (the task was merely slow):
// it settles the flag for real and the log line says it was late.
// A genuinely dead task never reports, so the timeout stands.

const CALENDAR_TIMEOUT_MS = 60 * 1000;
const CALENDAR_TIMEOUT_ERROR =
  "等了 1 分钟没有回音（处理任务可能中途停了），请再试一次";

async function loadCalendarInfo(
  ctx: Ctx,
): Promise<Map<number, CalendarInfo>> {
  // Settle any spawned agent task that has died since the last read
  // BEFORE serving calendar state: a dead task's pending operations
  // are failed by refreshAgentTasks itself, so the poller sees the
  // verdict on this very read instead of at the 60-second backstop.
  await refreshAgentTasks(ctx);
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.calendarState);
  const now = Date.now();
  // Materialize timed-out pending rows before serving any state:
  // flip to failed with the timeout reason (requestedAt preserved —
  // a late report's elapsed time is computed from it) and log the
  // death with the wait it got. Runs at most once per operation:
  // afterwards the row is failed, not pending, so later reads skip it.
  const stale = rows.filter(
    (r) =>
      r.state === "pending" &&
      r.requestedAt !== null &&
      now - r.requestedAt.getTime() > CALENDAR_TIMEOUT_MS,
  );
  if (stale.length > 0) {
    const titleRows = await db
      .select({ id: schema.todos.id, title: schema.todos.title })
      .from(schema.todos);
    const titles = new Map(titleRows.map((t) => [t.id, t.title]));
    for (const row of stale) {
      const requestedAt = row.requestedAt;
      if (!requestedAt) continue;
      const waitedSecs = Math.max(
        0,
        Math.round((now - requestedAt.getTime()) / 1000),
      );
      await db
        .update(schema.calendarState)
        .set({ state: "failed", error: CALENDAR_TIMEOUT_ERROR })
        .where(eq(schema.calendarState.todoId, row.todoId));
      await appendSyncLog(
        ctx,
        `${row.op === "add" ? "加入" : "移出"}手机日历超时：${titles.get(row.todoId) ?? `#${row.todoId}`}（等了 ${waitedSecs} 秒一直没有回报，已按失败处理）`,
      );
      row.state = "failed";
      row.error = CALENDAR_TIMEOUT_ERROR;
    }
  }
  const out = new Map<number, CalendarInfo>();
  for (const row of rows) {
    out.set(row.todoId, {
      pending: row.state === "pending",
      op: row.op,
      error: row.state === "failed" ? (row.error ?? "日历操作没完成") : null,
    });
  }
  return out;
}

async function calendarInfoFor(
  ctx: Ctx,
  todoId: number,
): Promise<CalendarInfo> {
  const map = await loadCalendarInfo(ctx);
  return map.get(todoId) ?? NO_CALENDAR_INFO;
}

async function setCalendarPending(
  ctx: Ctx,
  todoId: number,
  op: "add" | "remove",
  // Who will work this operation: "dedicated" when requestCalendar
  // spawns a task for it alone (the standby agent must never steal
  // it), null when a waiting standby agent is expected to claim it
  // through pollAgentCommands. A fresh request always resets any
  // previous claim.
  claimedBy: string | null = null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const claim = { claimedAt: claimedBy ? now : null, claimedBy };
  await db
    .insert(schema.calendarState)
    .values({ todoId, op, state: "pending", error: null, requestedAt: now, ...claim })
    .onConflictDoUpdate({
      target: schema.calendarState.todoId,
      set: { op, state: "pending", error: null, requestedAt: now, ...claim },
    });
}

async function setCalendarFailed(
  ctx: Ctx,
  todoId: number,
  op: "add" | "remove",
  error: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.calendarState)
    .values({ todoId, op, state: "failed", error, requestedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.calendarState.todoId,
      set: { op, state: "failed", error, requestedAt: new Date() },
    });
}

async function clearCalendarState(ctx: Ctx, todoId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .delete(schema.calendarState)
    .where(eq(schema.calendarState.todoId, todoId));
}

// --- Agent task tracking + the standby agent -----------------------------
// Every spawn now goes through spawnAndRecord, which keeps the daemon
// handle spawnTask returns (taskId/agentId) in agent_tasks instead of
// throwing it away. refreshAgentTasks polls ctx.agent.status() for the
// active rows (throttled, and hooked into loadCalendarInfo plus the
// agent-status actions, so it runs on the page's normal polls) and
// settles each row done / failed / lost. A death is no longer silent:
// settleAgentTask immediately gives whatever the task was working on
// a verdict — a still-pending calendar operation is failed with the
// reason on its card (the 60-second timeout in loadCalendarInfo stays
// as the backstop for a task the daemon still calls "running"), a
// still-running sync is closed with an error, and every verdict is
// written to the run log. A spawn the daemon refuses outright
// (result.ok === false, previously ignored) is recorded failed at
// once and the caller fails fast.
//
// The standby agent is the user's answer to the cold start: the page
// calls warmUpAgent the moment it opens, which spawns ONE standby
// task whose whole job is to boot and then poll pollAgentCommands
// every few seconds for about three minutes. Each poll renews its
// heartbeat (agent_tasks.last_poll_at); while the polls are fresh
// (≤ 25 s) the standby counts as WAITING, and requestCalendar /
// requestCalendarBatch then record their pending operation and spawn
// NOTHING — the standby claims the operation on its next poll and
// executes it with the exact prompt a dedicated task would have got,
// so the tap is picked up by an agent that is already awake. When no
// standby is waiting, a tap spawns a dedicated task exactly as before
// and the operation is claimed "dedicated" so the standby can never
// double-work it. Claims by a standby go stale after 45 s, so a dead
// standby's claimed operations can be picked up again. Only the
// newest standby's token is honored: an older standby that polls with
// a superseded token is told stand=false and ends its shift, so two
// standbys never fight over the same operation. When a standby's
// shift ends, the still-open page warms a fresh one (getAgentStatus
// reports idle, the client re-calls warmUpAgent), so an agent is
// effectively always on duty while the page is open.

type AgentTaskRow = typeof schema.agentTasks.$inferSelect;

interface AgentTaskMeta {
  kind: "standby" | "calendar" | "calendar-batch" | "sync" | "watch-save";
  label: string;
  todoId?: number | null;
  todoIds?: number[] | null;
  op?: "add" | "remove" | null;
  token?: string | null;
  expectsAction?: string | null;
}

const STANDBY_POLL_FRESH_MS = 25 * 1000;
const STANDBY_RESPAWN_GUARD_MS = 20 * 1000;
const STANDBY_DEAD_MS = 3 * 60 * 1000;
const CLAIM_STALE_MS = 45 * 1000;
const TASK_GIVE_UP_MS = 30 * 60 * 1000;
const TASK_REFRESH_THROTTLE_MS = 2000;

let lastTaskRefreshAt = 0;

async function recordAgentTask(
  ctx: Ctx,
  meta: AgentTaskMeta & {
    taskId?: string | null;
    agentId?: string | null;
    status?: "active" | "failed";
    detail?: string | null;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const failed = meta.status === "failed";
  await db.insert(schema.agentTasks).values({
    kind: meta.kind,
    taskId: meta.taskId ?? null,
    agentId: meta.agentId ?? null,
    todoId: meta.todoId ?? null,
    todoIds: meta.todoIds ? JSON.stringify(meta.todoIds) : null,
    op: meta.op ?? null,
    token: meta.token ?? null,
    expectsAction: meta.expectsAction ?? null,
    label: meta.label,
    status: failed ? "failed" : "active",
    detail: meta.detail ?? null,
    endedAt: failed ? new Date() : null,
  });
}

// Spawns a task and records it. Returns false when the spawn did not
// start (threw, or the daemon refused it) — the caller then runs its
// existing "任务没启动起来" failure path.
async function spawnAndRecord(
  ctx: Ctx,
  message: string,
  meta: AgentTaskMeta,
): Promise<boolean> {
  let result: Awaited<ReturnType<Ctx["agent"]["spawnTask"]>>;
  try {
    result = await ctx.agent.spawnTask(
      message,
      meta.expectsAction ? { expectsAction: meta.expectsAction } : undefined,
    );
  } catch {
    await recordAgentTask(ctx, {
      ...meta,
      status: "failed",
      detail: "任务没启动起来",
    });
    return false;
  }
  if (!result.ok) {
    await recordAgentTask(ctx, {
      ...meta,
      status: "failed",
      detail: result.error,
    });
    return false;
  }
  await recordAgentTask(ctx, {
    ...meta,
    taskId: result.taskId,
    agentId: result.agentId,
  });
  return true;
}

// Fails one still-pending calendar operation because the task working
// on it died. The card error deliberately differs from
// CALENDAR_TIMEOUT_ERROR: a dead task will never report late, so
// confirmCalendar must not treat this as a late-reportable timeout.
async function failPendingCalendarOp(
  ctx: Ctx,
  todoId: number,
  cardError: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.calendarState)
    .where(eq(schema.calendarState.todoId, todoId))
    .limit(1);
  const st = rows[0];
  if (!st || st.state !== "pending") return;
  await setCalendarFailed(ctx, todoId, st.op, cardError);
  const todoRows = await db
    .select({ title: schema.todos.title })
    .from(schema.todos)
    .where(eq(schema.todos.id, todoId))
    .limit(1);
  const title = todoRows[0]?.title ?? `#${todoId}`;
  await appendSyncLog(
    ctx,
    `${st.op === "add" ? "加入" : "移出"}手机日历没完成：${title}（处理任务中途停了）`,
  );
}

async function settleAgentTask(
  ctx: Ctx,
  row: AgentTaskRow,
  status: "done" | "failed" | "lost",
  detail: string | null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.agentTasks)
    .set({ status, endedAt: new Date(), detail })
    .where(eq(schema.agentTasks.id, row.id));
  if (status === "done") return;
  // The task died (or ended without doing its report-back): give
  // whatever it was working on a verdict now.
  const cardError = "处理任务中途停了，请再试一次";
  if (row.kind === "calendar" && row.todoId !== null) {
    await failPendingCalendarOp(ctx, row.todoId, cardError);
  } else if (row.kind === "calendar-batch" && row.todoIds) {
    let ids: number[] = [];
    try {
      const parsed: unknown = JSON.parse(row.todoIds);
      if (Array.isArray(parsed)) {
        ids = parsed.filter((x): x is number => typeof x === "number");
      }
    } catch {
      ids = [];
    }
    for (const id of ids) {
      await failPendingCalendarOp(ctx, id, cardError);
    }
  } else if (row.kind === "sync") {
    // Close the sync only if it is still the run this task was
    // spawned for (requested just before the spawn, never landed).
    const state = await readSyncState(ctx);
    if (
      state &&
      state.status === "running" &&
      state.requestedAt !== null &&
      Math.abs(state.requestedAt.getTime() - row.startedAt.getTime()) <
        60 * 1000 &&
      (state.lastSyncedAt === null ||
        state.lastSyncedAt.getTime() < state.requestedAt.getTime())
    ) {
      await db
        .update(schema.syncState)
        .set({ status: "idle", lastError: "同步任务中途停了，请再试一次" })
        .where(eq(schema.syncState.id, 1));
      await appendSyncLog(ctx, "同步没完成：处理任务中途停了");
    }
  } else if (row.kind === "watch-save") {
    await appendSyncLog(ctx, "读取名单应用没完成：处理任务中途停了", true);
  }
}

async function refreshAgentTasks(ctx: Ctx): Promise<void> {
  const now = Date.now();
  if (now - lastTaskRefreshAt < TASK_REFRESH_THROTTLE_MS) return;
  lastTaskRefreshAt = now;
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.agentTasks)
      .where(eq(schema.agentTasks.status, "active"));
    for (const row of rows) {
      if (!row.taskId) continue;
      // A standby lives on its heartbeat, not on the daemon's word:
      // three minutes without a poll means it is gone even if the
      // daemon still calls it running.
      if (row.kind === "standby") {
        const lastBeat = row.lastPollAt ?? row.startedAt;
        if (now - lastBeat.getTime() > STANDBY_DEAD_MS) {
          await settleAgentTask(
            ctx,
            row,
            "lost",
            row.lastPollAt ? "待命助手失去心跳" : "待命助手没能就位",
          );
          continue;
        }
      }
      if (now - row.startedAt.getTime() > TASK_GIVE_UP_MS) {
        await settleAgentTask(ctx, row, "lost", "任务超时未结束");
        continue;
      }
      let st: Awaited<ReturnType<Ctx["agent"]["status"]>>;
      try {
        st = await ctx.agent.status(row.taskId);
      } catch {
        continue;
      }
      if (st.status === "queued" || st.status === "running") continue;
      if (st.status === "not_found") {
        await settleAgentTask(ctx, row, "lost", "任务找不到了（可能中途停了）");
      } else if (st.status === "failed") {
        await settleAgentTask(
          ctx,
          row,
          "failed",
          st.failureReason ?? st.statusMessage ?? "任务失败",
        );
      } else if (row.expectsAction && st.returnContractStatus === "unsatisfied") {
        await settleAgentTask(
          ctx,
          row,
          "failed",
          st.finalResponse ?? "任务结束了但没有回报",
        );
      } else {
        await settleAgentTask(ctx, row, "done", null);
      }
    }
  } catch {
    // Task tracking must never break the read paths that trigger it.
  }
}

async function latestStandbyTask(ctx: Ctx): Promise<AgentTaskRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.agentTasks)
    .where(eq(schema.agentTasks.kind, "standby"))
    .orderBy(desc(schema.agentTasks.id))
    .limit(1);
  return rows[0] ?? null;
}

// A standby is WAITING — commands can be handed to it — only while
// its polls are fresh. A standby that is still booting (spawned, no
// poll yet) does not count: a tap then pays its own cold start rather
// than betting on a boot that might never land.
function standbyIsWaiting(row: AgentTaskRow | null, now: number): boolean {
  return (
    row !== null &&
    row.status === "active" &&
    row.lastPollAt !== null &&
    now - row.lastPollAt.getTime() <= STANDBY_POLL_FRESH_MS
  );
}

const agentStatusResponse = z.object({
  state: z.enum(["idle", "starting", "ready", "busy"]),
  readyAt: z.number().nullable(),
  activeLabel: z.string().nullable(),
});

type AgentStatusView = z.infer<typeof agentStatusResponse>;

async function agentStatusView(ctx: Ctx): Promise<AgentStatusView> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const active = await db
    .select()
    .from(schema.agentTasks)
    .where(eq(schema.agentTasks.status, "active"));
  const cal = active.find(
    (t) => t.kind === "calendar" || t.kind === "calendar-batch",
  );
  if (cal) return { state: "busy", readyAt: null, activeLabel: cal.label };
  const standby = active.find((t) => t.kind === "standby");
  if (standby) {
    if (standbyIsWaiting(standby, now)) {
      return {
        state: "ready",
        readyAt: standby.lastPollAt ? standby.lastPollAt.getTime() : null,
        activeLabel: null,
      };
    }
    return { state: "starting", readyAt: null, activeLabel: null };
  }
  const other = active[0];
  if (other) return { state: "busy", readyAt: null, activeLabel: other.label };
  return { state: "idle", readyAt: null, activeLabel: null };
}

// The standby agent's whole assignment: be awake, poll for commands,
// execute what arrives. The calendar work itself is NOT described
// here — each claimed operation arrives with its own complete prompt
// (calendarTaskPrompt), so the rules live in exactly one place.
function standbyTaskPrompt(token: string): string {
  return [
    "待命任务：你是「QQ群待办监听」页面（web artifact slug: qqqun-dai-ban-jian-ting-2）的待命助手。用户刚打开页面，你现在冷启动就位；接下来大约 3 分钟里，他随时可能点页面上的按钮下命令（把待办加入或移出手机日历）。不要读记忆、不要翻技能文档、不要自己规划、不要写汇报文字，只按下面的循环待命：",
    "",
    `1. 立刻调 pollAgentCommands，参数 token="${token}"。它返回 { stand, ops }。`,
    "2. stand=false：你已经被新的待命助手接班了，立刻结束任务，什么都不要再做。",
    "3. ops 里每条是一个日历命令，自带完整的执行文案（参数、建/删的规矩、回报方式全写在里面）：逐条严格按文案执行，一条做完再下一条。执行时不要读记忆、不要翻文档，文案给的参数已给全。",
    "4. ops 为空：用 exec 运行 sleep 5 等 5 秒，然后回到第 1 步继续 poll。",
    `5. 累计 poll 大约 35 次后（约 3 分钟），调 agentStandbyDone，参数 token="${token}"，然后结束任务。`,
    "",
    "除了 ops 文案里要求的日历操作和 confirmCalendar 回报，不要动用户的任何其他东西。",
  ].join("\n");
}

// The task text for the agent that does the real calendar work. The
// rules are the user's own calendar rules: only the due day itself
// (never an advance copy), no advance reminder on the event, a timed
// event only when the todo carries a real deadline time, all-day
// otherwise, and never a duplicate of a same-title event.
//
// This is a fixed pipeline with every parameter known at tap time, so
// the prompt hands the agent the complete parameters and the exact
// calls to make — no planning, no exploration. The fast paths carry
// NO searches at all:
//   - Add: create directly. The create call returning success plus an
//     event_id IS the proof the event exists; the id is stored on the
//     todo via confirmCalendar. (The old "search again to verify"
//     step is gone for the same reason: a returned event_id cannot be
//     a false success.)
//   - Remove with a stored event id: delete by that id directly. The
//     delete call returning success IS the proof it is gone, and an
//     id can never hit a different same-title event.
// The title-search path survives ONLY as the fallback for events that
// have no stored id (the user added them to the phone calendar by
// hand): search the WHOLE calendar by exact title — never just the
// due date — and verify by searching again. That pair of searches is
// what the 2026-11-28 false-removal mandates for id-less events: the
// 「形策作业纸质版提交」event sat on 12月4日 while the todo's due
// date is 12月5日, and the old same-day search reported success
// while the real event was never touched. With an id there is
// nothing to search for, so the failure mode cannot recur.
function calendarTaskPrompt(
  op: "add" | "remove",
  row: TodoRow,
): string {
  const date = row.dueDate ?? "";
  const when = row.dueTime
    ? `日期 ${date}，时间 ${row.dueTime}（北京时间）——这是明确的截止时间，事件写具体时间`
    : `日期 ${date}，没有具体时间——建成全天事件`;
  const eventId = row.calendarEventId ?? null;
  if (op === "add") {
    const steps = eventId
      ? [
          `1. 这条待办之前存过一个旧事件，先按事件 ID 删除它：event_id = ${eventId}。删除工具返回成功即可，不要搜索确认。`,
          "2. 按上面的标题、日期、时间建新事件（参数已给全，不要搜索、不要检查有没有同名事件，直接建）。",
          `3. 立刻回报（调完即结束任务）：调 confirmCalendar，参数 id=${row.id}、in_calendar=true、ok=true、event_id 填创建工具返回的新事件 ID（工具没返回 ID 就不填 event_id）。任何一步失败就传 ok=false，error 里用一句中文写清用户能看懂的原因。不要改这条待办的任何其他字段。`,
        ]
      : [
          "1. 按上面的标题、日期、时间直接建事件（参数已给全，不要搜索、不要检查有没有同名事件，直接建）。",
          `2. 立刻回报（调完即结束任务）：调 confirmCalendar，参数 id=${row.id}、in_calendar=true、ok=true、event_id 填创建工具返回的事件 ID（工具没返回 ID 就不填 event_id）。建失败（日历连不上、权限问题等）就传 ok=false，error 里用一句中文写清用户能看懂的原因。不要改这条待办的任何其他字段。`,
        ];
    return [
      `快速任务：把一条待办真正加进用户的手机日历。参数已给全，照步骤直接做，不要读记忆、不要翻技能文档、不要自己规划、不要做任何额外检查；做完最后一步立刻结束，不要写汇报文字。`,
      "",
      `待办标题：「${row.title}」`,
      when,
      row.detail ? `待办说明（可放进事件备注）：${row.detail}` : "",
      "建事件的规矩：只建正日子那一条，不要建任何提前的提醒事件，事件本身也不要设提前通知/提醒；有明确时间就按那个时间建定时事件（时长按日历默认即可），没时间就建全天事件；标题用待办标题原文，一字不改。用你平时给用户往手机日历里加事件的正规途径（手机日历/设备日历能力），不要用 Google 日历等其他日历代替。创建工具返回成功并给出事件 ID 就是建成成功，不需要再搜索确认。",
      "全天事件的 start_time 铁律（用户时区是中国北京时间 Asia/Shanghai，UTC+8）：必须用截止日当天的 UTC 零点，也就是把上面的日期直接拼成「日期T00:00:00Z」（例如日期 2026-12-02 就用 start_time=2026-12-02T00:00:00Z）。绝不能按本地（北京时间）午夜换算 start_time——那样事件会落到前一天（12月1日），已经出过这种错。定时事件不受此条约束，按给定的北京时间建即可。",
      "",
      "步骤：",
      ...steps,
    ]
      .filter((line) => line !== "")
      .join("\n");
  }
  if (eventId) {
    return [
      `快速任务：把一条待办对应的事件从用户的手机日历里真正删掉。参数已给全，照步骤直接做，不要读记忆、不要翻技能文档、不要自己规划、不要做任何额外检查；做完最后一步立刻结束，不要写汇报文字。`,
      "",
      `待办标题：「${row.title}」`,
      `事件 ID：${eventId}`,
      "",
      "步骤：",
      "1. 按上面的事件 ID 直接删除这条事件（不要按标题搜索，不要动任何其他事件）。删除工具返回成功就是删成功了，不需要再搜索确认。用你平时操作用户手机日历的正规途径，不要动其他日历。特别注意：如果删除工具报这个 ID 找不到、事件不存在，说明用户已经自己在手机日历里把它删了——这同样算移除成功，照常按成功回报，不要报错、不要改按标题搜索。",
      `2. 立刻回报（调完即结束任务）：调 confirmCalendar，参数 id=${row.id}、in_calendar=false、ok=true。只有删除工具真的出错（日历连不上、权限问题等）才传 ok=false，error 里用一句中文写清用户能看懂的原因。不要改这条待办的任何其他字段。`,
    ].join("\n");
  }
  return [
    `快速任务：把一条待办对应的事件从用户的手机日历里真正删掉。用户正在页面上等结果，速度优先：第一步就直接动手操作日历，不要读记忆、不要翻技能文档、不要做任何额外检查或探索；全程只做下面 3 步，做完第 3 步立刻结束，不要写汇报文字。`,
    "",
    `待办标题：「${row.title}」`,
    date
      ? `这条待办的日期是 ${date}${row.dueTime ? `，时间 ${row.dueTime}` : "（全天事件）"}——但事件实际落在哪一天不一定对得上这个日期（之前出现过落在前一天的情况），所以不要只查这一天。`
      : "这条待办没有记日期：按标题在手机日历里找同名事件来删。",
    "",
    "步骤：",
    "1. 按标题在手机日历里全盘搜索（所有日期）：把标题完全一致的事件全部删掉（正常只有一条）；只删标题完全一致的，标题不同或只是相似的其他事件不要动。用你平时操作用户手机日历的正规途径，不要动其他日历。",
    "2. 复查：再按标题全盘搜一遍，一条同名事件都不剩才算删成功；只要还剩同名事件，就按删除失败回报，不要谎报成功。全盘本来就搜不到这条事件，算本来就没有（已经不在日历里了），按成功回报，不要报错。",
    `3. 立刻回报（调完即结束任务）：调 confirmCalendar，参数 id=${row.id}、in_calendar=false、ok=true。删除失败或复查还剩同名事件，就传 ok=false，error 里用一句中文写清用户能看懂的原因。不要改这条待办的任何其他字段。`,
  ].join("\n");
}

// The batch variant of the calendar task text: several todos, ONE
// agent task, one cold start. Every item carries its complete
// parameters and per-item the rules are exactly the single-op ones —
// create directly and keep the returned event id; delete by stored
// id, where "id not found" counts as success (the user may have
// deleted it by hand); the whole-calendar title search survives only
// for id-less removals — and each item gets its own confirmCalendar
// call before the agent moves to the next, so one item's failure
// never blocks or misreports the others.
function calendarBatchTaskPrompt(
  op: "add" | "remove",
  rows: TodoRow[],
): string {
  const lines: string[] = [
    op === "add"
      ? `快速任务：把下面 ${rows.length} 条待办一次性加进用户的手机日历。参数已给全，照步骤直接做，不要读记忆、不要翻技能文档、不要自己规划、不要做任何额外检查；全部做完立刻结束，不要写汇报文字。`
      : `快速任务：把下面 ${rows.length} 条待办对应的事件一次性从用户的手机日历里删掉。参数已给全，照步骤直接做，不要读记忆、不要翻技能文档、不要自己规划、不要做任何额外检查；全部做完立刻结束，不要写汇报文字。`,
  ];
  if (op === "add") {
    lines.push(
      "建事件的规矩：只建正日子那一条，不要建任何提前的提醒事件，事件本身也不要设提前通知/提醒；有明确时间就按那个时间建定时事件（时长按日历默认即可），没时间就建全天事件；标题用待办标题原文，一字不改。用你平时给用户往手机日历里加事件的正规途径（手机日历/设备日历能力），不要用 Google 日历等其他日历代替。创建工具返回成功并给出事件 ID 就是建成成功，不需要再搜索确认。",
      "全天事件的 start_time 铁律（用户时区是中国北京时间 Asia/Shanghai，UTC+8）：必须用截止日当天的 UTC 零点，也就是把该条的日期直接拼成「日期T00:00:00Z」（例如日期 2026-12-02 就用 start_time=2026-12-02T00:00:00Z）。绝不能按本地（北京时间）午夜换算 start_time——那样事件会落到前一天（12月1日），已经出过这种错。定时事件不受此条约束，按给定的北京时间建即可。",
    );
  }
  lines.push("", "逐条处理，每条处理完立刻单独回报一次，再处理下一条：");
  rows.forEach((row, i) => {
    const date = row.dueDate ?? "";
    const when = row.dueTime
      ? `日期 ${date}，时间 ${row.dueTime}（北京时间，定时事件）`
      : `日期 ${date}（全天事件）`;
    if (op === "add") {
      lines.push(
        `${i + 1}. 待办 id=${row.id}，标题：「${row.title}」，${when}。直接建事件，然后调 confirmCalendar 回报这一条：id=${row.id}、in_calendar=true、ok=true、event_id 填创建工具返回的事件 ID（没返回就不填 event_id）。建失败就这一条传 ok=false、error 里用一句中文写清原因，然后继续下一条。`,
      );
    } else if (row.calendarEventId) {
      lines.push(
        `${i + 1}. 待办 id=${row.id}，标题：「${row.title}」，事件 ID：${row.calendarEventId}。按事件 ID 直接删除（不要按标题搜索，不要动任何其他事件）；删除工具返回成功就是删成功；如果报这个 ID 找不到，说明用户已经手动删过，同样算成功。然后调 confirmCalendar 回报这一条：id=${row.id}、in_calendar=false、ok=true。真的出错才传 ok=false、error 里用一句中文写清原因，然后继续下一条。`,
      );
    } else {
      lines.push(
        `${i + 1}. 待办 id=${row.id}，标题：「${row.title}」（这条没有存事件 ID）。按标题在手机日历里全盘搜索（所有日期），把标题完全一致的事件全部删掉，再搜一遍确认一条不剩（本来就搜不到算本来就没有，按成功处理）。然后调 confirmCalendar 回报这一条：id=${row.id}、in_calendar=false、ok=true。失败就传 ok=false、error 里用一句中文写清原因，然后继续下一条。`,
      );
    }
  });
  return lines.join("\n");
}

const calendarOpResponse = z.object({
  state: z.enum(["pending", "done", "failed"]),
  error: z.string().nullable(),
  todo: todoShape,
});

type CalendarOpResult = z.infer<typeof calendarOpResponse>;

// The 18 todos from the 2026-11-27 18:53 listener snapshot, reconciled
// from the listener's 28 raw records. The 3 items already written into
// the phone calendar (cal) count as done.
const SNAPSHOT_TODOS: Array<{
  title: string;
  detail: string;
  due: string | null;
  dueText: string;
  dueTime?: string;
  group: string;
  tags: string[];
  cal?: boolean;
  past?: boolean;
}> = [
  { title: "辅导员工作调研问卷填报", detail: "葛静静老师发的，今天截止，别拖到晚上。", due: "2026-11-27", dueText: "11月27日", group: "班级群", tags: ["填表"] },
  { title: "魏老师的作业（本周）", detail: "群文件里打印出来，做好上交。", due: "2026-11-29", dueText: "本周内", group: "魏老师作业群", tags: ["作业", "打印"] },
  { title: "宪法法治宣传教育活动", detail: "同日 14:00 有宪法专题讲座（逸夫楼二楼第二会议室），已报名，有第二课堂分。", due: "2026-12-02", dueText: "12月2日", group: "班级群", tags: ["活动"], cal: true },
  { title: "魏老师第 3、4 次作业", detail: "下周四交，已设到手机日历（只留正日子）。", due: "2026-12-03", dueText: "12月3日", group: "魏老师作业群", tags: ["作业"], cal: true },
  { title: "模电第 3 次作业", detail: "学习通里做，23:59 截止，已设到手机日历。", due: "2026-12-07", dueText: "12月7日", dueTime: "23:59", group: "模电课程群", tags: ["作业", "学习通"], cal: true },
  { title: "学科竞赛获奖登记", detail: "教务处通知，今年提前一个月开始登记，有获奖的别漏。", due: null, dueText: "进行中", group: "教务通知", tags: ["登记"] },
  { title: "第二课堂成绩单汇总", detail: "团支书储梓怡发的；分少于 3 分会被预警。", due: null, dueText: "进行中", group: "班级群", tags: ["汇总"] },
  { title: "2026 年下半年团费收缴", detail: "每人 1.2 元。", due: null, dueText: "收缴中", group: "班级群", tags: ["缴费"] },
  { title: "金山文档签字材料", detail: "25、26 级提交纸质版签字材料，另有社团活动获奖情况登记表。", due: null, dueText: "待提交", group: "班级群", tags: ["材料", "纸质版"] },
  { title: "复变函数第二次作业", detail: "昨天上午的，核对一下交了没。", due: "2026-11-26", dueText: "11月26日", group: "课程群", tags: ["作业"], past: true },
  { title: "在线表格填写", detail: "昨天 22:30 截止。", due: "2026-11-26", dueText: "11月26日", group: "班级群", tags: ["填表"], past: true },
  { title: "寝室长收成绩单截图", detail: "昨天 22 点前要交的。", due: "2026-11-26", dueText: "11月26日", group: "班级群", tags: ["材料"], past: true },
  { title: "秋拾宿院市集", detail: "11 月 24 日的活动，已结束。", due: "2026-11-24", dueText: "11月24日", group: "活动群", tags: ["活动"], past: true },
  { title: "模电第二次作业补交", detail: "11 月 19 日晚 20 点在学习通补交，总分不超过 80。", due: "2026-11-19", dueText: "11月19日", group: "模电课程群", tags: ["作业"], past: true },
  { title: "模电第 2 次作业", detail: "学习通里做，11 月 16 日晚 23:59 截止（当晚的截止提醒和预习提醒已并入这条）。", due: "2026-11-16", dueText: "11月16日", group: "模电课程群", tags: ["作业", "学习通"], past: true },
  { title: "模电第一次作业", detail: "10 月 17 日的。", due: "2026-10-17", dueText: "10月17日", group: "模电课程群", tags: ["作业"], past: true },
  { title: "立创活动创建工程", detail: "10 月 15 日 24 点截止。", due: "2026-10-15", dueText: "10月15日", group: "实验室", tags: ["活动"], past: true },
  { title: "合唱排练报名", detail: "报名已经过了。", due: null, dueText: "已结束", group: "社团", tags: ["报名"], past: true },
];

const editableFields = {
  title: z.string().trim().min(1, "标题不能为空").max(80),
  detail: z.string().trim().max(300).default(""),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD")
    .nullable()
    .default(null),
  dueText: z.string().trim().max(30).default(""),
  dueTime: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "时间格式应为 HH:MM")
    .nullable()
    .default(null),
  groupName: z.string().trim().max(30).default(""),
  tags: z.array(z.string().trim().min(1).max(12)).max(6).default([]),
};

export const Actions = {
  listTodos: defineAction({
    description: "Lists all QQ-group todos with their status, deadline and tags.",
    request: z.object({}),
    response: z.object({ todos: z.array(todoShape) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .orderBy(asc(schema.todos.sortOrder), asc(schema.todos.id));
      const nameMap = await buildGroupNameMap(ctx, undefined);
      const calMap = await loadCalendarInfo(ctx);
      return {
        todos: rows.map(
          (r) => toTodo(r, nameMap, calMap.get(r.id) ?? NO_CALENDAR_INFO),
        ),
      };
    },
  }),

  seedTodos: defineAction({
    description:
      "Imports the 18 todos from the 2026-11-27 listener snapshot, only when the todos table is still empty.",
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    async handler(ctx): Promise<{ seeded: number }> {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.todos.id })
        .from(schema.todos)
        .limit(1);
      if (existing.length > 0) return { seeded: 0 };
      for (const [i, t] of SNAPSHOT_TODOS.entries()) {
        await db.insert(schema.todos).values({
          title: t.title,
          detail: t.detail,
          dueDate: t.due,
          dueText: t.dueText,
          dueTime: t.dueTime ?? null,
          groupName: t.group,
          tags: JSON.stringify(t.tags),
          status: t.cal ? "done" : t.past ? "past" : "open",
          inCalendar: t.cal ? 1 : 0,
          source: "listener",
          sortOrder: i,
          completedAt: t.cal ? new Date() : null,
        });
      }
      ctx.invalidateQueries();
      return { seeded: SNAPSHOT_TODOS.length };
    },
  }),

  addTodo: defineAction({
    description: "Adds a new todo the user typed into the page.",
    request: z.object({ ...editableFields }),
    response: z.object({ todo: todoShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await db
        .insert(schema.todos)
        .values({
          title: args.title,
          detail: args.detail,
          dueDate: args.dueDate,
          dueText: args.dueText,
          dueTime: args.dueTime,
          groupName: args.groupName,
          tags: JSON.stringify(args.tags),
          status: "open",
          inCalendar: 0,
          source: "manual",
          sortOrder: 1000,
        })
        .returning();
      const inserted = result[0];
      if (!inserted) throw new Error("addTodo: insert returned no rows");
      ctx.invalidateQueries();
      const nameMap = await buildGroupNameMap(ctx, undefined);
      return { todo: toTodo(inserted, nameMap) };
    },
  }),

  updateTodo: defineAction({
    description:
      "Partially edits one todo: only the fields present in the request change (title; due_date and due_time as a pair; in_calendar; detail; due_text; group_name; tags; and the structured notice fields event_time/reward/location/how_to_apply/contacts/warnings, merged key-by-key). Returns the full updated record.",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1, "标题不能为空").max(80).optional(),
      detail: z.string().trim().max(300).optional(),
      // due_date and due_time always arrive as a pair (SPACE-UI.md §2):
      // setting one without the other never happens from the page, and
      // each is applied only when its key is present — null clears it.
      due_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD")
        .nullable()
        .optional(),
      due_time: z
        .string()
        .trim()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "时间格式应为 HH:MM")
        .nullable()
        .optional(),
      due_text: z.string().trim().max(30).optional(),
      // Structured notice fields, merged key-by-key into the stored
      // fields JSON (only the keys present change; "" clears a key).
      event_time: z.string().trim().max(120).optional(),
      reward: z.string().trim().max(200).optional(),
      location: z.string().trim().max(120).optional(),
      how_to_apply: z.string().trim().max(300).optional(),
      contacts: z.string().trim().max(300).optional(),
      warnings: z.string().trim().max(300).optional(),
      in_calendar: z.boolean().optional(),
      group_name: z.string().trim().max(30).optional(),
      tags: z
        .array(z.string().trim().min(1).max(12))
        .max(6)
        .optional(),
    }),
    response: z.object({ todo: todoShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const set: Partial<{
        title: string;
        detail: string;
        fields: string;
        dueDate: string | null;
        dueText: string;
        dueTime: string | null;
        inCalendar: number;
        calendarEventId: string | null;
        groupName: string;
        tags: string;
      }> = {};
      if (args.title !== undefined) set.title = args.title;
      if (args.detail !== undefined) set.detail = args.detail;
      if (args.due_date !== undefined) set.dueDate = args.due_date;
      if (args.due_time !== undefined) set.dueTime = args.due_time;
      if (args.due_text !== undefined) set.dueText = args.due_text;
      if (args.in_calendar !== undefined) {
        set.inCalendar = args.in_calendar ? 1 : 0;
        // A bare flag flip carries no event id either way: clearing
        // the flag drops the stored id with it (the pairing is no
        // longer claimed), setting it by hand leaves the id unknown
        // so a later removal uses the title-search fallback.
        set.calendarEventId = null;
      }
      if (args.group_name !== undefined) set.groupName = args.group_name;
      if (args.tags !== undefined) set.tags = JSON.stringify(args.tags);
      // Structured fields merge key-by-key against what's stored, so
      // fixing one field (say the contacts) never wipes the others.
      const fieldPatch: Partial<TodoFields> = {};
      if (args.event_time !== undefined) fieldPatch.event_time = args.event_time;
      if (args.reward !== undefined) fieldPatch.reward = args.reward;
      if (args.location !== undefined) fieldPatch.location = args.location;
      if (args.how_to_apply !== undefined) fieldPatch.how_to_apply = args.how_to_apply;
      if (args.contacts !== undefined) fieldPatch.contacts = args.contacts;
      if (args.warnings !== undefined) fieldPatch.warnings = args.warnings;
      if (Object.keys(fieldPatch).length > 0) {
        const current = await db
          .select({ fields: schema.todos.fields })
          .from(schema.todos)
          .where(eq(schema.todos.id, args.id))
          .limit(1);
        const merged: TodoFields = {
          ...parseFields(current[0]?.fields ?? "{}"),
          ...fieldPatch,
        };
        set.fields = serializeFields(merged);
      }
      // Whenever the due pair is (re)set without an explicit due_text,
      // the label is re-derived from the new date: a stale label ("12月
      // 7日" after the date moved, "进行中" after the calendar flow gave
      // an undated todo its first date) would otherwise outlive the
      // date it described — and other readers (the widget) prefer
      // due_text over the raw date. Clearing the date clears the label.
      if (args.due_text === undefined && args.due_date !== undefined) {
        if (args.due_date === null) {
          set.dueText = "";
        } else {
          const [, m = "1", d = "1"] = args.due_date.split("-");
          set.dueText = `${Number(m)}月${Number(d)}日`;
        }
      }
      if (Object.keys(set).length > 0) {
        await db
          .update(schema.todos)
          .set(set)
          .where(eq(schema.todos.id, args.id));
      }
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这条待办");
      ctx.invalidateQueries();
      const nameMap = await buildGroupNameMap(ctx, undefined);
      return { todo: toTodo(row, nameMap, await calendarInfoFor(ctx, row.id)) };
    },
  }),

  setTodoStatus: defineAction({
    description:
      "Sets one todo's status: open (pending), done (checked off), or past (expired). Returns the full updated record.",
    request: z.object({
      id: z.number().int().positive(),
      status: z.enum(["open", "done", "past"]),
    }),
    response: z.object({ todo: todoShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.todos)
        .set({
          status: args.status,
          completedAt: args.status === "done" ? new Date() : null,
        })
        .where(eq(schema.todos.id, args.id));
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这条待办");
      ctx.invalidateQueries();
      const nameMap = await buildGroupNameMap(ctx, undefined);
      return { todo: toTodo(row, nameMap, await calendarInfoFor(ctx, row.id)) };
    },
  }),

  requestCalendar: defineAction({
    description:
      "Asks for a todo to be really added to (or removed from) the user's phone calendar: records a pending calendar operation for the agent to create/delete the actual event (by stored event id when one exists). When a standby agent is already awake and polling (the page warms one up on open), the operation is handed to it and no new task is spawned; otherwise a dedicated agent task is spawned and recorded. The stored in_calendar only flips when the agent confirms via confirmCalendar, while the page shows the target state optimistically and rolls back on failure. Returns the operation state (pending/done/failed) and the todo.",
    request: z.object({
      id: z.number().int().positive(),
      in_calendar: z.boolean(),
    }),
    response: calendarOpResponse,
    async handler(ctx, args): Promise<CalendarOpResult> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这条待办");
      const nameMap = await buildGroupNameMap(ctx, undefined);
      const op: "add" | "remove" = args.in_calendar ? "add" : "remove";
      const already = row.inCalendar === 1;
      // Already in the requested end state: nothing for the agent to
      // do (this also keeps the events the user added to the phone
      // calendar by hand from ever being duplicated).
      if (already === args.in_calendar) {
        await clearCalendarState(ctx, row.id);
        ctx.invalidateQueries();
        return {
          state: "done",
          error: null,
          todo: toTodo(row, nameMap, NO_CALENDAR_INFO),
        };
      }
      // An add with no date can never become a calendar event: fail
      // fast with the reason on the card, flag untouched, no task.
      if (op === "add" && !row.dueDate) {
        const error = "这条待办还没有日期，先给它设个日期再加入日历";
        await setCalendarFailed(ctx, row.id, op, error);
        ctx.invalidateQueries();
        return {
          state: "failed",
          error,
          todo: toTodo(row, nameMap, await calendarInfoFor(ctx, row.id)),
        };
      }
      // One operation per todo at a time: a second tap while the agent
      // is still working just reports the pending state.
      const current = await calendarInfoFor(ctx, row.id);
      if (current.pending) {
        return {
          state: "pending",
          error: null,
          todo: toTodo(row, nameMap, current),
        };
      }
      // Who works this operation? If a standby agent is already
      // awake and polling (the page warms one up on open — see
      // warmUpAgent), it claims the operation on its next poll,
      // within a few seconds, and NO new task is spawned: the tap
      // skips the 12–18 s cold start entirely. Otherwise this tap
      // pays the cold start itself, exactly as before, and the
      // operation is claimed "dedicated" so a standby that wakes up
      // meanwhile can never double-work it.
      const standby = await latestStandbyTask(ctx);
      const deferred = standbyIsWaiting(standby, Date.now());
      await setCalendarPending(ctx, row.id, op, deferred ? null : "dedicated");
      // The click itself gets a timestamped log line (sync_log rows
      // carry `at`), so the real tap→done duration is directly
      // readable later instead of being estimated from completions.
      await appendSyncLog(
        ctx,
        op === "add"
          ? `开始加入手机日历：${row.title}`
          : `开始从手机日历移除：${row.title}`,
      );
      if (!deferred) {
        // expectsAction makes the runtime itself inject the
        // "report back via confirmCalendar" contract into the task,
        // so the agent does not have to work the callback out from
        // the prompt prose — one less thing between boot and the
        // calendar tool calls. The spawn is recorded in agent_tasks
        // (spawnAndRecord), so if this task dies silently the page
        // learns about it within a poll or two instead of at the
        // 60-second timeout. A spawn the daemon refuses outright now
        // fails the operation immediately instead of leaving it
        // pending for a task that will never run.
        const spawned = await spawnAndRecord(
          ctx,
          calendarTaskPrompt(op, row),
          {
            kind: "calendar",
            label: row.title,
            todoId: row.id,
            op,
            expectsAction: "confirmCalendar",
          },
        );
        if (!spawned) {
          const error = "任务没启动起来，请再试一次";
          await setCalendarFailed(ctx, row.id, op, error);
          ctx.invalidateQueries();
          return {
            state: "failed",
            error,
            todo: toTodo(row, nameMap, await calendarInfoFor(ctx, row.id)),
          };
        }
      }
      ctx.invalidateQueries();
      return {
        state: "pending",
        error: null,
        todo: toTodo(row, nameMap, await calendarInfoFor(ctx, row.id)),
      };
    },
  }),

  requestCalendarBatch: defineAction({
    description:
      "Batch version of requestCalendar: records pending calendar operations for several todos at once. When a standby agent is already awake and polling, it claims and works them one by one and no task is spawned; otherwise ONE agent task is spawned (and recorded) to create/delete all their phone-calendar events (by stored event id where available), confirming each via confirmCalendar, so adding or removing several todos pays a single agent cold start. Per item the result is pending/done/failed with the same guards as requestCalendar (already in the target state → done, dateless add → failed fast, already syncing → left to its own operation).",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(20),
      in_calendar: z.boolean(),
    }),
    response: z.object({
      results: z.array(
        z.object({
          id: z.number(),
          state: z.enum(["pending", "done", "failed"]),
          error: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const op: "add" | "remove" = args.in_calendar ? "add" : "remove";
      type BatchResult = {
        id: number;
        state: "pending" | "done" | "failed";
        error: string | null;
      };
      const results: BatchResult[] = [];
      const toSpawn: TodoRow[] = [];
      const seen = new Set<number>();
      // Same standby rule as requestCalendar: a waiting standby
      // agent claims these operations one by one on its next polls,
      // so the batch needs no spawn of its own; without one, a single
      // dedicated task handles the whole batch (one cold start).
      const standby = await latestStandbyTask(ctx);
      const deferred = standbyIsWaiting(standby, Date.now());
      for (const id of args.ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const rows = await db
          .select()
          .from(schema.todos)
          .where(eq(schema.todos.id, id))
          .limit(1);
        const row = rows[0];
        if (!row) {
          results.push({ id, state: "failed", error: "找不到这条待办" });
          continue;
        }
        if ((row.inCalendar === 1) === args.in_calendar) {
          await clearCalendarState(ctx, row.id);
          results.push({ id, state: "done", error: null });
          continue;
        }
        if (op === "add" && !row.dueDate) {
          const error = "这条待办还没有日期，先给它设个日期再加入日历";
          await setCalendarFailed(ctx, row.id, op, error);
          results.push({ id, state: "failed", error });
          continue;
        }
        const current = await calendarInfoFor(ctx, row.id);
        if (current.pending) {
          // Already syncing on its own operation: leave it alone.
          results.push({ id, state: "pending", error: null });
          continue;
        }
        await setCalendarPending(ctx, row.id, op, deferred ? null : "dedicated");
        toSpawn.push(row);
        results.push({ id, state: "pending", error: null });
      }
      if (toSpawn.length > 0) {
        await appendSyncLog(
          ctx,
          op === "add"
            ? `开始批量加入手机日历：${toSpawn.length} 条`
            : `开始批量从手机日历移除：${toSpawn.length} 条`,
        );
        if (!deferred) {
          const spawned = await spawnAndRecord(
            ctx,
            calendarBatchTaskPrompt(op, toSpawn),
            {
              kind: "calendar-batch",
              label: `${op === "add" ? "批量加入日历" : "批量移出日历"} ${toSpawn.length} 条`,
              todoIds: toSpawn.map((r) => r.id),
              op,
              expectsAction: "confirmCalendar",
            },
          );
          if (!spawned) {
            const error = "任务没启动起来，请再试一次";
            for (const row of toSpawn) {
              await setCalendarFailed(ctx, row.id, op, error);
              const r = results.find((x) => x.id === row.id);
              if (r) {
                r.state = "failed";
                r.error = error;
              }
            }
          }
        }
      }
      ctx.invalidateQueries();
      return { results };
    },
  }),

  confirmCalendar: defineAction({
    description:
      "Reports the result of a real phone-calendar operation (called by the agent that requestCalendar spawned): on success flips the todo's in_calendar to the requested value, stores the created event's id (event_id, for adds) so a later removal can delete by id, and clears the pending state; on failure leaves in_calendar untouched and stores the reason for the card. A report answering a request that already timed out (row failed with the timeout reason, same operation) is still honored as a late report and settles the flag; any other report that does not answer a live pending request for the same operation is ignored (logged only), so a stray duplicate can never flip the flag.",
    request: z.object({
      id: z.number().int().positive(),
      in_calendar: z.boolean(),
      ok: z.boolean(),
      error: z.string().trim().max(200).optional(),
      // The phone-calendar event id the create call returned (adds
      // only). Stored on the todo so removal can delete by id.
      event_id: z.string().trim().max(300).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这条待办");
      const op: "add" | "remove" = args.in_calendar ? "add" : "remove";
      // Only a report that answers a live request may move the
      // flag. "Live" means a pending row for the same operation —
      // OR a row already judged timed out (failed with exactly the
      // timeout reason) for the same operation: that task was slow,
      // not dead, and its report is the truth about the phone
      // calendar, so it settles the flag and the log line marks it
      // as a late report. Any other report (its operation already
      // confirmed and cleared, failed for a real reason, or
      // superseded by a newer request) must not flip in_calendar
      // out from under the current state — it is logged and
      // acknowledged, nothing more.
      const stateRows = await db
        .select()
        .from(schema.calendarState)
        .where(eq(schema.calendarState.todoId, args.id))
        .limit(1);
      const stateRow = stateRows[0];
      const late =
        stateRow !== undefined &&
        stateRow.state === "failed" &&
        stateRow.error === CALENDAR_TIMEOUT_ERROR &&
        stateRow.op === op;
      if (!stateRow || (stateRow.state !== "pending" && !late) || stateRow.op !== op) {
        await appendSyncLog(
          ctx,
          `忽略了一次过期的日历回报：${row.title}（${args.in_calendar ? "加入" : "移出"}）`,
        );
        ctx.invalidateQueries();
        return { ok: true };
      }
      // Real elapsed time of this operation, from the row's request
      // stamp (the tap — preserved across a timeout judgment) to
      // this report.
      const elapsedSecs =
        stateRow.requestedAt !== null
          ? Math.max(
              0,
              Math.round((Date.now() - stateRow.requestedAt.getTime()) / 1000),
            )
          : null;
      const elapsedText =
        elapsedSecs !== null ? `（用时 ${elapsedSecs} 秒）` : "";
      const lateText = late ? "（超时后迟到的回报）" : "";
      if (args.ok) {
        await db
          .update(schema.todos)
          .set({
            inCalendar: args.in_calendar ? 1 : 0,
            // An add stores the created event's id (when the calendar
            // tool returned one) so the next removal deletes by id; a
            // removal clears it — the event it named no longer exists.
            calendarEventId: args.in_calendar
              ? (args.event_id ?? row.calendarEventId ?? null)
              : null,
          })
          .where(eq(schema.todos.id, args.id));
        await clearCalendarState(ctx, args.id);
        await appendSyncLog(
          ctx,
          args.in_calendar
            ? `已加入手机日历：${row.title}${elapsedText}${lateText}`
            : `已从手机日历移除：${row.title}${elapsedText}${lateText}`,
        );
      } else {
        const error = args.error || "日历操作没完成";
        await setCalendarFailed(ctx, args.id, op, error);
        await appendSyncLog(
          ctx,
          `${args.in_calendar ? "加入" : "移出"}手机日历失败：${row.title}（${error}）${elapsedText}${lateText}`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getCalendarState: defineAction({
    description:
      "Reports one todo's real phone-calendar operation state (idle/pending/failed, the failure reason when failed, and the confirmed in_calendar flag) so the page can poll while the agent works.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      state: z.enum(["idle", "pending", "failed"]),
      op: z.enum(["add", "remove"]).nullable(),
      error: z.string().nullable(),
      in_calendar: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("找不到这条待办");
      const info = await calendarInfoFor(ctx, args.id);
      return {
        state: info.pending
          ? ("pending" as const)
          : info.error !== null
            ? ("failed" as const)
            : ("idle" as const),
        op: info.op,
        error: info.error,
        in_calendar: row.inCalendar === 1,
      };
    },
  }),

  warmUpAgent: defineAction({
    description:
      "Warms up the standby agent when the page opens: if no standby task is currently on duty, spawns one that boots immediately and then polls pollAgentCommands for calendar commands for about three minutes, so a tap on 加入日历/移出日历 is picked up by an already-awake agent instead of paying a cold start at tap time. Returns the agent state (idle/starting/ready/busy); never spawns a second standby while one is booting or waiting, and a respawn guard keeps a polling page from turning a failed spawn into a spawn loop.",
    request: z.object({}),
    response: agentStatusResponse,
    async handler(ctx): Promise<AgentStatusView> {
      await refreshAgentTasks(ctx);
      const now = Date.now();
      const standby = await latestStandbyTask(ctx);
      if (standby && standby.status === "active") {
        return agentStatusView(ctx);
      }
      // A standby spawned moments ago — even one whose spawn was
      // refused — must not be re-spawned by every poll of an open
      // page; the client also throttles its re-warm calls.
      if (standby && now - standby.startedAt.getTime() < STANDBY_RESPAWN_GUARD_MS) {
        return agentStatusView(ctx);
      }
      const token = `s${now.toString(36)}${Math.floor(Math.random() * 0xffffff).toString(36)}`;
      await spawnAndRecord(ctx, standbyTaskPrompt(token), {
        kind: "standby",
        label: "待命助手",
        token,
      });
      return agentStatusView(ctx);
    },
  }),

  getAgentStatus: defineAction({
    description:
      "Reports the page's agent state (idle/starting/ready/busy) after refreshing spawned-task lifecycles from the runtime, so the status line can show whether a standby agent is already waiting for commands. The refresh is also what settles dead tasks promptly: a task found dead fails its still-pending calendar operations with a reason (or closes a still-running sync) instead of leaving them hanging until the timeout backstops.",
    request: z.object({}),
    response: agentStatusResponse,
    async handler(ctx): Promise<AgentStatusView> {
      await refreshAgentTasks(ctx);
      return agentStatusView(ctx);
    },
  }),

  pollAgentCommands: defineAction({
    description:
      "Called by the standby agent every few seconds during its shift: renews its heartbeat and claims any pending phone-calendar operations (recorded by requestCalendar/requestCalendarBatch), returning each with the full execution prompt a dedicated task would have received. stand is false when the caller's token is not the current standby's — a superseded standby must end its shift. Operations claimed by a dedicated task, or freshly claimed by another standby, are never handed out twice.",
    request: z.object({
      token: z.string().trim().min(1).max(100),
    }),
    response: z.object({
      stand: z.boolean(),
      ops: z.array(
        z.object({
          id: z.number(),
          op: z.enum(["add", "remove"]),
          prompt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const standby = await latestStandbyTask(ctx);
      if (
        !standby ||
        standby.status !== "active" ||
        standby.token !== args.token
      ) {
        return { stand: false, ops: [] };
      }
      // The poll IS the heartbeat: it proves this standby is awake
      // and waiting, which is what lets requestCalendar defer to it.
      await db
        .update(schema.agentTasks)
        .set({ lastPollAt: new Date() })
        .where(eq(schema.agentTasks.id, standby.id));
      const now = Date.now();
      const pending = await db
        .select()
        .from(schema.calendarState)
        .where(eq(schema.calendarState.state, "pending"))
        .orderBy(asc(schema.calendarState.requestedAt));
      const ops: Array<{ id: number; op: "add" | "remove"; prompt: string }> =
        [];
      for (const p of pending) {
        if (ops.length >= 10) break;
        // Never hand out an operation a dedicated task owns, or one
        // another standby claimed moments ago. A standby claim older
        // than CLAIM_STALE_MS is stealable — its owner is gone.
        if (p.claimedBy === "dedicated") continue;
        if (
          p.claimedAt &&
          now - p.claimedAt.getTime() < CLAIM_STALE_MS &&
          p.claimedBy !== args.token
        ) {
          continue;
        }
        const todoRows = await db
          .select()
          .from(schema.todos)
          .where(eq(schema.todos.id, p.todoId))
          .limit(1);
        const row = todoRows[0];
        if (!row) {
          await clearCalendarState(ctx, p.todoId);
          continue;
        }
        // Already in the target state (settled by another path while
        // this operation sat pending): the operation is moot.
        if ((row.inCalendar === 1) === (p.op === "add")) {
          await clearCalendarState(ctx, p.todoId);
          continue;
        }
        await db
          .update(schema.calendarState)
          .set({ claimedAt: new Date(), claimedBy: args.token })
          .where(eq(schema.calendarState.todoId, p.todoId));
        ops.push({
          id: p.todoId,
          op: p.op,
          prompt: calendarTaskPrompt(p.op, row),
        });
      }
      return { stand: true, ops };
    },
  }),

  agentStandbyDone: defineAction({
    description:
      "Ends the standby agent's shift (called by the standby agent itself when its wait window is over): marks the standby task done so the still-open page can warm a fresh one. A call with a superseded token is acknowledged and ignored.",
    request: z.object({
      token: z.string().trim().min(1).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const standby = await latestStandbyTask(ctx);
      if (
        standby &&
        standby.status === "active" &&
        standby.token === args.token
      ) {
        await db
          .update(schema.agentTasks)
          .set({ status: "done", endedAt: new Date(), detail: "待命结束" })
          .where(eq(schema.agentTasks.id, standby.id));
      }
      return { ok: true };
    },
  }),

  deleteTodo: defineAction({
    description:
      "Deletes one todo permanently and leaves a tombstone, so a later listener import can never bring the same notice back.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .where(eq(schema.todos.id, args.id))
        .limit(1);
      const row = rows[0];
      if (row) {
        // Tombstone first, delete second: the import dedupes against
        // tombstones with the same matcher as live rows, so the notice
        // stays deleted even though todos.json still holds its
        // fragment (SPACE-UI.md §4).
        await db.insert(schema.deletedTodos).values({
          title: row.title,
          dueDate: row.dueDate,
          groupName: row.groupName,
        });
        await db.delete(schema.todos).where(eq(schema.todos.id, args.id));
        await clearCalendarState(ctx, args.id);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getSyncStatus: defineAction({
    description:
      "Reports the listener refresh state: whether an update is running, when the last one landed, and how many todos it added.",
    request: z.object({}),
    response: syncStatusResponse,
    async handler(ctx): Promise<SyncStatus> {
      return toSyncStatus(await readSyncState(ctx));
    },
  }),

  requestSync: defineAction({
    description:
      "Starts a refresh of the QQ-group todos: asks the user's agent to read ALL new group messages on the ev box (openmuse-qq `node src/main.mjs new` from the stored cursor), judge which ones are notices/homework/activities, extract them under the fixed structured template (action deadline as the countdown date, event time/reward/location/how-to-apply/contacts/warnings as separate fields, forwarding noise stripped, notices re-addressed to what a student must do), and import them as new todos via importJudgedTodos, which also stores the advanced cursor.",
    request: z.object({}),
    response: syncStatusResponse,
    async handler(ctx): Promise<SyncStatus> {
      const current = toSyncStatus(await readSyncState(ctx));
      if (current.status === "running") return current;
      const running = await markSyncRunning(ctx);
      const cursor = current.messageCursor;
      const spawned = await spawnAndRecord(
        ctx,
        [
            "任务：同步「QQ群待办监听」页面（web artifact slug: qqqun-dai-ban-jian-ting-2）。同步方式按 openmuse-qq 的 docs/SPACE.md 里「读取全部新消息（推荐）」那一节：读全部新消息、由你逐条判断，不要再读监听器按关键词筛过的 data/todos.json。只做下面几步，不要做额外的探索或长篇汇报。",
            "",
            "背景：监听器是 openmuse-qq（精简版），跑在用户的 InstaBox 机器 ev 上，安装目录 /data/home/openmuse-qq。它把读取名单里群的全部消息实时存进 data/messages/，`node src/main.mjs new` 按游标增量读取：取上次游标之后的所有消息，输出末行给出新游标。游标保存在页面后端，这次任务的游标在下面第 1 步里。",
            "",
            "步骤：",
            cursor
              ? `1. 用 InstaBox 连接器在 ev 上执行：cd /data/home/openmuse-qq && node src/main.mjs new --since ${cursor} --text 。这会输出上次同步之后的所有新消息（每条一行，含发送时间和发言人；转发、图片、文件缩进在下面）和末行的新游标（# cursor=... count=N more=...）。只有命令失败时（ev 休眠或到时长上限），才先 resume ev 再重试一次（QQ 会话会保留，不用重新扫码）。`
              : "1. 用 InstaBox 连接器在 ev 上执行：cd /data/home/openmuse-qq && node src/main.mjs new --text（后端还没有存游标，这是第一次按新方式同步，不要带 --since，它会读最近 24 小时的消息）。输出每条消息一行（发送时间、群名、发言人），末行给出新游标（# cursor=... count=N more=...）。只有命令失败时（ev 休眠或到时长上限），才先 resume ev 再重试一次（QQ 会话会保留，不用重新扫码）。",
            "2. 如果输出末行是 more=true，说明还有更多：拿输出里的新游标继续执行同一条命令（--since 换成新游标），直到 more=false 为止，把几批消息合在一起判断。记住最后一次输出的游标，第 5 步要原样带上——游标只能推进到你真正读完的位置。",
            "3. 顺手把监听状态和群名单缓存更新一下：读 /data/home/openmuse-qq/data/status.json 和 data/groups.json，原样交给 updateListenerState 动作（status 传 status.json 的整个对象，groups 传 groups.json 里的 groups 数组，host 传 \"ev\"，一个字都不要改）。再从 groups 数组生成 {群号: 群名} 全量映射，第 5 步随导入一起传（groupNames 字段）。",
            "4. 逐条判断读到的消息，总结成待办。判断规则：",
            "   - 只有需要用户行动或知晓的通知、作业、活动、截止事项才建待办；闲聊、收到回复、表情、重复转发、无关闲谈一律不建。",
            "   - 同一个人短时间内连发的几条消息如果说的是同一件事（例如先发一个文件、紧接着说交什么和什么时候收），合并成一条待办，不要拆成几条。",
            "   - 「下周三」「明天」「本周五」这类相对时间，按这条消息的发送日期（行首的 [月-日 时:分]，合并的消息按第一条的发送时间）换算成具体日期，不要按今天算。",
            "   - 日期可能带空格（「12 月 2 日」），照样认出来。一条通知里常常有几个时间点，必须拆开：倒计时只认「行动截止」——用户最晚要在什么时候做完动作的那个点（交材料截止、报名截止、缴费截止、提交截止）；活动本身的举办时间不是行动截止，写进 eventTime 字段，绝不能拿它当 dueDate。例：一则招募通知写「12月3日前交材料，活动 12月9日–11日举办」，dueDate 就是 12月3日，eventTime 写「12月9日–12月11日」。只有通知里压根没有行动截止（例如只说某天有场讲座）时，才拿事项本身的日期当 dueDate。一条通知里有多个行动截止时，取最近的那个当 dueDate，其余的写进 detail 或对应字段里。",
            "   - 消息只有 [图片] 或通知在图里时，按输出里给的图片路径把图取回来看（图片在 ev 上，用 InstaBox 的文件接口或 scp 取回），按图里的内容判断；文件消息用输出里给出的内容摘录判断，摘录不够再按给出的全文路径取回全文。",
            "   - 看到「撤回了〔消息id〕」：如果被撤回的消息就在你这批里、且你正要为它建待办，就不要建了；撤回的是更早的消息（不在这批里）就不用管，页面上的条目不要动。",
            "   - 先去噪再提取：转发前缀（「xxx在xx群转发：」「xxx转发：」之类）一律丢掉，不要进任何字段；问候语（「各位老师好」「同学们好」）、表情、「麻烦转发宣传」「请大家相互转告」这类客套和催促句一律丢掉。原文里的链接原样保留（放进 detail 或 howToApply）。",
            "   - 注意受众转换：很多通知原文是发给二级学院负责人或老师的（「请各学院负责老师……」），但看页面的是普通学生。detail 要写学生本人要做的动作（例如「组队，把材料交给学院」），不要照抄给负责人的口吻；通知里要求负责人转交学院统一报送的，写成「交给学院，学院统一报送」即可。",
            "   - 每条待办按固定字段模板给出，不要把所有信息揉成一句话：",
            "     · title：不超过 18 个字，点明是什么事（例如「形策作业纸质版提交」「青春集市·摊主招募」）。",
            "     · detail：一句话，只写「要做什么」——学生本人要完成的动作，带上关键材料/份数（例如「5–6人组队，把项目方案、成员简历、成员汇总表交给学院，学院统一报送」）。时间、地点、奖励、报名方式、联系人、禁止事项都不要塞进这句，各有字段。",
            "     · dueDate / dueTime / dueText：行动截止（见上面的拆分规则）。dueDate 是 YYYY-MM-DD，没有行动截止也没有事项日期就 null；dueTime 只在行动截止带明确时间时填 HH:MM（24:00 写 23:59），只有日期就 null；dueText 是行动截止的简短说法（例如「12月3日」，没有就空）。",
            "     · eventTime：活动/事项本身的时间，原文怎么说就怎么写成简短文本（例如「12月9日–12月11日 12:00–17:30」「12月2日 14:00」）；没有单独的举办时间就留空。",
            "     · reward：奖励或学分（例如「初筛过 +0.5 创新学分；联合评审过 +1 分并获校赛资格」）；没有就留空。",
            "     · location：地点（例如「创客空间门口」）；没有就留空。",
            "     · howToApply：报名/参与方式，含平台和入口（例如「大一大二→爱学记；大三大四→到梦空间（须先过初筛）」）；没有就留空。报名平台这类关键信息绝不能丢。",
            "     · contacts：联系人、电话、QQ 群号这类联系信息（例如「QQ群 306596190（过初筛后再加）」）；没有就留空。",
            "     · warnings：禁止事项和硬性限制（例如「禁止三无、违禁、过期食品、易燃易爆」）；没有就留空。",
            "     · groupName：消息行里的群名原文。",
            "     · tags：1 到 3 个短标签（例如 作业、活动、学分、报名、材料）。",
            "     · createdAt：这条待办来源消息的发送时间：把行首 [月-日 时:分] 补上年份，写成北京时间 ISO 格式（例如 2026-11-28T12:57:00+08:00）；合并的取第一条的时间。",
            "   - 字段宁可留空也不要编：原文没提到的信息不要猜、不要补；但原文明确写了的报名平台、联系人、学分、禁止事项，一个都不能漏。",
            "5. 调 importJudgedTodos 导入：items 传第 4 步总结出的全部待办（一条不落），newCursor 传第 2 步记住的最终游标（原样字符串，一字不改），groupNames 传第 3 步的全量映射。这个动作会按标题相似度+截止日期去重：页面上已有的同类通知不会重复添加，用户删掉的也不会再被导入，已有条目的打勾和日历状态绝不会被改动，你不用先比对。注意：哪怕你判断完一条待办都没有（全是闲聊），也要调一次 importJudgedTodos（items 传空数组、newCursor 照传），游标才会推进，下次不会把这批消息重读一遍。",
            "6. 核对结果：导入返回后调一次 listTodos，确认新待办已经在页面上、已有条目的状态没变。如实报告新增了几条，不要假装全好了。",
            "",
            "兜底：如果 ev 实在连不上或 new 命令读不到，也要调用 importJudgedTodos（items 传空数组、不要传 newCursor），note 里一句话写明原因（例如「ev 连不上」），这样页面上的更新状态才会结束，游标也不会乱推进；updateListenerState 这次就不要调用（没读到真内容不要覆盖缓存）。",
            "",
            "不要动页面里已有的条目，不要删除或修改任何已有待办，不要读 data/ 以外的任何文件。",
        ].join("\n"),
        {
          kind: "sync",
          label: "同步监听消息",
          expectsAction: "importJudgedTodos",
        },
      );
      if (!spawned) {
        const db = ctx.db<typeof schema>();
        await db
          .update(schema.syncState)
          .set({ status: "idle", lastError: "更新没启动起来，请再试一次。" })
          .where(eq(schema.syncState.id, 1));
        ctx.invalidateQueries();
        return toSyncStatus(await readSyncState(ctx));
      }
      ctx.invalidateQueries();
      return running;
    },
  }),

  importListenerTodos: defineAction({
    description:
      "Legacy import for the listener's keyword-filtered todos.json (kept for compatibility; the page's refresh no longer uses it since 2026-11-29 — requestSync now reads ALL new messages and imports via importJudgedTodos). Imports newly extracted listener todos: each raw message fragment is first summarized server-side into a short title, one-line detail and tags, then skipped if it matches a notice already on the page — first by title similarity, then by a conservative semantic pairing pass, so a drifted summary cannot become a duplicate row; never overwrites or re-opens existing rows. Also repairs existing rows: the supplied OpenQQ group-name map is persisted (group_names table) and numeric group ids on existing rows are renamed from it, and rows recognized as duplicates of an incoming item get their original send time (createdAt) backfilled when missing. Notices the user deleted are blocked by tombstones and never re-imported. Each finished import writes one run-log entry.",
    request: z.object({
      items: z
        .array(
          z.object({
            // The RAW fragment, not a finished title — it can be a whole
            // message sentence, so the cap is generous; the stored title
            // is the summary (≤ 40 chars).
            title: z.string().trim().min(1).max(300),
            detail: z.string().trim().max(300).default(""),
            dueDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD")
              .nullable()
              .default(null),
            dueText: z.string().trim().max(30).default(""),
            dueTime: z
              .string()
              .trim()
              .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "时间格式应为 HH:MM")
              .nullable()
              .default(null),
            groupName: z.string().trim().max(30).default(""),
            tags: z.array(z.string().trim().min(1).max(12)).max(6).default([]),
            past: z.boolean().default(false),
            // The original message's send time, verbatim from the
            // listener's created_at (ISO string or epoch s/ms).
            createdAt: z
              .union([z.string().trim().max(40), z.number()])
              .nullish(),
          }),
        )
        .max(100),
      // QQ group id → group name, fetched by the agent from OpenQQ's
      // group list on ev. Used to rename numeric group ids both on
      // incoming items and on rows already on the page.
      groupNames: z.record(z.string(), z.string()).optional(),
      note: z.string().trim().max(200).optional(),
    }),
    response: z.object({
      added: z.number(),
      skipped: z.number(),
      renamed: z.number(),
      backfilled: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Persist the freshly fetched names first, so resolution sticks
      // even if this import otherwise adds nothing: later syncs (and
      // listTodos itself) resolve these ids from the table.
      for (const [id, name] of saneGroupEntries(args.groupNames)) {
        await db
          .insert(schema.groupNames)
          .values({ groupId: id, name })
          .onConflictDoUpdate({
            target: schema.groupNames.groupId,
            set: { name },
          });
      }
      const nameMap = await buildGroupNameMap(ctx, args.groupNames);
      // Repair pass 1: rename rows already on the page whose stored
      // group is still a numeric id we now have a name for. Only the
      // group_name column changes — titles, statuses and calendar flags
      // are never touched by a sync.
      let renamed = 0;
      const numericRows = await db
        .select({ id: schema.todos.id, groupName: schema.todos.groupName })
        .from(schema.todos);
      for (const row of numericRows) {
        if (isGroupId(row.groupName)) {
          const name = nameMap.get(row.groupName.trim());
          if (name) {
            await db
              .update(schema.todos)
              .set({ groupName: name })
              .where(eq(schema.todos.id, row.id));
            renamed += 1;
          }
        }
      }
      // Dedupe against EVERY row already on the page (curated snapshot
      // rows, earlier imports, the user's own manual rows) plus the items
      // accepted earlier in this same batch. Existing rows are never
      // modified here — a sync only adds. Two passes:
      //  1. Raw pass: an incoming fragment that is a near-verbatim copy
      //     of a known title (similarity ≥ 0.999) is skipped without
      //     spending a summarization on it.
      //  2. Summary pass: the rest are summarized first (see
      //     summarizeFragments), and the SUMMARY is what gets deduped
      //     with isSameNotice and stored — a summarized title matches
      //     the curated row for the same notice far more reliably than
      //     the raw fragment ever did.
      // `known` also carries each row's id and sentAt so a skipped
      // duplicate can backfill the original's missing send time
      // (repair pass 2) — the only other write a sync may make to an
      // existing row, and it only fills a null.
      type KnownRow = NoticeLike & {
        id: number | null;
        sentAt: Date | null;
        detail: string;
        groupName: string;
        dueText: string;
      };
      const existing = await db
        .select({
          id: schema.todos.id,
          title: schema.todos.title,
          detail: schema.todos.detail,
          dueDate: schema.todos.dueDate,
          dueText: schema.todos.dueText,
          groupName: schema.todos.groupName,
          sentAt: schema.todos.sentAt,
        })
        .from(schema.todos);
      const known: KnownRow[] = existing.map((r) => ({
        id: r.id,
        title: r.title,
        detail: r.detail,
        dueDate: r.dueDate,
        dueText: r.dueText,
        groupName: r.groupName,
        sentAt: r.sentAt,
      }));
      // Tombstones of user-deleted todos join the dedupe set (id null:
      // they can block an insert but never receive a backfill or a
      // pairing). A notice the user deleted must never be re-imported,
      // even though its fragment still sits in todos.json.
      const tombstones = await db
        .select({
          title: schema.deletedTodos.title,
          dueDate: schema.deletedTodos.dueDate,
          groupName: schema.deletedTodos.groupName,
        })
        .from(schema.deletedTodos);
      for (const t of tombstones) {
        known.push({
          id: null,
          title: t.title,
          detail: "",
          dueDate: t.dueDate,
          dueText: "",
          groupName: t.groupName,
          sentAt: null,
        });
      }
      let backfilled = 0;
      // Backfill EVERY known row that matches the incoming notice, not
      // just the first: the page can hold two rows for the same notice
      // (a curated one and a summarized one), and both deserve the
      // original send time. Only null sent_at values are filled, and
      // only under the same match gates the dedupe itself uses, so a
      // row never inherits a send time from a different notice.
      // Returns how many rows were filled, so the caller can tell a
      // placed send time from one still looking for its row.
      const backfillSentAt = async (
        matches: (k: KnownRow) => boolean,
        createdAt: Date | null,
      ): Promise<number> => {
        if (createdAt === null) return 0;
        let filled = 0;
        for (const k of known) {
          if (k.id === null || k.sentAt !== null) continue;
          if (!matches(k)) continue;
          await db
            .update(schema.todos)
            .set({ sentAt: createdAt })
            .where(eq(schema.todos.id, k.id));
          k.sentAt = createdAt;
          backfilled += 1;
          filled += 1;
        }
        return filled;
      };
      // Skipped duplicates whose send time similarity could not place
      // anywhere — the semantic pairing pass below gets them afterwards.
      type ImportItem = (typeof args.items)[number];
      const unplaced: Array<{ item: ImportItem; createdAt: Date }> = [];
      const today = todayInShanghai();
      let skipped = 0;
      const fresh: Array<ImportItem> = [];
      for (const item of args.items) {
        const rawMatch = known.some(
          (k) => titleSimilarity(item.title, k.title) >= 0.999,
        );
        if (rawMatch) {
          skipped += 1;
          const createdAt = parseCreatedAt(item.createdAt);
          const filled = await backfillSentAt(
            (k) => titleSimilarity(item.title, k.title) >= 0.999,
            createdAt,
          );
          if (filled === 0 && createdAt !== null) {
            unplaced.push({ item, createdAt });
          }
        } else {
          fresh.push(item);
        }
      }
      const summaries = await summarizeFragments(
        ctx,
        fresh.map((item) => ({
          raw: item.detail ? `${item.title}（${item.detail}）` : item.title,
          groupName: storedGroupName(item.groupName, nameMap),
          dueText: item.dueText,
        })),
      );
      let added = 0;
      let sort = 500;
      // Phase 1 — similarity verdicts. Clear duplicates are skipped
      // (with the usual backfill attempt); everything else is HELD
      // rather than inserted, because a held fragment can still turn
      // out to be a known notice whose summary drifted too far for
      // bigram overlap to see it.
      const held: Array<{ item: ImportItem; summary: FragmentSummary }> = [];
      for (const [i, item] of fresh.entries()) {
        const summary = summaries[i] ?? cleanFragmentFallback(item.title);
        const candidate: NoticeLike = {
          title: summary.title,
          dueDate: item.dueDate,
        };
        const dup = known.some((k) => isSameNotice(candidate, k));
        if (dup) {
          skipped += 1;
          const createdAt = parseCreatedAt(item.createdAt);
          const filled = await backfillSentAt(
            (k) => isSameNotice(candidate, k),
            createdAt,
          );
          if (filled === 0 && createdAt !== null) {
            unplaced.push({ item, createdAt });
          }
          continue;
        }
        held.push({ item, summary });
      }
      // Phase 2 — semantic dedupe of the held fragments against every
      // row already on the page. A fragment the pairing pass matches
      // to an existing row is that row's notice after all: skip the
      // insert, and give the row the fragment's send time if it has
      // none. Only fragments paired to nothing are genuinely new.
      const insertable: Array<{ item: ImportItem; summary: FragmentSummary }> =
        [];
      if (held.length > 0) {
        const pairRows: PairingRow[] = [];
        for (const k of known) {
          if (k.id === null) continue;
          pairRows.push({
            id: k.id,
            title: k.title,
            detail: k.detail,
            groupName: k.groupName,
            dueText: k.dueText,
          });
        }
        const pairs = await pairFragmentsToRows(
          ctx,
          held.map(({ item }) => ({
            raw: item.detail
              ? `${item.title}（${item.detail}）`
              : item.title,
            groupName: item.groupName,
            dueText: item.dueText,
          })),
          pairRows,
        );
        for (const [idx, h] of held.entries()) {
          const rowId = pairs.get(idx);
          if (rowId === undefined) {
            insertable.push(h);
            continue;
          }
          skipped += 1;
          const createdAt = parseCreatedAt(h.item.createdAt);
          const k = known.find((x) => x.id === rowId);
          if (createdAt !== null && k && k.sentAt === null) {
            await db
              .update(schema.todos)
              .set({ sentAt: createdAt })
              .where(eq(schema.todos.id, rowId));
            k.sentAt = createdAt;
            backfilled += 1;
          }
        }
      }
      // Phase 3 — insert what is genuinely new. Each insert is still
      // re-checked against `known` as it grows, so two fragments of
      // the same new notice in one batch collapse into one row.
      for (const { item, summary } of insertable) {
        const candidate: NoticeLike = {
          title: summary.title,
          dueDate: item.dueDate,
        };
        if (known.some((k) => isSameNotice(candidate, k))) {
          skipped += 1;
          continue;
        }
        const sentAt = parseCreatedAt(item.createdAt);
        known.push({
          id: null,
          ...candidate,
          sentAt,
          detail: summary.detail || item.detail,
          groupName: storedGroupName(item.groupName, nameMap),
          dueText: item.dueText,
        });
        // A notice whose deadline has already passed must not land in
        // 待处理 just because the listener didn't flag it as past.
        const past =
          item.past || (item.dueDate !== null && item.dueDate < today);
        await db.insert(schema.todos).values({
          title: summary.title,
          detail: summary.detail || item.detail,
          dueDate: item.dueDate,
          dueText: item.dueText,
          dueTime: item.dueTime,
          groupName: storedGroupName(item.groupName, nameMap),
          tags: JSON.stringify(
            summary.tags.length > 0 ? summary.tags : item.tags,
          ),
          status: past ? "past" : "open",
          inCalendar: 0,
          source: "listener",
          sortOrder: sort,
          sentAt,
        });
        sort += 1;
        added += 1;
      }
      // Repair pass: send times of similarity-skipped duplicates that
      // still could not be placed get one semantic pairing attempt
      // against the rows still missing one. This is what lets a full
      // replay of todos.json fill in 发送于 for the rows already on
      // the page, whose summarized titles no longer resemble the raw
      // fragments they came from.
      if (unplaced.length > 0) {
        const candidates: PairingRow[] = [];
        for (const k of known) {
          if (k.id === null || k.sentAt !== null) continue;
          candidates.push({
            id: k.id,
            title: k.title,
            detail: k.detail,
            groupName: k.groupName,
            dueText: k.dueText,
          });
        }
        const pairs = await pairFragmentsToRows(
          ctx,
          unplaced.map((u) => ({
            raw: u.item.detail
              ? `${u.item.title}（${u.item.detail}）`
              : u.item.title,
            groupName: u.item.groupName,
            dueText: u.item.dueText,
          })),
          candidates,
        );
        for (const [itemIdx, rowId] of pairs) {
          const u = unplaced[itemIdx];
          if (!u) continue;
          await db
            .update(schema.todos)
            .set({ sentAt: u.createdAt })
            .where(eq(schema.todos.id, rowId));
          const k = known.find((x) => x.id === rowId);
          if (k) k.sentAt = u.createdAt;
          backfilled += 1;
        }
      }
      const now = new Date();
      const state = await readSyncState(ctx);
      if (state) {
        await db
          .update(schema.syncState)
          .set({
            status: "idle",
            lastSyncedAt: now,
            lastAdded: added,
            lastError: null,
          })
          .where(eq(schema.syncState.id, 1));
      } else {
        await db.insert(schema.syncState).values({
          id: 1,
          status: "idle",
          lastSyncedAt: now,
          lastAdded: added,
        });
      }
      // The run log gets one line per finished sync (SPACE-UI.md:
      // listsynclog). The agent's fallback call — empty items plus a
      // note saying why ev could not be read — is a failed sync, not a
      // completion, and is logged as such.
      await appendSyncLog(
        ctx,
        args.items.length === 0 && args.note
          ? `同步未完成：${args.note}`
          : `同步完成：新增 ${added} 条待办`,
      );
      ctx.invalidateQueries();
      return { added, skipped, renamed, backfilled };
    },
  }),

  importJudgedTodos: defineAction({
    description:
      "Imports todos the sync agent already judged and structured from ALL new group messages (the openmuse-qq `new` full-message read, docs/SPACE.md recommended route): items arrive as finished todos under the fixed field template (title, one-line action in detail, action deadline in dueDate/dueTime, plus eventTime/reward/location/howToApply/contacts/warnings stored as structured fields), so no server-side summarization runs — each is skipped if it matches a notice already on the page (title similarity + due-date gate, tombstones included) and otherwise inserted; existing rows' status and calendar flags are never touched (a skipped duplicate may only donate its send time to a row still missing one). Also persists the read's new cursor (newCursor) onto the sync_state row so the next sync continues from it — the cursor advances only when this import lands, and a failure report (empty items + note, no cursor) leaves it untouched. Each finished import writes one run-log entry.",
    request: z.object({
      items: z
        .array(
          z.object({
            // Finished todos, already judged and summarized by the
            // agent from the raw messages — the caps match the page's
            // own editable fields.
            title: z.string().trim().min(1).max(80),
            detail: z.string().trim().max(300).default(""),
            // Structured fields from the fixed extraction template
            // (see requestSync's judging rules). dueDate/dueTime above
            // are the ACTION deadline (what the countdown runs
            // against); eventTime is the event's own time as display
            // text and never drives the countdown.
            eventTime: z.string().trim().max(120).default(""),
            reward: z.string().trim().max(200).default(""),
            location: z.string().trim().max(120).default(""),
            howToApply: z.string().trim().max(300).default(""),
            contacts: z.string().trim().max(300).default(""),
            warnings: z.string().trim().max(300).default(""),
            dueDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD")
              .nullable()
              .default(null),
            dueText: z.string().trim().max(30).default(""),
            dueTime: z
              .string()
              .trim()
              .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "时间格式应为 HH:MM")
              .nullable()
              .default(null),
            groupName: z.string().trim().max(60).default(""),
            tags: z.array(z.string().trim().min(1).max(12)).max(6).default([]),
            // The source message's send time (ISO string or epoch
            // s/ms), resolved by the agent against the message's own
            // send date — relative dates in the notice were already
            // resolved against this moment before the item was built.
            createdAt: z
              .union([z.string().trim().max(40), z.number()])
              .nullish(),
          }),
        )
        .max(100),
      // The cursor from the LAST `new` read of this sync, verbatim.
      // Stored on sync_state so the next sync's --since continues
      // from it. Omit (or null) when the read failed — the stored
      // cursor then stays put and nothing is silently skipped.
      newCursor: z.string().trim().min(1).max(200).nullish(),
      // QQ group id → group name, from OpenQQ's group list on ev.
      // Same sticky persistence as importListenerTodos.
      groupNames: z.record(z.string(), z.string()).optional(),
      note: z.string().trim().max(200).optional(),
    }),
    response: z.object({
      added: z.number(),
      skipped: z.number(),
      renamed: z.number(),
      backfilled: z.number(),
      cursor: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Persist the freshly fetched group names first (same sticky
      // resolution as the todos.json import path).
      for (const [id, name] of saneGroupEntries(args.groupNames)) {
        await db
          .insert(schema.groupNames)
          .values({ groupId: id, name })
          .onConflictDoUpdate({
            target: schema.groupNames.groupId,
            set: { name },
          });
      }
      const nameMap = await buildGroupNameMap(ctx, args.groupNames);
      // Rename pass: rows already on the page whose stored group is
      // still a numeric id we now have a name for. Only group_name
      // changes — never a title, status or calendar flag.
      let renamed = 0;
      const numericRows = await db
        .select({ id: schema.todos.id, groupName: schema.todos.groupName })
        .from(schema.todos);
      for (const row of numericRows) {
        if (isGroupId(row.groupName)) {
          const name = nameMap.get(row.groupName.trim());
          if (name) {
            await db
              .update(schema.todos)
              .set({ groupName: name })
              .where(eq(schema.todos.id, row.id));
            renamed += 1;
          }
        }
      }
      // Dedupe set: EVERY row already on the page plus the tombstones
      // of user-deleted todos, with the same matcher the todos.json
      // import uses. The cursor normally guarantees each message is
      // judged exactly once, but if a sync dies between reading and
      // importing, the next one re-reads the same messages — this
      // matcher is what keeps that from duplicating the page.
      type KnownRow = NoticeLike & { id: number | null; sentAt: Date | null };
      const existing = await db
        .select({
          id: schema.todos.id,
          title: schema.todos.title,
          dueDate: schema.todos.dueDate,
          sentAt: schema.todos.sentAt,
        })
        .from(schema.todos);
      const known: KnownRow[] = existing.map((r) => ({
        id: r.id,
        title: r.title,
        dueDate: r.dueDate,
        sentAt: r.sentAt,
      }));
      const tombstones = await db
        .select({
          title: schema.deletedTodos.title,
          dueDate: schema.deletedTodos.dueDate,
        })
        .from(schema.deletedTodos);
      for (const t of tombstones) {
        known.push({ id: null, title: t.title, dueDate: t.dueDate, sentAt: null });
      }
      const today = todayInShanghai();
      let added = 0;
      let skipped = 0;
      let backfilled = 0;
      let sort = 500;
      for (const item of args.items) {
        const candidate: NoticeLike = {
          title: item.title,
          dueDate: item.dueDate,
        };
        if (known.some((k) => isSameNotice(candidate, k))) {
          skipped += 1;
          // The one write a sync may make to an existing row: fill a
          // still-missing send time from the duplicate that matched
          // it. Statuses and calendar flags are never touched.
          const createdAt = parseCreatedAt(item.createdAt);
          if (createdAt !== null) {
            for (const k of known) {
              if (k.id === null || k.sentAt !== null) continue;
              if (!isSameNotice(candidate, k)) continue;
              await db
                .update(schema.todos)
                .set({ sentAt: createdAt })
                .where(eq(schema.todos.id, k.id));
              k.sentAt = createdAt;
              backfilled += 1;
            }
          }
          continue;
        }
        const sentAt = parseCreatedAt(item.createdAt);
        known.push({ id: null, ...candidate, sentAt });
        // A notice whose deadline has already passed lands as past,
        // not as a fresh 待处理.
        const past = item.dueDate !== null && item.dueDate < today;
        await db.insert(schema.todos).values({
          title: item.title,
          detail: item.detail,
          fields: serializeFields({
            event_time: item.eventTime,
            reward: item.reward,
            location: item.location,
            how_to_apply: item.howToApply,
            contacts: item.contacts,
            warnings: item.warnings,
          }),
          dueDate: item.dueDate,
          dueText: item.dueText,
          dueTime: item.dueTime,
          groupName: storedGroupName(item.groupName, nameMap),
          tags: JSON.stringify(item.tags),
          status: past ? "past" : "open",
          inCalendar: 0,
          source: "listener",
          sortOrder: sort,
          sentAt,
        });
        sort += 1;
        added += 1;
      }
      // Land the sync: advance the cursor (only when the agent
      // actually read and passed one), close out the sync state, and
      // write the run-log line. A failure report (empty items + note,
      // no cursor) still closes the state so the button unwedges, but
      // the cursor stays where it was.
      const now = new Date();
      const note = args.note ?? null;
      const failed = args.items.length === 0 && note !== null;
      const state = await readSyncState(ctx);
      const cursor = args.newCursor ?? state?.messageCursor ?? null;
      if (state) {
        await db
          .update(schema.syncState)
          .set({
            status: "idle",
            lastSyncedAt: failed ? state.lastSyncedAt : now,
            lastAdded: failed ? state.lastAdded : added,
            lastError: failed ? note : null,
            messageCursor: cursor,
          })
          .where(eq(schema.syncState.id, 1));
      } else {
        await db.insert(schema.syncState).values({
          id: 1,
          status: "idle",
          lastSyncedAt: failed ? null : now,
          lastAdded: failed ? null : added,
          messageCursor: cursor,
        });
      }
      await appendSyncLog(
        ctx,
        failed && note !== null
          ? `同步未完成：${note}`
          : `同步完成：新增 ${added} 条待办`,
      );
      ctx.invalidateQueries();
      return { added, skipped, renamed, backfilled, cursor };
    },
  }),

  repairSyncDuplicates: defineAction({
    description:
      "Removes duplicate rows that earlier syncs re-imported on top of notices already on the page; keeps the user's original rows and their statuses untouched. Two passes: title similarity, then a conservative semantic pass for pairs similarity cannot see (e.g. 「提交历史活动导入材料」 vs 「提交纸质版签字材料」) — a merged duplicate hands its send time to the kept row when the kept row has none. Idempotent.",
    request: z.object({}),
    response: z.object({ removed: z.number(), kept: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .orderBy(asc(schema.todos.id));
      // A row is a bad duplicate when it came from the listener, is not
      // something the user has since completed or put in the calendar,
      // and an OLDER row on the page is the same notice (the original —
      // curated, manual, or an earlier import — always wins). Rows are
      // scanned oldest-first, so `kept` accumulates the originals each
      // later row is compared against.
      const kept: NoticeLike[] = [];
      const removedIds = new Set<number>();
      let removed = 0;
      let keptCount = 0;
      for (const row of rows) {
        const self: NoticeLike = { title: row.title, dueDate: row.dueDate };
        const isBadDuplicate =
          row.source === "listener" &&
          row.status !== "done" &&
          row.inCalendar !== 1 &&
          kept.some((k) => isSameNotice(self, k));
        if (isBadDuplicate) {
          await db.delete(schema.todos).where(eq(schema.todos.id, row.id));
          removedIds.add(row.id);
          removed += 1;
        } else {
          kept.push(self);
          keptCount += 1;
        }
      }
      // Semantic pass: bigram similarity is blind to same-notice pairs
      // whose wording diverged when each was summarized separately
      // （提交历史活动导入材料 / 提交纸质版签字材料， 作业下下周提交 /
      // 下下周作业打印上交）. Ask the model which surviving listener
      // rows are the same notice as an OLDER surviving row; a pair
      // merges only when both rows have the SAME status and neither is
      // in the calendar, so a merge can never change what the user
      // sees as done/open/past — it only drops the second copy. The
      // older row wins; if it has no send time and the duplicate does,
      // the time moves over before the duplicate is deleted.
      const survivors = rows.filter(
        (r) =>
          !removedIds.has(r.id) && r.source === "listener" && r.inCalendar !== 1,
      );
      if (survivors.length > 1) {
        const dupPairs = await findDuplicateRowPairs(ctx, survivors);
        const byId = new Map(survivors.map((r) => [r.id, r]));
        for (const [dupId, keepId] of dupPairs) {
          const dup = byId.get(dupId);
          const keep = byId.get(keepId);
          if (!dup || !keep) continue;
          if (removedIds.has(dup.id) || removedIds.has(keep.id)) continue;
          if (dup.status !== keep.status) continue;
          if (keep.sentAt === null && dup.sentAt !== null) {
            await db
              .update(schema.todos)
              .set({ sentAt: dup.sentAt })
              .where(eq(schema.todos.id, keep.id));
            keep.sentAt = dup.sentAt;
          }
          await db.delete(schema.todos).where(eq(schema.todos.id, dup.id));
          removedIds.add(dup.id);
          removed += 1;
          keptCount -= 1;
        }
      }
      if (removed > 0) ctx.invalidateQueries();
      return { removed, kept: keptCount };
    },
  }),

  summarizeExistingTodos: defineAction({
    description:
      "Rewrites listener rows that still carry a raw message fragment as their title into summarized todos (short title, one-line detail, tags); a row whose summary turns out to be a notice already tracked by an older row is removed instead. Never touches a row's status or calendar flag. Idempotent.",
    request: z.object({}),
    response: z.object({ updated: z.number(), removed: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.todos)
        .orderBy(asc(schema.todos.id));
      // "Raw" = a listener row that still looks like a pasted message:
      // no detail was ever written for it, or the title itself carries
      // message debris (long sentence, @全体成员, a link, a [图片]
      // marker). Curated and manual rows always have a detail or a
      // short clean title, so they are left alone.
      const looksRaw = (r: TodoRow): boolean =>
        r.source === "listener" &&
        (r.detail.trim() === "" ||
          r.title.length > 24 ||
          r.title.includes("@") ||
          r.title.includes("http") ||
          r.title.startsWith("["));
      const targets = rows.filter(looksRaw);
      if (targets.length === 0) return { updated: 0, removed: 0 };
      const targetIds = new Set(targets.map((r) => r.id));
      const summaries = await summarizeFragments(
        ctx,
        targets.map((r) => ({
          raw: r.title,
          groupName: r.groupName,
          dueText: r.dueText,
        })),
      );
      // Originals win: non-target rows, plus each target once it has
      // been rewritten (so two fragments of the same new notice collapse
      // into the first one's summary).
      const originals: NoticeLike[] = rows
        .filter((r) => !targetIds.has(r.id))
        .map((r) => ({ title: r.title, dueDate: r.dueDate }));
      let updated = 0;
      let removed = 0;
      for (const [i, row] of targets.entries()) {
        const summary = summaries[i] ?? cleanFragmentFallback(row.title);
        const candidate: NoticeLike = {
          title: summary.title,
          dueDate: row.dueDate,
        };
        // Only an already-expired row may be dropped as a duplicate —
        // collapsing history is safe. An open (or done) row is always
        // rewritten in place instead: it might be a new round of a
        // recurring notice, and the user should see its summary and
        // judge for themselves.
        const duplicatesOriginal =
          row.status === "past" &&
          row.inCalendar !== 1 &&
          originals.some((k) => isSameNotice(candidate, k));
        if (duplicatesOriginal) {
          await db.delete(schema.todos).where(eq(schema.todos.id, row.id));
          removed += 1;
          continue;
        }
        let tags: string[] = [];
        try {
          const parsed: unknown = JSON.parse(row.tags);
          if (Array.isArray(parsed)) {
            tags = parsed.filter(
              (t): t is string => typeof t === "string",
            );
          }
        } catch {
          tags = [];
        }
        await db
          .update(schema.todos)
          .set({
            title: summary.title,
            detail: summary.detail || row.detail,
            tags: JSON.stringify(
              summary.tags.length > 0 ? summary.tags : tags,
            ),
          })
          .where(eq(schema.todos.id, row.id));
        originals.push(candidate);
        updated += 1;
      }
      if (updated > 0 || removed > 0) ctx.invalidateQueries();
      return { updated, removed };
    },
  }),

  updateListenerState: defineAction({
    description:
      "Writes the listener state the sync agent read on ev (data/status.json object and data/groups.json array) into the backend cache that getListenerStatus and listGroups serve. Detects listener-state changes and watch-list changes and writes run-log entries for them; clears a pending page-side watch save once the applied watched set matches it.",
    request: z.object({
      status: z.record(z.string(), z.unknown()).nullable().optional(),
      groups: z
        .array(z.record(z.string(), z.unknown()))
        .max(1000)
        .nullable()
        .optional(),
      host: z.string().trim().max(60).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const prev = await readListenerState(ctx);
      const prevStatus = parseJsonObject(prev?.statusJson ?? null);
      const prevGroups = parseJsonArray(prev?.groupsJson ?? null);
      const set: Partial<{
        statusJson: string;
        groupsJson: string;
        pendingWatch: string | null;
        host: string;
        updatedAt: Date;
      }> = { updatedAt: new Date() };
      if (args.host !== undefined) set.host = args.host;
      let newWatched: Set<string> | null = null;
      if (args.groups !== undefined && args.groups !== null) {
        set.groupsJson = JSON.stringify(args.groups);
        newWatched = watchedIdsOf(args.groups);
        // A pending page-side save is fulfilled once the applied
        // watched set matches what the user saved.
        if (prev?.pendingWatch) {
          const pending = new Set(
            parseJsonArray(prev.pendingWatch).map((v) => String(v)),
          );
          if (setsEqual(pending, newWatched)) set.pendingWatch = null;
        }
      }
      if (args.status !== undefined && args.status !== null) {
        set.statusJson = JSON.stringify(args.status);
      }
      if (prev) {
        await db
          .update(schema.listenerState)
          .set(set)
          .where(eq(schema.listenerState.id, 1));
      } else {
        await db.insert(schema.listenerState).values({ id: 1, ...set });
      }
      // Run log (SPACE-UI.md listsynclog): a listener state change and
      // a watch-list change each get one entry. The very first write
      // only establishes the baseline — it is not a change.
      const prevState =
        prevStatus && typeof prevStatus.state === "string"
          ? prevStatus.state
          : null;
      const nextState =
        args.status && typeof args.status.state === "string"
          ? args.status.state
          : null;
      if (prevState !== null && nextState !== null && prevState !== nextState) {
        await appendSyncLog(ctx, `监听状态变化：${prevState} → ${nextState}`);
      }
      if (newWatched !== null && prev) {
        const prevWatched = watchedIdsOf(prevGroups);
        if (!setsEqual(prevWatched, newWatched)) {
          await appendSyncLog(
            ctx,
            `读取名单变更：现在读取 ${newWatched.size} 个群`,
          );
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getListenerStatus: defineAction({
    description:
      "Returns the cached listener status (ev's data/status.json, as last written by the sync agent via updateListenerState) and the host it came from. status is null until the first sync writes it — the page then hides the listener part of its status line.",
    request: z.object({}),
    response: z.object({
      status: z.record(z.string(), z.unknown()).nullable(),
      host: z.string(),
    }),
    async handler(ctx) {
      const row = await readListenerState(ctx);
      return {
        status: parseJsonObject(row?.statusJson ?? null),
        host: row?.host ?? "ev",
      };
    },
  }),

  listGroups: defineAction({
    description:
      "Returns the cached QQ group list (ev's data/groups.json, as last written by the sync agent) normalized to the page's Group shape. cached is false until the first sync writes it — the page then shows its no-group-list note.",
    request: z.object({}),
    response: z.object({
      cached: z.boolean(),
      groups: z.array(groupShape),
    }),
    async handler(ctx) {
      const row = await readListenerState(ctx);
      if (!row?.groupsJson) return { cached: false, groups: [] };
      const groups = parseJsonArray(row.groupsJson)
        .map(normalizeGroup)
        .filter((g): g is NonNullable<typeof g> => g !== null);
      return { cached: true, groups };
    },
  }),

  saveGroups: defineAction({
    description:
      "Saves the watch list the user picked on the page as pending, then spawns the user's agent to apply it on ev (node src/main.mjs watch …) and write the fresh groups/status back via updateListenerState.",
    request: z.object({
      watch: z.array(z.string().trim().min(1).max(20)).max(300),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const prev = await readListenerState(ctx);
      const pending = JSON.stringify(args.watch);
      if (prev) {
        await db
          .update(schema.listenerState)
          .set({ pendingWatch: pending, updatedAt: new Date() })
          .where(eq(schema.listenerState.id, 1));
      } else {
        await db.insert(schema.listenerState).values({
          id: 1,
          pendingWatch: pending,
          updatedAt: new Date(),
        });
      }
      const spawned = await spawnAndRecord(
        ctx,
        [
            "任务：把新的 QQ 群读取名单应用到 ev 上的 openmuse-qq，并把应用后的状态写回「QQ群待办监听」页面（web artifact slug: qqqun-dai-ban-jian-ting-2）。只做下面两步，不要做其他事。",
            "",
            `1. 用 InstaBox 连接器在 ev 上执行一条命令：cd /data/home/openmuse-qq && node src/main.mjs watch ${args.watch.join(" ")}（括号里是保存后全部要读取的群号；名单为空时就只执行 node src/main.mjs watch、不带任何群号。程序运行中立即切换名单，不重启 QQ。）只有命令失败时（ev 休眠或到时长上限），才先 resume ev 再重试一次（QQ 会话会保留，不用重新扫码）。`,
            "2. 读 /data/home/openmuse-qq/data/groups.json 和 data/status.json，把内容原样交给 updateListenerState 动作：status 传 status.json 的整个对象，groups 传 groups.json 里的 groups 数组，host 传 \"ev\"。不要改写任何内容。",
        ].join("\n"),
        {
          kind: "watch-save",
          label: "应用读取名单",
          expectsAction: "updateListenerState",
        },
      );
      if (!spawned) {
        await appendSyncLog(ctx, "读取名单已保存，但应用任务没启动起来", true);
        throw new Error("名单已保存，但同步任务没启动起来，请稍后再试");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listSyncLog: defineAction({
    description:
      "Returns the backend's run log (sync completions, watch-list changes, listener state changes), newest first.",
    request: z.object({
      limit: z.number().int().min(1).max(100).default(20),
    }),
    response: z.object({
      entries: z.array(
        z.object({
          at: z.number(),
          text: z.string(),
          internal: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.syncLog)
        .orderBy(desc(schema.syncLog.id))
        .limit(args.limit);
      return {
        entries: rows.map((r) => ({
          at: r.at.getTime(),
          text: r.text,
          internal: r.internal === 1,
        })),
      };
    },
  }),
} satisfies ActionsModule;
