import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.mjs';
import { createBatcher } from '../src/batcher.mjs';
import { createOutbox, isoInZone, dayInZone } from '../src/outbox.mjs';
import { createCollector } from '../src/collector.mjs';
import { createWebhook } from '../src/webhook.mjs';

const NOW = Date.parse('2026-11-27T16:30:00Z'); // 00:30 on 11-28 in Asia/Shanghai: the UTC and local dates differ
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const lines = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
let seq = 0;
const message = (text, extra = {}) => ({
  type: 'group_message', self_id: '10001', group: { id: '123456', name: '25电气2模电群' }, sender: { id: '20002', uid: 'u_a', name: '张三' },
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

test('outbox: local time with offset, one file per local day, pruning, seen ids survive a restart', t => {
  const dir = tempDir(t);
  assert.equal(isoInZone(NOW, 'Asia/Shanghai'), '2026-11-28T00:30:00+08:00');
  assert.equal(isoInZone(NOW, 'UTC'), '2026-11-27T16:30:00+00:00');
  assert.equal(isoInZone(Date.parse('2026-07-01T12:00:00Z'), 'America/New_York'), '2026-07-01T08:00:00-04:00');
  assert.equal(dayInZone(NOW, 'Asia/Shanghai'), '2026-11-28');
  const outbox = createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30, now: () => NOW });
  outbox.append({ id: 'a' }, NOW);
  outbox.append({ id: 'b' }, NOW - 3600 * 1000); // 23:30 on 11-27 local
  assert.deepEqual(lines(join(dir, 'messages', '2026-11-28.jsonl')), [{ id: 'a' }]);
  assert.deepEqual(lines(join(dir, 'messages', '2026-11-27.jsonl')), [{ id: 'b' }]);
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
  collector.handle(message('很久以前', { msg: { id: 'old', seq: '1', time: Math.floor(NOW / 1000) - 13 * 3600 } }));
  collector.handle(message('收到', { sender: { id: '30003', uid: 'u_b', name: '李四' } }));
  await collector.close();

  const saved = lines(join(dir, 'messages', '2026-11-28.jsonl'));
  assert.deepEqual(saved, [
    { id: `123456:${first.msg.id}`, time: '2026-11-28T00:29:00+08:00', group: { id: '123456', name: '25电气2模电群' },
      sender: { id: '20002', name: '张三' }, text: '@全体成员 第3次作业已发布，截止12月7日23点59分。', atMe: false, atAll: true },
    { id: `123456:${seq}`, time: '2026-11-28T00:29:00+08:00', group: { id: '123456', name: '25电气2模电群' },
      sender: { id: '30003', name: '李四' }, text: '收到', atMe: false, atAll: false },
  ]);
  const groups = JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups;
  assert.deepEqual(groups.map(g => [g.id, g.name, g.watched]).sort(), [['123456', '25电气2模电群', true], ['999999', '游戏群', false]]);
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
