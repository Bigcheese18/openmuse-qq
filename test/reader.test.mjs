import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readNew, renderText } from '../src/reader.mjs';

const NOW = Date.parse('2026-11-28T10:00:00+08:00');
const group = { id: '123456789', name: '25电气2模电群' };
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
    '[11-28 09:00] 25电气2模电群 | 张三: [合并转发]〔123456789:3〕',
    '    ↳ 转发 辅导员 11-27 20:00: 明天交实验报告',
    '    带上预习',
    '[11-28 09:01] 25电气2模电群 | 张三（@全体）: 通知见图[图片]〔123456789:4〕',
    '    ↳ 图片 images/2026-11-28/123456789_4_1.jpg',
    '[11-28 09:02] 25电气2模电群 | 群公告（含 1 张图）: 周五开班会〔123456789:notice:f1〕',
    '[11-28 09:03] 25电气2模电群 | 撤回了〔123456789:4〕',
  ].join('\n'));
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0', '--text',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' });
  assert.match(out, /^\[11-28 09:00\] 25电气2模电群 \| 张三: \[合并转发\]/);
  assert.match(out, /\n# cursor=2026-11-28:\d+ count=4 more=false\n$/);
  const json = JSON.parse(execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'new', '--since', '2026-11-28:0',
    '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' }));
  assert.equal(json.count, 4);
});
