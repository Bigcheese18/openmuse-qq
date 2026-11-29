// `health` (is the collector listening?) and `review` (keyword-flagged messages the space has no record of).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkHealth, renderHealth } from '../src/health.mjs';
import { parseKnown, renderReview, reviewTodos } from '../src/review.mjs';

const NOW = Date.parse('2026-11-29T15:00:00+08:00');
const main = resolve(import.meta.dirname, '../src/main.mjs');
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-health-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const ago = minutes => new Date(NOW - minutes * 60000).toISOString();
function setup(dir, status, lastMessageMinutesAgo = 5) {
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'online', qq: '10001', pid: 4242, since: ago(180), updatedAt: ago(2),
    watching: ['123456789'], backfilledSinceStart: 3, ...status }));
  writeFileSync(join(dir, 'groups.json'), JSON.stringify({ groups: [
    { id: '123456789', name: '模电课程群', watched: true, lastMessageAt: ago(lastMessageMinutesAgo) },
    { id: '987654321', name: '不读的群', watched: false, lastMessageAt: ago(1) },
  ] }));
  mkdirSync(join(dir, 'files', '2026-11-29'), { recursive: true });
  writeFileSync(join(dir, 'files', '2026-11-29', 'a.pdf'), Buffer.alloc(2048));
}
const check = (dir, running = true, extra = {}) => checkHealth({ dataDir: dir, isRunning: pid => running && pid === 4242, now: NOW, ...extra });
const texts = report => report.problems.map(problem => `${problem.level}: ${problem.text}`);

test('health: listening normally', t => {
  const dir = tempDir(t);
  setup(dir, {});
  const report = check(dir);
  assert.equal(report.level, 'ok');
  assert.deepEqual(report.lastMessage, { at: ago(5), group: '模电课程群', minutesAgo: 5 });
  assert.equal(report.disk.data.files, 2048);
  const text = renderHealth(report, NOW);
  assert.match(text, /^状态：正常\n- 程序：在运行（PID 4242）\n- QQ：online（10001），3 小时前进入这个状态，读取 1 个群\n- 最后一条消息：5 分钟前（模电课程群）/);
  assert.match(text, /文件 2 KB/);
});

test('health: not listening is a failure, with what to do', t => {
  const dir = tempDir(t);
  assert.deepEqual(texts(check(dir)), ['fail: 还没有运行过（没有 status.json）：先 start 并扫码登录']);
  setup(dir, { state: 'offline' });
  assert.match(texts(check(dir, false))[0], /^fail: 程序没有在运行：QQ 被踢下线后停止了，需要重新扫码登录/);
  setup(dir, { state: 'online' });
  assert.match(texts(check(dir, false))[0], /进程已经不在了/);
  setup(dir, { state: 'waiting_login' });
  assert.deepEqual([check(dir).level, texts(check(dir))[0]], ['fail', 'fail: QQ 在等待登录：保存的登录失效了，需要重新扫码（node src/main.mjs qr 截屏取二维码，或用 VNC）']);
});

test('health: hours without a message, or a program that stopped writing, are worth a look', t => {
  const dir = tempDir(t);
  setup(dir, {}, 9 * 60);
  assert.deepEqual(texts(check(dir)), ['warn: 读取的 1 个群已经 9 小时没有新消息，确认一下 QQ 是否还在正常接收']);
  assert.equal(check(dir, true, { quietHours: 12 }).level, 'ok');
  setup(dir, { updatedAt: ago(45) });
  assert.deepEqual(texts(check(dir)), ['warn: 程序在运行，但 45 分钟没有动静（status.json 没有更新），可能卡住了']);
});

test('health CLI: exit code 0 / 1 / 2 and a JSON form', t => {
  const dir = tempDir(t);
  const run = (...args) => spawnSync(process.execPath, [main, 'health', '--data', dir, '--config', join(dir, 'none.json'), ...args], { encoding: 'utf8' });
  const empty = run();
  assert.equal(empty.status, 2);
  assert.match(empty.stdout, /^状态：有问题/);
  // A status.json from a run whose process is gone (pid 1 is not an openmuse-qq start).
  setup(dir, { pid: 1, updatedAt: new Date().toISOString() });
  const json = JSON.parse(run('--json').stdout);
  assert.deepEqual([json.level, json.running, json.groups], ['fail', false, { known: 2, watched: 1 }]);
});

test('review: flagged messages of the last days that the space has no record of', () => {
  const todo = (id, minutesAgo, extra = {}) => ({ message_id: id, title: `通知 ${id}`, group_id: 123456789, group_name: '模电课程群', sender: '辅导员',
    due: null, due_label: null, created_at: ago(minutesAgo), ...extra });
  const todos = [
    todo('123456789:1', 60), // in the space
    todo('123456789:2#3', 60), // a notice inside a forward; the space keeps the forward's id
    todo('123456789:3', 60, { merged_ids: ['123456789:4'] }), // the space has the second message of the burst
    todo('123456789:5', 60, { recalled_at: ago(30) }), // recalled: not a miss
    todo('123456789:6', 8 * 24 * 60), // older than 7 days
    todo('123456789:7', 120, { due: '2026-12-07' }), // missed
  ];
  const known = parseKnown('123456789:1\n123456789:2\n123456789:4\n');
  const result = reviewTodos(todos, { known, now: NOW });
  assert.deepEqual([result.flagged, result.missing.map(item => item.message_id)], [4, ['123456789:7']]);
  assert.equal(renderReview(result, 'Asia/Shanghai'), '[11-29 13:00] 模电课程群 | 辅导员: 通知 123456789:7（截止 2026-12-07）〔123456789:7〕\n'
    + '# 最近 7 天关键词规则挑出 4 条，其中 1 条在空间里没有记录');
  assert.deepEqual([...parseKnown('["a", ["b"]]')], ['a', 'b']);
  assert.deepEqual([...parseKnown('a, b c')], ['a', 'b', 'c']);
});

test('review CLI: known ids from standard input', t => {
  const dir = tempDir(t);
  const now = Date.now();
  writeFileSync(join(dir, 'todos.json'), JSON.stringify([
    { message_id: '1:1', title: '交报告', group_id: 1, group_name: 'g', sender: 's', due: null, due_label: null, created_at: new Date(now - 3600000).toISOString() },
    { message_id: '1:2', title: '填问卷', group_id: 1, group_name: 'g', sender: 's', due: null, due_label: null, created_at: new Date(now - 3600000).toISOString() },
  ]));
  const out = spawnSync(process.execPath, [main, 'review', '--known', '-', '--data', dir, '--config', join(dir, 'none.json')], { input: '["1:1"]', encoding: 'utf8' });
  assert.equal(out.status, 0);
  assert.match(out.stdout, /填问卷〔1:2〕\n# 最近 7 天关键词规则挑出 2 条，其中 1 条在空间里没有记录\n$/);
});
