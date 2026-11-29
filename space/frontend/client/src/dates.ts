// Date helpers shared by the app and the widget. Due dates are plain
// calendar dates ("YYYY-MM-DD", Asia/Shanghai); relative labels are
// computed against the viewer's current local date.

import type { api, ApiResponse } from "./api";

export type Todo = ApiResponse<typeof api, "listTodos">["todos"][number];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function todayStr(): string {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

/** Whole days from date a to date b (both "YYYY-MM-DD"). */
export function dayDiff(a: string, b: string): number {
  const da = new Date(`${a}T00:00:00`);
  const db = new Date(`${b}T00:00:00`);
  return Math.round((db.getTime() - da.getTime()) / 86400000);
}

export function weekday(dateStr: string): string {
  return WEEKDAYS[new Date(`${dateStr}T00:00:00`).getDay()] ?? "";
}

/** "2026-12-07" -> "12月7日" */
export function shortDate(dateStr: string): string {
  const [, m = "1", d = "1"] = dateStr.split("-");
  return `${Number(m)}月${Number(d)}日`;
}

export type RelTone = "red" | "amber" | "blue" | "green" | "dim";

export function relLabel(todo: Todo, today: string): { text: string; tone: RelTone } {
  if (todo.status === "done") return { text: "已完成", tone: "green" };
  if (todo.status === "past") return { text: "已过期", tone: "dim" };
  if (!todo.due_date) return { text: todo.due_text || "进行中", tone: "blue" };
  const d = dayDiff(today, todo.due_date);
  if (d < 0) return { text: `已过期 ${-d} 天`, tone: "red" };
  if (d === 0) return { text: "今天截止", tone: "red" };
  if (d === 1) return { text: "明天", tone: "amber" };
  if (d === 2) return { text: "2 天后", tone: "amber" };
  return { text: `${d} 天后`, tone: "blue" };
}

/** Open todos that carry a real date, soonest first. */
export function datedOpen(todos: Todo[]): Todo[] {
  return todos
    .filter((t) => t.status === "open" && t.due_date)
    .sort((a, b) => ((a.due_date ?? "") < (b.due_date ?? "") ? -1 : 1));
}

export function dueDisplay(todo: Todo): string {
  if (!todo.due_date) return todo.due_text || "进行中";
  const base = todo.due_text || shortDate(todo.due_date);
  return todo.due_time ? `${base} ${todo.due_time}` : base;
}

/**
 * When the original QQ message was sent, in Beijing time regardless of
 * the viewer's own timezone: epoch ms -> "11月23日 21:22".
 */
export function sentDisplay(sentAtMs: number): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(sentAtMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("month")}月${get("day")}日 ${get("hour")}:${get("minute")}`;
}
