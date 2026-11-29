// data/todos.json: notices matched by the keyword rules, as an array the space can import (docs/SPACE.md).
// One todo per message_id. Records are appended; afterwards a record only gains `recalled_at`, or is filled in by a
// later message of the same burst (`merged_ids`, a title or a due date it lacked). The space owns everything else.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export function createTodoFile(path) {
  let todos = [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('不是数组');
    todos = parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`${path} 无法读取：${error.message}`);
  }
  // Every message that has a todo: its own, or one it was merged into.
  const ids = new Set(todos.flatMap(todo => [todo.message_id, ...(todo.merged_ids ?? [])].map(String)));
  const save = () => {
    const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try { writeFileSync(temp, JSON.stringify(todos, null, 2)); renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
  };
  return {
    path,
    get count() { return todos.length; },
    all: () => todos.map(todo => ({ ...todo })),
    has: messageId => ids.has(String(messageId)),
    // A recent todo from the same sender in the same group (within `windowMs`) that this
    // message likely continues: one person sending several messages about one thing.
    // Returns the todo, or null.
    findMergeTarget({ groupId, sender, sentAtMs, windowMs = 10 * 60 * 1000 }) {
      const sent = Date.parse(sentAtMs);
      if (!Number.isFinite(sent)) return null;
      for (let i = todos.length - 1; i >= 0; i--) {
        const t = todos[i];
        if (t.recalled_at) continue;
        if (Number(t.group_id) !== Number(groupId) || t.sender !== sender) continue;
        const created = Date.parse(t.created_at);
        if (!Number.isFinite(created) || sent - created < 0 || sent - created > windowMs) continue;
        return t;
      }
      return null;
    },
    // Fold `todo` into `existing` (same sender, same group, minutes apart, one thing):
    // keep the existing record and message_id, note the message in `merged_ids` (so it is never added on its own,
    // and its recall reaches this todo), take the more informative title and any due date found.
    // Returns false when that message already has a todo.
    mergeInto(existing, todo) {
      const id = String(todo.message_id);
      if (ids.has(id)) return false;
      ids.add(id);
      existing.merged_ids = [...(existing.merged_ids ?? []), id];
      const isFile = title => title.startsWith('[文件:');
      if (!existing.due && todo.due) { existing.due = todo.due; existing.due_label = todo.due_label; }
      if (isFile(existing.title) && !isFile(todo.title)) existing.title = todo.title;
      save();
      return true;
    },
    // A todo from one message, as the collector and `replay` record it: skipped when the message already has one,
    // merged into the same sender's todo of the last few minutes, otherwise added.
    // Returns { added: todo } | { merged: target } | null.
    take(todo) {
      if (ids.has(String(todo.message_id))) return null;
      const target = this.findMergeTarget({ groupId: todo.group_id, sender: todo.sender, sentAtMs: todo.created_at });
      if (target) return this.mergeInto(target, todo) ? { merged: target } : null;
      return this.add(todo) ? { added: todo } : null;
    },
    // Returns false when this message already has a todo.
    add(todo) {
      if (ids.has(String(todo.message_id))) return false;
      ids.add(String(todo.message_id));
      todos.push(todo);
      save();
      return true;
    },
    // The message was recalled: its todo, the todos from a merged forward it carried ("<id>#<n>"), and the todo it
    // was merged into get recalled_at. Returns how many were marked. Muse decides what that means in the space.
    markRecalled(messageId, at) {
      const id = String(messageId);
      const matches = own => own === id || own.startsWith(`${id}#`);
      let marked = 0;
      for (const todo of todos) {
        if ([todo.message_id, ...(todo.merged_ids ?? [])].map(String).some(matches) && !todo.recalled_at) { todo.recalled_at = at; marked++; }
      }
      if (marked) save();
      return marked;
    },
  };
}
