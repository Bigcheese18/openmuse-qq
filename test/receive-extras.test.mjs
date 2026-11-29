// The in-QQ receiver's network work: merged forwards, photo and file downloads, announcements, recalls (all on a mock QQ session).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sessionModule from '../native/session.cjs';
import receiveModule from '../native/receive.cjs';

const SELF = { selfUin: '10001', selfUid: 'u_self' };
const WATCHED = '123456';
const OTHER = '999999';
const T = content => ({ elementType: 1, textElement: { content, atType: 0 } });

function mockQQ(t, { bulletin } = {}) {
  const calls = { multi: [], download: [], downloadParams: [], bulletin: [], pskey: 0 };
  const listeners = { msg: [], group: [] };
  const dir = mkdtempSync(join(tmpdir(), 'omq-media-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const push = (kind, name, ...args) => listeners[kind].forEach(listener => listener[name]?.(...args));
  const msgService = {
    addKernelMsgListener(listener) { listeners.msg.push(listener); return 'm'; },
    removeKernelMsgListener() {},
    async getMultiMsg(peer, root, parent) {
      calls.multi.push([peer.peerUid, root, parent]);
      if (parent === root) return { result: 0, msgList: [
        { msgId: '801', msgTime: '1764230000', sendMemberName: '辅导员', elements: [T('下周一交课设报告')] },
        { msgId: '802', msgTime: '1764230060', sendNickName: '班长', elements: [{ elementType: 16, multiForwardMsgElement: {} }] },
      ] };
      return { result: 0, msgList: [{ msgId: '901', msgTime: '1764229000', sendMemberName: '老师', elements: [T('周五前填问卷'), { elementType: 2, picElement: {} }] }] };
    },
    async downloadRichMedia(params) {
      calls.download.push(params.elementId);
      calls.downloadParams.push([params.msgId, params.elementId, params.downloadType]);
      if (params.elementId.startsWith('broken')) return { result: 2, errMsg: '下载失败' };
      const filePath = join(dir, `${params.elementId}.${params.downloadType === 2 ? 'bin' : 'jpg'}`);
      setTimeout(() => {
        writeFileSync(filePath, 'jpeg bytes');
        push('msg', 'onRichMediaDownloadComplete', { msgId: params.msgId, msgElementId: params.elementId, thumbSize: 1, filePath: join(dir, 'thumb.jpg') });
        push('msg', 'onRichMediaDownloadComplete', { msgId: params.msgId, msgElementId: params.elementId, thumbSize: 0, fileErrCode: 0, fileErrMsg: '', filePath });
      }, 5);
      return { result: 0 };
    },
  };
  const groupService = {
    addKernelGroupListener(listener) { listeners.group.push(listener); return 'g'; },
    removeKernelGroupListener() {},
    async getGroupBulletinList(groupCode, pskey, _seq, req) {
      calls.bulletin.push([groupCode, pskey, req.num]);
      return bulletin ? bulletin(groupCode, push) : { result: 0, feeds: [] };
    },
  };
  const session = {
    init(config, _d, _x, callbacks) { queueMicrotask(() => callbacks.onSessionInitComplete({ result: 0 })); },
    getMsgService: () => msgService,
    getGroupService: () => groupService,
    getTipOffService: () => ({ async getPskey(domains) { calls.pskey++; return { result: 0, domainPskeyMap: new Map([[domains[0], 'SECRET-PSKEY']]) }; } }),
    getUixConvertService: () => ({ getUin: async () => ({ uinInfo: new Map() }) }),
    getProfileService: () => ({ getUinByUid: async () => new Map() }),
  };
  return { calls, push, dir, session };
}

async function start(t, qq, options) {
  const events = [];
  const hook = sessionModule.createSessionHook(event => events.push(event), { watch: [WATCHED], noticePollMinutes: 0, ...options });
  t.after(() => hook.dispose());
  const wrapped = hook.hookWrapper({ NodeIQQNTWrapperSession: { create: () => qq.session } });
  wrapped.NodeIQQNTWrapperSession.create().init(SELF, {}, {}, {});
  await delay(0);
  return events;
}
const groupMsg = (groupId, msgId, elements, extra = {}) => ({ chatType: 2, msgId, msgSeq: '1', msgTime: String(Math.floor(Date.now() / 1000)),
  peerUid: groupId, peerUin: groupId, peerName: '群', senderUid: 'u_a', senderUin: '20002', sendMemberName: '张三', elements, ...extra });
const until = async (check, ms = 2000) => { for (let i = 0; i < ms / 10 && !check(); i++) await delay(10); };

test('merged forwards are expanded (nested once) into lines, only in watched groups', async t => {
  const qq = mockQQ(t);
  const events = await start(t, qq, { images: false });
  qq.push('msg', 'onRecvMsg', [groupMsg(WATCHED, '700', [{ elementType: 16, multiForwardMsgElement: {} }]), groupMsg(OTHER, '701', [{ elementType: 16, multiForwardMsgElement: {} }])]);
  await until(() => events.filter(e => e.type === 'group_message').length === 2);
  const [watched, other] = events.filter(e => e.type === 'group_message');
  assert.equal(watched.text, '[合并转发]');
  assert.deepEqual(watched.forwarded, [
    { sender: '辅导员', time: 1764230000, text: '下周一交课设报告' },
    { sender: '班长', time: 1764230060, text: '[合并转发]' },
    { sender: '老师', time: 1764229000, text: '周五前填问卷[图片]' },
  ]);
  assert.deepEqual(qq.calls.multi, [[WATCHED, '700', '700'], [WATCHED, '700', '802']]);
  assert.equal(other.forwarded, undefined);
});

test('photos in watched groups are downloaded; stickers, small images, own messages and other groups are not', async t => {
  const qq = mockQQ(t);
  const events = await start(t, qq, { forwards: false });
  const pic = (elementId, extra = {}) => ({ elementType: 2, elementId, picElement: { fileName: `${elementId}.jpg`, fileSize: '80000', picSubType: 0, sourcePath: join(qq.dir, `missing-${elementId}.jpg`), ...extra } });
  qq.push('msg', 'onRecvMsg', [
    groupMsg(WATCHED, '710', [T('通知见图'), pic('e1'), pic('sticker', { picSubType: 1 }), pic('tiny', { fileSize: '900' })]),
    groupMsg(OTHER, '711', [pic('e2')]),
    groupMsg(WATCHED, '712', [pic('e3')], { senderUin: '10001', senderUid: 'u_self' }),
    groupMsg(WATCHED, '713', [T('第二条')]),
  ]);
  await until(() => events.filter(e => e.type === 'group_message').length === 4);
  const messages = events.filter(e => e.type === 'group_message');
  assert.deepEqual(messages.map(m => m.msg.id), ['710', '711', '712', '713'], 'a batch is reported in order');
  assert.deepEqual(messages[0].images, [{ path: join(qq.dir, 'e1.jpg'), name: 'e1.jpg' }]);
  assert.equal(messages[0].text, '通知见图[图片][图片][图片]');
  assert.deepEqual(qq.calls.download, ['e1']);
  assert.equal(messages[1].images, undefined);
  assert.equal(messages[2].images, undefined);
});

test('files in watched groups are downloaded (download type 2) unless too large; every file is listed', async t => {
  const qq = mockQQ(t);
  const events = await start(t, qq, { forwards: false, fileMaxBytes: 1000 });
  const file = (elementId, fileName, fileSize) => ({ elementType: 3, elementId, fileElement: { fileName, fileSize: String(fileSize), filePath: '' } });
  qq.push('msg', 'onRecvMsg', [
    groupMsg(WATCHED, '740', [T('实验要求见文件'), file('d1', '实验三要求.docx', 900), file('big', '课件.zip', 5000), file('broken1', '名单.xlsx', 10)]),
    groupMsg(OTHER, '741', [file('d2', '别的群.pdf', 10)]),
  ]);
  await until(() => events.filter(e => e.type === 'group_message').length === 2);
  const [watched, other] = events.filter(e => e.type === 'group_message');
  assert.equal(watched.text, '实验要求见文件[文件:实验三要求.docx][文件:课件.zip][文件:名单.xlsx]');
  assert.deepEqual(watched.files, [
    { name: '实验三要求.docx', size: 900, path: join(qq.dir, 'd1.bin') },
    { name: '课件.zip', size: 5000, skipped: 'too_large' },
    { name: '名单.xlsx', size: 10, skipped: 'failed' },
  ]);
  assert.deepEqual(qq.calls.downloadParams, [['740', 'd1', 2], ['740', 'broken1', 2]]);
  assert.equal(other.files, undefined, 'files of groups that are not read are not even listed');
  assert.ok(events.some(e => e.type === 'event_error' && e.stage === 'msg/file'));
});

test('photos and files inside a merged forward are downloaded by the forwarded message id; one failure stops the rest', async t => {
  const qq = mockQQ(t);
  qq.session.getMsgService().getMultiMsg = async (peer, root, parent) => {
    qq.calls.multi.push([peer.peerUid, root, parent]);
    return { result: 0, msgList: [
      { msgId: '811', msgTime: '1764230000', sendMemberName: '辅导员', elements: [T('通知见图'), { elementType: 2, elementId: 'fp1', picElement: { fileSize: '50000' } }] },
      { msgId: '812', msgTime: '1764230010', sendMemberName: '辅导员', elements: [{ elementType: 3, elementId: 'ff1', fileElement: { fileName: '安排.pdf', fileSize: '300' } }] },
      { msgId: '813', msgTime: '1764230020', sendMemberName: '班长', elements: [{ elementType: 2, elementId: 'broken2', picElement: { fileSize: '50000' } }] },
      { msgId: '814', msgTime: '1764230030', sendMemberName: '班长', elements: [{ elementType: 2, elementId: 'fp2', picElement: { fileSize: '50000' } }] },
    ] };
  };
  const events = await start(t, qq, {});
  qq.push('msg', 'onRecvMsg', [groupMsg(WATCHED, '750', [{ elementType: 16, multiForwardMsgElement: {} }])]);
  await until(() => events.some(e => e.type === 'group_message'));
  const { forwarded } = events.find(e => e.type === 'group_message');
  assert.deepEqual(forwarded.map(item => [item.text, item.images?.map(image => image.path), item.files]), [
    ['通知见图[图片]', [join(qq.dir, 'fp1.jpg')], undefined],
    ['[文件:安排.pdf]', undefined, [{ name: '安排.pdf', size: 300, path: join(qq.dir, 'ff1.bin') }]],
    ['[图片]', undefined, undefined],
    ['[图片]', undefined, undefined],
  ]);
  assert.deepEqual(qq.calls.downloadParams, [['811', 'fp1', 1], ['812', 'ff1', 2], ['813', 'broken2', 1]], 'after a failure the rest of the forward is not tried');
});

test('recalls in watched groups are reported once, old ones replayed by updates are not', async t => {
  const qq = mockQQ(t);
  const events = await start(t, qq, {});
  const revoke = (groupId, msgId, recallTime) => groupMsg(groupId, msgId, [{ elementType: 8, grayTipElement: { revokeElement: { operatorUid: 'u_a' } } }], { recallTime: String(recallTime) });
  const now = Math.floor(Date.now() / 1000);
  qq.push('msg', 'onMsgInfoListUpdate', [revoke(WATCHED, '720', now), revoke(WATCHED, '721', now - 3600), revoke(OTHER, '722', now), groupMsg(WATCHED, '723', [T('edited')])]);
  await delay(20);
  assert.deepEqual(events.filter(e => e.type === 'group_recall'), [{ type: 'group_recall', self_id: '10001', group: { id: WATCHED }, msg: { id: '720' }, time: now }]);
  assert.equal(events.some(e => e.type === 'group_message'), false, 'message updates are not new messages');
});

test('announcements are polled for watched groups, decoded, and the pskey never leaves QQ', async t => {
  const now = Math.floor(Date.now() / 1000);
  const qq = mockQQ(t, { bulletin: (groupCode, push) => {
    // One build answers directly, another through the group listener callback.
    if (groupCode === WATCHED) return { result: 0, feeds: [{ feedId: 'f1', uin: '20002', publishTime: String(now), msg: { text: '下周一交&#10;实验报告 &amp; 预习', pics: [{ id: 'p1' }] } }] };
    setTimeout(() => push('group', 'onGetGroupBulletinListResult', groupCode, {}, { feeds: [{ feedId: 'f2', uin: '30003', publishTime: String(now), msg: { text: '周五开班会' } }] }), 5);
    return { result: 0 };
  } });
  const events = await start(t, qq, { watch: [WATCHED, '654321'], noticePollMinutes: 60, noticeFirstDelayMs: 5, noticeGapMs: 1 });
  await until(() => events.filter(e => e.type === 'group_notice').length === 2);
  assert.deepEqual(events.filter(e => e.type === 'group_notice').map(e => [e.group.id, e.notice]), [
    [WATCHED, { id: 'f1', time: now, sender_id: '20002', text: '下周一交\n实验报告 & 预习', images: 1, pics: ['p1'] }],
    ['654321', { id: 'f2', time: now, sender_id: '30003', text: '周五开班会', images: 0 }],
  ]);
  assert.deepEqual(qq.calls.bulletin.map(([group, pskey]) => [group, pskey]), [[WATCHED, 'SECRET-PSKEY'], ['654321', 'SECRET-PSKEY']]);
  assert.equal(qq.calls.pskey, 1, 'the pskey is cached');
  assert.equal(JSON.stringify(events).includes('SECRET-PSKEY'), false);
});

test('decodeEntities handles the escapes announcements use', () => {
  assert.equal(receiveModule.decodeEntities('a&#10;b&nbsp;c &lt;d&gt; &#x4e2d;&amp;&quot;'), 'a\nb c <d> 中&"');
});

test('startNative hands the options from the bootstrap input to the receiver', async t => {
  const { createNativeChannel } = await import('../src/ipc.mjs');
  const { bootstrapInput } = await import('../src/qq.mjs');
  const channel = await createNativeChannel();
  t.after(() => { globalThis.__openqq_hook?.dispose(); return channel.close(); });
  const qq = mockQQ(t);
  const received = [];
  channel.events.on('event', event => received.push(event));
  // The fourth line of the bootstrap input is what QQ evaluates; run it against startNative directly.
  const source = bootstrapInput({ executable: '/q', wrapper: '/w', dll: '/d', payload: '/p', pipe: channel.path, token: channel.token,
    options: { watch: [OTHER], images: false, noticePollMinutes: 0 } }).trimEnd().split('\n')[3];
  const wrapped = Function('require', 'globalThis', `return ${source}`)(() => sessionModule, { __openqq_exports: { NodeIQQNTWrapperSession: { create: () => qq.session } } });
  wrapped.NodeIQQNTWrapperSession.create().init(SELF, {}, {}, {});
  await delay(10);
  qq.push('msg', 'onRecvMsg', [groupMsg(WATCHED, '730', [{ elementType: 16, multiForwardMsgElement: {} }]), groupMsg(OTHER, '731', [{ elementType: 16, multiForwardMsgElement: {} }])]);
  await until(() => received.filter(e => e.type === 'group_message').length === 2);
  assert.deepEqual(qq.calls.multi.map(call => call[0]), [OTHER, OTHER], 'only the group named in the options is expanded');
});

test('after login, the history of each watched group is fetched back to the last sign of life, page by page', async t => {
  const qq = mockQQ(t);
  const now = Math.floor(Date.now() / 1000);
  // 120 messages a minute apart, the newest just now; QQ returns them oldest first.
  const history = Array.from({ length: 120 }, (_, i) => ({ chatType: 2, msgId: String(5000 + i), msgSeq: String(i), msgTime: String(now - (119 - i) * 60),
    peerUid: WATCHED, senderUid: 'u_a', senderUin: '20002', sendMemberName: '张三', elements: [T(`第${i}条`)] }));
  const calls = [];
  const service = qq.session.getMsgService();
  service.getAioFirstViewLatestMsgs = async (peer, count) => { calls.push([peer.peerUid, 'latest', count]); return { result: 0, msgList: history.slice(-count) }; };
  service.getMsgsIncludeSelf = async (peer, anchor, count, older) => {
    calls.push([peer.peerUid, anchor, count, older]);
    const at = history.findIndex(item => item.msgId === anchor);
    return { result: 0, msgList: history.slice(Math.max(0, at - count + 1), at + 1) };
  };
  const events = await start(t, qq, { backfillFrom: now - 3600, backfillDelayMs: 1, backfillGapMs: 1, forwards: false });
  qq.push('msg', 'onNtMsgSyncStart');
  qq.push('msg', 'onNtMsgSyncEnd');
  await until(() => events.some(e => e.type === 'backfill'));
  const caught = events.filter(e => e.type === 'group_message');
  // The last hour: 61 messages, in order, marked as caught up; nothing older, nothing twice.
  assert.equal(caught.length, 61);
  assert.deepEqual([caught[0].text, caught.at(-1).text], ['第59条', '第119条']);
  assert.ok(caught.every(e => e.backfill === true && e.group.id === WATCHED));
  assert.deepEqual(calls, [[WATCHED, 'latest', 50], [WATCHED, '5070', 50, true]]);
  assert.deepEqual(events.find(e => e.type === 'backfill'), { type: 'backfill', reason: 'login', since: now - 3600, mode: 'list', groups: 1, failed: 0,
    returned: 100, messages: 61 });
});

test('a jump of the clock (the machine was suspended) starts a catch-up; no history API means no catch-up, said once', async t => {
  const qq = mockQQ(t);
  const service = qq.session.getMsgService();
  let fetched = 0;
  service.getAioFirstViewLatestMsgs = async () => { fetched++; return { result: 0, msgList: [] }; };
  // Every tick looks like a jump here.
  const events = await start(t, qq, { clockCheckMs: 5, clockJumpMs: -1, backfillDelayMs: 1, backfillGapMs: 1 });
  await until(() => events.some(e => e.type === 'backfill'));
  assert.equal(events.find(e => e.type === 'backfill').reason, 'resume');
  assert.ok(fetched >= 1);

  const bare = mockQQ(t);
  const errors = await start(t, bare, { backfillFrom: Math.floor(Date.now() / 1000) - 60, backfillDelayMs: 1, backfillGapMs: 1, watch: [WATCHED, OTHER] });
  bare.push('msg', 'onNtMsgSyncEnd');
  await until(() => errors.some(e => e.type === 'backfill'));
  assert.deepEqual(errors.filter(e => e.type === 'event_error').map(e => e.error), ['当前 QQ 版本不支持获取历史消息']);
  assert.deepEqual([errors.find(e => e.type === 'backfill').groups, errors.find(e => e.type === 'backfill').failed], [2, 2]);
});

test('a refused history request falls back to the other method, then is retried once; what is still refused is reported with both answers', async t => {
  const qq = mockQQ(t);
  const now = Math.floor(Date.now() / 1000);
  const service = qq.session.getMsgService();
  const asked = [];
  // 111111: refuses the first method only. 222222: refuses both the first time, answers on the retry. 333333: always refuses.
  let round = 0;
  service.getAioFirstViewLatestMsgs = async peer => { asked.push(['latest', peer.peerUid]); return { result: -2, errMsg: '' }; };
  service.getMsgsIncludeSelf = async (peer, anchor) => {
    asked.push(['self', peer.peerUid, anchor]);
    if (peer.peerUid === '333333' || (peer.peerUid === '222222' && round++ === 0)) return { result: -2 };
    return { result: 0, msgList: [{ chatType: 2, msgId: `9${peer.peerUid}`, msgTime: String(now - 10), peerUid: peer.peerUid, senderUin: '20002', sendMemberName: '张三', elements: [T(`来自${peer.peerUid}`)] }] };
  };
  const events = await start(t, qq, { watch: ['111111', '222222', '333333'], backfillFrom: now - 600, backfillDelayMs: 1, backfillGapMs: 1, backfillRetryMs: 5 });
  qq.push('msg', 'onNtMsgSyncEnd');
  await until(() => events.some(e => e.type === 'backfill'));
  assert.deepEqual(events.filter(e => e.type === 'group_message').map(e => e.text), ['来自111111', '来自222222']);
  assert.deepEqual(events.filter(e => e.type === 'event_error').map(e => [e.stage, e.error]),
    [['group/history 333333', 'QQ 拒绝获取历史消息（getAioFirstViewLatestMsgs -2，getMsgsIncludeSelf -2）']]);
  const summary = events.find(e => e.type === 'backfill');
  assert.deepEqual([summary.groups, summary.failed, summary.returned, summary.messages], [3, 1, 2, 2]);
  assert.equal(asked.filter(([, group]) => group === '333333').length, 4, 'both methods, twice');
});

test('reading every group: catching up waits for the group list to stop growing', async t => {
  const qq = mockQQ(t);
  const service = qq.session.getMsgService();
  const asked = [];
  service.getAioFirstViewLatestMsgs = async peer => { asked.push(peer.peerUid); return { result: 0, msgList: [] }; };
  const events = await start(t, qq, { watch: [], backfillFrom: Math.floor(Date.now() / 1000) - 60, backfillDelayMs: 1, backfillGapMs: 1,
    groupListSettleMs: 20, groupListWaitMs: 1000 });
  qq.push('group', 'onGroupListUpdate', 1, [{ groupCode: '111111', groupName: 'a' }]);
  qq.push('msg', 'onNtMsgSyncEnd');
  // The rest of the list comes a little later.
  setTimeout(() => qq.push('group', 'onGroupListUpdate', 1, [{ groupCode: '222222', groupName: 'b' }, { groupCode: '333333', groupName: 'c' }]), 10);
  await until(() => events.some(e => e.type === 'backfill'));
  assert.deepEqual(asked.sort(), ['111111', '222222', '333333']);
  assert.equal(events.find(e => e.type === 'backfill').mode, 'all');
});
