import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { createBatcher } from '../src/batcher.mjs';
import { createOutbox, isoInZone, dayInZone } from '../src/outbox.mjs';
import { createCollector } from '../src/collector.mjs';
import { createWebhook } from '../src/webhook.mjs';
import { createTodoFile } from '../src/todos.mjs';

const NOW = Date.parse('2026-11-27T16:30:00Z'); // 00:30 on 11-28 in Asia/Shanghai: the UTC and local dates differ
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const lines = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
let seq = 0;
const message = (text, extra = {}) => ({
  type: 'group_message', self_id: '10001', group: { id: '123456', name: '模电课程群' }, sender: { id: '20002', uid: 'u_a', name: '张三' },
  msg: { id: String(++seq), seq: '1', time: Math.floor(NOW / 1000) - 60 }, text, at_me: false, at_all: false, from_self: false, syncing: false, ...extra,
});

test('config: defaults, env overrides and validation', () => {
  const config = validateConfig({ groups: [123456] }, { OPENMUSE_WEBHOOK_URL: 'http://host.docker.internal:8080/qq', OPENMUSE_WEBHOOK_SECRET: 's' });
  assert.deepEqual(config.groups, ['123456']);
  assert.equal(config.keepDays, 30);
  assert.equal(config.webhook.url, 'http://host.docker.internal:8080/qq');
  assert.equal(config.webhook.secret, 's');
  assert.throws(() => validateConfig({ groups: ['abc'] }, {}), /群号/);
  assert.throws(() => validateConfig({ claude: {} }, {}), /未知字段 claude/);
  assert.throws(() => validateConfig({ webhook: { url: 'ftp://x' } }, {}), /http/);
  assert.throws(() => validateConfig({ timezone: 'Mars/Base' }, {}), /时区/);
  assert.throws(() => validateConfig({ keepDays: 0 }, {}), /keepDays/);
});

test('batcher: flushes on idle, on max wait, on size, and keeps per-group order', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  try {
    const flushed = [];
    const onFlush = async (key, list) => { flushed.push([key, list.join('')]); };
    const batcher = createBatcher({ idleMs: 1000, maxWaitMs: 5000, maxMessages: 3, onFlush });
    batcher.push('a', '1'); mock.timers.tick(900); batcher.push('a', '2'); mock.timers.tick(900);
    await settle();
    assert.equal(flushed.length, 0);
    mock.timers.tick(200); await settle();
    assert.deepEqual(flushed, [['a', '12']]);
    for (let i = 0; i < 6; i++) batcher.push('b', String(i));
    await settle();
    assert.deepEqual(flushed.slice(1), [['b', '012'], ['b', '345']]);
    const long = createBatcher({ idleMs: 1000, maxWaitMs: 5000, maxMessages: 100, onFlush });
    for (let i = 0; i < 5; i++) { long.push('c', String(i)); mock.timers.tick(900); }
    await settle();
    assert.equal(flushed.length, 3);
    long.push('c', 'z'); mock.timers.tick(600); await settle();
    assert.deepEqual(flushed.at(-1), ['c', '01234z']);
    assert.equal(long.pending, 0);
  } finally { mock.timers.reset(); }
});

