// `openmuse-qq review`: a second opinion on the AI assistant's judgement. The keyword rules (todos.json) flag
// notice-like messages on their own; the ones of the last days that the assistant's space has no record of are
// worth a human look: either the assistant missed a notice, or the rules caught chatter.
// The assistant passes the message ids it has records for (deleted ones included), one per line or a JSON array.
import { isoInZone } from './outbox.mjs';

export function parseKnown(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return new Set();
  if (trimmed.startsWith('[')) {
    const list = JSON.parse(trimmed);
    if (!Array.isArray(list)) throw new Error('已有记录的消息 id 应为 JSON 数组或每行一个');
    return new Set(list.flat().map(String));
  }
  return new Set(trimmed.split(/[\s,]+/).filter(Boolean));
}

// A todo and a known id refer to the same message when they are equal, or one is a notice inside the other's
// merged forward ("<id>#<n>").
const covers = (known, id) => known.has(id) || known.has(id.split('#')[0]) || [...known].some(other => other.startsWith(`${id}#`));

export function reviewTodos(todos, { days = 7, known = new Set(), now = Date.now() } = {}) {
  const from = now - days * 86400000;
  const recent = todos.filter(todo => !todo.recalled_at && Date.parse(todo.created_at) >= from);
  const missing = recent.filter(todo => ![todo.message_id, ...(todo.merged_ids ?? [])].map(String).some(id => covers(known, id)));
  return { days, flagged: recent.length, missing };
}

export function renderReview(result, timeZone) {
  const lines = result.missing.map(todo => {
    const at = isoInZone(Date.parse(todo.created_at), timeZone).slice(5, 16).replace('T', ' ');
    return `[${at}] ${todo.group_name} | ${todo.sender}: ${todo.title}${todo.due ? `（截止 ${todo.due}）` : ''}〔${todo.message_id}〕`;
  });
  lines.push(`# 最近 ${result.days} 天关键词规则挑出 ${result.flagged} 条，其中 ${result.missing.length} 条在空间里没有记录`);
  return lines.join('\n');
}
