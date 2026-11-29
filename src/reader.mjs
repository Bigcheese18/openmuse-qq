// `openmuse-qq new`: everything written to messages/*.jsonl since a cursor, so Muse can read all new messages at
// each sync, judge them itself, and keep the returned cursor for next time.
// A cursor is "<day>:<byte offset>" in that day's file. Only complete lines are returned: a line still being
// written stays for the next read.
// With `settle` (minutes), the tail that may still be growing is left for the next read: lines sent in the last
// `settle` minutes, and before them the earlier messages of the same person in the same group that are less than
// `settle` minutes apart (one person sending several messages about one thing is read in one go).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { cachedText } from './extract.mjs';
import { dayInZone } from './outbox.mjs';

const EXCERPT = 300;

const CURSOR = /^(\d{4}-\d{2}-\d{2}):(\d+)$/;

// The index of the first line to hold back (lines.length when none).
export function settlePoint(records, settleMs, now) {
  if (!(settleMs > 0)) return records.length;
  const time = record => { const ms = Date.parse(record.time); return Number.isFinite(ms) ? ms : -Infinity; };
  const who = record => (record.kind ? null : `${record.group?.id}|${record.sender?.id || record.sender?.name}`);
  let cut = records.findIndex(record => time(record) > now - settleMs);
  if (cut < 0) return records.length;
  // A burst is held as a whole, but never reaching back more than three settle periods.
  for (let moved = true; moved;) {
    moved = false;
    const earliest = new Map();
    for (const record of records.slice(cut)) {
      const key = who(record);
      if (key) earliest.set(key, Math.min(earliest.get(key) ?? Infinity, time(record)));
    }
    for (let i = cut - 1; i >= 0; i--) {
      const key = who(records[i]);
      const t = time(records[i]);
      if (key && earliest.has(key) && t >= now - 3 * settleMs && earliest.get(key) - t <= settleMs) { cut = i; moved = true; break; }
    }
  }
  return cut;
}

export function readNew(dataDir, { since = '', hours = 24, limit = 500, settle = 0, timeZone = 'Asia/Shanghai', now = Date.now() } = {}) {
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
  const starts = [];
  let cursor = since || null;
  let more = false;
  for (const day of days.filter(name => name >= startDay)) {
    const bytes = readFileSync(join(dir, `${day}.jsonl`));
    let position = day === startDay ? Math.min(startOffset, bytes.length) : 0;
    for (;;) {
      const end = bytes.indexOf(0x0a, position);
      if (end === -1) break;
      if (lines.length >= limit) { more = true; break; }
      const start = position;
      const text = bytes.subarray(position, end).toString('utf8');
      position = end + 1;
      if (!text.trim()) continue;
      let record;
      try { record = JSON.parse(text); } catch { continue; }
      if (minTime !== null && !(Date.parse(record.time) >= minTime)) continue;
      lines.push(record);
      starts.push(`${day}:${start}`);
    }
    cursor = `${day}:${position}`;
    if (more) break;
  }
  // Holding back only makes sense at the real end of the log, not where `limit` cut a backlog.
  const cut = more ? lines.length : settlePoint(lines, settle * 60000, now);
  const held = lines.length - cut;
  if (held) { cursor = starts[cut]; lines.length = cut; }
  return { cursor, more, ...(gap ? { gap: true } : {}), ...(settle ? { held } : {}), count: lines.length, lines };
}

// Adds what each saved file says (message files and files inside forwards): `textFile` (the extracted text, relative to
// the data directory), `chars` and the first characters as `excerpt`; or `textError` when there is no text to give.
export function withFileText(lines, dataDir) {
  const fill = file => {
    if (!file?.path) return file;
    const result = cachedText(join(dataDir, file.path));
    if (result.error) return { ...file, textError: result.error };
    const flat = result.text.replace(/\s+/g, ' ').trim();
    return { ...file, textFile: relative(dataDir, result.textPath), chars: result.text.length,
      excerpt: flat.length > EXCERPT ? `${flat.slice(0, EXCERPT)}…` : flat };
  };
  return lines.map(record => ({
    ...record,
    ...(record.files ? { files: record.files.map(fill) } : {}),
    ...(record.forwarded ? { forwarded: record.forwarded.map(item => (item.files ? { ...item, files: item.files.map(fill) } : item)) } : {}),
  }));
}

const size = bytes => (!bytes ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const SKIPPED = { too_large: '超过下载上限，没有下载', limit: '这条消息的文件太多，没有下载', failed: '没能下载' };

// One line per record, for reading rather than parsing: time, group, sender, text, then forwards, photos and files
// indented. With `dir`, paths are given in full (dir + the path relative to the data directory).
export function renderText(lines, { dir = '' } = {}) {
  const when = iso => (typeof iso === 'string' ? iso.slice(5, 16).replace('T', ' ') : '');
  const indent = (text, pad = '    ') => String(text ?? '').replace(/\n/g, `\n${pad}`);
  const show = path => (dir && !isAbsolute(path) ? join(dir, path) : path);
  const media = (item, pad) => {
    const out = (item.images ?? []).map(image => `${pad}↳ 图片 ${show(image)}`);
    for (const file of item.files ?? []) {
      const notes = [size(file.size), file.path ? '' : SKIPPED[file.skipped] ?? SKIPPED.failed].filter(Boolean).join('，');
      out.push(`${pad}↳ 文件 ${file.name}${notes ? `（${notes}）` : ''}${file.path ? ` ${show(file.path)}` : ''}`);
      if (file.textFile) out.push(`${pad}  内容（${file.chars} 字${file.textFile === file.path ? '' : `，全文 ${show(file.textFile)}`}）：${file.excerpt}`);
      else if (file.textError) out.push(`${pad}  内容：${file.textError}`);
    }
    return out;
  };
  return lines.map(record => {
    const group = record.group?.name || record.group?.id || '';
    if (record.kind === 'recall') return `[${when(record.time)}] ${group} | 撤回了〔${record.id}〕`;
    if (record.kind === 'notice') {
      return [`[${when(record.time)}] ${group} | 群公告${record.imageCount ? `（含 ${record.imageCount} 张图）` : ''}: ${indent(record.text)}〔${record.id}〕`,
        ...media(record, '    ')].join('\n');
    }
    const tags = [record.atMe && '@我', record.atAll && '@全体', record.fromSelf && '我发的'].filter(Boolean);
    const out = [`[${when(record.time)}] ${group} | ${record.sender?.name ?? ''}${tags.length ? `（${tags.join('，')}）` : ''}: ${indent(record.text)}〔${record.id}〕`];
    for (const item of record.forwarded ?? []) {
      out.push(`    ↳ 转发 ${item.sender || '?'}${item.time ? ` ${when(item.time)}` : ''}: ${indent(item.text)}`, ...media(item, '        '));
    }
    out.push(...media(record, '    '));
    return out.join('\n');
  }).join('\n');
}
