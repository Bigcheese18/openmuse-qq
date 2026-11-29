import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readNew, renderText, withFileText } from '../src/reader.mjs';

const NOW = Date.parse('2026-11-28T10:00:00+08:00');
const group = { id: '123456789', name: '模电课程群' };
const msg = (n, time, text, extra = {}) => ({ id: `123456789:${n}`, time, group, sender: { id: '20002', name: '张三' }, text, atMe: false, atAll: false, ...extra });
const line = record => JSON.stringify(record) + '\n';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'omq-reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'messages'));
  writeFileSync(join(dir, 'messages', '2026-11-26.jsonl'), line(msg(1, '2026-11-26T08:00:00+08:00', '太早了')));
  writeFileSync(join(dir, 'messages', '2026-11-27.jsonl'), line(msg(2, '2026-11-27T12:00:00+08:00', '昨天中午：第3次作业已发布')) + '\n');
  writeFileSync(join(dir, 'messages', '2026-11-28.jsonl'), [
    line(msg(3, '2026-11-28T09:00:00+08:00', '[合并转发]', { forwarded: [{ sender: '辅导员', time: '2026-11-27T20:00:00+08:00', text: '明天交实验报告\n带上预习' }] })),
    line(msg(4, '2026-11-28T09:01:00+08:00', '通知见图[图片]', { atAll: true, images: ['images/2026-11-28/123456789_4_1.jpg'] })),
    line({ kind: 'notice', id: '123456789:notice:f1', time: '2026-11-28T09:02:00+08:00', group, sender: { id: '20002', name: '群公告' }, text: '周五开班会', imageCount: 1 }),
    line({ kind: 'recall', id: '123456789:4', time: '2026-11-28T09:03:00+08:00', group }),
    '{"id":"123456789:5","time":"2026-11-28T09:04', // still being written
  ].join(''));
  return dir;
}

test('without a cursor: the last 24 hours, complete lines only, and a cursor to continue from', t => {
  const dir = setup(t);
  const first = readNew(dir, { now: NOW });
  assert.deepEqual(first.lines.map(r => r.id), ['123456789:2', '123456789:3', '123456789:4', '123456789:notice:f1', '123456789:4']);
  assert.equal(first.more, false);
  assert.match(first.cursor, /^2026-11-28:\d+$/);
  // Nothing new yet; the half-written line is not returned.
  assert.deepEqual(readNew(dir, { since: first.cursor, now: NOW }).lines, []);
  // Once it is finished (and more arrives), the next read picks it up from the cursor.
  appendFileSync(join(dir, 'messages', '2026-11-28.jsonl'), ':00+08:00","group":{"id":"123456789","name":"g"},"sender":{"id":"1","name":"李四"},"text":"收到"}\n');
  writeFileSync(join(dir, 'messages', '2026-11-29.jsonl'), line(msg(6, '2026-11-29T08:00:00+08:00', '今天的')));
  const next = readNew(dir, { since: first.cursor, now: NOW });
  assert.deepEqual(next.lines.map(r => r.text), ['收到', '今天的']);
  assert.match(next.cursor, /^2026-11-29:\d+$/);
  assert.deepEqual(readNew(dir, { since: next.cursor }).lines, []);
});

test('limit splits a long backlog, gap flags a cursor whose file is gone, bad cursors are refused', t => {
  const dir = setup(t);
  const page = readNew(dir, { since: '2026-11-26:0', limit: 2 });
  assert.deepEqual([page.lines.map(r => r.id), page.more], [['123456789:1', '123456789:2'], true]);
  const rest = readNew(dir, { since: page.cursor, limit: 100 });
  assert.deepEqual([rest.lines.length, rest.more], [4, false]);
  const lost = readNew(dir, { since: '2026-10-01:500' });
  assert.equal(lost.gap, true);
  assert.equal(lost.lines[0].id, '123456789:1');
  assert.throws(() => readNew(dir, { since: '2026-11-28' }), /游标格式/);
  assert.deepEqual(readNew(join(dir, 'nothing')), { cursor: null, more: false, count: 0, lines: [] });
});

