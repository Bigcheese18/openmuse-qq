// What Muse reads, all under the data directory:
//   messages/YYYY-MM-DD.jsonl  one group message per line, appended as it arrives (date in the configured time zone);
//                              announcements ("kind": "notice") and recalls ("kind": "recall") are lines too
//   images/YYYY-MM-DD/         photos from watched groups, named <group>_<message>_<n>, for Muse to look at
//   groups.json                every group seen, watched or not, with its message count and last activity
//   status.json                whether QQ is online, which account, when the last message came in
//   state.json                 internal: ids of messages already written, so a restart never writes one twice
import { appendFileSync, constants, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { extname, join } from 'node:path';

const SEEN_LIMIT = 50000;

function zoned(ms, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  const offset = Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 60000);
  return { ...p, offset };
}

// 2026-11-27T21:22:00+08:00: local wall time plus offset, so a reader never has to convert from UTC.
export function isoInZone(ms, timeZone) {
  const p = zoned(ms, timeZone);
  const sign = p.offset < 0 ? '-' : '+';
  const abs = Math.abs(p.offset);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
export const dayInZone = (ms, timeZone) => { const p = zoned(ms, timeZone); return `${p.year}-${p.month}-${p.day}`; };

export function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${path} 无法读取：${error.message}`);
  }
}

export function writeJson(path, value) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try { writeFileSync(temp, JSON.stringify(value, null, 2) + '\n'); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

export function createOutbox(dir, { timeZone, keepDays, now = () => Date.now() }) {
  const messagesDir = join(dir, 'messages');
  mkdirSync(messagesDir, { recursive: true });
  const statePath = join(dir, 'state.json');
  const seen = new Set(readJson(statePath, { seen: [] }).seen ?? []);
  let seenTimer = null;
  const saveSeen = () => { clearTimeout(seenTimer); seenTimer = null; writeJson(statePath, { seen: [...seen].slice(-SEEN_LIMIT) }); };

  return {
    dir,
    // `ms` decides the file: a message replayed from yesterday lands in yesterday's file.
    append(record, ms) {
      appendFileSync(join(messagesDir, `${dayInZone(ms, timeZone)}.jsonl`), JSON.stringify(record) + '\n');
    },
    // Copies a file QQ downloaded into images/<day>/ and returns its path relative to the data directory.
    copyImage(source, ms, baseName) {
      const day = dayInZone(ms, timeZone);
      const ext = (extname(source) || '.jpg').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6) || '.jpg';
      const relative = `images/${day}/${baseName}${ext}`;
      mkdirSync(join(dir, 'images', day), { recursive: true });
      copyFileSync(source, join(dir, relative), constants.COPYFILE_FICLONE);
      return relative;
    },
    // Deletes day files and image folders older than keepDays (by the date in their name).
    prune() {
      const cutoff = dayInZone(now() - keepDays * 86400000, timeZone);
      const removed = [];
      for (const name of readdirSync(messagesDir)) {
        const day = name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1];
        if (day && day < cutoff) { rmSync(join(messagesDir, name), { force: true }); removed.push(name); }
      }
      let imageDays = [];
      try { imageDays = readdirSync(join(dir, 'images')); } catch { /* none yet */ }
      for (const name of imageDays) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < cutoff) { rmSync(join(dir, 'images', name), { recursive: true, force: true }); removed.push(`images/${name}`); }
      }
      return removed;
    },
    hasSeen: key => seen.has(key),
    markSeen(key) {
      seen.add(key);
      if (seen.size > SEEN_LIMIT * 1.2) for (const old of [...seen].slice(0, seen.size - SEEN_LIMIT)) seen.delete(old);
      if (!seenTimer) { seenTimer = setTimeout(saveSeen, 2000); seenTimer.unref?.(); }
    },
    read: (name, fallback) => readJson(join(dir, name), fallback),
    write: (name, value) => writeJson(join(dir, name), value),
    flush() { if (seenTimer) saveSeen(); },
  };
}