test('outbox: local time with offset, one file per local day of writing, pruning, seen ids survive a restart', t => {
  const dir = tempDir(t);
  assert.equal(isoInZone(NOW, 'Asia/Shanghai'), '2026-11-28T00:30:00+08:00');
  assert.equal(isoInZone(NOW, 'UTC'), '2026-11-27T16:30:00+00:00');
  assert.equal(isoInZone(Date.parse('2026-07-01T12:00:00Z'), 'America/New_York'), '2026-07-01T08:00:00-04:00');
  assert.equal(dayInZone(NOW, 'Asia/Shanghai'), '2026-11-28');
  let clock = NOW - 3600 * 1000; // 23:30 on 11-27 local
  const outbox = createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30, now: () => clock });
  outbox.append({ id: 'a' });
  clock = NOW;
  // Written after midnight, so in the 11-28 file, even though it was sent the day before.
  outbox.append({ id: 'b', time: '2026-11-27T23:50:00+08:00' });
  assert.deepEqual(lines(join(dir, 'messages', '2026-11-27.jsonl')), [{ id: 'a' }]);
  assert.deepEqual(lines(join(dir, 'messages', '2026-11-28.jsonl')), [{ id: 'b', time: '2026-11-27T23:50:00+08:00' }]);
  writeFileSync(join(dir, 'messages', '2026-10-28.jsonl'), '{}\n');
  writeFileSync(join(dir, 'messages', '2026-10-29.jsonl'), '{}\n');
  writeFileSync(join(dir, 'messages', 'notes.txt'), 'keep me');
  assert.deepEqual(outbox.prune(), ['2026-10-28.jsonl']);
  assert.deepEqual(readdirSync(join(dir, 'messages')).sort(), ['2026-10-29.jsonl', '2026-11-27.jsonl', '2026-11-28.jsonl', 'notes.txt']);
  outbox.markSeen('123456:1'); outbox.flush();
  assert.equal(createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30 }).hasSeen('123456:1'), true);
});

test('collector: saves watched group messages for Muse and skips own, old and repeated ones', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: ['123456'] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: config.keepDays, now: () => NOW });
  const collector = createCollector({ config, outbox, log: quiet, now: () => NOW });
  collector.setState('online', { qq: '10001' });
  const first = message('@全体成员 第3次作业已发布，截止12月7日23点59分。', { at_all: true });
  collector.handle(first);
  collector.handle(first);
  collector.handle(message('别的群的消息', { group: { id: '999999', name: '游戏群' } }));
  collector.handle(message('我自己发的', { from_self: true, sender: { id: '10001', uid: 'u_self', name: '我' } }));
  collector.handle(message('很久以前', { msg: { id: 'old', seq: '1', time: Math.floor(NOW / 1000) - 25 * 3600 } }));
  collector.handle(message('收到', { sender: { id: '30003', uid: 'u_b', name: '李四' } }));
  await collector.close();

  const saved = lines(join(dir, 'messages', '2026-11-28.jsonl'));
  assert.deepEqual(saved, [
    { id: `123456:${first.msg.id}`, time: '2026-11-28T00:29:00+08:00', group: { id: '123456', name: '模电课程群' },
      sender: { id: '20002', name: '张三' }, text: '@全体成员 第3次作业已发布，截止12月7日23点59分。', atMe: false, atAll: true },
    { id: `123456:${seq}`, time: '2026-11-28T00:29:00+08:00', group: { id: '123456', name: '模电课程群' },
      sender: { id: '30003', name: '李四' }, text: '收到', atMe: false, atAll: false },
  ]);
  const groups = JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups;
  assert.deepEqual(groups.map(g => [g.id, g.name, g.watched]).sort(), [['123456', '模电课程群', true], ['999999', '游戏群', false]]);
  const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.equal(status.state, 'stopped');
  assert.equal(status.qq, '10001');
  assert.equal(status.savedSinceStart, 2);
  assert.equal(status.lastMessageAt, '2026-11-28T00:29:00+08:00');
  assert.deepEqual(status.watching, ['123456']);

  // A restart keeps group counts and does not write the same message again.
  const again = createCollector({ config, outbox: createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW }), log: quiet, now: () => NOW });
  again.handle(first);
  await again.close();
  assert.equal(lines(join(dir, 'messages', '2026-11-28.jsonl')).length, 2);
  assert.equal(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups.find(g => g.id === '123456').messages, 4);
});

