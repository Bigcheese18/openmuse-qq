// The widget: a glanceable view of the QQ-group todo listener — next
// deadline plus open/done/past counts, read through the same listTodos
// query the app uses. No scrolling, no forms.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { datedOpen, dayDiff, dueDisplay, todayStr, weekday } from "./dates";
import { widgetId, widgetSize } from "./spaceTarget";

export function Widget() {
  const size = widgetSize ?? "small";
  const todosQuery = useQuery({
    queryKey: ["todos"],
    queryFn: () => api.listTodos({}),
  });

  const todos = todosQuery.data?.todos ?? [];
  const open = todos.filter((t) => t.status === "open");
  const past = todos.filter((t) => t.status === "past");
  const dated = datedOpen(todos);
  const next = dated[0];
  const today = todayStr();
  const diff = next?.due_date ? dayDiff(today, next.due_date) : null;
  const relText =
    diff === null ? "" : diff < 0 ? `已过期 ${-diff} 天` : diff === 0 ? "今天截止" : `${diff} 天后`;

  return (
    <div
      className="flex h-screen w-screen flex-col gap-1.5 p-3 text-[var(--text)]"
      data-widget={widgetId ?? "default"}
      data-widget-size={size}
    >
      <div className="flex items-center gap-1.5 text-[13px] font-extrabold whitespace-nowrap">
        <span className="size-2 shrink-0 rounded-full bg-[var(--green)]" aria-hidden="true" />
        {size === "small" || size === "watch" || size === "watch_round"
          ? "QQ待办 · 监听中"
          : "QQ群待办 · 监听中"}
        <span className="ml-auto shrink-0 text-[11px] font-medium whitespace-nowrap text-[var(--dim)]">
          41 群
        </span>
      </div>

      {todosQuery.isPending ? (
        <p className="text-xs text-[var(--dim)]">读取中…</p>
      ) : next ? (
        <>
          {size !== "small" && size !== "watch" && size !== "watch_round" ? (
            <div className="text-[10px] font-bold tracking-widest text-[var(--dim)]">
              下一个截止
            </div>
          ) : null}
          <div className="line-clamp-2 text-[15px] leading-snug font-extrabold">
            {next.title}
          </div>
          <div className="text-xs text-[var(--dim)]">
            {dueDisplay(next)}
            {next.due_date ? ` ${weekday(next.due_date)}` : ""} ·{" "}
            <b className={diff !== null && diff <= 0 ? "text-[var(--red)]" : "text-[var(--text)]"}>
              {relText}
            </b>
          </div>
        </>
      ) : (
        <div className="text-sm font-bold">待处理的都清完了</div>
      )}

      {size === "large" && dated.length > 1 ? (
        <div className="mt-1">
          {dated.slice(1, 5).map((t) => (
            <div
              key={t.id}
              className="flex items-baseline justify-between gap-2 border-t border-dashed border-[var(--border)] py-1.5 text-[13px]"
            >
              <span className="min-w-0 truncate">{t.title}</span>
              <span className="shrink-0 text-xs text-[var(--dim)]">{dueDisplay(t)}</span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="mt-auto flex gap-3.5 text-xs text-[var(--dim)]">
        <span>
          待处理{" "}
          <b className="text-sm text-[var(--text)]">
            {todosQuery.isPending ? "–" : open.length}
          </b>
        </span>
        <span>
          已过期{" "}
          <b className="text-sm text-[var(--text)]">
            {todosQuery.isPending ? "–" : past.length}
          </b>
        </span>
      </div>
    </div>
  );
}
