// Changing the group list while running: `watch` writes it, signals `start`, and the new list reaches QQ without a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sessionModule from '../native/session.cjs';
import { createNativeChannel } from '../src/ipc.mjs';
import { validateConfig } from '../src/config.mjs';
import { createOutbox } from '../src/outbox.mjs';
import { createCollector } from '../src/collector.mjs';

const main = resolve(import.meta.dirname, '../src/main.mjs');
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-watch-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const run = (dir, args, env = {}) => execFileSync(process.execPath, [main, 'watch', ...args, '--data', join(dir, 'data'), '--config', join(dir, 'config.json')],
  { encoding: 'utf8', env: { ...process.env, OPENMUSE_GROUPS_FILE: '', ...env } });

test('watch writes the list into the config, keeps the other settings and names the groups it knows', t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ keepDays: 7, groups: [111111] }));
  writeFileSync(join(dir, 'data', 'groups.json'), JSON.stringify({ groups: [{ id: '123456789', name: '模电群' }] }));
  const out = run(dir, ['123456789', '987654321', '123456789']);
  assert.match(out, /已保存：读取 2 个群/);
  assert.match(out, /没有正在运行的程序，下次启动时生效/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { keepDays: 7, groups: [{ id: 123456789, name: '模电群' }, 987654321] });
  assert.match(run(dir, []), /当前读取 2 个群：\n123456789 \| 模电群\n987654321 \| \(未知群名\)/);
  assert.match(run(dir, ['--all']), /读取所有群/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).groups, []);
  assert.throws(() => run(dir, ['12ab']), /群号 12ab 无效/);
});

test('with a groups file, watch rewrites that file; --all empties it', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'groups.json'), JSON.stringify([{ id: 123456789, name: '模电群' }, { id: 222222222, name: '旧群' }]));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ groupsFile: 'groups.json', groups: [333333] }));
  assert.match(run(dir, ['123456789', '444444444']), /读取 2 个群（写入 .*groups\.json）/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')), [{ id: 123456789, name: '模电群' }, { id: 444444444 }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).groups, [], 'inline groups would still be merged in');
  assert.match(run(dir, ['--all']), /读取所有群（写入 .*groups\.json）/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')), []);
  const viaEnv = tempDir(t);
  writeFileSync(join(viaEnv, 'shared.json'), '[]');
  run(viaEnv, ['555555555'], { OPENMUSE_GROUPS_FILE: join(viaEnv, 'shared.json') });
  assert.deepEqual(JSON.parse(readFileSync(join(viaEnv, 'shared.json'), 'utf8')), [{ id: 555555555 }]);
});

test('watch signals a running start (and only a real one) to reload', async t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'data'));
  const marker = join(dir, 'reloaded');
  // A stand-in for `node src/main.mjs start`: same command line, records the SIGHUP it gets.
  const child = spawn(process.execPath, ['-e', `process.on('SIGHUP', () => require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')); setInterval(() => {}, 1000);`,
    main, 'start'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await delay(200);
  writeFileSync(join(dir, 'data', 'status.json'), JSON.stringify({ state: 'online', pid: child.pid }));
  assert.match(run(dir, ['123456789']), new RegExp(`正在运行的程序（PID ${child.pid}）已按新名单读取`));
  for (let i = 0; i < 50 && !existsSync(marker); i++) await delay(20);
  assert.equal(readFileSync(marker, 'utf8'), 'yes');
  // A pid that is not an openmuse-qq start is left alone.
  writeFileSync(join(dir, 'data', 'status.json'), JSON.stringify({ state: 'online', pid: process.pid }));
  assert.match(run(dir, ['123456789']), /没有正在运行的程序/);
});

test('collector.reconfigure switches the watched groups on the fly', async t => {
  const dir = tempDir(t);
  const outbox = createOutbox(dir, { timeZone: 'Asia/Shanghai', keepDays: 30 });
  const collector = createCollector({ config: validateConfig({ groups: [111111] }, {}), outbox, log: quiet });
  const msg = (group, id) => ({ type: 'group_message', group: { id: group, name: 'g' }, sender: { id: '1', name: 'a' }, msg: { id, time: Math.floor(Date.now() / 1000) },
    text: 'hi', at_me: false, at_all: false, from_self: false });
  collector.handle(msg('222222', '1'));
  collector.reconfigure(validateConfig({ groups: [222222] }, {}));
  collector.handle(msg('222222', '2'));
  await collector.close();
  const [file] = readdirSync(join(dir, 'messages'));
  const saved = readFileSync(join(dir, 'messages', file), 'utf8').trim().split('\n');
  assert.deepEqual(saved.map(line => JSON.parse(line).id), ['222222:2']);
  const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.deepEqual(status.watching, ['222222']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8')).groups.map(g => [g.id, g.watched]), [['222222', true]]);
});

test('a new watch list sent over IPC reaches the receiver in QQ; anything else from the host closes the channel', async t => {
  assert.deepEqual(sessionModule.validOptions({ watch: [123456, '654321'], images: false }), { watch: ['123456', '654321'], images: false });
  // Everything the host sends on a reload (receiverOptions in src/main.mjs) must pass, or the reload would close the channel.
  const { receiverOptions, validateConfig } = await import('../src/config.mjs');
  const sent = receiverOptions(validateConfig({ groups: [123456] }, {}));
  assert.deepEqual(sessionModule.validOptions(sent), { ...sent, watch: ['123456'] });
  for (const bad of [{ watch: ['x'] }, { watch: '1' }, { images: 'yes' }, { exec: 'rm -rf' }, null]) assert.equal(sessionModule.validOptions(bad), null);

  const channel = await createNativeChannel();
  t.after(() => { globalThis.__openqq_hook?.dispose(); return channel.close(); });
  const multi = [];
  const listeners = [];
  const session = {
    init(_c, _d, _x, callbacks) { queueMicrotask(() => callbacks.onSessionInitComplete({ result: 0 })); },
    getMsgService: () => ({ addKernelMsgListener: l => { listeners.push(l); return 'm'; }, removeKernelMsgListener() {},
      async getMultiMsg(peer) { multi.push(peer.peerUid); return { result: 0, msgList: [] }; } }),
  };
  const connected = new Promise(resolve => channel.events.once('connected', resolve));
  const wrapped = sessionModule.startNative({ pipe: channel.path, token: channel.token, options: { watch: ['111111'], images: false, noticePollMinutes: 0 } },
    { NodeIQQNTWrapperSession: { create: () => session } });
  await connected;
  wrapped.NodeIQQNTWrapperSession.create().init({ selfUin: '10001', selfUid: 'u' }, {}, {}, {});
  await delay(10);
  const forward = (group, id) => ({ chatType: 2, msgId: id, msgTime: '1764230000', peerUid: group, peerUin: group, senderUin: '2', elements: [{ elementType: 16, multiForwardMsgElement: {} }] });
  listeners[0].onRecvMsg([forward('222222', '1')]);
  await delay(20);
  assert.deepEqual(multi, []);
  assert.equal(channel.send({ type: 'options', options: { watch: ['222222'] } }), true);
  await delay(20);
  listeners[0].onRecvMsg([forward('222222', '2')]);
  await delay(20);
  assert.deepEqual(multi, ['222222']);
  // A frame the in-QQ side does not accept ends the connection.
  const closed = new Promise(resolve => channel.events.once('disconnected', resolve));
  channel.send({ type: 'action', action: 'send_msg' });
  await closed;
  assert.equal(globalThis.__openqq_hook, undefined);
});