test('collector: with a webhook, pushes each group\'s messages as one batch; files are written either way', async t => {
  const dir = tempDir(t);
  const config = validateConfig({}, {});
  const pushed = [];
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const collector = createCollector({ config, outbox, webhook: async payload => pushed.push(payload), log: quiet, now: () => NOW });
  collector.handle(message('a'));
  collector.handle(message('b', { group: { id: '654321', name: '班级群' } }));
  collector.handle(message('c'));
  assert.equal(collector.pending, 3);
  await collector.close();
  assert.deepEqual(pushed.map(p => [p.type, p.group.id, p.messages.map(m => m.text).join('')]).sort(),
    [['qq.group_messages', '123456', 'ac'], ['qq.group_messages', '654321', 'b']]);
  assert.equal(lines(join(dir, 'messages', '2026-11-28.jsonl')).length, 3);

  const failing = createCollector({ config, outbox, webhook: async () => { throw new Error('HTTP 502'); },
    log: { ...quiet, warn: m => pushed.push(m) }, now: () => NOW });
  failing.handle(message('d'));
  await failing.close();
  assert.match(pushed.at(-1), /推送失败.*HTTP 502/);
  assert.equal(lines(join(dir, 'messages', '2026-11-28.jsonl')).at(-1).text, 'd');
});

test('webhook: bearer token, HMAC signature, retry on 5xx, no retry on 4xx', async t => {
  const requests = [];
  let status = [503, 200];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { requests.push({ headers: req.headers, body }); res.writeHead(status.shift() ?? 200).end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const send = createWebhook({ url: `http://127.0.0.1:${server.address().port}/qq`, token: 'tok', secret: 'sec', retryDelayMs: 1 });
  await send({ type: 'qq.group_messages', group: { id: '1', name: 'g' }, messages: [{ id: '1:1', text: 'hi' }] });
  assert.equal(requests.length, 2);
  const { headers, body } = requests[1];
  assert.equal(headers.authorization, 'Bearer tok');
  assert.equal(headers['x-signature'], 'sha256=' + createHmac('sha256', 'sec').update(body).digest('hex'));
  assert.equal(JSON.parse(body).source, 'openmuse-qq');
  assert.equal(JSON.parse(body).messages[0].text, 'hi');
  status = [400];
  await assert.rejects(send({}), /HTTP 400/);
  assert.equal(requests.length, 3);
  assert.equal(createWebhook({ url: '' }), null);
});

test('config: groupsFile reads a separate group list; its names win in todos', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'groups.json'), JSON.stringify([{ id: 123456789, name: '模电群' }, { id: 987654321 }]));
  writeFileSync(join(dir, 'openmuse-qq.json'), JSON.stringify({ groupsFile: 'groups.json', groups: [111111] }));
  const config = loadConfig(join(dir, 'openmuse-qq.json'), {});
  assert.deepEqual(config.groups, ['111111', '123456789', '987654321']);
  assert.deepEqual(config.groupNames, { 123456789: '模电群' });
  const fromEnv = loadConfig(join(dir, 'missing.json'), { OPENMUSE_GROUPS_FILE: join(dir, 'groups.json') });
  assert.deepEqual(fromEnv.groups, ['123456789', '987654321']);
  writeFileSync(join(dir, 'bad.json'), '{"id": 1}');
  assert.throws(() => loadConfig(join(dir, 'missing.json'), { OPENMUSE_GROUPS_FILE: join(dir, 'bad.json') }), /必须是数组/);
});

