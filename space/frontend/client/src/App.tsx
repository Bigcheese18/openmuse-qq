// QQ 群待办 — the page from openmuse-qq's space/index.html (the user's
// own single-file UI), ported to React. Contract: docs/SPACE-UI.md in
// that repo. The page talks to the backend only through call(op,
// params); here call() is adapted to this space's typed server actions
// (SPACE-UI.md §6: "平台调用服务端函数的方式不是 POST /<接口名> 时，只改
// call()"). Two translations live in that adapter: the space stores
// expired todos as status "past" while the page computes expiry itself
// (wire "past" → page "expired" and back), and the optional operations
// report a `missing` error until the sync agent has written the
// listener-state cache, so their panels hide exactly as the doc says.
//
// Every change shows at once, is sent to the backend, and is rolled
// back if the backend refuses it — same behavior as the source page.

import {
useEffect,
useRef,
useState,
type FormEvent,
type ReactNode,
} from "react";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type WireTodo = ApiResponse<typeof api, "listTodos">["todos"][number];

// ============ Connection to the backend ============
interface OpError extends Error {
  missing?: boolean;
}

function opError(message: string, missing = false): OpError {
  const e = new Error(message) as OpError;
  if (missing) e.missing = true;
  return e;
}

function errMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "请稍后再试");
}

async function call(op: string, params: Record<string, unknown> = {}): Promise<unknown> {
  try {
    switch (op) {
      case "listtodos":
        return await api.listTodos({});
      case "getsyncstatus": {
        const s = await api.getSyncStatus({});
        return {
          syncing: s.status === "running",
          lastSyncAt: s.lastSyncedAt,
          added: s.lastAdded,
          error: s.lastError,
        };
      }
      case "requestsync":
        // The page's 刷新 button: viaStandby lets the backend hand
        // the sync to the standby agent this page warmed on open
        // instead of spawning (and cold-starting) a dedicated task.
        return await api.requestSync({ viaStandby: true });
      case "warmupagent":
        // Page-open warm-up: the backend spawns a standby agent that
        // boots immediately and waits for commands (calendar taps are
        // then picked up by an already-awake agent).
        return await api.warmUpAgent({});
      case "getagentstatus":
        return await api.getAgentStatus({});
      case "addtodo": {
        const r = await api.addTodo({
          title: String(params.title ?? ""),
          detail: "",
          dueDate: (params.due_date as string | null) ?? null,
          dueText: "",
          dueTime: (params.due_time as string | null) ?? null,
          groupName: "",
          tags: [],
        });
        return { todo: r.todo };
      }
      case "updatetodo": {
        const r = await api.updateTodo({
          id: params.id as number,
          ...(params.title !== undefined
            ? { title: params.title as string }
            : {}),
          ...(params.detail !== undefined
            ? { detail: params.detail as string }
            : {}),
          ...(params.due_date !== undefined
            ? { due_date: params.due_date as string | null }
            : {}),
          ...(params.due_time !== undefined
            ? { due_time: params.due_time as string | null }
            : {}),
          ...(params.event_time !== undefined
            ? { event_time: params.event_time as string }
            : {}),
          ...(params.reward !== undefined
            ? { reward: params.reward as string }
            : {}),
          ...(params.location !== undefined
            ? { location: params.location as string }
            : {}),
          ...(params.how_to_apply !== undefined
            ? { how_to_apply: params.how_to_apply as string }
            : {}),
          ...(params.contacts !== undefined
            ? { contacts: params.contacts as string }
            : {}),
          ...(params.warnings !== undefined
            ? { warnings: params.warnings as string }
            : {}),
          ...(params.in_calendar !== undefined
            ? { in_calendar: params.in_calendar as boolean }
            : {}),
        });
        return { todo: r.todo };
      }
      case "requestcalendar": {
        // The REAL phone-calendar flow: the backend records a pending
        // operation and spawns the user's agent to create/delete the
        // actual event; the stored in_calendar flips only on the
        // agent's confirm (the card shows the target state meanwhile
        // and rolls back on failure).
        const r = await api.requestCalendar({
          id: params.id as number,
          in_calendar: params.in_calendar as boolean,
        });
        return { state: r.state, error: r.error, todo: r.todo };
      }
      case "requestcalendarbatch":
        // Same flow for several todos at once, but ONE spawned agent
        // (one cold start) handles all of them.
        return await api.requestCalendarBatch({
          ids: params.ids as number[],
          in_calendar: params.in_calendar as boolean,
        });
      case "getcalendarstate":
        return await api.getCalendarState({ id: params.id as number });
      case "settodostatus": {
        // The page's "expired" is the space's stored "past".
        const status =
          params.status === "expired"
            ? "past"
            : (params.status as "open" | "done");
        const r = await api.setTodoStatus({
          id: params.id as number,
          status,
        });
        return { todo: r.todo };
      }
      case "deletetodo":
        return await api.deleteTodo({ id: params.id as number });
      case "listgroups": {
        const r = await api.listGroups({});
        if (!r.cached) throw opError(`后端还没有 ${op} 接口`, true);
        return { groups: r.groups };
      }
      case "savegroups":
        return await api.saveGroups({ watch: params.watch as string[] });
      case "getlistenerstatus": {
        const r = await api.getListenerStatus({});
        if (!r.status) throw opError(`后端还没有 ${op} 接口`, true);
        return { ...r.status, host: r.host };
      }
      case "listsynclog":
        return await api.listSyncLog({
          limit: (params.limit as number) ?? 20,
        });
      default:
        throw opError(`后端还没有 ${op} 接口`, true);
    }
  } catch (error) {
    if ((error as OpError)?.missing) throw error;
    throw opError(errMessage(error));
  }
}

// ============ Records: backend fields → page ============
type PageStatus = "open" | "done" | "expired";

// The structured notice fields, as labeled rows on the card. The card
// itself shows only title + deadline + the one-line action (detail);
// these live in the folded 详情 block, contacts included.
interface PageFields {
  eventTime: string;
  reward: string;
  location: string;
  howToApply: string;
  contacts: string;
  warnings: string;
}

interface PageTodo {
  id: string;
  ref: number;
  kind: "todo" | "activity";
  title: string;
  detail: string;
  fields: PageFields;
  due: string | null;
  dueHasTime: boolean;
  dueText: string | null;
  place: string | null;
  status: PageStatus;
  tags: string[];
  badges: Array<{ text: string; tone?: string }>;
  calendar: boolean;
  // Real-calendar operation still syncing in the background ("add"
  // while the agent creates the phone event, "remove" while it
  // deletes it). The button renders this as its own 同步中 state —
  // never as the confirmed 已在日历 state — and a reverse tap while
  // syncing is queued in calQueued and only runs once this operation
  // has landed. A failure rolls `calendar` back to the pre-tap state
  // and calError holds the failure's reason for the card.
  calPending: "add" | "remove" | null;
  calQueued: "add" | "remove" | null;
  calError: string | null;
  group: string;
  sentAt: string | null;
  recalledAt: string | null;
  example: boolean;
}

