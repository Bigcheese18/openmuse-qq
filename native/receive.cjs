'use strict';

// Runs inside the QQ process. Turns QQ NT group messages into small plain-text events.
// The UID → QQ-number lookup order is taken from OpenQQ's native/events.cjs (AGPL-3.0-or-later);
// everything else (private chats, notices, media download, forwards, actions) is intentionally gone.

const MAX_TEXT = 4000;
const validUin = value => /^[1-9]\d*$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const str = value => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

// One QQ NT message element → its text form. Unknown elements become '' so a message is never dropped for them.
function elementText(element, self, flags) {
  switch (element?.elementType) {
    case 1: {
      const text = element.textElement ?? {};
      const atType = Number(text.atType ?? 0);
      if (atType === 1) flags.atAll = true;
      if (atType === 2 && ((self.uid && text.atNtUid === self.uid) || str(text.atUid) === self.uin)) flags.atMe = true;
      if (atType === 1 && !str(text.content)) return '@全体成员';
      return str(text.content).replaceAll('\r', '\n');
    }
    case 2: return '[图片]';
    case 3: return `[文件:${str(element.fileElement?.fileName) || '未命名'}]`;
    case 4: {
      const spoken = str(element.pttElement?.text).trim();
      return spoken ? `[语音:${spoken}]` : '[语音]';
    }
    case 5: return '[视频]';
    case 6: return str(element.faceElement?.faceText) || '[表情]';
    case 7: {
      const reply = element.replyElement ?? {};
      const quoted = Array.isArray(reply.sourceMsgTextElems)
        ? reply.sourceMsgTextElems.map(item => str(item?.textElemContent)).join('').trim() : '';
      return quoted ? `[回复:${quoted.slice(0, 200)}] ` : '[回复] ';
    }
    case 10: {
      try {
        const card = JSON.parse(str(element.arkElement?.bytesData));
        const detail = Object.values(card?.meta ?? {})[0];
        const title = [card?.prompt, detail?.title, detail?.desc].map(str).filter(Boolean);
        return `[卡片:${[...new Set(title)].join(' ').slice(0, 300)}]`;
      } catch { return '[卡片]'; }
    }
    case 11: return `[${str(element.marketFaceElement?.faceName) || '表情'}]`;
    case 14: return str(element.markdownElement?.content);
    case 16: return '[合并转发]';
    default: return '';
  }
}

function createReceiver(session, self, emit, current, { lookupTimeoutMs = 5000 } = {}) {
  const uins = new Map();
  const groupNames = new Map();
  const joined = new Map();
  let syncing = false;

  const remember = (uid, uin) => {
    if (typeof uid !== 'string' || !uid || !validUin(uin)) return;
    uins.set(uid, String(uin));
    if (uins.size > 20000) uins.delete(uins.keys().next().value);
  };
  remember(self.uid, self.uin);

  const inflight = new Map();
  async function lookup(uid) {
    // Strangers and members who just left are often missing from the profile store but known to the group service.
    const steps = [
      async () => (await session.getUixConvertService().getUin([uid]))?.uinInfo?.get(uid),
      async () => (await session.getProfileService().getUinByUid('FriendsServiceImpl', [uid]))?.get(uid),
      async () => (await session.getGroupService().getUinByUids([uid]))?.uins?.get(uid),
    ];
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, lookupTimeoutMs); });
    try {
      return await Promise.race([timeout, (async () => {
        for (const step of steps) {
          if (!current()) return undefined;
          try { const value = await step(); if (validUin(value)) { remember(uid, value); return String(value); } } catch { /* next */ }
        }
        return undefined;
      })()]);
    } finally { clearTimeout(timer); }
  }
  // A sender without a resolvable QQ number is still reported (by name and UID): the text is what matters here.
  async function senderUin(input) {
    if (validUin(input.senderUin)) { remember(input.senderUid, input.senderUin); return String(input.senderUin); }
    const uid = str(input.senderUid);
    if (uins.has(uid)) return uins.get(uid);
    if (!/^u_[\w-]+$/.test(uid)) return '';
    if (!inflight.has(uid)) inflight.set(uid, lookup(uid).finally(() => inflight.delete(uid)));
    return (await inflight.get(uid)) ?? '';
  }

  async function message(input) {
    if (input?.chatType !== 2 || !Array.isArray(input.elements) || !input.elements.length) return;
    // Read before any await: the sync-end callback can arrive while the sender lookup is pending.
    const duringSync = syncing;
    // Gray tips are system lines (recalls, joins, pokes, bans): never someone's words.
    if (input.elements.some(element => element?.elementType === 8)) return;
    const groupId = str(input.peerUin && input.peerUin !== '0' ? input.peerUin : input.peerUid);
    if (!validUin(groupId) || !/^\d+$/.test(str(input.msgId))) return;
    const flags = { atMe: false, atAll: false };
    let text = input.elements.map(element => elementText(element, self, flags)).join('').trim();
    if (!text) return;
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '…';
    const uin = await senderUin(input);
    if (!current()) return;
    if (input.peerName) groupNames.set(groupId, str(input.peerName));
    emit({
      type: 'group_message',
      self_id: self.uin,
      group: { id: groupId, name: str(input.peerName) || groupNames.get(groupId) || '' },
      sender: { id: uin, uid: str(input.senderUid), name: str(input.sendMemberName) || str(input.sendNickName) || uin || '未知成员' },
      msg: { id: str(input.msgId), seq: str(input.msgSeq), time: Number(input.msgTime) || Math.floor(Date.now() / 1000) },
      text,
      at_me: flags.atMe,
      at_all: flags.atAll,
      from_self: uin !== '' && uin === self.uin,
      syncing: duringSync,
    });
  }

  async function receive(source, name, args) {
    if (source === 'msg') {
      if (name === 'onNtMsgSyncStart' || name === 'onNtMsgSyncEnd') {
        syncing = name === 'onNtMsgSyncStart';
        emit({ type: 'sync_state', syncing });
      } else if (name === 'onRecvMsg' && Array.isArray(args[0])) {
        // One bad record must not hide the rest of the batch.
        await Promise.all(args[0].map(input => message(input).catch(error => {
          if (current()) emit({ type: 'event_error', stage: 'msg/onRecvMsg', error: error.message });
        })));
      } else if (name === 'onKickedOffLine') {
        emit({ type: 'offline', self_id: self.uin, reason: str(args[0]?.tipsDesc) });
      }
      return;
    }
    if (source === 'group') {
      if (name === 'onGroupListUpdate' && Array.isArray(args[1])) {
        // Update type 3 removes groups (left or disbanded); the others add or refresh them.
        for (const item of args[1]) {
          if (!validUin(item?.groupCode)) continue;
          const id = String(item.groupCode);
          if (Number(args[0]) === 3) { joined.delete(id); continue; }
          if (item.groupName) groupNames.set(id, str(item.groupName));
          const count = Number(item.memberCount);
          joined.set(id, { id, name: str(item.groupName) || groupNames.get(id) || '', memberCount: Number.isSafeInteger(count) && count > 0 ? count : null });
        }
        emit({ type: 'group_list', groups: [...joined.values()] });
      } else if (name === 'onMemberListChange' && args[0]?.infos instanceof Map) {
        for (const [uid, info] of args[0].infos) remember(uid, info?.uin);
      } else if (name === 'onMemberInfoChange' && args[2] instanceof Map) {
        for (const [uid, info] of args[2]) remember(uid, info?.uin);
      }
    }
  }
  return receive;
}

module.exports = { createReceiver, elementText };