test('text form: one readable line per record with ids, forwards and images indented', t => {
  const dir = setup(t);
  const { lines } = readNew(dir, { since: '2026-11-28:0' });
  assert.equal(renderText(lines), [
    '[11-28 09:00] 模电课程群 | 张三: [合并转发]〔123456789:3〕',
    '    ↳ 转发 辅导员 11-27 20:00: 明天交实验报告',
    '    带上预习',
    '[11-28 09:01] 模电课程群 | 张三（@全体）: 通知见图[图片]〔123456789:4〕',
    '    ↳ 图片 images/2026-11-28/123456789_4_1.jpg',
    '[11-28 09:02] 模电课程群 | 群公告（含 1 张图）: 周五开班会〔123456789:notice:f1〕',
    '[11-28 09:03] 模电课程群 | 撤回了〔123456789:4〕',
  ].join('\n'));
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0', '--text',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' });
  assert.match(out, /^\[11-28 09:00\] 模电课程群 \| 张三: \[合并转发\]/);
  assert.match(out, /\n# cursor=2026-11-28:\d+ count=4 more=false\n$/);
  const json = JSON.parse(execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' }));
  assert.equal(json.count, 4);
});

test('files come with their text: an excerpt in the text form, the full text next to the file; paths in full with a data directory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'omq-reader-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'messages'));
  mkdirSync(join(dir, 'files', '2026-11-28'), { recursive: true });
  const long = `实验三要求：${'按模板写报告，'.repeat(60)}周五前交。`;
  writeFileSync(join(dir, 'files', '2026-11-28', '123456789_6_1_要求.html'), `<p>${long}</p>`);
  writeFileSync(join(dir, 'files', '2026-11-28', '123456789_6_2_名单.txt'), '张三\n李四');
  writeFileSync(join(dir, 'files', '2026-11-28', '123456789_7_f1_1_课件.zip'), 'PK');
  writeFileSync(join(dir, 'messages', '2026-11-28.jsonl'), [
    line(msg(6, '2026-11-28T09:05:00+08:00', '[文件:要求.html][文件:名单.txt][文件:录屏.mp4]', { files: [
      { name: '要求.html', size: 2048, path: 'files/2026-11-28/123456789_6_1_要求.html' },
      { name: '名单.txt', size: 13, path: 'files/2026-11-28/123456789_6_2_名单.txt' },
      { name: '录屏.mp4', size: 52428800, skipped: 'too_large' },
    ] })),
    line(msg(7, '2026-11-28T09:06:00+08:00', '[合并转发]', { forwarded: [{ sender: '辅导员', time: null, text: '[图片][文件:课件.zip]',
      images: ['images/2026-11-28/123456789_7_f1_1.jpg'], files: [{ name: '课件.zip', size: 2, path: 'files/2026-11-28/123456789_7_f1_1_课件.zip' }] }] })),
  ].join(''));
  const { lines } = readNew(dir, { since: '2026-11-28:0' });
  const [posted, forward] = withFileText(lines, dir);
  assert.equal(posted.files[0].textFile, 'files/2026-11-28/123456789_6_1_要求.html.txt');
  assert.equal(posted.files[0].chars, long.length);
  assert.equal(posted.files[0].excerpt, `${long.slice(0, 300)}…`);
  assert.equal(readFileSync(join(dir, posted.files[0].textFile), 'utf8'), `${long}\n`);
  assert.deepEqual(posted.files[1], { name: '名单.txt', size: 13, path: 'files/2026-11-28/123456789_6_2_名单.txt',
    textFile: 'files/2026-11-28/123456789_6_2_名单.txt', chars: 5, excerpt: '张三 李四' });
  assert.equal(posted.files[2].textFile, undefined);
  assert.match(forward.forwarded[0].files[0].textError, /\.zip文件不提取文字/);
  assert.equal(renderText([posted, forward], { dir: '/srv/qq/data' }), [
    '[11-28 09:05] 模电课程群 | 张三: [文件:要求.html][文件:名单.txt][文件:录屏.mp4]〔123456789:6〕',
    '    ↳ 文件 要求.html（2 KB） /srv/qq/data/files/2026-11-28/123456789_6_1_要求.html',
    `      内容（${long.length} 字，全文 /srv/qq/data/files/2026-11-28/123456789_6_1_要求.html.txt）：${long.slice(0, 300)}…`,
    '    ↳ 文件 名单.txt（13 B） /srv/qq/data/files/2026-11-28/123456789_6_2_名单.txt',
    '      内容（5 字）：张三 李四',
    '    ↳ 文件 录屏.mp4（50.0 MB，超过下载上限，没有下载）',
    '[11-28 09:06] 模电课程群 | 张三: [合并转发]〔123456789:7〕',
    '    ↳ 转发 辅导员: [图片][文件:课件.zip]',
    '        ↳ 图片 /srv/qq/data/images/2026-11-28/123456789_7_f1_1.jpg',
    '        ↳ 文件 课件.zip（2 B） /srv/qq/data/files/2026-11-28/123456789_7_f1_1_课件.zip',
    '          内容：.zip文件不提取文字，需要时直接打开',
  ].join('\n'));
  // The CLI does the same, with this machine's data directory, and says where that is in the JSON form.
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0', '--text',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' });
  assert.ok(out.includes(`    ↳ 文件 名单.txt（13 B） ${join(dir, 'files/2026-11-28/123456789_6_2_名单.txt')}\n      内容（5 字）：张三 李四\n`));
  const json = JSON.parse(execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' }));
  assert.equal(json.dir, dir);
  assert.equal(json.lines[0].files[1].excerpt, '张三 李四');
});

