import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractDue, isNotice, todoFrom } from '../src/todo-rules.mjs';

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
});

test('今天: with a clock time it becomes that time today; without one, today, unless another day is named', () => {
  const sent = at('2026-11-27T10:00:00+08:00');
  assert.deepEqual(extractDue('今天下午3点前交作业', sent), { due: '2026-11-27 15:00', label: '今天 15:00' });
  assert.deepEqual(extractDue('今天晚上8:30前提交', sent), { due: '2026-11-27 20:30', label: '今天 20:30' });
  assert.deepEqual(extractDue('截止今天中午12点', sent), { due: '2026-11-27 12:00', label: '今天 12:00' });
  assert.deepEqual(extractDue('今天交作业', sent), { due: '2026-11-27', label: '今天' });
  // The time after 明天 belongs to 明天, not to 今天.
  assert.deepEqual(extractDue('今天交作业，明天下午3点开会', sent), { due: '2026-11-28', label: '明天' });
});

test('notice and advertising keywords', () => {
  assert.equal(isNotice('第3次作业已发布，截止12月7日'), true);
  assert.equal(isNotice('哈哈哈'), false);
  assert.equal(isNotice('报名就有利润，多撸多得'), false);
});

test('todoFrom builds the todos.json record', () => {
  assert.deepEqual(todoFrom({ messageId: '123456789:7301', text: '第3次作业已发布，\n截止12月7日23点59分。', groupId: 123456789,
    groupName: '模电课程群', sender: '张三', sentAtMs: at('2026-11-23T21:22:05+08:00') }), {
    message_id: '123456789:7301', title: '第3次作业已发布， 截止12月7日23点59分。', group_id: 123456789, group_name: '模电课程群',
    sender: '张三', due: '2026-12-07', due_label: '12月7日', created_at: '2026-11-23T13:22:05.000Z' });
});
