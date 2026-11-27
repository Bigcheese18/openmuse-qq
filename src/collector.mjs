// group_message events → filtered (watched groups, own messages, age, duplicates) →
//   messages/*.jsonl (every message), todos.json (notices, same format as listener/), groups.json, status.json,
//   and an optional webhook push batched per group.
import { createBatcher } from './batcher.mjs';
import { isoInZone } from './outbox.mjs';
import { isNotice, todoFrom } from './todo-rules.mjs';

// The todos.json record for a saved message. Also used by `replay`, so both give the same result.
export function todoForRecord(record, config) {
  return todoFrom({
    messageId: record.id,
    text: record.text,
    groupId: Number(record.group.id),
    groupName: config.groupNames[record.group.id] || record.group.name || record.group.id,
    sender: record.sender.name,
    sentAtMs: Date.parse(record.time),
    timeZone: config.timezone,
  });
}

export function createCollector({ config, outbox, todos = null, webhook = null, log, now = () => Date.now() }) {
  const tz = config.timezone;
  const watched = config.groups.length ? new Set(config.groups) : null;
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

  // QQ's own list of joined groups: fills groups.json before any message arrives, which is what `groups` prints.
  function handleGroupList(list) {
    for (const item of list) {
      const group = groupEntry(item.id);
      group.name = item.name || group.name;
      if (Number.isInteger(item.memberCount)) group.memberCount = item.memberCount;
    }
    writeSoon();
  }

  function handle(event) {
    if (event.type === 'group_list') { handleGroupList(event.groups ?? []); return; }
    if (event.type !== 'group_message') return;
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

    const record = {
      id: key,
      time: isoInZone(ms, tz),
      group: { id: groupId, name: group.name },
      sender: { id: event.sender.id, name: event.sender.name },
      text: event.text,
      atMe: event.at_me,
      atAll: event.at_all,
      ...(event.from_self ? { fromSelf: true } : {}),
    };
    outbox.append(record, ms);
    status.savedSinceStart += 1;
    status.lastMessageAt = record.time;
    batcher?.push(groupId, record);
    log.debug(`[${group.name || groupId}] ${record.sender.name}: ${record.text.slice(0, 60)}`);
    if (todos && isNotice(record.text)) {
      const todo = todoForRecord(record, config);
      if (todos.add(todo)) {
        status.todosSinceStart += 1;
        log.info(`待办 [${todo.group_name}] ${todo.title.slice(0, 60)} | 截止 ${todo.due || '未识别'}`);
      }
    }
  }

  return {
    handle,
    setState,
    get pending() { return batcher?.pending ?? 0; },
    async close(finalState = 'stopped') {
      await batcher?.flushAll();
      outbox.flush();
      setState(finalState);
    },
  };
}
