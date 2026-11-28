import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import sessionModule from '../native/session.cjs';
import { createNativeChannel } from '../src/ipc.mjs';

const SELF = { selfUin: '10001', selfUid: 'u_self', a2: 'login-ticket-must-not-leak' };

// A stand-in for QQ's wrapper.node: a session factory whose session pushes messages to registered listeners.
function fakeQQ({ uinOf = {} } = {}) {
  const listeners = { msg: [], group: [] };
  const removed = [];
  const service = kind => ({
    [`addKernel${kind === 'msg' ? 'Msg' : 'Group'}Listener`](listener) { listeners[kind].push(listener); return `${kind}-id`; },
    [`removeKernel${kind === 'msg' ? 'Msg' : 'Group'}Listener`](id) { removed.push(id); },
    getUinByUids: async uids => ({ uins: new Map(uids.filter(uid => uinOf[uid]).map(uid => [uid, uinOf[uid]])) }),
  });
  const msgService = service('msg');
  const groupService = service('group');
  const session = {
    init(config, _depends, _dispatcher, callbacks) { queueMicrotask(() => callbacks.onSessionInitComplete({ result: 0 })); return 0; },
    getMsgService: () => msgService,
    getGroupService: () => groupService,
    getUixConvertService: () => ({ getUin: async () => ({ uinInfo: new Map() }) }),
    getProfileService: () => ({ getUinByUid: async () => new Map() }),
  };
  const wrapper = { NodeIQQNTWrapperSession: { create: () => session }, other: 1 };
  return {
    wrapper, removed,
    login(hooked) { hooked.NodeIQQNTWrapperSession.create().init(SELF, {}, {}, { onSessionInitComplete() {} }); },
    push: (name, ...args) => listeners.msg.forEach(listener => listener[name]?.(...args)),
    pushGroup: (name, ...args) => listeners.group.forEach(listener => listener[name]?.(...args)),
  };
}

const groupMessage = (overrides = {}) => ({
  chatType: 2, msgId: '7300000000000000001', msgSeq: '88', msgTime: '1764230400', peerUid: '123456', peerUin: '123456',
  peerName: '项目群', senderUid: 'u_alice', senderUin: '20002', sendMemberName: 'Alice', sendNickName: 'alice',
  elements: [{ elementType: 1, textElement: { content: '周五前交周报', atType: 0 } }], ...overrides,
});

function hooked(qq) {
  const events = [];
  const hook = sessionModule.createSessionHook(event => events.push(event));
  const wrapped = hook.hookWrapper(qq.wrapper);
  return { events, hook, wrapped };
}

test('group messages become text events; private chats and gray tips are ignored', async () => {
  const qq = fakeQQ();
  const { events, hook, wrapped } = hooked(qq);
  assert.equal(wrapped.other, 1);
  qq.login(wrapped);
  await delay(0);
  assert.deepEqual(events.find(e => e.type === 'session_ready'), { type: 'session_ready', self_id: '10001', services: ['msg', 'group'] });
  qq.push('onRecvMsg', [
    groupMessage({ elements: [
      { elementType: 7, replyElement: { sourceMsgTextElems: [{ textElemContent: '周报模板在群文件' }] } },
      { elementType: 1, textElement: { content: '@我自己 ', atType: 2, atNtUid: 'u_self' } },
      { elementType: 1, textElement: { content: '周五前交', atType: 0 } },
      { elementType: 2, picElement: {} },
      { elementType: 3, fileElement: { fileName: '周报.docx' } },
      { elementType: 99, whatever: {} },
    ] }),
    groupMessage({ chatType: 1, msgId: '2' }),
    groupMessage({ msgId: '3', elements: [{ elementType: 8, grayTipElement: { revokeElement: {} } }] }),
    groupMessage({ msgId: '4', elements: [{ elementType: 1, textElement: { content: '@全体成员 明天开会', atType: 1 } }] }),
  ]);
  await delay(10);
  const messages = events.filter(e => e.type === 'group_message');
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], {
    type: 'group_message', self_id: '10001', group: { id: '123456', name: '项目群' },
    sender: { id: '20002', uid: 'u_alice', name: 'Alice' }, msg: { id: '7300000000000000001', seq: '88', time: 1764230400 },
    text: '[回复:周报模板在群文件] @我自己 周五前交[图片][文件:周报.docx]', at_me: true, at_all: false, from_self: false, syncing: false,
    // This fake QQ cannot download anything: the file is still listed, marked as not downloaded.
    files: [{ name: '周报.docx', size: 0, skipped: 'failed' }],
  });
  assert.equal(messages[1].at_all, true);
  assert.equal(JSON.stringify(events).includes('login-ticket'), false);
  hook.dispose();
  assert.deepEqual(qq.removed.sort(), ['group-id', 'msg-id']);
});