test('settle holds back the last minutes, and the whole burst of a person who is still sending', t => {
  const dir = mkdtempSync(join(tmpdir(), 'omq-reader-settle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'messages'));
  const now = Date.parse('2026-11-28T10:00:00+08:00');
  const by = (n, time, sender, extra = {}) => msg(n, `2026-11-28T${time}:00+08:00`, `第${n}条`, { sender: { id: sender, name: sender }, ...extra });
  const records = [
    by(1, '09:30', 'a'), // old enough, and the gap to a's next message is over 10 minutes
    by(2, '09:41', 'a'),
    by(3, '09:45', 'b'),
    by(4, '09:49', 'a'), // a's burst 09:41 → 09:49 → 09:55 is still going: held from 09:41
    { kind: 'notice', id: '123456789:notice:x', time: '2026-11-20T09:00:00+08:00', group, sender: { id: '', name: '群公告' }, text: '旧公告' },
    by(5, '09:55', 'a'),
    by(6, '09:56', 'c'),
  ];
  writeFileSync(join(dir, 'messages', '2026-11-28.jsonl'), records.map(line).join(''));
  const all = readNew(dir, { since: '2026-11-28:0', now });
  assert.equal(all.count, 7);
  const settled = readNew(dir, { since: '2026-11-28:0', settle: 10, now });
  assert.deepEqual(settled.lines.map(r => r.id), ['123456789:1']);
  assert.equal(settled.held, 6);
  // The cursor stops before the first held line, so the next read starts there.
  const later = readNew(dir, { since: settled.cursor, settle: 10, now: now + 30 * 60000 });
  assert.deepEqual(later.lines.map(r => r.id), records.slice(1).map(r => r.id));
  assert.deepEqual([later.held, later.cursor], [0, all.cursor]);
  // A person who never pauses is not held back for more than three settle periods.
  const chatty = Array.from({ length: 11 }, (_, i) => by(10 + i, `09:${String(5 + i * 5).padStart(2, '0')}`, 'd'));
  writeFileSync(join(dir, 'messages', '2026-11-28.jsonl'), chatty.map(line).join(''));
  assert.deepEqual(readNew(dir, { since: '2026-11-28:0', settle: 10, now }).lines.map(r => r.time.slice(11, 16)), ['09:05', '09:10', '09:15', '09:20', '09:25']);
  // The CLI, against the real clock: a message from an hour ago is read, one from just now is held.
  writeFileSync(join(dir, 'messages', '2026-11-28.jsonl'), [msg(30, new Date(Date.now() - 3600000).toISOString(), '一小时前'),
    msg(31, new Date().toISOString(), '刚刚')].map(line).join(''));
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0', '--text', '--settle', '10',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' });
  assert.match(out, /一小时前〔123456789:30〕\n# cursor=2026-11-28:\d+ count=1 more=false held=1\n$/);
});
