// group_message events → filtered, batched per group → prefilter → Claude (rules if Claude fails) → todos.json → webhook.
import { createBatcher } from './batcher.mjs';
import { isCandidate, ruleTodos } from './rules.mjs';
import { describeError } from './extract.mjs';

export function createPipeline({ config, store, extract, webhook, log, now = () => Date.now() }) {
  const self = { id: '', names: [...config.myNames] };
  const groupNames = new Map();
  // The last few already-processed messages per group, sent as context so replies like "好的我来" make sense.
  const history = new Map();
  const watched = config.groups.length ? new Set(config.groups) : null;

  function remember(groupId, messages) {
    const list = [...(history.get(groupId) ?? []), ...messages].slice(-config.batch.contextMessages);
    history.set(groupId, list);
  }

  async function processBatch(groupId, messages) {
    const context = history.get(groupId) ?? [];
    remember(groupId, messages);
    if (config.prefilter.enabled && !messages.some(message => isCandidate(message, config.prefilter.keywords))) {
      log.debug(`群 ${groupId}：${messages.length} 条消息未命中关键词，跳过`);
      return;
    }
    const group = { id: groupId, name: groupNames.get(groupId) ?? '' };
    let todos;
    let extractor = 'claude';
    try {
      if (!extract) throw new Error('未配置 Claude');
      ({ todos } = await extract({ group, self, messages, context, existing: store.openTitles(groupId),
        now: Math.floor(now() / 1000), timeZone: config.timezone }));
    } catch (error) {
      if (extract) log.warn(`群 ${groupId}：${describeError(error)}；改用关键词规则`);
      todos = ruleTodos(messages);
      extractor = 'rules';
    }
    if (config.onlyForMe) todos = todos.filter(todo => todo.for_me);
    const added = store.add(todos.map(todo => ({
      title: todo.title, assignee: todo.assignee, due: todo.due, dueText: todo.due_text, forMe: todo.for_me, group,
      sources: todo.source.map(index => messages[index - 1]).map(message => ({
        msgId: message.msg.id, time: new Date(message.msg.time * 1000).toISOString(),
        senderId: message.sender.id, senderName: message.sender.name, text: message.text,
      })),
      extractor,
    })));
    for (const todo of added) {
      log.info(`新待办 [${todo.id}] ${todo.title}${todo.assignee ? ` @${todo.assignee}` : ''}${todo.due || todo.dueText ? ` ⏰${todo.due || todo.dueText}` : ''}（${group.name || groupId}）`);
    }
    if (added.length && webhook) await webhook(added).catch(error => log.warn(error.message));
  }

  const batcher = createBatcher({
    idleMs: config.batch.idleSeconds * 1000,
    maxWaitMs: config.batch.maxWaitSeconds * 1000,
    maxMessages: config.batch.maxMessages,
    onFlush: processBatch,
    onError: (error, groupId) => log.error(`群 ${groupId} 处理失败：${error.message}`),
  });

  function handle(event) {
    if (event.type === 'session_ready') { self.id = String(event.self_id); return; }
    if (event.type !== 'group_message') return;
    if (event.self_id) self.id = String(event.self_id);
    const groupId = event.group.id;
    if (event.group.name) groupNames.set(groupId, event.group.name);
    if (event.from_self && event.sender.name && !self.names.includes(event.sender.name)) self.names = [...self.names, event.sender.name].slice(-5);
    if (watched && !watched.has(groupId)) return;
    if (event.from_self && config.ignoreSelf) return;
    const key = `${groupId}:${event.msg.id}`;
    if (store.hasSeen(key)) return;
    store.markSeen(key);
    if (now() / 1000 - event.msg.time > config.maxAgeMinutes * 60) return;
    batcher.push(groupId, event);
  }

  return {
    handle,
    get pending() { return batcher.pending; },
    async close() { await batcher.flushAll(); store.flush(); },
  };
}
