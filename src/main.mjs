#!/usr/bin/env node
// openmuse-qq: start QQ NT with the native hook; save group messages and notice todos where Muse can read them.
import { parseArgs } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, receiverOptions } from './config.mjs';
import { bootstrapInput, detectQQRoot, inspectQQ, isQQProcessRunning, probeNative, resolveLinuxWrapper, verifiedVersions } from './qq.mjs';
import { createNativeChannel } from './ipc.mjs';
import { createOutbox, dayInZone, isoInZone, writeJson } from './outbox.mjs';
import { createWebhook } from './webhook.mjs';
import { createCollector, todosForRecord } from './collector.mjs';
import { createTodoFile } from './todos.mjs';
import { readNew, renderText, withFileText } from './reader.mjs';
import { checkHealth, renderHealth } from './health.mjs';
import { parseKnown, renderReview, reviewTodos } from './review.mjs';
import { xwdToPng } from './screen.mjs';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: process.env.OPENMUSE_CONFIG ?? join(projectDir, 'config', 'openmuse-qq.json') },
  data: { type: 'string', default: process.env.OPENMUSE_DATA_DIR ?? join(projectDir, 'data') },
  verbose: { type: 'boolean', default: process.env.OPENMUSE_VERBOSE === '1' },
  since: { type: 'string', default: '' },
  hours: { type: 'string', default: '24' },
  limit: { type: 'string', default: '500' },
  settle: { type: 'string', default: '0' },
  text: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  all: { type: 'boolean', default: false },
  days: { type: 'string', default: '7' },
  known: { type: 'string', default: '' },
  'quiet-hours': { type: 'string', default: '8' },
  out: { type: 'string', default: '' },
  display: { type: 'string', default: process.env.DISPLAY || ':99' },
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

// The previous run's last sign of life, in seconds: catching up after login starts there. 0 before the first run.
function lastAlive(outbox) {
  const status = outbox.read('status.json', {});
  const times = [status.updatedAt, status.lastMessageAt].map(value => Date.parse(value)).filter(Number.isFinite);
  return times.length ? Math.floor(Math.max(...times) / 1000) : 0;
}

