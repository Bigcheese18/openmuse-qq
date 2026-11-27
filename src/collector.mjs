// Events from QQ → filtered (watched groups, own messages, age, duplicates) →
//   messages/*.jsonl (messages, announcements, recalls), images/<day>/, todos.json (same format as listener/),
//   groups.json, status.json, and an optional webhook push batched per group.
import { createBatcher } from './batcher.mjs';
import { isoInZone } from './outbox.mjs';
import { isNotice, todoFrom } from './todo-rules.mjs';

// The todos.json records for one saved line: the message itself, each notice inside a merged forward it carried
// ("<id>#<n>"), or an announcement. Also used by `replay`, so both give the same result.
export function todosForRecord(record, config) {
  if (record.kind === 'recall') return [];
  const base = {
    groupId: Number(record.group.id),
    groupName: config.groupNames[record.group.id] || record.group.name || record.group.id,
    timeZone: config.timezone,
  };
  const sentAtMs = Date.parse(record.time);
  const todos = [];
  if (isNotice(record.text ?? '')) {
    todos.push(todoFrom({ ...base, messageId: record.id, text: record.text, sender: record.kind === 'notice' ? '群公告' : record.sender.name, sentAtMs }));
  }
  for (const [index, item] of (record.forwarded ?? []).entries()) {
    if (!isNotice(item.text)) continue;
    // Relative dates ("明天") belong to when the forwarded message was first sent.
    const itemMs = Date.parse(item.time);
    todos.push(todoFrom({ ...base, messageId: `${record.id}#${index + 1}`, text: item.text, sender: item.sender || record.sender.name,
      sentAtMs: Number.isFinite(itemMs) ? itemMs : sentAtMs }));
  }
  return todos;
}

