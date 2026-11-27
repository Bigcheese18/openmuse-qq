#!/usr/bin/env node
// openmuse-qq: start QQ NT with the native hook; save group messages and notice todos where Muse can read them.
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { bootstrapInput, detectQQRoot, inspectQQ, isQQProcessRunning, probeNative, resolveLinuxWrapper, verifiedVersions } from './qq.mjs';
import { createNativeChannel } from './ipc.mjs';
import { createOutbox, dayInZone } from './outbox.mjs';
import { createWebhook } from './webhook.mjs';
import { createCollector, todosForRecord } from './collector.mjs';
import { createTodoFile } from './todos.mjs';
import { readNew, renderText } from './reader.mjs';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: process.env.OPENMUSE_CONFIG ?? join(projectDir, 'config', 'openmuse-qq.json') },
  data: { type: 'string', default: process.env.OPENMUSE_DATA_DIR ?? join(projectDir, 'data') },
  verbose: { type: 'boolean', default: process.env.OPENMUSE_VERBOSE === '1' },
  since: { type: 'string', default: '' },
  hours: { type: 'string', default: '24' },
  limit: { type: 'string', default: '500' },
  text: { type: 'boolean', default: false },
} });
const dataDir = resolve(values.data);

const stamp = () => new Date().toLocaleString('sv-SE', { hour12: false });
const log = {
  debug: message => { if (values.verbose) console.log(`${stamp()} [debug] ${message}`); },
  info: message => console.log(`${stamp()} [info] ${message}`),
  warn: message => console.warn(`${stamp()} [warn] ${message}`),
  error: message => console.error(`${stamp()} [error] ${message}`),
};

function checkQQ(config) {
  const root = config.qqRoot || detectQQRoot();
  if (!root) throw new Error('没找到 Linux QQ NT（默认 /opt/QQ），用 OPENMUSE_QQ_ROOT 或配置 qqRoot 指定');
  if (!existsSync(root)) throw new Error(`QQ 安装目录 ${root} 不存在，检查 OPENMUSE_QQ_ROOT / qqRoot`);
  const qq = inspectQQ(root);
  if (!qq.supported || qq.arch !== process.arch) {
    throw new Error(`QQ ${qq.version} 不兼容：架构 ${qq.arch ?? '未知'}（本机 ${process.arch}）${qq.missingExports.length ? `，缺少导出 ${qq.missingExports.join(', ')}` : ''}`);
  }
  return qq;
}