async function start(config) {
  const qq = checkQQ(config);
  const native = probeNative(projectDir);
  if (!native.ready) throw new Error(native.error);
  if (isQQProcessRunning()) throw new Error('QQ 已在运行：请先退出，openmuse-qq 需要在 QQ 加载原生模块前挂接');
  if (!qq.targetMatch) log.warn(`QQ ${qq.version} 未经实机验证（已验证：${verifiedVersions.join('、')}），如有异常看 ${join(dataDir, 'qq.log')}`);

  const outbox = createOutbox(dataDir, { timeZone: config.timezone, keepDays: config.keepDays, mediaKeepDays: config.mediaKeepDays });
  // Read before the new run writes status.json.
  const backfillFrom = lastAlive(outbox);
  const todos = createTodoFile(join(dataDir, 'todos.json'));
  const collector = createCollector({ config, outbox, todos, webhook: createWebhook(config.webhook), log });
  collector.setState('starting', { pid: process.pid });
  const pruned = outbox.prune();
  if (pruned.length) log.info(`删除了 ${pruned.length} 个超过 ${config.keepDays} 天的消息文件`);
  const pruneTimer = setInterval(() => outbox.prune(), 6 * 3600 * 1000);
  pruneTimer.unref();
  // status.json is rewritten at least every 5 minutes, so `health` can tell a stuck program from quiet groups.
  const heartbeatTimer = setInterval(() => collector.heartbeat(), 5 * 60 * 1000);
  heartbeatTimer.unref();

  const channel = await createNativeChannel();
  let qqPid = 0;
  let finish;
  const stopped = new Promise(resolve => { finish = resolve; });
  const startupTimer = setTimeout(() => finish({ code: 1, reason: '原生脚本 35 秒内没有连上，看上面的 native 日志和 qq.log' }), 35000);
  const onSignal = signal => finish({ code: 0, reason: `收到 ${signal}` });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  // `openmuse-qq watch` changed the group list: re-read the config and tell QQ, without restarting it.
  const onReload = () => {
    try {
      const next = loadConfig(values.config);
      collector.reconfigure(next);
      const live = channel.send({ type: 'options', options: receiverOptions(next) });
      log.info(`已重新读取配置：${next.groups.length ? `读取 ${next.groups.length} 个群` : '读取所有群'}${live ? '' : '（QQ 还没连上，连上后按新名单）'}`);
    } catch (error) { log.error(`重新读取配置失败，继续用原来的：${error.message}`); }
  };
  process.on('SIGHUP', onReload);

  channel.events.on('connected', ({ pid }) => {
    clearTimeout(startupTimer);
    qqPid = pid;
    collector.setState('waiting_login');
    log.info(`已挂接 QQ（PID ${pid}），等待登录（首次登录要扫码：node src/main.mjs qr 截屏，或用 VNC，见 docs/DEPLOY.md）`);
  });
  let backfilledBefore = 0;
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
      case 'backfill': {
        const saved = collector.backfilled - backfilledBefore;
        backfilledBefore = collector.backfilled;
        // Every number a reader needs to tell "nothing was missed" from "nothing could be fetched".
        log.info(`补收${event.reason === 'resume' ? '（机器恢复后）' : '（登录后）'}：${isoInZone(event.since * 1000, config.timezone)} 以来，`
          + `${event.mode === 'all' ? `读取所有群，共 ${event.groups} 个` : `读取名单 ${event.groups} 个群`}，`
          + `${event.failed ? `${event.failed} 个拉取失败（见上面的 group/history），` : '全部拉取成功，'}`
          + `QQ 返回 ${event.returned} 条历史，其中 ${event.messages} 条在这段时间内，${saved} 条之前没有收到、已补上`);
        break;
      }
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
    options: { ...receiverOptions(config), backfillFrom } }));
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
  process.removeListener('SIGHUP', onReload);
  clearInterval(pruneTimer);
  clearInterval(heartbeatTimer);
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
// Useful after changing the keywords in src/todo-rules.mjs.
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
      for (const todo of todosForRecord(record, config)) if (todos.take(todo)?.added) added++;
    }
  }
  // Recalls come after the message they undo, so apply them once everything is in.
  for (const recall of recalls) todos.markRecalled(recall.id, new Date(Date.parse(recall.time)).toISOString());
  console.log(`scanned ${scanned} group messages in ${files.length} files, added ${added} todos, total ${todos.count}`);
}

// `new`: what Muse reads at each sync. JSON by default; --text gives one readable line per message and the cursor last.
// Files come with the text inside them (extracted once, kept next to the file as <file>.txt).
function printNew(config) {
  const number = (value, name, min, max) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} 必须是 ${min}..${max} 的整数`);
    return n;
  };
  const result = readNew(dataDir, { since: values.since, hours: number(values.hours, 'hours', 1, 24 * 3650),
    limit: number(values.limit, 'limit', 1, 100000), settle: number(values.settle, 'settle', 0, 24 * 60), timeZone: config.timezone });
  result.lines = withFileText(result.lines, dataDir);
  if (!values.text) { console.log(JSON.stringify({ ...result, dir: dataDir })); return; }
  if (result.lines.length) console.log(renderText(result.lines, { dir: dataDir }));
  if (result.gap) console.log('# 注意：游标指向的文件已过期删除，从现存最早的文件读起，中间可能漏了消息');
  console.log(`# cursor=${result.cursor ?? ''} count=${result.count} more=${result.more}${result.held ? ` held=${result.held}` : ''}`);
}