test('collector: notices become todos.json records, once per message', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: [{ id: 123456, name: '模电群（白名单里的名字）' }] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const todos = createTodoFile(join(dir, 'todos.json'));
  const collector = createCollector({ config, outbox, todos, log: quiet, now: () => NOW });
  const notice = message('@全体成员 第3次作业已发布，截止12月7日23点59分。', { at_all: true });
  collector.handle(notice);
  collector.handle(message('收到'));
  collector.handle(message('明天交作业，扩列加我有利润'));
  collector.handle({ type: 'group_list', groups: [{ id: '123456', name: '模电课程群', memberCount: 120 }, { id: '999999', name: '游戏群', memberCount: 50 }] });
  await collector.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8')), [{
    message_id: `123456:${notice.msg.id}`, title: '@全体成员 第3次作业已发布，截止12月7日23点59分。', group_id: 123456,
    group_name: '模电群（白名单里的名字）', sender: '张三', due: '2026-12-07', due_label: '12月7日', created_at: '2026-11-27T16:29:00.000Z',
  }]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).todosSinceStart, 1);
  const groups = JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups;
  assert.deepEqual(groups.map(g => [g.id, g.name, g.memberCount, g.watched, g.messages]),
    [['123456', '模电课程群', 120, true, 3], ['999999', '游戏群', 50, false, 0]]);
  // A second file object (a restart) does not add the same message again.
  assert.equal(createTodoFile(join(dir, 'todos.json')).add({ message_id: `123456:${notice.msg.id}` }), false);
});