// Milliseconds, seconds, a numeric string or ISO text → ISO text, or null.
function toIso(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  const n =
    typeof value === "number"
      ? value
      : /^\d+(\.\d+)?$/.test(String(value))
        ? Number(value)
        : NaN;
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// due_date ('YYYY-MM-DD'; '… 24:00' / '… 晚' and full times also read)
// + due_time ('HH:MM' or empty) → { due, dueHasTime }.
function readDue(
  dateValue: string | number | null | undefined,
  timeValue?: string | null,
): { due: string | null; dueHasTime: boolean } {
  if (dateValue === undefined || dateValue === null || dateValue === "") {
    return { due: null, dueHasTime: false };
  }
  const text = String(dateValue).trim();
  const m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (typeof dateValue === "number" || !m || /T\d|^\d+$/.test(text)) {
    const due = toIso(dateValue);
    return { due, dueHasTime: Boolean(due) };
  }
  const yyyy = m[1] ?? "1970";
  const mm = (m[2] ?? "1").padStart(2, "0");
  const dd = (m[3] ?? "1").padStart(2, "0");
  const date = `${yyyy}-${mm}-${dd}`;
  const tm =
    String(timeValue ?? "").match(/^(\d{1,2}):(\d{2})/) ??
    text.slice(m[0].length).match(/(\d{1,2}):(\d{2})/);
  const time = tm
    ? tm[1] === "24"
      ? "23:59"
      : `${(tm[1] ?? "0").padStart(2, "0")}:${tm[2] ?? "00"}`
    : null;
  return { due: `${date}T${time ?? "23:59"}:00+08:00`, dueHasTime: Boolean(time) };
}

// The page's date and time inputs → the wire fields.
const dueFields = (date: string, time: string) => ({
  due_date: date || null,
  due_time: date && time ? time : null,
});

function fromSpace(r: WireTodo): PageTodo {
  const { due, dueHasTime } = readDue(r.due_date, r.due_time);
  return {
    id: String(r.id),
    ref: r.id,
    kind: "todo",
    title: r.title,
    detail: r.detail,
    fields: {
      eventTime: r.fields.event_time,
      reward: r.fields.reward,
      location: r.fields.location,
      howToApply: r.fields.how_to_apply,
      contacts: r.fields.contacts,
      warnings: r.fields.warnings,
    },
    due,
    dueHasTime,
    dueText: r.due_text ? r.due_text : null,
    place: null,
    // The space stores "past" for expired; the page wants it explicit
    // so undated expired rows don't resurface as open.
    status: r.status === "done" ? "done" : r.status === "past" ? "expired" : "open",
    tags: r.tags,
    badges: [],
    // While a calendar operation is still syncing, the card shows its
    // target state (the tap was optimistic); the stored flag catches
    // up when the agent confirms, and a failure restores it.
    calendar:
      r.calendar_pending && r.calendar_op
        ? r.calendar_op === "add"
        : r.in_calendar,
    calPending: r.calendar_pending ? r.calendar_op : null,
    calQueued: null,
    calError: r.calendar_error,
    group: r.group_name,
    sentAt:
      r.group_name && r.sent_at != null
        ? new Date(r.sent_at).toISOString()
        : null,
    recalledAt: null,
    example: false,
  };
}

// What a write answers: { todo }, the record itself, or nothing usable
// (the page then keeps its own change).
function recordOf(body: unknown): PageTodo | null {
  if (body === null || typeof body !== "object") return null;
  const rec =
    (body as { todo?: unknown }).todo ?? (body as { item?: unknown }).item ?? body;
  if (
    rec !== null &&
    typeof rec === "object" &&
    "id" in rec &&
    "title" in rec
  ) {
    return fromSpace(rec as WireTodo);
  }
  return null;
}

interface SyncInfo {
  syncing: boolean;
  lastSyncAt: string | null;
  added: number;
  error: string | null;
}

function syncFromValue(v: unknown): SyncInfo {
  const s = (v ?? {}) as {
    syncing?: unknown;
    lastSyncAt?: string | number | null;
    added?: unknown;
    error?: unknown;
  };
  return {
    syncing: Boolean(s.syncing),
    lastSyncAt: toIso(s.lastSyncAt),
    added: Number(s.added ?? 0) || 0,
    error: typeof s.error === "string" ? s.error : null,
  };
}

// The standby-agent state shown at the front of the status line:
// starting (a standby is booting), ready (one is awake and polling
// for commands — a calendar tap is picked up within seconds), busy
// (an agent task is working), idle (nobody on duty; the page re-warms
// while it stays open).
interface AgentInfo {
  state: "idle" | "starting" | "ready" | "busy";
  readyAt: number | null;
  activeLabel: string | null;
}

function agentFromValue(v: unknown): AgentInfo {
  const o = (v ?? {}) as {
    state?: unknown;
    readyAt?: unknown;
    activeLabel?: unknown;
  };
  return {
    state:
      o.state === "starting" || o.state === "ready" || o.state === "busy"
        ? o.state
        : "idle",
    readyAt: typeof o.readyAt === "number" ? o.readyAt : null,
    activeLabel: typeof o.activeLabel === "string" ? o.activeLabel : null,
  };
}

interface ListenerInfo {
  state: string;
  qq: string;
  groups: number | null;
  host: string;
}

// getlistenerstatus forwards openmuse-qq's data/status.json as cached:
// the group count comes from `watching` when no explicit count exists.
function listenerFrom(s: Record<string, unknown>): ListenerInfo {
  const groups = Number.isInteger(s.groups)
    ? (s.groups as number)
    : Array.isArray(s.watching)
      ? s.watching.length
      : null;
  return {
    state: typeof s.state === "string" ? s.state : "",
    qq: s.qq ? String(s.qq) : "",
    groups,
    host: typeof s.host === "string" ? s.host : "",
  };
}

interface GroupInfo {
  id: string;
  name: string;
  memberCount: number | null;
  watched: boolean;
  lastMessageAt: string | null;
  example?: boolean;
}

interface LogEntry {
  at: number;
  text: string;
  internal: boolean;
}

// ============ Helpers ============
const TZ = "Asia/Shanghai";

interface DateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  weekday: string;
}

function parts(d: string | number): DateParts {
  const p: Record<string, string> = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
      .formatToParts(new Date(d))
      .map((x) => [x.type, x.value]),
  );
  return {
    year: p.year ?? "",
    month: String(+(p.month ?? "1")),
    day: String(+(p.day ?? "1")),
    hour: p.hour ?? "",
    minute: p.minute ?? "",
    weekday: p.weekday ?? "",
  };
}

const WEEK: Record<string, string> = {
  Mon: "周一",
  Tue: "周二",
  Wed: "周三",
  Thu: "周四",
  Fri: "周五",
  Sat: "周六",
  Sun: "周日",
};

// Calendar days between today and a date, both counted in Beijing time.
function dayIndex(d: string | number): number {
  const p = parts(d);
  return Date.UTC(+p.year, +p.month - 1, +p.day) / 86400000;
}

function dateInput(d: string | null): string {
  if (!d) return "";
  const p = parts(d);
  return `${p.year}-${p.month.padStart(2, "0")}-${p.day.padStart(2, "0")}`;
}

function timeInput(t: PageTodo): string {
  if (!t.due || !t.dueHasTime) return "";
  const p = parts(t.due);
  return `${p.hour}:${p.minute}`;
}

const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

// ============ Status, filters, horizons ============
function statusOf(t: PageTodo): PageStatus {
  return t.status === "done"
    ? "done"
    : t.status === "expired" || (t.due && new Date(t.due) < new Date())
      ? "expired"
      : "open";
}

const FILTERS: Array<[string, string, (t: PageTodo) => boolean]> = [
  ["open", "待处理", (t) => statusOf(t) === "open"],
  ["calendar", "已加日历", (t) => t.calendar],
  ["done", "已完成", (t) => statusOf(t) === "done"],
  ["expired", "已过期", (t) => statusOf(t) === "expired"],
  ["all", "全部", () => true],
];

const HORIZONS: Array<[string, string]> = [
  ["today", "今天"],
  ["tomorrow", "明天"],
  ["week", "7 天内"],
  ["later", "更晚"],
  ["none", "没写截止时间"],
  ["expired", "已过期"],
  ["done", "已完成"],
];

function horizonOf(t: PageTodo): string {
  const status = statusOf(t);
  if (status !== "open") return status;
  if (!t.due) return "none";
  const days = dayIndex(t.due) - dayIndex(Date.now());
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : days <= 7 ? "week" : "later";
}

// The folded 详情 rows of a card: only the structured fields the
// notice actually stated, in reading order. Contacts live here on
// purpose — folded by default, one tap away.
function fieldRows(t: PageTodo): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (t.fields.reward) rows.push(["奖励", t.fields.reward]);
  if (t.fields.location) rows.push(["地点", t.fields.location]);
  if (t.fields.howToApply) rows.push(["报名", t.fields.howToApply]);
  if (t.fields.contacts) rows.push(["联系", t.fields.contacts]);
  if (t.fields.warnings) rows.push(["注意", t.fields.warnings]);
  return rows;
}

const CAL_ICON = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

