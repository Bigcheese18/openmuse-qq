import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { validateConfig } from '../src/config.mjs';
import { createBatcher } from '../src/batcher.mjs';
import { createExtractor, buildPrompt, sanitize, SYSTEM_PROMPT, TODO_SCHEMA, describeError } from '../src/extract.mjs';
import { createStore } from '../src/store.mjs';
import { createPipeline } from '../src/pipeline.mjs';
import { createWebhook } from '../src/webhook.mjs';
import { isCandidate, ruleTodos } from '../src/rules.mjs';

const NOW = Date.parse('2026-11-27T07:30:00Z'); // 15:30 in Asia/Shanghai, a Friday
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
let seq = 0;
const message = (text, extra = {}) => ({
  type: 'group_message', self_id: '10001', group: { id: '123456', name: '项目群' }, sender: { id: '20002', uid: 'u_a', name: 'Alice' },
  msg: { id: String(++seq), seq: '1', time: Math.floor(NOW / 1000) - 60 }, text, at_me: false, at_all: false, from_self: false, syncing: false, ...extra,
});
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('config: defaults, env overrides and validation', () => {
  assert.deepEqual(validateConfig({ myNames: ['小明', ' '] }, {}).myNames, ['小明']);
  const config = validateConfig({ groups: [123456] }, { OPENMUSE_WEBHOOK_URL: 'https://muse.example/hook', OPENMUSE_WEBHOOK_SECRET: 's' });
  assert.deepEqual(config.groups, ['123456']);
  assert.equal(config.claude.model, 'claude-opus-5-5');
  assert.equal(config.webhook.url, 'https://muse.example/hook');
  assert.equal(config.webhook.secret, 's');
  assert.throws(() => validateConfig({ groups: ['abc'] }, {}), /群号/);
  assert.throws(() => validateConfig({ webui: true }, {}), /未知字段/);
  assert.throws(() => validateConfig({ webhook: { url: 'ftp://x' } }, {}), /http/);
  assert.throws(() => validateConfig({ claude: { effort: 'turbo' } }, {}), /effort/);
  assert.throws(() => validateConfig({ timezone: 'Mars/Base' }, {}), /时区/);
});

test('batcher: flushes on idle, on max wait, on size, and keeps per-group order', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  try {
    const flushed = [];
    const batcher = createBatcher({ idleMs: 1000, maxWaitMs: 5000, maxMessages: 3, onFlush: async (key, list) => { flushed.push([key, list.join('')]); } });
    // idle: a quiet second after the last message
    batcher.push('a', '1'); mock.timers.tick(900); batcher.push('a', '2'); mock.timers.tick(900);
    await settle();
    assert.equal(flushed.length, 0);
    mock.timers.tick(200); await settle();
    assert.deepEqual(flushed, [['a', '12']]);
    // size: every third message closes a batch, batches of one group stay in order
    for (let i = 0; i < 6; i++) batcher.push('b', String(i));
    await settle();
    assert.deepEqual(flushed.slice(1), [['b', '012'], ['b', '345']]);
    // max wait: a group that never goes quiet is still flushed 5 s after its first message
    const long = createBatcher({ idleMs: 1000, maxWaitMs: 5000, maxMessages: 100, onFlush: async (key, list) => { flushed.push([key, list.join('')]); } });
    for (let i = 0; i < 5; i++) { long.push('c', String(i)); mock.timers.tick(900); }
    await settle();
    assert.equal(flushed.length, 3);
    long.push('c', 'z'); mock.timers.tick(600); await settle();
    assert.deepEqual(flushed.at(-1), ['c', '01234z']);
    assert.equal(long.pending, 0);
  } finally { mock.timers.reset(); }
});

test('rules: prefilter is broad, fallback is narrow', () => {
  assert.equal(isCandidate(message('哈哈哈')), false);
  assert.equal(isCandidate(message('明天下午三点开会')), true);
  assert.equal(isCandidate(message('随便', { at_me: true })), true);
  assert.equal(isCandidate(message('看一下 PR')), false);
  assert.equal(isCandidate(message('看一下 PR'), ['pr']), true);
  assert.deepEqual(ruleTodos([message('哈哈'), message('@张三 记得周五前交周报')]).map(t => [t.title, t.source[0], t.due_text]),
    [['记得周五前交周报', 2, '周五']]);
});