test('CLI: groups lists the joined groups, replay rebuilds todos from saved messages', t => {
  const dir = tempDir(t);
  const main = resolve(import.meta.dirname, '../src/main.mjs');
  const run = (...args) => execFileSync(process.execPath, [main, ...args, '--data', dir, '--config', join(dir, 'none.json')], { encoding: 'utf8' });
  writeFileSync(join(dir, 'groups.json'), JSON.stringify({ groups: [{ id: '123456', name: '模电群', memberCount: 120, watched: true }] }));
  assert.equal(run('groups'), '123456 | 模电群 | 120人 | 在收\nTOTAL 1\n');
  mkdirSync(join(dir, 'messages'), { recursive: true });
  const today = dayInZone(Date.now(), 'Asia/Shanghai');
  const record = (id, text, sender = '张三') => JSON.stringify({ id, time: `${today}T09:00:00+08:00`, group: { id: '123456', name: '模电群' },
    sender: { id: '1', name: sender }, text, atMe: false, atAll: false });
  writeFileSync(join(dir, 'messages', `${today}.jsonl`), [record('123456:1', '下周交实验报告'), record('123456:2', '好的'), 'not json'].join('\n') + '\n');
  // Another sender: from the same person at the same time it would be merged into the other todo.
  writeFileSync(join(dir, 'messages', '2020-01-01.jsonl'), record('123456:0', '明天交作业', '李四') + '\n');
  assert.match(run('replay', '1'), /scanned 2 group messages in 1 files, added 1 todos, total 1/);
  assert.match(run('replay'), /scanned 3 group messages in 2 files, added 1 todos, total 2/);
  assert.match(run('replay'), /added 0 todos, total 2/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8')).map(todo => todo.title), ['下周交实验报告', '明天交作业']);
});

test('forwards, images, announcements and recalls end up in the files Muse reads', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: [123456] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const todos = createTodoFile(join(dir, 'todos.json'));
  const warnings = [];
  const collector = createCollector({ config, outbox, todos, log: { ...quiet, warn: m => warnings.push(m) }, now: () => NOW });
  const photo = join(dir, 'qq-cache.JPG');
  writeFileSync(photo, 'jpeg bytes');
  const sec = Math.floor(NOW / 1000);
  // A forward whose first notice was sent the evening before: its "明天" is relative to that.
  const forward = message('[合并转发]', { forwarded: [
    { sender: '辅导员', time: Math.floor(Date.parse('2026-11-27T20:00:00+08:00') / 1000), text: '明天交实验报告' },
    { sender: '班长', time: 0, text: '收到' },
    { sender: '老师', time: sec - 120, text: '周五前填问卷' },
  ] });
  const pictured = message('通知见图[图片][图片]', { images: [{ path: photo, name: 'a.jpg' }, { path: join(dir, 'gone.jpg'), name: 'b.jpg' }] });
  collector.handle(forward);
  collector.handle(pictured);
  collector.handle({ type: 'group_notice', group: { id: '123456', name: '模电课程群' }, notice: { id: 'f1', time: sec - 3600, sender_id: '20002', text: '下周一交实验报告', images: 1 } });
  collector.handle({ type: 'group_notice', group: { id: '123456', name: '模电课程群' }, notice: { id: 'f1', time: sec - 3600, sender_id: '20002', text: '下周一交实验报告', images: 1 } });
  collector.handle({ type: 'group_notice', group: { id: '123456', name: '' }, notice: { id: 'old', time: sec - 20 * 86400, sender_id: '', text: '旧公告：提交材料', images: 0 } });
  collector.handle({ type: 'group_notice', group: { id: '999999', name: '' }, notice: { id: 'x', time: sec, sender_id: '', text: '别的群：作业', images: 0 } });
  collector.handle({ type: 'group_recall', group: { id: '123456' }, msg: { id: forward.msg.id }, time: sec });
  await collector.close();

  // The announcement was published at 23:30 the day before but written today: it is in today's file, where a reader's
  // cursor will reach it.
  const [first, second, notice, recall] = lines(join(dir, 'messages', '2026-11-28.jsonl'));
  const saved = [first, second, recall];
  assert.deepEqual([first, second, notice, recall].map(r => r.kind ?? 'message'), ['message', 'message', 'notice', 'recall']);
  assert.deepEqual(saved[0].forwarded, [
    { sender: '辅导员', time: '2026-11-27T20:00:00+08:00', text: '明天交实验报告' },
    { sender: '班长', time: null, text: '收到' },
    { sender: '老师', time: '2026-11-28T00:28:00+08:00', text: '周五前填问卷' },
  ]);
  assert.deepEqual(saved[1].images, [`images/2026-11-28/123456_${pictured.msg.id}_1.jpg`]);
  assert.equal(readFileSync(join(dir, saved[1].images[0]), 'utf8'), 'jpeg bytes');
  assert.match(warnings[0], /图片没能保存/);
  assert.deepEqual(notice, { kind: 'notice', id: '123456:notice:f1', time: '2026-11-27T23:30:00+08:00', group: { id: '123456', name: '模电课程群' },
    sender: { id: '20002', name: '群公告' }, text: '下周一交实验报告', imageCount: 1 });
  assert.deepEqual(saved[2], { kind: 'recall', id: `123456:${forward.msg.id}`, time: '2026-11-28T00:30:00+08:00', group: { id: '123456', name: '模电课程群' } });

  const written = JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8'));
  assert.deepEqual(written.map(todo => [todo.message_id, todo.sender, todo.due, todo.recalled_at ?? null]), [
    [`123456:${forward.msg.id}#1`, '辅导员', '2026-11-28', '2026-11-27T16:30:00.000Z'],
    [`123456:${forward.msg.id}#3`, '老师', null, '2026-11-27T16:30:00.000Z'],
    ['123456:notice:f1', '群公告', '2026-11-30', null],
  ]);

  // replay over the same files rebuilds the same todos, recalls included.
  rmSync(join(dir, 'todos.json'));
  execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'replay', '--data', dir, '--config', join(dir, 'none.json')],
    { env: { ...process.env, OPENMUSE_GROUPS_FILE: '' } });
  const pairs = list => list.map(todo => [todo.message_id, todo.recalled_at ?? null]).sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(pairs(JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8'))), pairs(written));
});

test('prune also removes old image and file folders', t => {
  const dir = tempDir(t);
  const outbox = createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30, now: () => NOW });
  for (const media of ['images', 'files']) for (const day of ['2026-10-01', '2026-11-27']) {
    mkdirSync(join(dir, media, day), { recursive: true });
    writeFileSync(join(dir, media, day, 'a.jpg'), 'x');
  }
  assert.deepEqual(outbox.prune(), ['images/2026-10-01', 'files/2026-10-01']);
  assert.deepEqual(readdirSync(join(dir, 'images')), ['2026-11-27']);
  assert.deepEqual(readdirSync(join(dir, 'files')), ['2026-11-27']);
});