const STATES: Record<string, [string, string]> = {
  online: ["在听", ""],
  waiting_login: ["等登录", " wait"],
  starting: ["启动中", " wait"],
  offline: ["已掉线", " off"],
  stopped: ["已停止", " off"],
  failed: ["出错了", " off"],
};

// Deleting waits out the undo window before it reaches the backend:
// undo never needs a restore operation.
const UNDO_MS = 5000;

export function App() {
  // Page data lives in refs, mutated in place exactly like the source
  // page's globals; `bump` re-renders after each mutation batch.
  const [, setTick] = useState(0);
  const bump = () => setTick((x) => x + 1);
  const todosRef = useRef<PageTodo[]>([]);
  const loadStateRef = useRef<"loading" | "ready" | "error">("loading");
  const loadErrorRef = useRef("");
  const listenerRef = useRef<ListenerInfo | null>(null);
  const syncRef = useRef<SyncInfo | null>(null);
  const agentRef = useRef<AgentInfo | null>(null);
  // Last time this page asked the backend to warm a standby agent up;
  // throttles the re-warm that keeps one on duty while the page is open.
  const lastWarmRef = useRef(0);
  const groupsRef = useRef<GroupInfo[] | null>(null);
  const groupsNoteRef = useRef<{ kind: "missing" | "error"; message: string } | null>(null);
  const groupsUnavailableRef = useRef(false);
  const logRef = useRef<LogEntry[] | null>(null);
  const pendingDeletes = useRef(
    new Map<string, { t: PageTodo; index: number; timer: ReturnType<typeof setTimeout> }>(),
  );
  // Generation counter per todo for calendar background watchers: a
  // newer operation (or a reload that restarts the watch) supersedes
  // older watchers, which then stop without touching the card.
  const calGenRef = useRef(new Map<string, number>());
  // Reverse calendar intent tapped while an operation is still
  // syncing: it waits here and runs only once the in-flight operation
  // has landed, so a quick 加入→移除 can never delete an event that
  // does not exist yet or create a duplicate.
  const calQueueRef = useRef(
    new Map<string, { on: boolean; resolve: (ok: boolean) => void }>(),
  );

  const [filter, setFilter] = useState<string>(() => {
    const saved = store.get("qqtodo-filter") || "open";
    return FILTERS.some((f) => f[0] === saved) ? saved : "open";
  });
  const [confirming, setConfirming] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState<string | null>(null);
  const [toastState, setToastState] = useState<{
    text: string;
    undo: (() => void) | null;
  } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addSubmitting, setAddSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [groupDraft, setGroupDraft] = useState<ReadonlySet<string>>(new Set());
  const [groupView, setGroupView] = useState<"all" | "on" | "off">("all");
  const [groupQuery, setGroupQuery] = useState("");
  const [groupsSaving, setGroupsSaving] = useState(false);

  const todos = todosRef.current;
  const todoItems = () => todosRef.current.filter((t) => t.kind === "todo");

  // ============ Toast ============
  function showToast(text: string, undoFn?: () => void) {
    setToastState({ text, undo: undoFn ?? null });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastState(null), UNDO_MS);
  }
  const failed = (what: string, error: unknown) =>
    showToast(`${what}失败：${errMessage(error) || "请稍后再试"}`);

  // ============ Loading ============
  async function loadTodos() {
    try {
      const body = (await call("listtodos")) as { todos: WireTodo[] };
      todosRef.current = (Array.isArray(body) ? body : (body.todos ?? []))
        .map(fromSpace)
        .filter((t) => !pendingDeletes.current.has(t.id));
      // A reload mid-flight (page reopened while the agent is still
      // working) restarts the background watch for each syncing row,
      // so its confirmation or failure still lands on the card.
      for (const t of todosRef.current) {
        if (t.calPending) {
          const gen = (calGenRef.current.get(t.id) ?? 0) + 1;
          calGenRef.current.set(t.id, gen);
          void watchCalendar(t, t.calPending === "add", gen);
        }
      }
      loadStateRef.current = "ready";
    } catch (error) {
      if (loadStateRef.current !== "ready") {
        loadStateRef.current = "error";
        loadErrorRef.current = errMessage(error);
      } else {
        failed("刷新", error);
      }
    }
    bump();
  }

  async function loadStatus() {
    const [l, s] = await Promise.allSettled([
      call("getlistenerstatus"),
      call("getsyncstatus"),
    ]);
    if (l.status === "fulfilled") {
      listenerRef.current = listenerFrom(l.value as Record<string, unknown>);
    } else if ((l.reason as OpError)?.missing) {
      listenerRef.current = null;
    }
    if (s.status === "fulfilled") syncRef.current = syncFromValue(s.value);
    bump();
  }

  // The standby agent's state, polled every few seconds while the
  // page is open. When the pool is idle (a standby shift ended, or
  // its task died), warm a fresh one — throttled here and guarded
  // again on the backend — so an agent is effectively always on duty
  // waiting for commands while the user has the page open.
  async function loadAgentStatus() {
    try {
      const s = agentFromValue(await call("getagentstatus"));
      agentRef.current = s;
      bump();
      if (s.state === "idle" && Date.now() - lastWarmRef.current > 15000) {
        lastWarmRef.current = Date.now();
        void call("warmupagent")
          .then(() => loadAgentStatus())
          .catch(() => {});
      }
    } catch {
      // The status line simply omits the agent segment.
    }
  }

  async function loadLog() {
    try {
      const body = (await call("listsynclog", { limit: 20 })) as {
        entries?: LogEntry[];
      };
      logRef.current = body.entries ?? [];
    } catch {
      logRef.current = null; // optional operation
    }
    bump();
  }

  async function loadGroups() {
    groupsNoteRef.current = null;
    bump();
    try {
      const body = (await call("listgroups")) as { groups: GroupInfo[] };
      groupsRef.current = body.groups;
      groupsUnavailableRef.current = false;
      setGroupDraft(
        new Set(body.groups.filter((g) => g.watched).map((g) => g.id)),
      );
    } catch (error) {
      const missing = Boolean((error as OpError)?.missing);
      groupsNoteRef.current = missing
        ? { kind: "missing", message: "" }
        : { kind: "error", message: errMessage(error) };
      groupsUnavailableRef.current = missing;
    }
    bump();
  }

  // ============ Actions ============
  const replace = (t: PageTodo, body: unknown) => {
    const record = recordOf(body);
    if (record) Object.assign(t, record);
  };

  async function setStatus(t: PageTodo, status: PageStatus): Promise<boolean> {
    const before = t.status;
    t.status = status;
    bump();
    try {
      replace(t, await call("settodostatus", { id: t.ref, status }));
      bump();
      return true;
    } catch (error) {
      t.status = before;
      bump();
      failed("保存", error);
      return false;
    }
  }

  // Adding to the calendar is REAL: requestcalendar makes the
  // backend spawn the user's agent, which creates (or deletes) the
  // actual event on the phone calendar and confirms back. The card is
  // OPTIMISTIC but never dishonest about which state it is in:
  //   - the tap flips the intent immediately and the button shows its
  //     own 同步中 state (never the confirmed 已在日历 style) while
  //     watchCalendar waits for the agent's confirmation;
  //   - when the confirmation lands, the button settles into the
  //     confirmed state;
  //   - when it fails, the card rolls back to the pre-tap state, the
  //     reason stays on the card, and a toast says so — never a
  //     silent revert.
  // A reverse tap while syncing does NOT start a second operation:
  // it is queued and runs only once the in-flight one has landed, so
  // a quick 加入→移除 can't try to delete an event that doesn't
  // exist yet (or create a duplicate). Tapping again cancels the
  // queue. A todo without a due date gets the one picked for it first
  // (saved as a plain edit, before the request).
  async function setCalendar(
    t: PageTodo,
    on: boolean,
    due: { date: string; time: string } | null = null,
  ): Promise<boolean> {
    if (due) {
      try {
        replace(
          t,
          await call("updatetodo", { id: t.ref, ...dueFields(due.date, due.time) }),
        );
        bump();
      } catch (error) {
        failed("保存日期", error);
        return false;
      }
    }
    if (t.calPending) {
      // Still syncing: queue the reverse intent (or cancel it when
      // the same intent is tapped again). Nothing is spawned and no
      // flag moves until the in-flight operation lands.
      const prev = calQueueRef.current.get(t.id);
      if (prev && prev.on === on) {
        calQueueRef.current.delete(t.id);
        prev.resolve(false);
        t.calQueued = null;
        bump();
        showToast("已取消排队");
        return false;
      }
      if (prev) prev.resolve(false);
      let resolveFn: (ok: boolean) => void = () => {};
      const promise = new Promise<boolean>((res) => {
        resolveFn = res;
      });
      calQueueRef.current.set(t.id, { on, resolve: resolveFn });
      t.calQueued = on ? "add" : "remove";
      bump();
      showToast(on ? "已排队：同步完自动加入" : "已排队：同步完自动移出");
      return promise;
    }
    setScheduling(null);
    const gen = (calGenRef.current.get(t.id) ?? 0) + 1;
    calGenRef.current.set(t.id, gen);
    t.calendar = on;
    t.calPending = on ? "add" : "remove";
    t.calQueued = null;
    t.calError = null;
    bump();
    const what = on ? "加入日历" : "移出日历";
    try {
      const res = (await call("requestcalendar", {
        id: t.ref,
        in_calendar: on,
      })) as { state: string; error: string | null };
      if (res.state === "done") {
        t.calPending = null;
        bump();
        return true;
      }
      if (res.state === "failed") {
        // Fast failure (no date, task never started): roll back now.
        t.calendar = !on;
        t.calPending = null;
        t.calError = res.error ?? "日历操作没完成";
        bump();
        failed(what, new Error(t.calError));
        return false;
      }
      // Pending: the tap already counts on the card; the watcher
      // reconciles when the agent's confirmation lands.
      void watchCalendar(t, on, gen);
      return true;
    } catch (error) {
      t.calendar = !on;
      t.calPending = null;
      bump();
      failed(what, error);
      return false;
    }
  }

  // Polls one todo's calendar state until the agent's confirmation
  // lands, then reconciles the card with the stored truth: success
  // settles the button into its confirmed state; failure rolls the
  // card back to the pre-tap state, leaves the reason on the card and
  // toasts it. Afterwards, a queued reverse intent (tapped while
  // syncing) runs if it still differs from the landed state. Check
  // once immediately (a fast confirmation may already be in), then
  // every second for the first stretch, easing off to every 2.5s.
  async function watchCalendar(
    t: PageTodo,
    on: boolean,
    gen: number,
  ): Promise<void> {
    const what = on ? "加入日历" : "移出日历";
    const until = Date.now() + 240000;
    let checks = 0;
    while (Date.now() < until) {
      if (checks > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, checks <= 10 ? 1000 : 2500),
        );
      }
      checks += 1;
      let st: { state: string; error: string | null; in_calendar: boolean };
      try {
        st = (await call("getcalendarstate", { id: t.ref })) as {
          state: string;
          error: string | null;
          in_calendar: boolean;
        };
      } catch {
        continue;
      }
      if (st.state === "pending") continue;
      if (calGenRef.current.get(t.id) !== gen) return; // superseded
      t.calPending = null;
      t.calendar = st.in_calendar;
      if (st.state === "failed") {
        t.calError = st.error ?? "日历操作没完成";
        bump();
        failed(what, new Error(t.calError));
      } else {
        bump();
      }
      // The in-flight operation has landed: run a queued reverse
      // intent now, if it still asks for something else.
      const queued = calQueueRef.current.get(t.id);
      if (queued) {
        calQueueRef.current.delete(t.id);
        t.calQueued = null;
        if (queued.on !== t.calendar) {
          void setCalendar(t, queued.on).then(queued.resolve);
        } else {
          queued.resolve(true);
        }
      }
      return;
    }
    // Local watch cap reached: the backend's own stale-pending rule
    // resolves the row and the next reload shows the truth.
    if (calGenRef.current.get(t.id) === gen) {
      const queued = calQueueRef.current.get(t.id);
      if (queued) {
        calQueueRef.current.delete(t.id);
        queued.resolve(false);
      }
      t.calQueued = null;
      bump();
      showToast("还在处理中，稍后再打开页面看结果");
    }
  }

  // Batch add/remove: every target flips optimistically at once and
  // gets its own background watcher, but the backend spawns ONE agent
  // for the whole batch — a single cold start instead of one per
  // todo. Per-item results reconcile individually: an item that fails
  // fast (no date) rolls back on the spot with its reason on the
  // card; the rest settle through their watchers.
  async function setCalendarBatch(list: PageTodo[], on: boolean): Promise<void> {
    const targets = list.filter((t) => !t.calPending && t.calendar !== on);
    if (!targets.length) return;
    const gens = new Map<string, number>();
    for (const t of targets) {
      const gen = (calGenRef.current.get(t.id) ?? 0) + 1;
      calGenRef.current.set(t.id, gen);
      gens.set(t.id, gen);
      t.calendar = on;
      t.calPending = on ? "add" : "remove";
      t.calQueued = null;
      t.calError = null;
    }
    bump();
    const what = on ? "加入日历" : "移出日历";
    try {
      const res = (await call("requestcalendarbatch", {
        ids: targets.map((t) => t.ref),
        in_calendar: on,
      })) as {
        results: Array<{ id: number; state: string; error: string | null }>;
      };
      let failedCount = 0;
      for (const t of targets) {
        const r = res.results.find((x) => x.id === t.ref);
        if (!r || r.state === "pending") {
          void watchCalendar(t, on, gens.get(t.id) ?? 0);
        } else if (r.state === "done") {
          t.calPending = null;
        } else {
          failedCount += 1;
          t.calendar = !on;
          t.calPending = null;
          t.calError = r.error ?? "日历操作没完成";
        }
      }
      bump();
      if (failedCount) {
        showToast(
          `${what}：${targets.length - failedCount} 条已开始处理，${failedCount} 条没能开始（原因在卡片上）`,
        );
      } else {
        showToast(
          on
            ? `正在把 ${targets.length} 条加入日历（一次处理）`
            : `正在把 ${targets.length} 条移出日历（一次处理）`,
        );
      }
    } catch (error) {
      for (const t of targets) {
        t.calendar = !on;
        t.calPending = null;
      }
      bump();
      failed(`批量${what}`, error);
    }
  }

  function removeTodo(t: PageTodo) {
    const index = todosRef.current.indexOf(t);
    todosRef.current.splice(index, 1);
    setConfirming(null);
    const entry = {
      t,
      index,
      timer: setTimeout(() => void sendDelete(t.id), UNDO_MS),
    };
    pendingDeletes.current.set(t.id, entry);
    bump();
    showToast(`已删除：${t.title}`, () => {
      if (!pendingDeletes.current.delete(t.id)) return;
      clearTimeout(entry.timer);
      todosRef.current.splice(
        Math.min(index, todosRef.current.length),
        0,
        t,
      );
      bump();
    });
  }

  async function sendDelete(id: string) {
    const entry = pendingDeletes.current.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingDeletes.current.delete(id);
    try {
      await call("deletetodo", { id: entry.t.ref });
    } catch (error) {
      todosRef.current.splice(
        Math.min(entry.index, todosRef.current.length),
        0,
        entry.t,
      );
      bump();
      failed("删除", error);
    }
  }

  async function requestSyncFlow() {
    setRefreshing(true);
    try {
      await call("requestsync");
      // Poll until the backend says the sync is over (at most 90 s),
      // then reload.
      const until = Date.now() + 90000;
      let sync: SyncInfo = syncRef.current ?? {
        syncing: false,
        lastSyncAt: null,
        added: 0,
        error: null,
      };
      do {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        sync = syncFromValue(await call("getsyncstatus"));
        syncRef.current = sync;
        bump();
      } while (sync.syncing && Date.now() < until);
      await loadTodos();
      if (sync.error) showToast(`同步出错：${sync.error}`);
      else
        showToast(
          sync.syncing
            ? "还在同步，稍后再看"
            : sync.added
              ? `已同步，新增 ${sync.added} 条待办`
              : "已同步，没有新的待办",
        );
    } catch (error) {
      failed("同步", error);
    } finally {
      setRefreshing(false);
      void loadStatus();
      void loadLog();
    }
  }

  // ============ Start ============
  useEffect(() => {
    void loadTodos();
    void loadStatus();
    void loadLog();
    // Opening the page warms a standby agent up right away, so its
    // cold start overlaps with reading the page instead of with the
    // first tap; its state is then kept fresh on a short poll (which
    // also re-warms when a standby shift ends — see loadAgentStatus).
    lastWarmRef.current = Date.now();
    void call("warmupagent").catch(() => {});
    void loadAgentStatus();
    // Leaving the page closes the undo window: send deletes still waiting.
    const onHide = () => {
      for (const id of [...pendingDeletes.current.keys()]) void sendDelete(id);
    };
    window.addEventListener("pagehide", onHide);
    // Every minute: "N 分钟前同步", the time left and, across midnight,
    // the date. Status (and a quiet todo reload) every 5 minutes.
    const t1 = setInterval(() => bump(), 60000);
    const t2 = setInterval(() => {
      void loadStatus();
      void loadTodos();
    }, 300000);
    const t3 = setInterval(() => void loadAgentStatus(), 5000);
    return () => {
      window.removeEventListener("pagehide", onHide);
      clearInterval(t1);
      clearInterval(t2);
      clearInterval(t3);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============ Rendering pieces ============
  function calBlock(date: string | null, none = "未定"): ReactNode {
    if (!date) {
      return (
        <div className="cal none" aria-label="没写日期">
          <span className="m">日期</span>
          <span className="d num">–</span>
          <span className="w">{none}</span>
        </div>
      );
    }
    const p = parts(date);
    return (
      <div className="cal" aria-label={`${p.month}月${p.day}日 ${WEEK[p.weekday] ?? ""}`}>
        <span className="m">{p.month}月</span>
        <span className="d num">{p.day}</span>
        <span className="w">{WEEK[p.weekday] ?? ""}</span>
      </div>
    );
  }

  function dueBlock(t: PageTodo): ReactNode {
    if (!t.due) {
      return t.dueText ? (
        <div className="due">
          <span className="at">{t.dueText}</span>
        </div>
      ) : (
        <div className="due" aria-hidden="true"></div>
      );
    }
    const p = parts(t.due);
    const days = dayIndex(t.due) - dayIndex(Date.now());
    const time = t.dueHasTime ? `${p.hour}:${p.minute}` : "";
    if (statusOf(t) === "done") {
      return (
        <div className="due">
          <span className="at">{time || "当天"} 截止</span>
        </div>
      );
    }
    if (statusOf(t) === "expired") {
      return (
        <div className="due past">
          <span className="left">已过 {Math.max(1, -days)} 天</span>
          <span className="at">
            {p.month}/{p.day} {time}
          </span>
        </div>
      );
    }
    if (!t.dueHasTime) {
      const left =
        days === 0 ? (
          "今天"
        ) : days === 1 ? (
          "明天"
        ) : (
          <>
            <span className="num">{days}</span>
            <small>天</small>
          </>
        );
      return (
        <div className={`due${days <= 2 ? " soon" : ""}`}>
          <span className="left">{left}</span>
          <span className="at">{days <= 1 ? "" : `${p.month}/${p.day} `}当天截止</span>
        </div>
      );
    }
    // Within a day the hours left say more than "今天" / "明天".
    const minutes = Math.round((new Date(t.due).getTime() - Date.now()) / 60000);
    const left =
      minutes < 60 ? (
        <>
          <span className="num">{Math.max(1, minutes)}</span>
          <small>分钟</small>
        </>
      ) : minutes < 24 * 60 ? (
        <>
          <span className="num">{Math.floor(minutes / 60)}</span>
          <small>小时</small>
        </>
      ) : days === 1 ? (
        "明天"
      ) : (
        <>
          <span className="num">{days}</span>
          <small>天</small>
        </>
      );
    return (
      <div className={`due${days <= 2 ? " soon" : ""}`}>
        <span className="left">{left}</span>
        <span className="at">
          {days === 0 ? "今天" : days === 1 ? "明天" : ""} {time} 截止
        </span>
      </div>
    );
  }

  function calButton(t: PageTodo): ReactNode {
    if (statusOf(t) === "done") return null;
    // Syncing is its own state, visually distinct from the confirmed
    // 已在日历 state: the tap has registered and the card shows the
    // intent, but the real event is still being written in the
    // background. Tapping it queues the reverse operation for when
    // this one lands (tapping again cancels the queue) — it never
    // starts a competing operation.
    if (t.calPending) {
      const adding = t.calPending === "add";
      return (
        <button
          className="cal-btn syncing"
          type="button"
          aria-busy="true"
          aria-label={
            adding
              ? "正在加入日历，点一下排队移出"
              : "正在移出日历，点一下排队加入"
          }
          onClick={() => {
            void setCalendar(t, !adding);
          }}
        >
          {CAL_ICON}
          {adding ? "正在加入…" : "正在移出…"}
          {t.calQueued ? (
            <span className="q-hint">
              {t.calQueued === "add" ? "已排队加入" : "已排队移出"}
            </span>
          ) : null}
        </button>
      );
    }
    return t.calendar ? (
      <button
        className="cal-btn added"
        type="button"
        aria-label="已在日历，点一下移出"
        onClick={() => {
          void setCalendar(t, false).then((ok) => {
            if (ok)
              showToast(`已移出日历：${t.title}`, () => {
                void setCalendar(t, true);
              });
          });
        }}
      >
        {CAL_ICON}已在日历
      </button>
    ) : (
      <button
        className="cal-btn"
        type="button"
        onClick={() => {
          // No due date: ask for one first.
          if (t.due) {
            void setCalendar(t, true).then((ok) => {
              if (ok)
                showToast(`已加入日历：${t.title}`, () => {
                  void setCalendar(t, false);
                });
            });
            return;
          }
          setScheduling(t.id);
          setConfirming(null);
          setEditing(null);
        }}
      >
        {CAL_ICON}加入日历
      </button>
    );
  }

  function sentLabel(d: string): string {
    const p = parts(d);
    return `${p.month}月${p.day}日 ${p.hour}:${p.minute} 发`;
  }

  function todoItem(t: PageTodo): ReactNode {
    const st = statusOf(t);
    if (editing === t.id) {
      return (
        <li className="item editing" key={t.id}>
          <span></span>
          {calBlock(t.due)}
          <form
            className="edit"
            onSubmit={(e) => void handleEditSubmit(e, t)}
          >
            <div className="row">
              <input
                className="field"
                type="text"
                {...FIELDS.addTodo.title}
                defaultValue={t.title}
                aria-label="待办内容"
                autoFocus
              />
              <input
                className="field"
                type="date"
                name="date"
                defaultValue={dateInput(t.due)}
                aria-label="截止日期"
              />
              <input
                className="field"
                type="time"
                name="time"
                defaultValue={timeInput(t)}
                aria-label="截止时间（可不填）"
              />
            </div>
            <div className="row">
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.detail}
                defaultValue={t.detail}
                aria-label="要做什么（一句话）"
                placeholder="要做什么（一句话）"
              />
            </div>
            <div className="row">
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.event_time}
                defaultValue={t.fields.eventTime}
                aria-label="活动时间"
                placeholder="活动时间"
              />
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.location}
                defaultValue={t.fields.location}
                aria-label="地点"
                placeholder="地点"
              />
            </div>
            <div className="row">
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.reward}
                defaultValue={t.fields.reward}
                aria-label="奖励 / 学分"
                placeholder="奖励 / 学分"
              />
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.how_to_apply}
                defaultValue={t.fields.howToApply}
                aria-label="报名方式"
                placeholder="报名方式"
              />
            </div>
            <div className="row">
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.contacts}
                defaultValue={t.fields.contacts}
                aria-label="联系人 / QQ群"
                placeholder="联系人 / QQ群"
              />
              <input
                className="field"
                type="text"
                {...FIELDS.updateTodo.warnings}
                defaultValue={t.fields.warnings}
                aria-label="禁止事项"
                placeholder="禁止事项"
              />
            </div>
            <div className="row">
              <button className="btn primary" type="submit">
                保存
              </button>
              <button
                className="btn"
                type="button"
                onClick={() => setEditing(null)}
              >
                取消
              </button>
            </div>
          </form>
        </li>
      );
    }
    return (
      <li className={`item todo is-${st}`} key={t.id}>
        <button
          className="check"
          type="button"
          aria-pressed={st === "done"}
          aria-label={`${st === "done" ? "标为未完成" : "标为完成"}：${t.title}`}
          onClick={() => {
            const before = t.status;
            const next: PageStatus = statusOf(t) === "done" ? "open" : "done";
            void setStatus(t, next).then((ok) => {
              if (ok)
                showToast(
                  next === "done" ? `已完成：${t.title}` : `已放回待处理：${t.title}`,
                  () => {
                    void setStatus(t, before);
                  },
                );
            });
          }}
        >
          <svg viewBox="0 0 16 16">
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
        </button>
        {calBlock(t.due)}
        <div className="body">
          <div className="title">{t.title}</div>
          {t.detail ? <p className="quote">{t.detail}</p> : null}
          {t.fields.eventTime ? (
            <p className="event-time">活动时间：{t.fields.eventTime}</p>
          ) : null}
          <div className="meta">
            {t.group ? (
              <span className="chip src">{t.group}</span>
            ) : (
              <span className="chip">自己加的</span>
            )}
            {t.sentAt ? <span>{sentLabel(t.sentAt)}</span> : null}
            {t.tags.map((tag) => (
              <span className="chip" key={tag}>
                {tag}
              </span>
            ))}
            {t.recalledAt ? <span className="chip warn">原消息已撤回</span> : null}
            {t.example ? <span className="chip example">示例</span> : null}
          </div>
          {fieldRows(t).length ? (
            <details className="more">
              <summary>详情</summary>
              <dl className="field-rows">
                {fieldRows(t).map(([label, value]) => (
                  <div className="field-row" key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ) : null}
          {t.calError ? (
            <div className="cal-error" role="alert">
              {t.calendar ? "没能移出日历" : "日历没加上"}：{t.calError}
            </div>
          ) : null}
          <div className="actions">
            {calButton(t)}
            <span className="spacer"></span>
            <button
              className="link"
              type="button"
              onClick={() => {
                setEditing(t.id);
                setConfirming(null);
                setScheduling(null);
              }}
            >
              编辑
            </button>
            <button
              className="link danger"
              type="button"
              onClick={() => {
                setConfirming(t.id);
                setEditing(null);
                setScheduling(null);
              }}
            >
              删除
            </button>
          </div>
        </div>
        {dueBlock(t)}
        {scheduling === t.id ? (
          <form
            className="schedule"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const date = String(fd.get("date") ?? "");
              if (!date) return;
              const time = String(fd.get("time") ?? "");
              void setCalendar(t, true, { date, time }).then((ok) => {
                if (ok)
                  showToast(`已加入日历：${t.title}`, () => {
                    void setCalendar(t, false);
                  });
              });
            }}
          >
            <span>这条没写截止时间。选个日期再加进日历，这个日期也会记成截止时间：</span>
            <input
              className="field"
              type="date"
              name="date"
              aria-label="日期"
              required
              autoFocus
            />
            <input
              className="field"
              type="time"
              name="time"
              aria-label="时间（可不填）"
            />
            <button className="btn primary" type="submit">
              加入日历
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => setScheduling(null)}
            >
              取消
            </button>
          </form>
        ) : null}
        {confirming === t.id ? (
          <div className="confirm">
            <span>删除「{t.title}」？删掉后不会再从群消息里重新抽出来。</span>
            <button
              className="btn primary"
              type="button"
              onClick={() => removeTodo(t)}
            >
              删除
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => setConfirming(null)}
            >
              取消
            </button>
          </div>
        ) : null}
      </li>
    );
  }

  async function handleEditSubmit(e: FormEvent<HTMLFormElement>, t: PageTodo) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const title = String(fd.get("title") ?? "").trim();
    if (!title) return;
    // Only what the user changed goes to the backend.
    const date = String(fd.get("date") ?? "");
    const time = String(fd.get("time") ?? "");
    const change: Record<string, unknown> = {};
    if (title !== t.title) change.title = title;
    if (date !== dateInput(t.due) || time !== timeInput(t)) {
      Object.assign(change, dueFields(date, time));
    }
    const detail = String(fd.get("detail") ?? "").trim();
    if (detail !== t.detail) change.detail = detail;
    const fieldEdits: Array<[string, keyof PageFields]> = [
      ["event_time", "eventTime"],
      ["reward", "reward"],
      ["location", "location"],
      ["how_to_apply", "howToApply"],
      ["contacts", "contacts"],
      ["warnings", "warnings"],
    ];
    const nextFields: PageFields = { ...t.fields };
    for (const [name, key] of fieldEdits) {
      const value = String(fd.get(name) ?? "").trim();
      if (value !== t.fields[key]) {
        change[name] = value;
        nextFields[key] = value;
      }
    }
    setEditing(null);
    if (!Object.keys(change).length) {
      bump();
      return;
    }
    const before = {
      title: t.title,
      due: t.due,
      dueHasTime: t.dueHasTime,
      detail: t.detail,
      fields: t.fields,
    };
    t.title = title;
    t.detail = detail;
    t.fields = nextFields;
    if ("due_date" in change) {
      Object.assign(
        t,
        readDue(
          change.due_date as string | null,
          change.due_time as string | null,
        ),
      );
    }
    bump();
    try {
      replace(t, await call("updatetodo", { id: t.ref, ...change }));
      bump();
      showToast("已保存");
    } catch (error) {
      Object.assign(t, before);
      bump();
      failed("保存", error);
    }
  }

  async function handleAddSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const title = String(fd.get("title") ?? "").trim();
    if (!title) return;
    setAddSubmitting(true);
    // A time alone means today.
    const time = String(fd.get("time") ?? "");
    const date =
      String(fd.get("date") ?? "") || (time ? dateInput(new Date(Date.now()).toISOString()) : "");
    try {
      const record = recordOf(await call("addtodo", { title, ...dueFields(date, time) }));
      if (record) todosRef.current.unshift(record);
      else await loadTodos();
      form.reset();
      if (filter !== "all") setFilter("open");
      setAddOpen(false);
      bump();
      showToast(`已添加：${title}`);
    } catch (error) {
      failed("添加", error);
    } finally {
      setAddSubmitting(false);
    }
  }

  // ============ Sections ============
  const loadState = loadStateRef.current;
  const listener = listenerRef.current;
  const sync = syncRef.current;
  const items = todoItems();

  // Header: today line + live line.
  const todayParts = parts(Date.now());
  const openDated = items.filter((t) => statusOf(t) === "open" && t.due);
  const todayCount = openDated.filter((t) => horizonOf(t) === "today").length;
  const weekCount = openDated.filter((t) =>
    ["today", "tomorrow", "week"].includes(horizonOf(t)),
  ).length;

  const liveBits: ReactNode[] = [];
  const agent = agentRef.current;
  if (agent && agent.state !== "idle") {
    const [label, dot]: [string, string] =
      agent.state === "ready"
        ? ["助手已就位", ""]
        : agent.state === "starting"
          ? ["助手启动中", " wait"]
          : ["助手处理中", " wait"];
    liveBits.push(
      <span key="agentdot" className={`dot${dot}`}></span>,
      <span key="agentstate">{label}</span>,
    );
  }
  if (listener) {
    const [label, dot] = STATES[listener.state] ?? ["状态未知", " wait"];
    liveBits.push(
      <span key="dot" className={`dot${dot}`}></span>,
      <span key="state">{label}</span>,
    );
    if (listener.qq) {
      liveBits.push(
        <span key="qq">
          QQ <b className="num">{listener.qq}</b>
        </span>,
      );
    }
    if (Number.isInteger(listener.groups)) {
      liveBits.push(
        <span key="groups">
          <b className="num">{listener.groups}</b> 个群
        </span>,
      );
    }
  }
  if (sync?.syncing) {
    liveBits.push(<span key="syncing">正在同步…</span>);
  } else if (sync?.lastSyncAt) {
    const sp = parts(sync.lastSyncAt);
    const ago = Math.floor((Date.now() - new Date(sync.lastSyncAt).getTime()) / 60000);
    const text =
      ago < 1
        ? "刚刚同步"
        : ago < 60
          ? `${ago} 分钟前同步`
          : ago < 24 * 60
            ? `${Math.floor(ago / 60)} 小时前同步`
            : `${sp.month}/${sp.day} ${sp.hour}:${sp.minute} 同步`;
    liveBits.push(
      <span key="synced" title={`${sp.month}月${sp.day}日 ${sp.hour}:${sp.minute}`}>
        {text}
      </span>,
    );
  }
  if (sync?.error) {
    liveBits.push(
      <span key="syncerror" className="sync-error">
        上次同步出错：{sync.error}
      </span>,
    );
  }
  const liveLine = liveBits.flatMap((bit, i) =>
    i === 0 ? [bit] : [<span key={`sep-${i}`}>·</span>, bit],
  );

  // Todo list section.
  const [, filterLabel = "待处理", filterTest = () => true] =
    FILTERS.find((f) => f[0] === filter) ?? [];
  let todoSection: ReactNode;
  if (loadState === "loading") {
    todoSection = <div className="empty">正在读取待办…</div>;
  } else if (loadState === "error") {
    todoSection = (
      <div className="error">
        <span>读不到待办：{loadErrorRef.current}</span>
        <button
          className="btn"
          type="button"
          onClick={() => {
            loadStateRef.current = "loading";
            bump();
            void loadTodos();
          }}
        >
          重试
        </button>
      </div>
    );
  } else {
    const list = items.filter(filterTest);
    const expiredCount = items.filter((t) => statusOf(t) === "expired").length;
    const banner =
      filter === "open" && expiredCount ? (
        <button
          className="banner"
          type="button"
          onClick={() => {
            setFilter("expired");
            store.set("qqtodo-filter", "expired");
            setConfirming(null);
            setEditing(null);
            setScheduling(null);
          }}
        >
          <span>有 {expiredCount} 条已经过了截止时间还没打勾</span>
          <span>去看看 ›</span>
        </button>
      ) : null;
    if (!list.length) {
      const msg =
        {
          open: "没有要做的事了。新消息里抽到待办会出现在这里。",
          calendar: "还没有加到日历的待办。",
          done: "还没有完成的待办。",
          expired: "没有过期的待办。",
          all: "还没有待办。",
        }[filter] ?? "";
      todoSection = (
        <>
          {banner}
          <div className="empty">{msg}</div>
        </>
      );
    } else {
      const byDue = (a: PageTodo, b: PageTodo) =>
        new Date(a.due ?? 0).getTime() - new Date(b.due ?? 0).getTime();
      const grouped = HORIZONS.map(([key, name]) => ({
        key,
        name,
        groupItems: list.filter((t) => horizonOf(t) === key),
      })).filter((g) => g.groupItems.length);
      for (const g of grouped) {
        g.groupItems.sort((a, b) =>
          !a.due || !b.due
            ? 0
            : g.key === "done" || g.key === "expired"
              ? byDue(b, a)
              : byDue(a, b),
        );
      }
      todoSection = (
        <>
          {banner}
          {grouped.map((g) => (
            <div key={g.key}>
              {grouped.length > 1 || g.key === "today" ? (
                <div className={`group-label${g.key === "today" ? " urgent" : ""}`}>
                  <b>{g.name}</b>
                  <span>{g.groupItems.length} 条</span>
                </div>
              ) : null}
              <ul className="list">{g.groupItems.map(todoItem)}</ul>
            </div>
          ))}
        </>
      );
    }
  }
  const todoSub =
    loadState === "ready" && filter === "open" && items.filter(filterTest).length
      ? "按截止时间分组，最上面最急"
      : "";

  // Batch calendar bar: with 2+ todos heading the same way, one tap
  // sends them all in a single agent task (one cold start) instead of
  // one task per todo. Undated todos are left out of a batch add —
  // they need a date picked first, per item.
  const batchAddable = items.filter(
    (t) =>
      t.kind === "todo" &&
      statusOf(t) !== "done" &&
      !t.calendar &&
      !t.calPending &&
      Boolean(t.due),
  );
  const batchRemovable = items.filter(
    (t) =>
      t.kind === "todo" &&
      statusOf(t) !== "done" &&
      t.calendar &&
      !t.calPending,
  );
  const showBatchAdd =
    loadState === "ready" &&
    (filter === "open" || filter === "all") &&
    batchAddable.length >= 2;
  const showBatchRemove =
    loadState === "ready" &&
    (filter === "calendar" || filter === "all") &&
    batchRemovable.length >= 2;
  const batchBar =
    showBatchAdd || showBatchRemove ? (
      <div className="batch-bar">
        {showBatchAdd ? (
          <button
            className="btn"
            type="button"
            onClick={() => void setCalendarBatch(batchAddable, true)}
          >
            一键加入日历（{batchAddable.length} 条，一次处理）
          </button>
        ) : null}
        {showBatchRemove ? (
          <button
            className="btn"
            type="button"
            onClick={() => void setCalendarBatch(batchRemovable, false)}
          >
            一键移出日历（{batchRemovable.length} 条，一次处理）
          </button>
        ) : null}
      </div>
    ) : null;

  // Activities section.
  const acts = todos
    .filter((t) => t.kind === "activity" && statusOf(t) !== "done")
    .sort(
      (a, b) =>
        (a.due ? new Date(a.due).getTime() : Infinity) -
        (b.due ? new Date(b.due).getTime() : Infinity),
    );

  // Groups panel.
  const groups = groupsRef.current;
  const groupsNote = groupsNoteRef.current;
  let groupsSub = "";
  let groupsBody: ReactNode;
  if (!groups) {
    groupsSub =
      listener && Number.isInteger(listener.groups)
        ? `在读 ${listener.groups} 个`
        : "";
    groupsBody =
      groupsNote?.kind === "missing" ? (
        <li className="g-empty">
          后端还没有群名单接口（listgroups）。读取哪些群可以先在部署机器上用 node
          src/main.mjs watch 设置。
        </li>
      ) : groupsNote?.kind === "error" ? (
        <li className="g-empty">
          读不到群列表：{groupsNote.message}{" "}
          <button
            className="link"
            type="button"
            onClick={() => void loadGroups()}
          >
            重试
          </button>
        </li>
      ) : (
        <li className="g-empty">正在读取群列表…</li>
      );
  } else {
    const saved = new Set(groups.filter((g) => g.watched).map((g) => g.id));
    groupsSub = `在读 ${saved.size} 个 · 不读 ${groups.length - saved.size} 个`;
    const query = groupQuery.trim().toLowerCase();
    const rows = groups
      .filter(
        (g) => groupView === "all" || (groupView === "on") === groupDraft.has(g.id),
      )
      .filter(
        (g) =>
          !query || g.name.toLowerCase().includes(query) || g.id.includes(query),
      )
      .sort(
        (a, b) =>
          Number(groupDraft.has(b.id)) - Number(groupDraft.has(a.id)) ||
          a.name.localeCompare(b.name, "zh"),
      );
    groupsBody = rows.length ? (
      rows.map((g) => {
        const lp = g.lastMessageAt ? parts(g.lastMessageAt) : null;
        const last = lp ? `最近 ${lp.month}/${lp.day} ${lp.hour}:${lp.minute}` : "";
        return (
          <li className="g-row" key={g.id}>
            <div>
              <div className="g-name">{g.name || g.id}</div>
              <div className="g-meta">
                <span className="num">{g.id}</span>
                {g.memberCount ? <span>· {g.memberCount} 人</span> : null}
                {last ? <span>· {last}</span> : null}
                {g.example ? <span className="chip example">示例</span> : null}
              </div>
            </div>
            <button
              className="switch"
              type="button"
              role="switch"
              aria-checked={groupDraft.has(g.id)}
              aria-label={`读取 ${g.name || g.id}`}
              onClick={() => {
                setGroupDraft((prev) => {
                  const next = new Set(prev);
                  if (next.has(g.id)) next.delete(g.id);
                  else next.add(g.id);
                  return next;
                });
              }}
            ></button>
          </li>
        );
      })
    ) : (
      <li className="g-empty">没有符合的群</li>
    );
  }
  const savedWatched = groups
    ? new Set(groups.filter((g) => g.watched).map((g) => g.id))
    : new Set<string>();
  const changedCount = groups
    ? groups.filter((g) => savedWatched.has(g.id) !== groupDraft.has(g.id)).length
    : 0;

  // Run log.
  const logEntries = logRef.current;
  const firstLog = logEntries?.[0];
  let logSub = "";
  if (firstLog && logEntries) {
    const p = parts(firstLog.at);
    logSub = `最近 ${logEntries.length} 条 · 最新 ${p.hour}:${p.minute}`;
  }

  return (
    <div className="qqpage">
      <div className="page">
        <header className="top">
          <div className="top-row">
            <div className="title-block">
              <h1>QQ 群待办</h1>
              <p className="today">
                <b>
                  {todayParts.month}月{todayParts.day}日
                </b>
                <span>{WEEK[todayParts.weekday] ?? ""}</span>
                <span className="tag">今天</span>
                {loadState === "ready" ? (
                  <span className="sum">
                    今天到期 <b className="num">{todayCount}</b> · 7 天内{" "}
                    <b className="num">{weekCount}</b>
                  </span>
                ) : null}
              </p>
            </div>
            <button
              className="btn"
              id="refresh"
              type="button"
              style={{ flex: "none" }}
              aria-busy={refreshing || undefined}
              onClick={() => void requestSyncFlow()}
            >
              {refreshing ? "同步中…" : "刷新"}
            </button>
          </div>
          <div className="live">{liveLine}</div>
        </header>

        <nav className="tiles" aria-label="按状态筛选">
          {FILTERS.map(([key, label, test]) => (
            <button
              className={`tile ${key}`}
              type="button"
              key={key}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setConfirming(null);
                setEditing(null);
                setScheduling(null);
                store.set("qqtodo-filter", key);
              }}
            >
              <span className="n num">
                {loadState === "ready" ? items.filter(test).length : "–"}
              </span>
              <span className="l">{label}</span>
            </button>
          ))}
        </nav>

        {addOpen ? (
          <form className="add" autoComplete="off" onSubmit={(e) => void handleAddSubmit(e)}>
            <input
              className="field"
              type="text"
              {...FIELDS.addTodo.title}
              placeholder="比如：周四前交实验报告"
              aria-label="待办内容"
              autoFocus
            />
            <input className="field" type="date" name="date" aria-label="截止日期（可不填）" />
            <input className="field" type="time" name="time" aria-label="截止时间（可不填）" />
            <button className="btn primary" type="submit" disabled={addSubmitting}>
              添加
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => setAddOpen(false)}
            >
              取消
            </button>
          </form>
        ) : (
          <button
            className="add-toggle"
            type="button"
            aria-expanded={false}
            onClick={() => setAddOpen(true)}
          >
            ＋ 自己加一条待办
          </button>
        )}

        <section className="section" aria-labelledby="todo-heading">
          <h2 id="todo-heading">
            <span>{filterLabel}</span> <small>{todoSub}</small>
          </h2>
          {batchBar}
          <div>{todoSection}</div>
        </section>

        {acts.length ? (
          <section className="section" aria-labelledby="act-heading">
            <h2 id="act-heading">
              活动与第二课堂 <small>不需要打勾的事，按日期排</small>
            </h2>
            <ul className="list">
              {acts.map((a) => {
                const p = a.due ? parts(a.due) : null;
                const when = p
                  ? `${p.month}月${p.day}日 ${WEEK[p.weekday] ?? ""}${a.dueHasTime ? ` ${p.hour}:${p.minute}` : ""}${a.place ? ` · ${a.place}` : ""}`
                  : "";
                return (
                  <li className="item activity" key={a.id}>
                    {calBlock(a.due, "待定")}
                    <div className="body">
                      <div className="title">{a.title}</div>
                      {when ? (
                        <div className="meta">
                          <span>{when}</span>
                        </div>
                      ) : null}
                      {a.detail ? <p className="quote">{a.detail}</p> : null}
                      <div className="meta">
                        {a.badges.map((b) => (
                          <span
                            className={`chip ${b.tone === "ok" ? "ok" : b.tone === "warn" ? "warn" : "credit"}`}
                            key={b.text}
                          >
                            {b.text}
                          </span>
                        ))}
                        {a.example ? <span className="chip example">示例</span> : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <details
          className={`groups${groupsUnavailableRef.current ? " unavailable" : ""}`}
          onToggle={(e) => {
            const open = e.currentTarget.open;
            setGroupsOpen(open);
            if (open && !groupsRef.current) void loadGroups();
          }}
        >
          <summary>
            <span className="g-title">读取哪些群</span>
            <span className="g-sub">{groupsSub}</span>
            <span className="g-open">{groupsOpen ? "收起" : "管理"}</span>
          </summary>
          <div className="g-body">
            <div className="g-tools">
              <input
                className="field"
                type="search"
                placeholder="搜群名或群号"
                aria-label="搜群名或群号"
                value={groupQuery}
                onChange={(e) => setGroupQuery(e.target.value)}
              />
              <div className="seg" role="group" aria-label="显示哪些群">
                {(
                  [
                    ["all", "全部"],
                    ["on", "在读"],
                    ["off", "不读"],
                  ] as Array<["all" | "on" | "off", string]>
                ).map(([view, label]) => (
                  <button
                    type="button"
                    key={view}
                    aria-pressed={groupView === view}
                    onClick={() => setGroupView(view)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <ul className="g-list">{groupsBody}</ul>
            <div className="g-foot">
              <span className="g-changed">
                {changedCount ? `改了 ${changedCount} 个群，还没保存` : ""}
              </span>
              {changedCount ? (
                <button
                  className="btn"
                  type="button"
                  onClick={() =>
                    setGroupDraft(
                      new Set(
                        (groupsRef.current ?? [])
                          .filter((g) => g.watched)
                          .map((g) => g.id),
                      ),
                    )
                  }
                >
                  还原
                </button>
              ) : null}
              <button
                className="btn primary"
                type="button"
                disabled={!changedCount || groupsSaving}
                onClick={() => {
                  void (async () => {
                    setGroupsSaving(true);
                    try {
                      await call("savegroups", { watch: [...groupDraft] });
                      const gs = groupsRef.current;
                      if (gs) {
                        for (const g of gs) g.watched = groupDraft.has(g.id);
                      }
                      if (listenerRef.current) {
                        listenerRef.current.groups = groupDraft.size;
                      }
                      bump();
                      showToast(`已保存：之后读取 ${groupDraft.size} 个群`);
                    } catch (error) {
                      failed("保存", error);
                    } finally {
                      setGroupsSaving(false);
                      bump();
                    }
                  })();
                }}
              >
                {groupsSaving ? "保存中…" : "保存"}
              </button>
            </div>
            <p className="note">
              只有打开的群会被读取、交给 AI 判断。保存后马上按新名单读取，不用重新登录 QQ。
            </p>
          </div>
        </details>

        {logEntries && logEntries.length ? (
          <details className="log">
            <summary>
              运行记录 <small>{logSub}</small>
            </summary>
            <ol>
              {logEntries.map((entry, i) => {
                const p = parts(entry.at);
                return (
                  <li key={`${entry.at}-${i}`}>
                    <time className="num">
                      {p.hour}:{p.minute}
                    </time>
                    <span>
                      {entry.text}
                      {entry.internal ? <span className="chip">运维</span> : null}
                    </span>
                  </li>
                );
              })}
            </ol>
            <div className="machine">
              {listener?.host ? `运行在 ${listener.host}` : ""}
            </div>
          </details>
        ) : null}
      </div>

      {toastState ? (
        <div className="toast" role="status">
          <span>{toastState.text}</span>
          {toastState.undo ? (
            <button
              type="button"
              onClick={() => {
                const fn = toastState.undo;
                setToastState(null);
                if (toastTimer.current) clearTimeout(toastTimer.current);
                fn?.();
              }}
            >
              撤销
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