export function createCollector({ config: initialConfig, outbox, todos = null, webhook = null, log, now = () => Date.now() }) {
  let config = initialConfig;
  // The time zone and batching are fixed for the life of the process; the group list can change (reconfigure).
  const tz = config.timezone;
  let watched = config.groups.length ? new Set(config.groups) : null;
  const isWatched = groupId => !watched || watched.has(groupId);
  const groups = new Map((outbox.read('groups.json', { groups: [] }).groups ?? []).map(group => [group.id, group]));
  const status = { state: 'starting', qq: '', since: isoInZone(now(), tz), lastMessageAt: null, savedSinceStart: 0, todosSinceStart: 0,
    watching: watched ? [...watched] : 'all' };
  let writeTimer = null;

  function writeSoon() {
    if (writeTimer) return;
    writeTimer = setTimeout(writeNow, 1000);
    writeTimer.unref?.();
  }
  function writeNow() {
    clearTimeout(writeTimer);
    writeTimer = null;
    const list = [...groups.values()].sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || a.id.localeCompare(b.id));
    outbox.write('groups.json', { updatedAt: isoInZone(now(), tz), groups: list });
    outbox.write('status.json', { ...status, updatedAt: isoInZone(now(), tz) });
  }

  function setState(state, extra = {}) {
    Object.assign(status, extra, { state, since: isoInZone(now(), tz) });
    writeNow();
  }

  function groupEntry(groupId) {
    const group = groups.get(groupId) ?? { id: groupId, name: '', memberCount: null, watched: isWatched(groupId), messages: 0, lastMessageAt: null };
    group.watched = isWatched(groupId);
    groups.set(groupId, group);
    return group;
  }

  const batcher = webhook && createBatcher({
    idleMs: config.batch.idleSeconds * 1000,
    maxWaitMs: config.batch.maxWaitSeconds * 1000,
    maxMessages: config.batch.maxMessages,
    onFlush: (groupId, messages) => webhook({ type: 'qq.group_messages', group: messages.at(-1).group, messages }),
    onError: (error, groupId) => log.warn(`群 ${groupId} 推送失败（消息已写入文件）：${error.message}`),
  });

  // Writes a line for Muse and records the todos it yields.
  function save(record, ms) {
    outbox.append(record, ms);
    status.lastMessageAt = record.time;
    batcher?.push(record.group.id, record);
    if (!todos) return;
    for (const todo of todosForRecord(record, config)) {
      if (!todos.add(todo)) continue;
      status.todosSinceStart += 1;
      log.info(`待办 [${todo.group_name}] ${todo.title.slice(0, 60)} | 截止 ${todo.due || '未识别'}`);
    }
  }

  // QQ's own list of joined groups: fills groups.json before any message arrives, which is what `groups` prints.
  function handleGroupList(list) {
    for (const item of list) {
      const group = groupEntry(item.id);
      group.name = item.name || group.name;
      if (Number.isInteger(item.memberCount)) group.memberCount = item.memberCount;
    }
    writeSoon();
  }

  function handleMessage(event) {
    const ms = event.msg.time * 1000;
    const { id: groupId } = event.group;
    // QQ can deliver a message twice (offline sync, reconnects): count and save each one once.
    const key = `${groupId}:${event.msg.id}`;
    if (outbox.hasSeen(key)) return;
    outbox.markSeen(key);
    const group = groupEntry(groupId);
    group.name = event.group.name || group.name;
    group.messages += 1;
    group.lastMessageAt = isoInZone(ms, tz);
    writeSoon();

    if (!group.watched || (event.from_self && config.ignoreSelf)) return;
    if (now() - ms > config.maxAgeMinutes * 60000) return;

    const images = [];
    for (const [index, image] of (event.images ?? []).entries()) {
      try { images.push(outbox.copyImage(image.path, ms, `${groupId}_${event.msg.id}_${index + 1}`)); }
      catch (error) { log.warn(`图片没能保存（${groupId}:${event.msg.id}）：${error.message}`); }
    }
    const record = {
      id: key,
      time: isoInZone(ms, tz),
      group: { id: groupId, name: group.name },
      sender: { id: event.sender.id, name: event.sender.name },
      text: event.text,
      atMe: event.at_me,
      atAll: event.at_all,
      ...(event.from_self ? { fromSelf: true } : {}),
      ...(event.forwarded?.length ? { forwarded: event.forwarded.map(item => ({ sender: item.sender, time: item.time ? isoInZone(item.time * 1000, tz) : null, text: item.text })) } : {}),
      ...(images.length ? { images } : {}),
    };
    status.savedSinceStart += 1;
    save(record, ms);
    log.debug(`[${group.name || groupId}] ${record.sender.name}: ${record.text.slice(0, 60)}`);
  }

  function handleNotice(event) {
    const groupId = event.group.id;
    const key = `${groupId}:notice:${event.notice.id}`;
    if (!isWatched(groupId) || outbox.hasSeen(key)) return;
    outbox.markSeen(key);
    const ms = (event.notice.time || Math.floor(now() / 1000)) * 1000;
    if (now() - ms > config.noticeMaxAgeDays * 86400000) return;
    const group = groupEntry(groupId);
    group.name = event.group.name || group.name;
    save({
      kind: 'notice',
      id: key,
      time: isoInZone(ms, tz),
      group: { id: groupId, name: group.name },
      sender: { id: event.notice.sender_id, name: '群公告' },
      text: event.notice.text,
      ...(event.notice.images ? { imageCount: event.notice.images } : {}),
    }, ms);
    log.info(`群公告 [${group.name || groupId}] ${event.notice.text.slice(0, 60)}`);
  }

  function handleRecall(event) {
    const groupId = event.group.id;
    const key = `${groupId}:${event.msg.id}`;
    if (!isWatched(groupId) || outbox.hasSeen(`recall:${key}`)) return;
    outbox.markSeen(`recall:${key}`);
    const ms = (event.time || Math.floor(now() / 1000)) * 1000;
    const record = { kind: 'recall', id: key, time: isoInZone(ms, tz), group: { id: groupId, name: groups.get(groupId)?.name ?? '' } };
    outbox.append(record, ms);
    batcher?.push(groupId, record);
    const marked = todos?.markRecalled(key, new Date(ms).toISOString()) ?? 0;
    if (marked) log.info(`撤回 [${record.group.name || groupId}] ${key}：${marked} 条待办标记为已撤回`);
  }

  function handle(event) {
    if (event.type === 'group_list') handleGroupList(event.groups ?? []);
    else if (event.type === 'group_message') handleMessage(event);
    else if (event.type === 'group_notice') handleNotice(event);
    else if (event.type === 'group_recall') handleRecall(event);
  }

  // A new config while running (`openmuse-qq watch` → SIGHUP): new group list, names and filters.
  function reconfigure(next) {
    config = next;
    watched = next.groups.length ? new Set(next.groups) : null;
    for (const group of groups.values()) group.watched = isWatched(group.id);
    status.watching = watched ? [...watched] : 'all';
    writeNow();
  }

  return {
    handle,
    setState,
    reconfigure,
    get pending() { return batcher?.pending ?? 0; },
    async close(finalState = 'stopped') {
      await batcher?.flushAll();
      outbox.flush();
      setState(finalState);
    },
  };
}