const integer = (value, name, min, max) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} 必须是 ${min}..${max} 的整数`);
  return n;
};

// `health`: one verdict on whether the collector is listening, for the assistant to check at every sync.
// Exit code 0 正常, 1 需要注意, 2 有问题.
function printHealth() {
  const report = checkHealth({ dataDir, isRunning: runningStart, quietHours: integer(values['quiet-hours'], 'quiet-hours', 1, 24 * 30) });
  console.log(values.json ? JSON.stringify(report) : renderHealth(report));
  process.exitCode = { ok: 0, warn: 1, fail: 2 }[report.level];
}

// `review`: keyword-flagged messages of the last --days days that the space has no record of.
// --known: a file (or - for standard input) with the message ids the space has records for, deleted ones included.
function printReview(config) {
  const known = values.known === '-' ? readFileSync(0, 'utf8') : values.known ? readFileSync(resolve(values.known), 'utf8') : '';
  const result = reviewTodos(createTodoFile(join(dataDir, 'todos.json')).all(), { days: integer(values.days, 'days', 1, 3650), known: parseKnown(known) });
  console.log(values.json ? JSON.stringify(result) : renderReview(result, config.timezone));
}

const onPath = command => (process.env.PATH ?? '').split(':').some(dir => dir && existsSync(join(dir, command)));

// Is `pid` an `openmuse-qq start` of ours (and not some other process that reused the number)?
function runningStart(pid) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return args.includes('start') && args.some(arg => arg.endsWith('src/main.mjs'));
  } catch { return false; }
}

// `watch [群号…] [--all]`: which groups to read. Writes the list where it already lives (the groups file, or `groups`
// in the config file) and tells a running `start` to switch at once, without restarting QQ.
// An empty list means every group, in either place.
function watchGroups(config, ids) {
  const outbox = createOutbox(dataDir, { timeZone: config.timezone, keepDays: 3650 });
  const known = new Map((outbox.read('groups.json', {}).groups ?? []).map(group => [group.id, group.name]));
  const nameOf = id => config.groupNames[id] || known.get(id) || '';
  if (!ids.length && !values.all) {
    if (!config.groups.length) { console.log('当前读取所有群'); return; }
    console.log(`当前读取 ${config.groups.length} 个群：`);
    for (const id of config.groups) console.log(`${id} | ${nameOf(id) || '(未知群名)'}`);
    return;
  }
  if (ids.length && values.all) throw new Error('群号和 --all 只能选一个');
  for (const id of ids) if (!/^[1-9]\d{4,11}$/.test(id)) throw new Error(`群号 ${id} 无效`);
  const list = [...new Set(ids)];
  const configPath = resolve(values.config);
  let raw = {};
  try { raw = JSON.parse(readFileSync(configPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error(`读取配置 ${configPath} 失败：${error.message}`); }
  let target;
  if (config.groupsFile) {
    writeJson(config.groupsFile, values.all ? [] : list.map(id => ({ id: Number(id), ...(nameOf(id) ? { name: nameOf(id) } : {}) })));
    // Groups written into the config itself would still be merged in: the file is now the whole list.
    if (Array.isArray(raw.groups) && raw.groups.length) { raw.groups = []; writeJson(configPath, raw); }
    target = config.groupsFile;
  } else {
    raw.groups = values.all ? [] : list.map(id => (nameOf(id) ? { id: Number(id), name: nameOf(id) } : Number(id)));
    mkdirSync(dirname(configPath), { recursive: true });
    writeJson(configPath, raw);
    target = configPath;
  }
  const next = loadConfig(values.config);
  console.log(`已保存：${next.groups.length ? `读取 ${next.groups.length} 个群` : '读取所有群'}（写入 ${target}）`);
  const pid = outbox.read('status.json', {}).pid;
  if (Number.isInteger(pid) && runningStart(pid)) {
    process.kill(pid, 'SIGHUP');
    console.log(`正在运行的程序（PID ${pid}）已按新名单读取，QQ 不用重启`);
  } else console.log('没有正在运行的程序，下次启动时生效');
}

// `qr`: a PNG screenshot of the virtual display, to log in without VNC. While QQ waits for a login its window shows the
// QR code: the assistant fetches the file and shows it to the user, who scans it on their screen with the phone QQ camera.
function printQr() {
  const shot = spawnSync('xwd', ['-root', '-silent', '-display', values.display], { maxBuffer: 256 * 1024 * 1024 });
  if (shot.error?.code === 'ENOENT') throw new Error('缺少 xwd：重新运行 scripts/install.sh，或 apt-get install x11-apps');
  if (shot.error) throw shot.error;
  if (shot.status !== 0) {
    throw new Error(`截屏失败（显示 ${values.display}）：${String(shot.stderr).trim() || `退出码 ${shot.status}`}。先用 scripts/service.sh start 启动`);
  }
  const out = resolve(values.out || join(dataDir, 'qr.png'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, xwdToPng(shot.stdout));
  const state = createOutbox(dataDir, { timeZone: 'UTC', keepDays: 3650 }).read('status.json', {}).state ?? 'unknown';
  const hint = state === 'online' ? '（已经登录，不用扫码）'
    : state === 'waiting_login' ? '（等待扫码：二维码约 2 分钟过期，过期后 scripts/service.sh restart 再截一次）' : '';
  console.log(out);
  console.log(`# state=${state}${hint}`);
}

