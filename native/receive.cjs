'use strict';

// Runs inside the QQ process. Turns QQ NT group messages into small plain-text events.
// Ported from OpenQQ's native/events.cjs and native/extended.cjs (AGPL-3.0-or-later): the UID → QQ-number lookup order,
// merged-forward fetching (getMultiMsg), rich-media download (downloadRichMedia + onRichMediaDownloadComplete, the
// download type 2 for files), recall detection, the announcement fetch (getGroupBulletinList with a qun.qq.com pskey),
// and the history fetch (getAioFirstViewLatestMsgs, then getMsgsIncludeSelf from the oldest message) used to catch up
// after being offline. The network work (forwards, photos, files, announcements, history) is only done for watched groups. Login tickets and the pskey
// never leave this process.

const fs = require('node:fs');

const MAX_TEXT = 4000;
const FORWARD_DEPTH = 2;
const FORWARD_LIMIT = 100;
const FORWARD_ITEM_TEXT = 1000;
// Photos and files downloaded for one message, and again for the merged forward it carries.
const MEDIA_PER_MESSAGE = 20;
const NOTICE_PICS = 9;
const DEFAULTS = {
  watch: [], images: true, imageMinBytes: 10 * 1024, files: true, fileMaxBytes: 30 * 1024 * 1024, forwards: true, noticePollMinutes: 30,
  noticeFirstDelayMs: 20000, noticeGapMs: 2000, mediaTimeoutMs: 15000, fileTimeoutMs: 120000, lookupTimeoutMs: 5000,
  // Catching up: after login, history since `backfillFrom` (the previous run's last sign of life, in seconds);
  // after the machine was suspended (the clock jumped), history since just before the jump. Never further back than
  // backfillMinutes.
  backfill: true, backfillMinutes: 1440, backfillFrom: 0, backfillDelayMs: 15000, backfillFallbackMs: 120000, backfillGapMs: 1000,
  backfillPageSize: 50, backfillPages: 10, backfillRetryMs: 30000, clockCheckMs: 60000, clockJumpMs: 180000,
  // Reading every group: wait until QQ's group list stops growing (it can come in parts) before catching up.
  groupListSettleMs: 5000, groupListWaitMs: 30000,
};
// Where QQ keeps each kind of media element, and the downloadRichMedia downloadType for it.
const MEDIA = {
  2: { field: 'picElement', label: '图片', downloadType: 1, path: value => value.sourcePath },
  3: { field: 'fileElement', label: '文件', downloadType: 2, path: value => value.filePath },
};
const validUin = value => /^[1-9]\d*$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const str = value => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
const nowSeconds = () => Math.floor(Date.now() / 1000);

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

// Announcement text comes HTML-escaped (&#10; for line breaks and the like).
function decodeEntities(text) {
  return str(text)
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\r\n?/g, '\n').trim();
}

async function existingFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return undefined;
  try {
    const info = await fs.promises.stat(filePath);
    return info.isFile() && info.size > 0 ? filePath : undefined;
  } catch { return undefined; }
}

// The error in a QQ service result, or '' when it succeeded.
function failureOf(result) {
  if (result === undefined || result === null || typeof result !== 'object') return '';
  const code = typeof result.errCode === 'number' ? result.errCode : typeof result.result === 'number' ? result.result : typeof result.retCode === 'number' ? result.retCode : 0;
  return code !== 0 ? String(result.errMsg || result.retMsg || code) : '';
}

function outcome(result, what) {
  const failure = failureOf(result);
  if (failure) throw new Error(`QQ 拒绝${what}：${failure}`);
  return result;
}

