// data/todos.json: the same array listener/ writes (A route), so Muse imports either one the same way.
// Only appends; one todo per message_id. Muse and the space own everything after that (status, edits, dedupe).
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