test('files and the photos and files of forwards are kept under the data directory; announcement pictures are downloaded', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: [123456] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const warnings = [];
  const fetched = [];
  const fetchPicture = async urls => {
    fetched.push(urls);
    if (urls[0].includes('/bad/')) throw new Error('HTTP 404');
    return { bytes: Buffer.from('png bytes'), ext: '.png' };
  };
  const collector = createCollector({ config, outbox, log: { ...quiet, warn: m => warnings.push(m) }, now: () => NOW, fetchPicture });
  const doc = join(dir, 'qq-cache.docx');
  const pic = join(dir, 'qq-pic.jpg');
  writeFileSync(doc, 'docx bytes');
  writeFileSync(pic, 'jpeg bytes');
  const sec = Math.floor(NOW / 1000);
  const posted = message('[文件:实验/三.docx][文件:课件.zip]', { files: [{ name: '实验/三.docx', size: 10, path: doc }, { name: '课件.zip', size: 5e7, skipped: 'too_large' }] });
  const forward = message('[合并转发]', { forwarded: [
    { sender: '辅导员', time: 0, text: '见图[图片]', images: [{ path: pic, name: 'x.jpg' }] },
    { sender: '辅导员', time: 0, text: '[文件:安排.pdf]', files: [{ name: '安排.pdf', size: 3, path: join(dir, 'gone.pdf') }] },
  ] });
  collector.handle(posted);
  collector.handle(forward);
  collector.handle({ type: 'group_notice', group: { id: '123456', name: '模电课程群' }, notice: { id: 'f/2', time: sec - 60, sender_id: '', text: '见附图', images: 2, pics: ['p1', 'bad'] } });
  await collector.close();

  const [savedPost, savedForward, notice] = lines(join(dir, 'messages', '2026-11-28.jsonl'));
  assert.deepEqual(savedPost.files, [
    { name: '实验/三.docx', size: 10, path: `files/2026-11-28/123456_${posted.msg.id}_1_实验_三.docx` },
    { name: '课件.zip', size: 5e7, skipped: 'too_large' },
  ]);
  assert.equal(readFileSync(join(dir, savedPost.files[0].path), 'utf8'), 'docx bytes');
  assert.deepEqual(savedForward.forwarded, [
    { sender: '辅导员', time: null, text: '见图[图片]', images: [`images/2026-11-28/123456_${forward.msg.id}_f1_1.jpg`] },
    { sender: '辅导员', time: null, text: '[文件:安排.pdf]', files: [{ name: '安排.pdf', size: 3, skipped: 'failed' }] },
  ]);
  assert.equal(readFileSync(join(dir, savedForward.forwarded[0].images[0]), 'utf8'), 'jpeg bytes');
  assert.deepEqual([notice.kind, notice.imageCount, notice.images], ['notice', 2, ['images/2026-11-28/123456_notice_f_2_1.png']]);
  assert.equal(readFileSync(join(dir, notice.images[0]), 'utf8'), 'png bytes');
  assert.deepEqual(fetched.map(urls => urls[0]), ['https://gdynamic.qpic.cn/gdynamic/p1/0', 'https://gdynamic.qpic.cn/gdynamic/bad/0']);
  assert.deepEqual(warnings.map(w => w.slice(0, 5)), ['文件没能保', '群公告图片']);
});

test('announcement picture download: the first address that answers with an image, within the size limit', async () => {
  const { downloadPicture } = await import('../src/media.mjs');
  const answers = {
    'https://a/0': new Response('not found', { status: 404 }),
    'https://a/1': new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    'https://a/2': new Response(Buffer.from('png'), { headers: { 'content-type': 'image/png' } }),
  };
  const fetchImpl = async url => answers[url];
  const picture = await downloadPicture(['https://a/0', 'https://a/1', 'https://a/2'], { fetchImpl });
  assert.deepEqual([picture.bytes.toString(), picture.ext], ['png', '.png']);
  await assert.rejects(downloadPicture(['https://a/0', 'https://a/1'], { fetchImpl }), /不是图片/);
  const big = async () => new Response(Buffer.alloc(10), { headers: { 'content-type': 'image/jpeg' } });
  await assert.rejects(downloadPicture(['https://a/3'], { fetchImpl: big, maxBytes: 5 }), /太大/);
});