// At most `size` downloads at a time; the rest wait their turn.
function limiter(size) {
  let active = 0;
  const waiting = [];
  return async task => {
    if (active >= size) await new Promise(resolve => waiting.push(resolve));
    active++;
    try { return await task(); } finally { active--; waiting.shift()?.(); }
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

function createReceiver(session, self, emit, current, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const watched = new Set((Array.isArray(opts.watch) ? opts.watch : []).map(String));
  const isWatched = groupId => !watched.size || watched.has(groupId);
  const started = nowSeconds();
  const uins = new Map();
  const groupNames = new Map();
  const joined = new Map();
  let syncing = false;
  const timers = new Set();
  const later = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timer.unref?.();
    timers.add(timer);
  };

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
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, opts.lookupTimeoutMs); });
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
  const report = (stage, error) => { if (current()) emit({ type: 'event_error', stage, error: error.message }); };

  // Photos and files: QQ reports a finished download on the message listener (onRichMediaDownloadComplete).
  const downloadWaiters = new Map();
  function resolveDownloadNotify(notify) {
    if (!notify || typeof notify !== 'object') return;
    const waiters = downloadWaiters.get(`${notify.msgId ?? ''}:${notify.msgElementId ?? ''}`);
    if (!waiters?.size) return;
    // Thumbnail receipts are ignored while waiting for the original (thumbSize = 0).
    if (notify.thumbSize !== undefined && Number(notify.thumbSize) !== 0) return;
    const code = notify.fileErrCode === undefined || notify.fileErrCode === null ? '' : String(notify.fileErrCode);
    const message = typeof notify.fileErrMsg === 'string' ? notify.fileErrMsg.trim() : '';
    if ((code !== '' && code !== '0') || (code === '' && message !== '')) {
      for (const waiter of [...waiters]) waiter.reject(new Error(message || `QQ 下载失败（${code}）`));
      return;
    }
    // A progress receipt has no file yet; the later receipt, or the timeout, decides.
    existingFile(notify.filePath).then(ready => { if (ready) for (const waiter of [...waiters]) waiter.resolve(ready); });
  }
  // Separate queues, so a large file does not hold up the photos behind it.
  const photoQueue = limiter(3);
  const fileQueue = limiter(1);
  async function download(peer, msgId, element) {
    const kind = MEDIA[element.elementType];
    const value = element[kind.field] ?? {};
    const ready = await existingFile(kind.path(value));
    if (ready) return ready;
    const service = session.getMsgService?.();
    if (typeof service?.downloadRichMedia !== 'function' || !element.elementId || !/^\d+$/.test(msgId)) return undefined;
    const key = `${msgId}:${element.elementId}`;
    let waiter;
    const done = new Promise((resolve, reject) => {
      waiter = { resolve, reject };
      if (!downloadWaiters.has(key)) downloadWaiters.set(key, new Set());
      downloadWaiters.get(key).add(waiter);
    });
    done.catch(() => {});
    try {
      const result = await service.downloadRichMedia({ fileModelId: '0', downSourceType: 0, triggerType: 1, msgId, chatType: peer.chatType,
        peerUid: peer.peerUid, elementId: str(element.elementId), thumbSize: 0, filePath: '', downloadType: kind.downloadType });
      if (result?.result !== undefined && result.result !== 0) throw new Error(result.errMsg || `QQ 拒绝下载${kind.label}（${result.result}）`);
      const already = await existingFile(kind.path(value));
      if (already) return already;
      const notified = await withTimeout(done, element.elementType === 3 ? opts.fileTimeoutMs : opts.mediaTimeoutMs, `${kind.label}下载超时`);
      return (await existingFile(notified)) || (await existingFile(kind.path(value)));
    } finally {
      const set = downloadWaiters.get(key);
      set?.delete(waiter);
      if (!set?.size) downloadWaiters.delete(key);
    }
  }

  // The photos and files of one message (or of one message inside a merged forward), in the order they appear.
  // Photos: not stickers, not under imageMinBytes. Files: every one is listed; those over fileMaxBytes or that fail
  // to download say so (`skipped`), so a reader knows to open them in QQ.
  // In a forward (budget.forward), the first failed download stops the rest: they would most likely fail the same way.
  async function mediaOf(peer, msgId, elements, budget) {
    const found = await Promise.all(elements.map(async element => {
      if (budget.stop) return undefined;
      if (element?.elementType === 2 && opts.images) {
        const pic = element.picElement ?? {};
        const size = Number(pic.fileSize ?? 0);
        if (Number(pic.picSubType ?? 0) !== 0 || (size && size < opts.imageMinBytes) || budget.left-- <= 0) return undefined;
        try {
          const path = await photoQueue(() => (budget.stop ? undefined : download(peer, msgId, element)));
          if (path) return { image: { path, name: str(pic.fileName) } };
          if (budget.forward) budget.stop = true;
        } catch (error) { if (budget.forward) budget.stop = true; report('msg/image', error); }
        return undefined;
      }
      if (element?.elementType === 3 && opts.files) {
        const file = element.fileElement ?? {};
        const size = Number(file.fileSize ?? 0);
        const entry = { name: str(file.fileName) || '未命名', size: Number.isSafeInteger(size) && size > 0 ? size : 0 };
        if (opts.fileMaxBytes && entry.size > opts.fileMaxBytes) return { file: { ...entry, skipped: 'too_large' } };
        if (budget.left-- <= 0) return { file: { ...entry, skipped: 'limit' } };
        try {
          const path = await fileQueue(() => (budget.stop ? undefined : download(peer, msgId, element)));
          if (path) return { file: { ...entry, path } };
          if (budget.forward) budget.stop = true;
        } catch (error) { if (budget.forward) budget.stop = true; report('msg/file', error); }
        return { file: { ...entry, skipped: 'failed' } };
      }
      return undefined;
    }));
    const images = found.map(item => item?.image).filter(Boolean);
    const files = found.map(item => item?.file).filter(Boolean);
    return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
  }

  // Merged forwards: getMultiMsg(peer, rootMsgId, parentMsgId), where root is the message in the chat and parent the one
  // that directly carries the (possibly nested) forward. The result is flattened into lines.
  async function forwardLines(peer, root, parent, depth, budget, media) {
    const result = outcome(await withTimeout(session.getMsgService().getMultiMsg({ chatType: peer.chatType, peerUid: peer.peerUid, guildId: '' }, root, parent),
      8000, '合并转发内容获取超时'), '获取合并转发');
    if (!Array.isArray(result?.msgList)) throw new Error('合并转发内容结构未适配');
    const lines = [];
    for (const item of result.msgList) {
      if (!current() || budget.left-- <= 0) break;
      const elements = Array.isArray(item.elements) ? item.elements : [];
      const text = elements.map(element => elementText(element, self, {})).join('').trim().slice(0, FORWARD_ITEM_TEXT);
      const sender = str(item.sendMemberName) || str(item.sendNickName) || (validUin(item.senderUin) ? str(item.senderUin) : '');
      // QQ keys a forwarded photo or file by the forwarded message's own id, in the chat the forward was posted to.
      const attached = media && /^\d+$/.test(str(item.msgId)) ? await mediaOf(peer, str(item.msgId), elements, media) : {};
      if (text) lines.push({ sender, time: Number(item.msgTime) || 0, text, ...attached });
      if (depth + 1 < FORWARD_DEPTH && elements.some(element => element?.elementType === 16) && /^\d+$/.test(str(item.msgId))) {
        lines.push(...await forwardLines(peer, root, str(item.msgId), depth + 1, budget, media));
      }
    }
    return lines;
  }

  async function message(input, update) {
    if (input?.chatType !== 2 || !Array.isArray(input.elements) || !input.elements.length) return;
    // Read before any await: the sync-end callback can arrive while a lookup is pending.
    const duringSync = syncing;
    const groupId = str(input.peerUin && input.peerUin !== '0' ? input.peerUin : input.peerUid);
    if (!validUin(groupId) || !/^\d+$/.test(str(input.msgId))) return;
    const gray = input.elements.find(element => element?.elementType === 8)?.grayTipElement;
    if (gray?.revokeElement) {
      const raw = Number(input.recallTime);
      const time = raw > 0 ? Math.floor(raw / (raw > 1e11 ? 1000 : 1)) : Number(input.msgTime) || nowSeconds();
      // Message updates also replay old recalls; only report the ones that happen while we run.
      if (update && (!(raw > 0) || time < started - 5)) return undefined;
      return isWatched(groupId) ? { type: 'group_recall', self_id: self.uin, group: { id: groupId }, msg: { id: str(input.msgId) }, time } : undefined;
    }
    // Other gray tips are system lines (joins, pokes, bans); updates are edits of messages already seen.
    if (gray || update) return;
    messageGroups.add(groupId);
    const flags = { atMe: false, atAll: false };
    let text = input.elements.map(element => elementText(element, self, flags)).join('').trim();
    if (!text) return;
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '…';
    const uin = await senderUin(input);
    if (!current()) return;
    if (input.peerName) groupNames.set(groupId, str(input.peerName));
    const fromSelf = uin !== '' && uin === self.uin;
    const peer = { chatType: 2, peerUid: str(input.peerUid || groupId) };
    const msgId = str(input.msgId);
    let forwarded;
    let media = {};
    if (isWatched(groupId)) {
      // Own messages are normally not saved (ignoreSelf), so their photos and files are not fetched.
      const budget = fromSelf ? null : { left: MEDIA_PER_MESSAGE };
      const [, attached] = await Promise.all([
        (async () => {
          if (opts.forwards) for (const element of input.elements.filter(item => item?.elementType === 16)) {
            try { forwarded = [...(forwarded ?? []), ...await forwardLines(peer, msgId, msgId, 0, { left: FORWARD_LIMIT }, budget && { left: MEDIA_PER_MESSAGE, forward: true })]; }
            catch (error) { report('msg/forward', error); }
          }
        })(),
        budget ? mediaOf(peer, msgId, input.elements, budget) : {},
      ]);
      media = attached;
      if (!current()) return;
    }
    return {
      type: 'group_message',
      self_id: self.uin,
      group: { id: groupId, name: str(input.peerName) || groupNames.get(groupId) || '' },
      sender: { id: uin, uid: str(input.senderUid), name: str(input.sendMemberName) || str(input.sendNickName) || uin || '未知成员' },
      msg: { id: msgId, seq: str(input.msgSeq), time: Number(input.msgTime) || nowSeconds() },
      text,
      at_me: flags.atMe,
      at_all: flags.atAll,
      from_self: fromSelf,
      syncing: duringSync,
      ...(forwarded?.length ? { forwarded } : {}),
      ...media,
    };
  }

  // Catching up. QQ pushes what it missed when it comes back online, but for a busy group possibly only the latest part:
  // fetch each watched group's history back to `since` and report it like received messages (`backfill: true`).
  // The host drops the ones it already has.
  // One page of history. The newest page comes from getAioFirstViewLatestMsgs, or, when QQ refuses that, from
  // getMsgsIncludeSelf starting at the newest message; older pages from getMsgsIncludeSelf at the oldest one so far.
  // A refusal names each method tried and what QQ answered.
  async function historyPage(service, peer, anchor) {
    const size = opts.backfillPageSize;
    const attempts = anchor === '0'
      ? [['getAioFirstViewLatestMsgs', [peer, size]], ['getMsgsIncludeSelf', [peer, '0', size, true]]]
      : [['getMsgsIncludeSelf', [peer, anchor, size, true]]];
    const refused = [];
    for (const [name, args] of attempts) {
      if (typeof service?.[name] !== 'function') continue;
      try {
        const result = await withTimeout(Promise.resolve(service[name](...args)), 10000, '超时');
        const failure = failureOf(result);
        if (!failure) return Array.isArray(result?.msgList) ? result.msgList : [];
        refused.push(`${name} ${failure}`);
      } catch (error) { refused.push(`${name} ${error.message}`); }
    }
    throw new Error(`QQ 拒绝获取历史消息（${refused.join('，')}）`);
  }
  // A group's messages sent since `since`, oldest first, and how many messages QQ returned in all.
  async function historySince(groupId, since) {
    const service = session.getMsgService?.();
    const peer = { chatType: 2, peerUid: groupId, guildId: '' };
    if (typeof service?.getAioFirstViewLatestMsgs !== 'function' && typeof service?.getMsgsIncludeSelf !== 'function') {
      const error = new Error('当前 QQ 版本不支持获取历史消息');
      error.unsupported = true;
      throw error;
    }
    const found = new Map();
    let returned = 0;
    let anchor = '0';
    for (let page = 0; page < opts.backfillPages && current(); page++) {
      let list;
      try { list = await historyPage(service, peer, anchor); }
      catch (error) {
        // A refused later page keeps what the earlier ones gave.
        if (page === 0) throw error;
        report(`group/history ${groupId}`, new Error(`第 ${page + 1} 页：${error.message}`));
        break;
      }
      let oldest = null;
      for (const item of list) {
        const id = str(item?.msgId);
        if (!/^\d+$/.test(id)) continue;
        returned++;
        const time = Number(item.msgTime) || 0;
        if (!oldest || time < oldest.time) oldest = { id, time };
        if (time >= since && !found.has(id)) found.set(id, item);
      }
      // Done when the page reaches back past `since`, or QQ has nothing older to give.
      if (!oldest || oldest.time < since || list.length < opts.backfillPageSize || oldest.id === anchor) break;
      anchor = oldest.id;
    }
    return { items: [...found.values()].sort((a, b) => (Number(a.msgTime) || 0) - (Number(b.msgTime) || 0)), returned };
  }
  // Which groups to catch up: the read list, or, when reading every group, QQ's group list once it has stopped
  // growing, plus any group a message came from in this run.
  async function backfillTargets() {
    if (watched.size) return { mode: 'list', ids: [...watched] };
    for (let size = -1, waited = 0; joined.size !== size && waited < opts.groupListWaitMs; waited += opts.groupListSettleMs) {
      size = joined.size;
      await new Promise(resolve => later(resolve, opts.groupListSettleMs));
    }
    return { mode: 'all', ids: [...new Set([...joined.keys(), ...messageGroups])] };
  }
  let backfilling = false;
  let queuedSince = null;
  const messageGroups = new Set();
  let historyUnsupported = false;
  async function backfill(from, reason) {
    if (!opts.backfill || historyUnsupported || !current() || !(from > 0)) return;
    if (backfilling) { queuedSince = Math.min(queuedSince ?? Infinity, from); return; }
    backfilling = true;
    const since = Math.max(Math.floor(from), nowSeconds() - opts.backfillMinutes * 60);
    let returned = 0;
    let messages = 0;
    const errors = new Map();
    const pause = ms => new Promise(resolve => later(resolve, ms));
    // true when the group's history came back (even if empty); false when QQ refused it.
    const catchUp = async groupId => {
      try {
        const history = await historySince(groupId, since);
        returned += history.returned;
        for (const item of history.items) {
          if (!current()) return true;
          const input = { ...item, chatType: 2, peerUid: str(item.peerUid) || groupId, peerUin: validUin(item.peerUin) ? str(item.peerUin) : groupId };
          const event = await message(input, false).catch(error => { report('msg/history', error); return undefined; });
          if (event && current()) { emit({ ...event, backfill: true }); messages++; }
        }
        errors.delete(groupId);
        return true;
      } catch (error) {
        if (error.unsupported) historyUnsupported = true;
        errors.set(groupId, error);
        return false;
      }
    };
    try {
      const { mode, ids } = await backfillTargets();
      let failed = [];
      for (const groupId of ids) {
        if (!current() || historyUnsupported) break;
        if (!(await catchUp(groupId))) failed.push(groupId);
        await pause(opts.backfillGapMs);
      }
      // One more try for the refused ones after a pause: a refusal can be momentary.
      if (failed.length && !historyUnsupported && current()) {
        await pause(opts.backfillRetryMs);
        const again = [];
        for (const groupId of failed) {
          if (!current()) break;
          if (!(await catchUp(groupId))) again.push(groupId);
          await pause(opts.backfillGapMs);
        }
        failed = again;
      }
      if (!current()) return;
      if (historyUnsupported) report('group/history', errors.values().next().value);
      else for (const groupId of failed) report(`group/history ${groupId}`, errors.get(groupId));
      emit({ type: 'backfill', reason, since, mode, groups: ids.length, failed: historyUnsupported ? ids.length : failed.length, returned, messages });
    } finally {
      backfilling = false;
      if (queuedSince !== null && current()) { const next = queuedSince; queuedSince = null; backfill(next, reason); }
    }
  }
  // After login: once QQ has finished its own offline sync (or after a while, if it never says so).
  let loginBackfillDone = false;
  const loginBackfill = () => {
    if (loginBackfillDone) return;
    loginBackfillDone = true;
    later(() => backfill(Number(opts.backfillFrom) || 0, 'login'), opts.backfillDelayMs);
  };
  later(loginBackfill, opts.backfillFallbackMs);
  // A suspended machine shows up as a jump of the clock between two ticks.
  let tick = Date.now();
  const ticker = setInterval(() => {
    const now = Date.now();
    if (now - tick > opts.clockJumpMs) {
      const from = Math.floor(tick / 1000) - 60;
      later(() => backfill(from, 'resume'), opts.backfillDelayMs);
    }
    tick = now;
  }, opts.clockCheckMs);
  ticker.unref?.();

  // Announcements are not pushed by QQ: poll the watched groups (all joined groups when watching everything).
  const bulletinWaiters = new Map();
  let pskey = { value: '', at: 0 };
  async function qunPskey() {
    if (pskey.value && Date.now() - pskey.at < 3600000) return pskey.value;
    const tipOff = session.getTipOffService?.();
    if (typeof tipOff?.getPskey !== 'function') return '';
    const map = outcome(await tipOff.getPskey(['qun.qq.com'], true), '获取 pskey')?.domainPskeyMap;
    const value = str(map instanceof Map ? map.get('qun.qq.com') : map?.['qun.qq.com']);
    pskey = { value, at: Date.now() };
    return value;
  }
  async function fetchNotices(groupId) {
    const service = session.getGroupService?.();
    if (typeof service?.getGroupBulletinList !== 'function') throw new Error('当前 QQ 版本不支持获取群公告');
    let key = '';
    try { key = await qunPskey(); } catch { /* try without */ }
    const pushed = new Promise(resolve => {
      bulletinWaiters.set(groupId, resolve);
      later(() => { if (bulletinWaiters.get(groupId) === resolve) { bulletinWaiters.delete(groupId); resolve(null); } }, 8000);
    });
    const direct = outcome(await service.getGroupBulletinList(groupId, key, '', { startIndex: -1, num: 20, needInstructionsForJoinGroup: 1, needPublisherInfo: 1 }), '获取群公告');
    const data = Array.isArray(direct?.feeds) ? direct : await pushed;
    bulletinWaiters.delete(groupId);
    return Array.isArray(data?.feeds) ? data.feeds : [];
  }
  async function pollNotices() {
    const targets = watched.size ? [...watched] : [...joined.keys()];
    for (const groupId of targets) {
      if (!current()) return;
      try {
        for (const feed of await fetchNotices(groupId)) {
          const text = decodeEntities(feed?.msg?.text).slice(0, MAX_TEXT);
          if (!feed?.feedId || !text) continue;
          // Announcement pictures are public images addressed by id; the host downloads them (no ticket needed).
          const pics = Array.isArray(feed.msg?.pics) ? feed.msg.pics : [];
          const pictureIds = opts.images ? pics.map(pic => str(pic?.id)).filter(id => /^[\w.~%-]{1,300}$/.test(id)).slice(0, NOTICE_PICS) : [];
          emit({ type: 'group_notice', self_id: self.uin, group: { id: groupId, name: groupNames.get(groupId) || '' },
            notice: { id: str(feed.feedId), time: Number(feed.publishTime) || 0, sender_id: validUin(feed.uin) ? str(feed.uin) : '', text,
              images: pics.length, ...(pictureIds.length ? { pics: pictureIds } : {}) } });
        }
      } catch (error) { report(`group/notice ${groupId}`, error); }
      await new Promise(resolve => later(resolve, opts.noticeGapMs));
    }
  }
  if (opts.noticePollMinutes > 0) {
    const loop = () => pollNotices().finally(() => { if (current()) later(loop, opts.noticePollMinutes * 60000); });
    later(loop, opts.noticeFirstDelayMs);
  }

  async function receive(source, name, args) {
    if (source === 'msg') {
      if (name === 'onNtMsgSyncStart' || name === 'onNtMsgSyncEnd') {
        syncing = name === 'onNtMsgSyncStart';
        emit({ type: 'sync_state', syncing });
        if (!syncing) loginBackfill();
      } else if ((name === 'onRecvMsg' || name === 'onMsgInfoListUpdate') && Array.isArray(args[0])) {
        // Records are prepared in parallel (an image download must not hold up the rest) but reported in order;
        // one bad record must not hide the rest of the batch.
        const events = await Promise.all(args[0].map(input => message(input, name === 'onMsgInfoListUpdate')
          .catch(error => { report(`msg/${name}`, error); return undefined; })));
        for (const event of events) if (event && current()) emit(event);
      } else if (name === 'onRichMediaDownloadComplete') {
        resolveDownloadNotify(args[0]);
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
      } else if (name === 'onGetGroupBulletinListResult') {
        const resolve = bulletinWaiters.get(str(args[0]));
        if (resolve) { bulletinWaiters.delete(str(args[0])); resolve(args[2]); }
      } else if (name === 'onMemberListChange' && args[0]?.infos instanceof Map) {
        for (const [uid, info] of args[0].infos) remember(uid, info?.uin);
      } else if (name === 'onMemberInfoChange' && args[2] instanceof Map) {
        for (const [uid, info] of args[2]) remember(uid, info?.uin);
      }
    }
  }
  receive.dispose = () => { clearInterval(ticker); for (const timer of timers) clearTimeout(timer); timers.clear(); };
  // A new watch list takes effect for the next message and the next announcement poll.
  receive.setOptions = next => {
    if (Array.isArray(next.watch)) { watched.clear(); for (const id of next.watch) watched.add(String(id)); }
    for (const key of ['forwards', 'images', 'imageMinBytes', 'files', 'fileMaxBytes', 'noticePollMinutes', 'backfill', 'backfillMinutes']) if (key in next) opts[key] = next[key];
  };
  return receive;
}

module.exports = { createReceiver, elementText, decodeEntities };