test('extractor: request shape, structured output parsing, refusal and bad output', async () => {
  const calls = [];
  let reply = { stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: {}, content: [
    { type: 'thinking', thinking: '' },
    { type: 'text', text: JSON.stringify({ todos: [
      { title: '把周报发给 Alice', assignee: '我', due: '2026-11-28 18:00', due_text: '明天下班前', for_me: true, source: [1] },
      { title: '指向不存在的消息', assignee: '', due: '', due_text: '', for_me: false, source: [9] },
      { title: '  ', assignee: '', due: 'soon', due_text: '', for_me: false, source: [1] },
    ] }) },
  ] };
  const client = { beta: { messages: { create: async params => { calls.push(params); return reply; } } } };
  const extract = createExtractor({ model: 'claude-opus-5-5', effort: 'medium', fallbacks: true, client });
  const input = { group: { id: '123456', name: '项目群' }, self: { id: '10001', names: ['小明'] }, messages: [message('@小明 明天下班前把周报发我', { at_me: true })],
    context: [message('周报模板我放群文件了')], existing: ['整理会议纪要'], now: Math.floor(NOW / 1000), timeZone: 'Asia/Shanghai' };
  const result = await extract(input);
  assert.deepEqual(result.todos, [{ title: '把周报发给 Alice', assignee: '我', due: '2026-11-28 18:00', due_text: '明天下班前', for_me: true, source: [1] }]);
  const [params] = calls;
  assert.equal(params.model, 'claude-opus-5-5');
  assert.equal(params.max_tokens, 16000);
  assert.deepEqual(params.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(params.fallbacks, 'default');
  assert.deepEqual(params.output_config, { effort: 'medium', format: { type: 'json_schema', schema: TODO_SCHEMA } });
  assert.deepEqual(params.system, [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
  assert.equal('thinking' in params || 'temperature' in params, false);
  const prompt = params.messages[0].content;
  assert.match(prompt, /当前时间：2026-11-27 15:30 周五（Asia\/Shanghai）/);
  assert.match(prompt, /我的账号：小明（QQ 10001）/);
  assert.match(prompt, /- 整理会议纪要/);
  assert.match(prompt, /上文[^\n]*\n\[11-27 15:29\] Alice: 周报模板我放群文件了/);
  assert.match(prompt, /#1 \[11-27 15:29\] Alice（@我）: @小明 明天下班前把周报发我/);

  reply = { stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] };
  await assert.rejects(extract(input), /拒绝.*cyber/);
  reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] };
  await assert.rejects(extract(input), /JSON/);
  const plain = createExtractor({ model: 'claude-opus-5-5', effort: 'low', fallbacks: false, client });
  reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"todos":[]}' }] };
  assert.deepEqual((await plain(input)).todos, []);
  assert.equal('fallbacks' in calls.at(-1) || 'betas' in calls.at(-1), false);
});

test('extractor: limits concurrent Claude calls', async () => {
  let active = 0, peak = 0;
  const client = { beta: { messages: { create: async () => {
    active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 20)); active--;
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"todos":[]}' }] };
  } } } };
  const extract = createExtractor({ model: 'm', effort: 'low', client, maxConcurrent: 2 });
  const input = { group: { id: '1', name: '' }, self: { id: '1' }, messages: [message('x')], now: 0, timeZone: 'UTC' };
  await Promise.all(Array.from({ length: 6 }, () => extract(input)));
  assert.equal(peak, 2);
});

test('describeError names the usual Claude API problems', () => {
  const connection = new Anthropic.APIConnectionError({ message: 'Connection error.' });
  assert.match(describeError(connection), /ANTHROPIC_BASE_URL/);
  assert.match(describeError(new Error('boom')), /boom/);
});

test('sanitize drops todos without a valid source and normalizes fields', () => {
  assert.deepEqual(sanitize([{ title: ' a\n b ', assignee: 1, due: '2026-1-1', due_text: '', for_me: 'yes', source: [1, 1, 2, 0] }], 1),
    [{ title: 'a b', assignee: '', due: '', due_text: '', for_me: false, source: [1] }]);
  assert.throws(() => sanitize(null, 1));
});

test('store: add with 72h dedupe, done/reopen by id prefix, seen keys survive a restart', t => {
  const dir = tempDir(t);
  let now = NOW;
  const store = createStore(dir, { now: () => now });
  const todo = title => ({ title, assignee: '', due: '', dueText: '', forMe: false, group: { id: '1', name: 'g' }, sources: [], extractor: 'claude' });
  const [first] = store.add([todo('交周报'), todo('交 周报！')]);
  assert.equal(store.list().length, 1);
  assert.deepEqual(store.openTitles('1'), ['交周报']);
  now += 73 * 3600 * 1000;
  assert.equal(store.add([todo('交周报')]).length, 1);
  assert.equal(store.setStatus(first.id.slice(0, 6), 'done').status, 'done');
  assert.equal(store.list().length, 1);
  assert.equal(store.list({ all: true }).length, 2);
  assert.ok(JSON.parse(readFileSync(join(dir, 'todos.json'), 'utf8')).todos.find(item => item.id === first.id).doneAt);
  assert.throws(() => store.setStatus('zzzz', 'done'), /没有编号/);
  store.markSeen('1:42'); store.flush();
  assert.equal(createStore(dir).hasSeen('1:42'), true);
});