async function start(config) {
  const qq = checkQQ(config);
  const native = probeNative(projectDir);
  if (!native.ready) throw new Error(native.error);
  if (isQQProcessRunning()) throw new Error('QQ 已在运行：请先退出，openmuse-qq 需要在 QQ 加载原生模块前挂接');
  if (!qq.targetMatch) log.warn(`QQ ${qq.version} 未经实机验证（已验证：${verifiedVersions.join('、')}），如有异常看 ${join(dataDir, 'qq.log')}`);

  const outbox = createOutbox(dataDir, { timeZone: config.timezone, keepDays: config.keepDays });
  const todos = createTodoFile(join(dataDir, 'todos.json'));
  const collector = createCollector({ config, outbox, todos, webhook: createWebhook(config.webhook), log });
  const pruned = outbox.prune();
  if (pruned.length) log.info(`删除了 ${pruned.length} 个超过 ${config.keepDays} 天的消息文件`);
  const pruneTimer = setInterval(() => outbox.prune(), 6 * 3600 * 1000);
  pruneTimer.unref();

  const channel = await createNativeChannel();
  let qqPid = 0;
  let finish;
  const stopped = new Promise(resolve => { finish = resolve; });
  const startupTimer = setTimeout(() => finish({ code: 1, reason: '原生脚本 35 秒内没有连上，看上面的 native 日志和 qq.log' }), 35000);
  const onSignal = signal => finish({ code: 0, reason: `收到 ${signal}` });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  channel.events.on('connected', ({ pid }) => {
    clearTimeout(startupTimer);
    qqPid = pid;
    collector.setState('waiting_login');
    log.info(`已挂接 QQ（PID ${pid}），等待登录（首次登录要用 VNC 扫码，见 README 部署第 3 步）`);
  });
  channel.events.on('event', event => {
    switch (event.type) {
      case 'group_message':
      case 'group_list':
      case 'group_notice':
      case 'group_recall': collector.handle(event); break;
      case 'session_ready':
        collector.setState('online', { qq: String(event.self_id) });
        log.info(`QQ ${event.self_id} 已登录，开始保存${config.groups.length ? ` ${config.groups.length} 个群` : '所有群'}的消息到 ${join(dataDir, 'messages')}`);
        break;
      case 'sync_state': log.debug(event.syncing ? '正在同步离线消息' : '离线消息同步完成'); break;
      case 'offline': collector.setState('offline'); finish({ code: 3, reason: `QQ 被踢下线：${event.reason || '未知原因'}` }); break;
      case 'hook_error': log.error(`挂接失败（${event.stage}）：${event.error}`); break;
      case 'event_error': log.warn(`消息处理出错（${event.stage}）：${event.error}`); break;
      default: log.debug(`QQ 事件 ${event.type}`);
    }
  });
  channel.events.once('disconnected', () => finish({ code: 1, reason: 'QQ 已退出' }));
  channel.events.on('failure', error => finish({ code: 1, reason: `IPC 出错：${error.message}` }));

  mkdirSync(dataDir, { recursive: true });
  const qqLog = createWriteStream(join(dataDir, 'qq.log'), { flags: 'w' });
  qqLog.on('error', () => {});
  // The launcher adds --no-sandbox / --disable-gpu itself as root or in a container (OPENQQ_QQ_NO_SANDBOX=1 forces it).
  const driver = spawn(native.launcher, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  driver.once('error', error => finish({ code: 1, reason: `原生引导器启动失败：${error.message}` }));
  driver.once('exit', code => { if (code !== 0) finish({ code: 1, reason: `原生引导器退出（${code}），看上面的 native 日志` }); });
  driver.stdin.on('error', () => {});
  driver.stdin.write(bootstrapInput({ executable: qq.executable, wrapper: resolveLinuxWrapper(qq), dll: native.dll,
    payload: join(projectDir, 'native', 'session.cjs'), pipe: channel.path, token: channel.token,
    // What the in-QQ receiver fetches, and for which groups (empty list = all).
    options: { watch: config.groups, forwards: config.expandForwards, images: config.downloadImages, imageMinBytes: config.imageMinKB * 1024,
      noticePollMinutes: config.noticePollMinutes } }));
  // QQ inherits the launcher's stdio: keep all of it in data/qq.log, show only the bootstrap stages.
  for (const stream of [driver.stdout, driver.stderr]) {
    stream.on('data', chunk => { if (!qqLog.writableEnded) qqLog.write(chunk); });
    createInterface({ input: stream, crlfDelay: Infinity }).on('line', text => {
      if (text.startsWith('[OpenQQ/native] ')) log.info('native ' + text.slice(16));
    });
  }
  log.info(`启动 QQ ${qq.version}（${qq.root}）`);

  const { code, reason } = await stopped;
  clearTimeout(startupTimer);
  (code ? log.error : log.info)(`停止：${reason}`);
  process.removeListener('SIGINT', onSignal);
  process.removeListener('SIGTERM', onSignal);
  clearInterval(pruneTimer);
  // Every message is already on disk; this only finishes the webhook batches (bounded, so a dead endpoint cannot block shutdown).
  if (collector.pending) log.info(`推送剩余 ${collector.pending} 条消息…`);
  const finalState = code === 3 ? 'offline' : code ? 'failed' : 'stopped';
  await Promise.race([collector.close(finalState), new Promise(resolve => setTimeout(resolve, 30000).unref())]);
  driver.stdin.end();
  driver.stdout.destroy();
  driver.stderr.destroy();
  driver.unref();
  await channel.close();
  // QQ outlives the launcher; stop it so the next start can hook it again.
  if (qqPid) try { process.kill(qqPid, 'SIGTERM'); } catch { /* already gone */ }
  qqLog.end();
  return code;
}

// `groups`: the account's groups from groups.json (QQ pushes the list after login), to pick the ones to watch.
function printGroups() {
  const { groups = [] } = createOutbox(dataDir, { timeZone: 'UTC', keepDays: 3650 }).read('groups.json', {});
  if (!groups.length) throw new Error(`${join(dataDir, 'groups.json')} 还没有群：先 start 登录一次，QQ 推来群列表后再运行`);
  for (const g of groups) console.log(`${g.id} | ${g.name || '(未知群名)'} | ${g.memberCount ?? '?'}人 | ${g.watched ? '在收' : '不收'}`);
  console.log(`TOTAL ${groups.length}`);
}

// `replay [天数]`: run the todo rules again over saved messages (default: all files still kept) into todos.json.
// Same job as listener/replay.mjs; useful after changing the keywords in src/todo-rules.mjs.
function replay(config, days) {
  const dir = join(dataDir, 'messages');
  const since = days ? dayInZone(Date.now() - (days - 1) * 86400000, config.timezone) : '';
  const files = existsSync(dir) ? readdirSync(dir).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name >= since).sort() : [];
  const todos = createTodoFile(join(dataDir, 'todos.json'));
  let scanned = 0, added = 0;
  const recalls = [];
  for (const name of files) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.kind === 'recall') { recalls.push(record); continue; }
      scanned++;
      for (const todo of todosForRecord(record, config)) if (todos.add(todo)) added++;
    }
  }
  // Recalls come after the message they undo, so apply them once everything is in.
  for (const recall of recalls) todos.markRecalled(recall.id, new Date(Date.parse(recall.time)).toISOString());
  console.log(`scanned ${scanned} group messages in ${files.length} files, added ${added} todos, total ${todos.count}`);
}

