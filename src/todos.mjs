// data/todos.json: notices matched by the keyword rules, as an array the space can import (docs/SPACE.md).
// Only appends; one todo per message_id. The space owns everything after that (status, edits, dedupe).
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
  const ids = new Set(todos.map(todo => String(todo.message_id)));
  const save = () => {
    const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try { writeFileSync(temp, JSON.stringify(todos, null, 2)); renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
  };
  return {
    path,
    get count() { return todos.length; },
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
    // keep the existing record and message_id, take the more informative title and any due date found.
    // Returns true when merged.
    mergeInto(existing, todo) {
      const isFile = title => title.startsWith('[文件:');
      if (!existing.due && todo.due) { existing.due = todo.due; existing.due_label = todo.due_label; }
      if (isFile(existing.title) && !isFile(todo.title)) existing.title = todo.title;
      save();
      return true;
    },
    // Returns false when this message already has a todo.
    add(todo) {
      if (ids.has(String(todo.message_id))) return false;
      ids.add(String(todo.message_id));
      todos.push(todo);
      save();
      return true;
    },
    // The message was recalled: its todo, and the todos from a merged forward it carried ("<id>#<n>"), get recalled_at.
    // Returns how many were marked. Muse decides what that means in the space.
    markRecalled(messageId, at) {
      const id = String(messageId);
      let marked = 0;
      for (const todo of todos) {
        const own = String(todo.message_id);
        if ((own === id || own.startsWith(`${id}#`)) && !todo.recalled_at) { todo.recalled_at = at; marked++; }
      }
      if (marked) save();
      return marked;
    },
  };
}
