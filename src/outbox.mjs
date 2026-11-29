// What Muse reads, all under the data directory:
//   messages/YYYY-MM-DD.jsonl  one group message per line, appended as it arrives, in the file of the day it was
//                              written (configured time zone): a message caught up after a night offline, or an
//                              announcement published days ago, goes into today's file, after the reader's cursor.
//                              Its `time` is still when it was sent. Announcements ("kind": "notice") and recalls
//                              ("kind": "recall") are lines too
//   images/YYYY-MM-DD/         photos from watched groups (<group>_<message>_<n>) and announcement pictures, for Muse to look at
//   files/YYYY-MM-DD/          files posted in watched groups, <group>_<message>_<n>_<original name>; `new` puts the
//                              text it extracts next to each one as <file>.txt
//   groups.json                every group seen, watched or not, with its message count and last activity
//   status.json                whether QQ is online, which account, when the last message came in
//   state.json                 internal: ids of messages already written, so a restart never writes one twice
import { appendFileSync, constants, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { extname, join } from 'node:path';

const SEEN_LIMIT = 50000;
const MEDIA_DIRS = ['images', 'files'];

// A file name that is safe on disk and still recognisable: no path separators or control characters, at most
// 60 characters before the extension (a Chinese character is 3 bytes; names stay well under the 255-byte limit).
export function safeFileName(name) {
  const clean = String(name ?? '').replace(/[\/\\:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^[.\s]+/, '').trim() || '未命名';
  const ext = extname(clean).length <= 12 ? extname(clean) : '';
  const base = clean.slice(0, clean.length - ext.length);
  return base.length > 60 ? base.slice(0, 60) + ext : clean;
}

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

export function createOutbox(dir, { timeZone, keepDays, mediaKeepDays = 0, now = () => Date.now() }) {
  const messagesDir = join(dir, 'messages');
  mkdirSync(messagesDir, { recursive: true });
  const statePath = join(dir, 'state.json');
  const seen = new Set(readJson(statePath, { seen: [] }).seen ?? []);
  let seenTimer = null;
  const saveSeen = () => { clearTimeout(seenTimer); seenTimer = null; writeJson(statePath, { seen: [...seen].slice(-SEEN_LIMIT) }); };

  return {
    dir,
    // Always today's file: the files are an append-only log, so a cursor never misses a line written late.
    append(record) {
      appendFileSync(join(messagesDir, `${dayInZone(now(), timeZone)}.jsonl`), JSON.stringify(record) + '\n');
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
    // Writes downloaded picture bytes (announcement pictures) into images/<day>/.
    writeImage({ bytes, ext }, ms, baseName) {
      const day = dayInZone(ms, timeZone);
      const relative = `images/${day}/${baseName}${/^\.[a-z0-9]{1,5}$/.test(ext ?? '') ? ext : '.jpg'}`;
      mkdirSync(join(dir, 'images', day), { recursive: true });
      writeFileSync(join(dir, relative), bytes);
      return relative;
    },
    // Copies a file posted in a group into files/<day>/, keeping its original name after the message id.
    copyFile(source, ms, baseName, name) {
      const day = dayInZone(ms, timeZone);
      const relative = `files/${day}/${baseName}_${safeFileName(name)}`;
      mkdirSync(join(dir, 'files', day), { recursive: true });
      copyFileSync(source, join(dir, relative), constants.COPYFILE_FICLONE);
      return relative;
    },
    // Deletes day files older than keepDays, and image and file folders older than mediaKeepDays (or keepDays),
    // by the date in their name.
    prune() {
      const cutoff = dayInZone(now() - keepDays * 86400000, timeZone);
      const mediaCutoff = dayInZone(now() - (mediaKeepDays || keepDays) * 86400000, timeZone);
      const removed = [];
      for (const name of readdirSync(messagesDir)) {
        const day = name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1];
        if (day && day < cutoff) { rmSync(join(messagesDir, name), { force: true }); removed.push(name); }
      }
      for (const media of MEDIA_DIRS) {
        let days = [];
        try { days = readdirSync(join(dir, media)); } catch { /* none yet */ }
        for (const name of days) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < mediaCutoff) { rmSync(join(dir, media, name), { recursive: true, force: true }); removed.push(`${media}/${name}`); }
        }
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