test('caught-up messages are counted once; a late old message does not move a group\'s last activity back', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: [123456] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const collector = createCollector({ config, outbox, log: quiet, now: () => NOW });
  const live = message('刚发的');
  const old = message('两小时前的', { backfill: true, msg: { id: String(++seq), seq: '1', time: Math.floor(NOW / 1000) - 7200 } });
  collector.handle(live);
  collector.handle(old);
  collector.handle({ ...live, backfill: true });
  assert.equal(collector.backfilled, 1);
  await collector.close();
  assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).backfilledSinceStart, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups[0].lastMessageAt, isoInZone(live.msg.time * 1000, config.timezone));
  assert.deepEqual(lines(join(dir, 'messages', '2026-11-28.jsonl')).map(r => r.text), ['刚发的', '两小时前的']);
});

test('a burst from one person becomes one todo that knows all its messages; recalling any of them marks it; replay agrees', async t => {
  const dir = tempDir(t);
  const config = validateConfig({ groups: [123456] }, {});
  const outbox = createOutbox(dir, { timeZone: config.timezone, keepDays: 30, now: () => NOW });
  const todos = createTodoFile(join(dir, 'todos.json'));
  const collector = createCollector({ config, outbox, todos, log: quiet, now: () => NOW });
  const sec = Math.floor(NOW / 1000);
  const first = message('请大家完成实验报告作业', { msg: { id: String(++seq), seq: '1', time: sec - 300 } });
  const second = message('截止12月7日，提交到学委邮箱', { msg: { id: String(++seq), seq: '2', time: sec - 240 } });
  collector.handle(first);
  collector.handle(second);
  collector.handle(second); // delivered twice
  collector.handle({ type: 'group_recall', group: { id: '123456' }, msg: { id: second.msg.id }, time: sec });
  await collector.close();
  const written = JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8'));
  assert.deepEqual(written.map(todo => [todo.message_id, todo.merged_ids, todo.due, Boolean(todo.recalled_at)]),
    [[`123456:${first.msg.id}`, [`123456:${second.msg.id}`], '2026-12-07', true]]);

  rmSync(join(dir, 'todos.json'));
  execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/main.mjs'), 'replay', '--data', dir, '--config', join(dir, 'none.json')],
    { env: { ...process.env, OPENMUSE_GROUPS_FILE: '' } });
  const replayed = JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8'));
  assert.deepEqual(replayed.map(todo => [todo.message_id, todo.merged_ids, todo.due, Boolean(todo.recalled_at)]),
    written.map(todo => [todo.message_id, todo.merged_ids, todo.due, Boolean(todo.recalled_at)]));
});

test('mediaKeepDays prunes images and files sooner than the messages', t => {
  const dir = tempDir(t);
  const outbox = createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30, mediaKeepDays: 7, now: () => NOW });
  for (const sub of ['images/2026-11-15', 'files/2026-11-15', 'files/2026-11-25']) { mkdirSync(join(dir, sub), { recursive: true }); writeFileSync(join(dir, sub, 'a'), 'x'); }
  writeFileSync(join(dir, 'messages', '2026-11-15.jsonl'), '{}\n');
  assert.deepEqual(outbox.prune(), ['images/2026-11-15', 'files/2026-11-15']);
  assert.deepEqual(readdirSync(join(dir, 'messages')), ['2026-11-15.jsonl']);
  assert.throws(() => validateConfig({ mediaKeepDays: -1 }, {}), /mediaKeepDays/);
});
