// `openmuse-qq new`: everything written to messages/*.jsonl since a cursor, so Muse can read all new messages at
// each sync, judge them itself, and keep the returned cursor for next time.
// A cursor is "<day>:<byte offset>" in that day's file. Only complete lines are returned: a line still being
// written stays for the next read.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dayInZone } from './outbox.mjs';

const CURSOR = /^(\d{4}-\d{2}-\d{2}):(\d+)$/;

export function readNew(dataDir, { since = '', hours = 24, limit = 500, timeZone = 'Asia/Shanghai', now = Date.now() } = {}) {
  const dir = join(dataDir, 'messages');
  const days = existsSync(dir) ? readdirSync(dir).map(name => name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1]).filter(Boolean).sort() : [];
  let startDay;
  let startOffset = 0;
  let minTime = null;
  let gap = false;
  if (since) {
    const match = CURSOR.exec(since);
    if (!match) throw new Error('游标格式应为 YYYY-MM-DD:数字（上一次 new 返回的 cursor）');
    [startDay, startOffset] = [match[1], Number(match[2])];
    // The cursor's file was already deleted (older than keepDays): start from the oldest file left and say so.
    if (days.length && startDay < days[0]) { gap = true; startDay = days[0]; startOffset = 0; }
  } else {
    // No cursor yet: the last `hours` hours.
    minTime = now - hours * 3600000;
    startDay = dayInZone(minTime, timeZone);
  }

  const lines = [];
  let cursor = since || null;
  let more = false;
  for (const day of days.filter(name => name >= startDay)) {
    const bytes = readFileSync(join(dir, `${day}.jsonl`));
    let position = day === startDay ? Math.min(startOffset, bytes.length) : 0;
    for (;;) {
      const end = bytes.indexOf(0x0a, position);
      if (end === -1) break;
      if (lines.length >= limit) { more = true; break; }
      const text = bytes.subarray(position, end).toString('utf8');
      position = end + 1;
      if (!text.trim()) continue;
      let record;
      try { record = JSON.parse(text); } catch { continue; }
      if (minTime !== null && !(Date.parse(record.time) >= minTime)) continue;
      lines.push(record);
    }
    cursor = `${day}:${position}`;
    if (more) break;
  }
  return { cursor, more, ...(gap ? { gap: true } : {}), count: lines.length, lines };
}

// One line per record, for reading rather than parsing: time, group, sender, text, then forwards and images indented.
export function renderText(lines) {
  const when = iso => (typeof iso === 'string' ? iso.slice(5, 16).replace('T', ' ') : '');
  const indent = text => String(text ?? '').replace(/\n/g, '\n    ');
  return lines.map(record => {
    const group = record.group?.name || record.group?.id || '';
    if (record.kind === 'recall') return `[${when(record.time)}] ${group} | 撤回了〔${record.id}〕`;
    if (record.kind === 'notice') {
      return `[${when(record.time)}] ${group} | 群公告${record.imageCount ? `（含 ${record.imageCount} 张图）` : ''}: ${indent(record.text)}〔${record.id}〕`;
    }
    const tags = [record.atMe && '@我', record.atAll && '@全体', record.fromSelf && '我发的'].filter(Boolean);
    const out = [`[${when(record.time)}] ${group} | ${record.sender?.name ?? ''}${tags.length ? `（${tags.join('，')}）` : ''}: ${indent(record.text)}〔${record.id}〕`];
    for (const item of record.forwarded ?? []) out.push(`    ↳ 转发 ${item.sender || '?'}${item.time ? ` ${when(item.time)}` : ''}: ${indent(item.text)}`);
    for (const image of record.images ?? []) out.push(`    ↳ 图片 ${image}`);
    return out.join('\n');
  }).join('\n');
}
