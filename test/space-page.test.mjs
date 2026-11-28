// space/index.html and docs/SPACE-UI.md must agree: the page calls exactly the documented operations (7 basic, 4 optional),
// and the demo backend implements all of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const page = readFileSync(resolve(root, 'space/index.html'), 'utf8');
const doc = readFileSync(resolve(root, 'docs/SPACE-UI.md'), 'utf8');
const script = page.match(/<script>([\s\S]*)<\/script>/)[1];
const opsIn = text => new Set([...text.matchAll(/^\| `(\w+)` \|/gm)].map(m => m[1]));
// From a heading to the next heading of the same or a higher level.
const section = from => {
  const start = doc.indexOf(from);
  const level = from.match(/^#+/)[0].length;
  const next = doc.slice(start + from.length).search(new RegExp(`\\n#{1,${level}} `));
  return doc.slice(start, next < 0 ? undefined : start + from.length + next);
};

test('the page script compiles', () => {
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'space/index.html' }));
  assert.match(page, /^<!doctype html>/i);
  assert.match(page, /<meta charset="utf-8">/);
  assert.equal(/https?:\/\/(?!你的后端)[^'"\s]+\.(?:js|css)|fonts\.googleapis/.test(page), false, 'no external resources');
});

test('every operation the page calls is documented and implemented by the demo backend', () => {
  const called = new Set([...script.matchAll(/call\('(\w+)'/g)].map(m => m[1]));
  const demo = new Set([...script.matchAll(/case '(\w+)':/g)].map(m => m[1]));
  const basic = opsIn(section('### 基本接口'));
  const optional = opsIn(section('### 可选接口'));
  assert.deepEqual([...basic].sort(), ['addtodo', 'deletetodo', 'getsyncstatus', 'listtodos', 'requestsync', 'settodostatus', 'updatetodo']);
  assert.deepEqual([...optional].sort(), ['getlistenerstatus', 'listgroups', 'listsynclog', 'savegroups']);
  assert.deepEqual([...called].sort(), [...basic, ...optional].sort());
  for (const op of called) assert.ok(demo.has(op), `${op} is not implemented by the demo backend`);
});

// Run the record readers from the page against the space's field names.
test('fromSpace reads the space records: due_date + due_time, in_calendar, numeric sent_at', () => {
  const start = script.indexOf('const pickFrom');
  const end = script.indexOf('// ============ Helpers');
  const sandbox = {};
  vm.runInNewContext(`${script.slice(start, end)}; this.fromSpace = fromSpace; this.readDue = readDue; this.dueFields = dueFields;`, sandbox);
  const sent = Date.parse('2026-11-23T21:22:00+08:00');
  const t = sandbox.fromSpace({ id: 7, title: '交报告', due_date: '2026-12-03', due_time: '18:00', due_text: '周四晚六点前', in_calendar: 1,
    group_name: '模电课程群', sent_at: sent / 1000, status: 'open' });
  assert.equal(t.id, '7');
  assert.equal(t.ref, 7);
  assert.equal(t.due, '2026-12-03T18:00:00+08:00');
  assert.equal(t.dueHasTime, true);
  assert.equal(t.dueText, '周四晚六点前');
  assert.equal(t.calendar, true);
  assert.equal(t.sentAt, new Date(sent).toISOString());
  const dateOnly = sandbox.fromSpace({ id: 'x', title: 'a', due_date: '2026-12-07', due_time: null, in_calendar: false });
  assert.deepEqual([dateOnly.due, dateOnly.dueHasTime, dateOnly.calendar, dateOnly.group, dateOnly.sentAt], ['2026-12-07T23:59:00+08:00', false, false, '', null]);
  assert.deepEqual({ ...sandbox.readDue('2026-12-07 24:00') }, { due: '2026-12-07T23:59:00+08:00', dueHasTime: true });
  assert.deepEqual({ ...sandbox.readDue('2026-12-07 晚') }, { due: '2026-12-07T23:59:00+08:00', dueHasTime: false });
  assert.equal(sandbox.fromSpace({ id: 1, title: 'a', done: 1 }).status, 'done');
  assert.deepEqual({ ...sandbox.dueFields('2026-12-07', '') }, { due_date: '2026-12-07', due_time: null });
  assert.deepEqual({ ...sandbox.dueFields('', '18:00') }, { due_date: null, due_time: null });
});
