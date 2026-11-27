import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractDue, isNotice, todoFrom } from '../src/todo-rules.mjs';
import { textOf } from '../listener/lib/extract.mjs';

const at = iso => Date.parse(iso);
const due = (text, iso) => extractDue(text, at(iso)).due;

test('due dates follow the Beijing calendar day of the message, whatever the machine time zone', () => {
  assert.equal(due('明天交作业', '2026-11-28T01:30:00+08:00'), '2026-11-29');
  assert.equal(due('今晚12点前提交', '2026-11-27T20:00:00+08:00'), '2026-11-27 24:00');
  assert.equal(due('今晚交', '2026-11-28T07:00:00+08:00'), '2026-11-28 晚');
  assert.equal(due('下周交', '2026-11-28T07:00:00+08:00'), '2026-12-05');
  assert.equal(due('下下周交', '2026-12-25T07:00:00+08:00'), '2027-01-08');
  assert.equal(due('本周交', '2026-11-28T07:00:00+08:00'), '2026-11-28');
  assert.deepEqual(extractDue('截止12月7日23点59分', at('2026-11-23T21:22:00+08:00')), { due: '2026-12-07', label: '12月7日' });
});

test('a month-day takes the year closest to the message', () => {
  assert.equal(due('1月5日前报名', '2026-12-20T10:00:00+08:00'), '2027-01-05');
  assert.equal(due('12月28日的作业补交', '2027-01-03T10:00:00+08:00'), '2026-12-28');
  assert.equal(due('11月25号交表', '2026-11-27T10:00:00+08:00'), '2026-11-25');
  assert.equal(due('13月5日', '2026-11-27T10:00:00+08:00'), null);
  assert.deepEqual(extractDue('今天天气不错', at('2026-11-27T10:00:00+08:00')), { due: null, label: null });
});

test('notice and advertising keywords', () => {
  assert.equal(isNotice('第3次作业已发布，截止12月7日'), true);
  assert.equal(isNotice('哈哈哈'), false);
  assert.equal(isNotice('报名就有利润，多撸多得'), false);
});

test('todoFrom builds the listener todos.json record', () => {
  assert.deepEqual(todoFrom({ messageId: '123456789:7301', text: '第3次作业已发布，\n截止12月7日23点59分。', groupId: 123456789,
    groupName: '25电气2模电群', sender: '张三', sentAtMs: at('2026-11-23T21:22:05+08:00') }), {
    message_id: '123456789:7301', title: '第3次作业已发布， 截止12月7日23点59分。', group_id: 123456789, group_name: '25电气2模电群',
    sender: '张三', due: '2026-12-07', due_label: '12月7日', created_at: '2026-11-23T13:22:05.000Z' });
});

test('listener (A route): textOf still reads OneBot segments and replay.mjs writes the same record shape', t => {
  assert.equal(textOf({ message: [{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: ' 交作业' } }] }), '@全体成员 交作业');
  const dir = mkdtempSync(join(tmpdir(), 'omq-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'groups.json'), JSON.stringify([{ id: 123456789, name: '模电群' }]));
  const event = (id, group, text, time) => JSON.stringify({ post_type: 'message', message_type: 'group', message_id: id, group_id: group,
    user_id: 20002, sender: { card: '张三', nickname: 'zs' }, time, message: [{ type: 'text', data: { text } }] });
  writeFileSync(join(dir, 'openqq.log'), [
    'some log line',
    event(1, 123456789, '明天交实验报告', Math.floor(at('2026-11-28T01:30:00+08:00') / 1000)),
    event(2, 123456789, '哈哈哈', Math.floor(at('2026-11-28T01:31:00+08:00') / 1000)),
    event(3, 999999999, '明天交作业', Math.floor(at('2026-11-28T01:32:00+08:00') / 1000)),
  ].join('\n'));
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, '../listener/replay.mjs'), join(dir, 'openqq.log')],
    { env: { ...process.env, TZ: 'UTC', DATA_DIR: join(dir, 'data'), GROUPS_FILE: join(dir, 'groups.json') }, encoding: 'utf8' });
  assert.match(out, /scanned 2 group messages, added 1 todos/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'data', 'todos.json'), 'utf8')), [{ message_id: 1, title: '明天交实验报告',
    group_id: 123456789, group_name: '模电群', sender: '张三', due: '2026-11-29', due_label: '明天', created_at: '2026-11-27T17:30:00.000Z' }]);
});