test('pipeline: whitelist, self, age and duplicate filtering; Claude todos stored with their source messages', async t => {
  const dir = tempDir(t);
  const store = createStore(dir, { now: () => NOW });
  const seen = [];
  const extract = async input => { seen.push(input); return { todos: [{ title: '周五前交周报', assignee: '全体', due: '2026-11-28', due_text: '周五前', for_me: true, source: [2] }] }; };
  const pushed = [];
  const config = validateConfig({ groups: ['123456'], batch: { idleSeconds: 5, maxWaitSeconds: 10, maxMessages: 50, contextMessages: 5 } }, {});
  const pipeline = createPipeline({ config, store, extract, webhook: async todos => pushed.push(...todos), log: quiet, now: () => NOW });
  pipeline.handle({ type: 'session_ready', self_id: '10001' });
  const keep = message('大家好');
  pipeline.handle(keep);
  pipeline.handle(keep);
  pipeline.handle(message('周五前大家交一下周报', { at_all: true }));
  pipeline.handle(message('别的群', { group: { id: '999999', name: 'x' } }));
  pipeline.handle(message('我自己说的', { from_self: true, sender: { id: '10001', uid: 'u_self', name: '小明' } }));
  pipeline.handle(message('很久以前', { msg: { id: 'old', seq: '1', time: Math.floor(NOW / 1000) - 13 * 3600 } }));
  assert.equal(pipeline.pending, 2);
  await pipeline.close();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].messages.map(m => m.text), ['大家好', '周五前大家交一下周报']);
  assert.deepEqual(seen[0].self, { id: '10001', names: ['小明'] });
  const [todo] = store.list();
  assert.equal(todo.title, '周五前交周报');
  assert.equal(todo.extractor, 'claude');
  assert.deepEqual(todo.sources.map(s => s.text), ['周五前大家交一下周报']);
  assert.deepEqual(pushed.map(p => p.id), [todo.id]);
});

test('pipeline: prefilter skips chit-chat, Claude failure falls back to rules, onlyForMe filters', async t => {
  const store = createStore(tempDir(t), { now: () => NOW });
  let calls = 0;
  const warnings = [];
  const extract = async () => { calls++; throw new Anthropic.APIConnectionError({ message: 'Connection error.' }); };
  const config = validateConfig({ onlyForMe: true }, {});
  const pipeline = createPipeline({ config, store, extract, webhook: null, log: { ...quiet, warn: m => warnings.push(m) }, now: () => NOW });
  pipeline.handle(message('哈哈哈', { group: { id: '1', name: 'a' } }));
  await pipeline.close();
  assert.equal(calls, 0);
  pipeline.handle(message('记得周五前交周报', { group: { id: '2', name: 'b' } }));
  pipeline.handle(message('@全体成员 截止明天中午报名', { at_all: true, group: { id: '2', name: 'b' } }));
  await pipeline.close();
  assert.equal(calls, 1);
  assert.match(warnings[0], /改用关键词规则/);
  const todos = store.list();
  assert.deepEqual(todos.map(todo => [todo.title, todo.extractor, todo.forMe]), [['截止明天中午报名', 'rules', true]]);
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
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  const send = createWebhook({ url, token: 'tok', secret: 'sec', retryDelayMs: 1 });
  await send([{ id: 'abc', title: 't' }]);
  assert.equal(requests.length, 2);
  const { headers, body } = requests[1];
  assert.equal(headers.authorization, 'Bearer tok');
  assert.equal(headers['x-signature'], 'sha256=' + createHmac('sha256', 'sec').update(body).digest('hex'));
  assert.equal(JSON.parse(body).todos[0].id, 'abc');
  status = [400];
  await assert.rejects(send([]), /HTTP 400/);
  assert.equal(requests.length, 3);
  assert.equal(createWebhook({ url: '' }), null);
});

test('buildPrompt marks an empty history explicitly', () => {
  const prompt = buildPrompt({ group: { id: '1', name: '' }, self: { id: '9' }, messages: [message('a')], now: 0, timeZone: 'UTC' });
  assert.match(prompt, /已有待办（不要重复提取）：\n（无）/);
  assert.match(prompt, /我的账号：QQ 9/);
});