const usage = `用法: openmuse-qq <命令>
  start          启动 QQ，群消息写到 <数据目录>/messages/YYYY-MM-DD.jsonl（图片、文件在 images/、files/），通知类消息记到 <数据目录>/todos.json
  new [--since 游标] [--text]   读上次之后的所有新消息（含转发、图片、文件及其文字、群公告、撤回）；不给游标就读最近 --hours 小时（默认 24）；
                 每次最多 --limit 条（默认 500），more=true 时带上新游标再读；
                 --settle 分钟：最近这几分钟的消息，以及同一个人和它们相隔不到这几分钟的连发，留到下次再读（建议 10）
  groups         列出这个号加入的群（群号 | 群名 | 人数 | 在收/不收），用来挑要收的群
  health         检查是否在正常接收：程序在不在跑、QQ 是否在线、多久没有新消息、磁盘还剩多少；退出码 0 正常、1 需要注意、2 有问题（--json 输出 JSON，
                 --quiet-hours 小时数：多久没有新消息算异常，默认 8）
  review [--days 7] [--known 文件|-]   关键词规则挑出、但空间里没有记录的消息（--known 给出空间里已有记录的消息 id，每行一个或 JSON 数组）
  watch [群号…]  设定读取哪些群（列出全部要读的群号；--all 读所有群；不带参数显示当前名单），正在运行时立即生效
  replay [天数]  按关键词规则把已保存的消息重新过一遍，补进 todos.json
  qr [--out 文件]  截一张虚拟屏幕的图（默认 <数据目录>/qr.png），不开 VNC 也能扫码登录：把图显示在屏幕上，用手机 QQ 的摄像头扫；
                 --display 指定显示（默认 $DISPLAY，没有时 :99）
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
      keepDays: config.keepDays, webhook: Boolean(config.webhook.url), dataDir,
      // What reads the text of PDF and old Office files (Word/Excel/PowerPoint zip files need nothing).
      fileText: Object.fromEntries(['pdftotext', 'catdoc', 'xls2csv', 'catppt', 'soffice'].map(tool => [tool, onPath(tool)])) }, null, 2));
  } else if (command === 'groups') printGroups();
  else if (command === 'new') printNew(config);
  else if (command === 'health') printHealth();
  else if (command === 'review') printReview(config);
  else if (command === 'watch') watchGroups(config, positionals.slice(1));
  else if (command === 'qr') printQr();
  else if (command === 'replay') {
    const days = positionals[1] === undefined ? 0 : Number(positionals[1]);
    if (!Number.isInteger(days) || days < 0) throw new Error('用法: openmuse-qq replay [天数]');
    replay(config, days);
  } else { console.log(usage); if (command !== 'help') process.exitCode = 2; }
} catch (error) {
  log.error(error.message);
  process.exitCode = 1;
}
