// data/todos.json holds every todo; data/state.json remembers which messages were already handled.
// Each change re-reads the file first, so `openmuse-qq done <id>` can run while the service is up.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEDUPE_HOURS = 72;
const SEEN_LIMIT = 20000;

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${path} 无法读取：${error.message}`);
  }
}

function writeJson(path, value) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try { writeFileSync(temp, JSON.stringify(value, null, 2) + '\n'); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

export const normalizeTitle = title => title.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

export function createStore(dir, { now = () => Date.now() } = {}) {
  mkdirSync(dir, { recursive: true });
  const todosPath = join(dir, 'todos.json');
  const statePath = join(dir, 'state.json');
  const load = () => {
    const data = readJson(todosPath, { version: 1, todos: [] });
    if (!Array.isArray(data?.todos)) throw new Error(`${todosPath} 格式无效`);
    return data;
  };
  const seen = new Set(readJson(statePath, { seen: [] }).seen ?? []);
  let seenTimer = null;
  const saveSeen = () => { clearTimeout(seenTimer); seenTimer = null; writeJson(statePath, { seen: [...seen].slice(-SEEN_LIMIT) }); };

  return {
    path: todosPath,
    list({ all = false } = {}) { return load().todos.filter(todo => all || todo.status === 'open'); },

    // Drops a todo when the same group already has one with the same title from the last 72 hours.
    add(todos) {
      if (!todos.length) return [];
      const data = load();
      const cutoff = now() - DEDUPE_HOURS * 3600 * 1000;
      const recent = new Set(data.todos.filter(todo => Date.parse(todo.createdAt) >= cutoff)
        .map(todo => `${todo.group.id}:${normalizeTitle(todo.title)}`));
      const added = [];
      for (const todo of todos) {
        const key = `${todo.group.id}:${normalizeTitle(todo.title)}`;
        if (recent.has(key)) continue;
        recent.add(key);
        const ids = new Set(data.todos.map(item => item.id));
        let id;
        do id = randomBytes(3).toString('hex'); while (ids.has(id));
        added.push({ id, status: 'open', ...todo, createdAt: new Date(now()).toISOString() });
      }
      if (added.length) { data.todos.push(...added); writeJson(todosPath, data); }
      return added;
    },

    // Recent open titles of a group, given to Claude so it does not extract the same thing twice.
    openTitles(groupId, limit = 30) {
      return load().todos.filter(todo => todo.status === 'open' && todo.group.id === groupId).slice(-limit).map(todo => todo.title);
    },

    setStatus(idPrefix, status) {
      const data = load();
      const matches = data.todos.filter(todo => todo.id.startsWith(idPrefix));
      if (matches.length !== 1) throw new Error(matches.length ? `编号 ${idPrefix} 对应多条待办，请写完整` : `没有编号为 ${idPrefix} 的待办`);
      const [todo] = matches;
      todo.status = status;
      if (status === 'done') todo.doneAt = new Date(now()).toISOString(); else delete todo.doneAt;
      writeJson(todosPath, data);
      return todo;
    },

    hasSeen: key => seen.has(key),
    markSeen(key) {
      seen.add(key);
      if (seen.size > SEEN_LIMIT * 1.2) for (const old of [...seen].slice(0, seen.size - SEEN_LIMIT)) seen.delete(old);
      if (!seenTimer) { seenTimer = setTimeout(saveSeen, 2000); seenTimer.unref?.(); }
    },
    flush() { if (seenTimer) saveSeen(); },
  };
}