test('a missing sender QQ number is looked up through the group service, and messages are never dropped for it', async () => {
  const qq = fakeQQ({ uinOf: { u_bob: '30003' } });
  const { events, hook, wrapped } = hooked(qq);
  qq.login(wrapped);
  await delay(0);
  qq.push('onRecvMsg', [groupMessage({ senderUid: 'u_bob', senderUin: '0', sendMemberName: '', sendNickName: 'Bob' }),
    groupMessage({ msgId: '5', senderUid: 'u_ghost', senderUin: '0', sendMemberName: '', sendNickName: '' })]);
  await delay(10);
  const [bob, ghost] = events.filter(e => e.type === 'group_message');
  assert.deepEqual(bob.sender, { id: '30003', uid: 'u_bob', name: 'Bob' });
  assert.deepEqual(ghost.sender, { id: '', uid: 'u_ghost', name: '未知成员' });
  hook.dispose();
});

test('sync state, kick-offline and group names from the group list are reported', async () => {
  const qq = fakeQQ();
  const { events, hook, wrapped } = hooked(qq);
  qq.login(wrapped);
  await delay(0);
  qq.pushGroup('onGroupListUpdate', 1, [{ groupCode: '654321', groupName: '没有 peerName 的群', memberCount: 289 }]);
  qq.push('onNtMsgSyncStart');
  qq.push('onRecvMsg', [groupMessage({ peerUid: '654321', peerUin: '654321', peerName: '' })]);
  qq.push('onNtMsgSyncEnd');
  qq.push('onKickedOffLine', { tipsDesc: '你的账号在另一台设备登录' });
  await delay(10);
  const message = events.find(e => e.type === 'group_message');
  assert.equal(message.group.name, '没有 peerName 的群');
  assert.deepEqual(events.find(e => e.type === 'group_list').groups, [{ id: '654321', name: '没有 peerName 的群', memberCount: 289 }]);
  assert.equal(message.syncing, true);
  assert.deepEqual(events.filter(e => e.type === 'sync_state').map(e => e.syncing), [true, false]);
  assert.deepEqual(events.find(e => e.type === 'offline'), { type: 'offline', self_id: '10001', reason: '你的账号在另一台设备登录' });
  hook.dispose();
});

test('startNative streams events to the host over the authenticated IPC channel', async t => {
  const channel = await createNativeChannel();
  t.after(() => { globalThis.__openqq_hook?.dispose(); return channel.close(); });
  const received = [];
  const connected = new Promise(resolve => channel.events.once('connected', resolve));
  channel.events.on('event', event => received.push(event));
  const qq = fakeQQ();
  const wrapped = sessionModule.startNative({ pipe: channel.path, token: channel.token }, qq.wrapper);
  assert.equal((await connected).pid, process.pid);
  qq.login(wrapped);
  await delay(0);
  qq.push('onRecvMsg', [groupMessage()]);
  for (let i = 0; i < 50 && !received.some(e => e.type === 'group_message'); i++) await delay(10);
  assert.equal(received.find(e => e.type === 'group_message').text, '周五前交周报');
  assert.ok(received.some(e => e.type === 'session_ready'));
});

test('the IPC channel rejects a peer with the wrong token', async t => {
  const channel = await createNativeChannel();
  t.after(() => channel.close());
  let connected = false;
  channel.events.on('connected', () => { connected = true; });
  const { createConnection } = await import('node:net');
  const socket = createConnection(channel.path);
  const closed = new Promise(resolve => socket.on('close', resolve));
  socket.on('error', () => {});
  socket.write(JSON.stringify({ type: 'hello', token: 'f'.repeat(64), pid: 1 }) + '\n');
  await closed;
  assert.equal(connected, false);
});