// `new`: what Muse reads at each sync. JSON by default; --text gives one readable line per message and the cursor last.
function printNew(config) {
  const number = (value, name, min, max) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} 必须是 ${min}..${max} 的整数`);
    return n;
  };
  const result = readNew(dataDir, { since: values.since, hours: number(values.hours, 'hours', 1, 24 * 3650),
    limit: number(values.limit, 'limit', 1, 100000), timeZone: config.timezone });
  if (!values.text) { console.log(JSON.stringify(result)); return; }
  if (result.lines.length) console.log(renderText(result.lines));
  if (result.gap) console.log('# 注意：游标指向的文件已过期删除，从现存最早的文件读起，中间可能漏了消息');
  console.log(`# cursor=${result.cursor ?? ''} count=${result.count} more=${result.more}`);
}

const usage = `用法: openmuse-qq <命令>
  start          启动 QQ，群消息写到 <数据目录>/messages/YYYY-MM-DD.jsonl，通知类消息记到 <数据目录>/todos.json
  new [--since 游标] [--text]   读上次之后的所有新消息（含转发、图片、群公告、撤回）；不给游标就读最近 --hours 小时（默认 24）；
                 每次最多 --limit 条（默认 500），more=true 时带上新游标再读
  groups         列出这个号加入的群（群号 | 群名 | 人数 | 在收/不收），用来挑要收的群
  replay [天数]  按关键词规则把已保存的消息重新过一遍，补进 todos.json
  doctor         检查 QQ、原生引导器和配置
选项: --config <路径>  --data <目录>  --verbose（逐条打印收到的消息）`;

try {
  const command = positionals[0] ?? 'help';
  const config = loadConfig(values.config);
  if (command === 'start') process.exitCode = await start(config);
  else if (command === 'doctor') {
    let qq;
    try { qq = checkQQ(config); } catch (error) { qq = { error: error.message }; }
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, qq, native: probeNative(projectDir),
      qqRunning: isQQProcessRunning(), groups: config.groups.length ? config.groups : 'all', timezone: config.timezone,
      keepDays: config.keepDays, webhook: Boolean(config.webhook.url), dataDir }, null, 2));
  } else if (command === 'groups') printGroups();
  else if (command === 'new') printNew(config);
  else if (command === 'replay') {
    const days = positionals[1] === undefined ? 0 : Number(positionals[1]);
    if (!Number.isInteger(days) || days < 0) throw new Error('用法: openmuse-qq replay [天数]');
    replay(config, days);
  } else { console.log(usage); if (command !== 'help') process.exitCode = 2; }
} catch (error) {
  log.error(error.message);
  process.exitCode = 1;
}
