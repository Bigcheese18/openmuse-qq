#!/usr/bin/env node
// openmuse-qq: start QQ NT with the native hook, collect group messages, turn them into todos.
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { bootstrapInput, detectQQRoot, inspectQQ, isQQProcessRunning, probeNative, resolveLinuxWrapper, verifiedVersions } from './qq.mjs';
import { createNativeChannel } from './ipc.mjs';
import { createStore } from './store.mjs';
import { createExtractor, describeError } from './extract.mjs';
import { createWebhook } from './webhook.mjs';
import { createPipeline } from './pipeline.mjs';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  config: { type: 'string', default: process.env.OPENMUSE_CONFIG ?? join(projectDir, 'config', 'openmuse-qq.json') },
  data: { type: 'string', default: process.env.OPENMUSE_DATA_DIR ?? join(projectDir, 'data') },
  all: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  group: { type: 'string', default: '' },
  verbose: { type: 'boolean', default: process.env.OPENMUSE_VERBOSE === '1' },
} });
const dataDir = resolve(values.data);

const stamp = () => new Date().toLocaleString('sv-SE', { hour12: false });
const log = {
  debug: message => { if (values.verbose) console.log(`${stamp()} [debug] ${message}`); },
  info: message => console.log(`${stamp()} [info] ${message}`),
  warn: message => console.warn(`${stamp()} [warn] ${message}`),
  error: message => console.error(`${stamp()} [error] ${message}`),
};

function hasClaudeCredentials() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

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

  const store = createStore(dataDir);
  let extract = null;
  if (hasClaudeCredentials()) extract = createExtractor(config.claude);
  else log.warn('没有设置 ANTHROPIC_API_KEY：只用关键词规则抽取待办');
  const webhook = createWebhook(config.webhook);
  const pipeline = createPipeline({ config, store, extract, webhook, log });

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
    log.info(`已挂接 QQ（PID ${pid}），等待登录（首次登录要用 VNC 扫码，见 README 部署第 3 步）`);
  });
  channel.events.on('event', event => {
    switch (event.type) {
      case 'group_message': pipeline.handle(event); break;
      case 'session_ready':
        pipeline.handle(event);
        log.info(`QQ ${event.self_id} 已登录，开始监听${config.groups.length ? ` ${config.groups.length} 个群` : '所有群'}`);
        break;
      case 'sync_state': log.debug(event.syncing ? '正在同步离线消息' : '离线消息同步完成'); break;
      case 'offline': finish({ code: 3, reason: `QQ 被踢下线：${event.reason || '未知原因'}` }); break;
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
    payload: join(projectDir, 'native', 'session.cjs'), pipe: channel.path, token: channel.token }));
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
  // Messages already received still get processed (bounded, so a hung API call cannot block shutdown forever).
  if (pipeline.pending) log.info(`处理剩余 ${pipeline.pending} 条消息…`);
  await Promise.race([pipeline.close(), new Promise(resolve => setTimeout(resolve, 60000).unref())]);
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

function printTodos(todos) {
  if (values.json) { console.log(JSON.stringify(todos, null, 2)); return; }
  if (!todos.length) { console.log(values.all ? '还没有待办' : '没有未完成的待办'); return; }
  for (const todo of todos) {
    const mark = todo.status === 'done' ? '✔' : '○';
    const meta = [todo.assignee && `@${todo.assignee}`, (todo.due || todo.dueText) && `⏰ ${todo.due || todo.dueText}`, todo.group.name || todo.group.id].filter(Boolean);
    console.log(`${mark} [${todo.id}] ${todo.title}\n    ${meta.join(' · ')} · ${todo.createdAt.slice(0, 16).replace('T', ' ')}`);
  }
}

// `try <file>`: run the extractor over a pasted chat log ("名字: 内容" per line) without QQ, to check the key and the prompt.
async function tryExtract(config, file) {
  if (!hasClaudeCredentials()) throw new Error('先设置 ANTHROPIC_API_KEY');
  const input = readFileSync(file === '-' || !file ? 0 : file, 'utf8');
  const nowSeconds = Math.floor(Date.now() / 1000);
  const messages = input.split(/\r?\n/).map(text => text.trim()).filter(Boolean).map((text, index, all) => {
    const match = text.match(/^([^:：]{1,40})[:：]\s*(.+)$/);
    return { msg: { id: String(index + 1), time: nowSeconds - (all.length - index) * 60 }, sender: { id: '', name: match?.[1] ?? '某人' },
      text: match?.[2] ?? text, at_me: /@我/.test(text), at_all: /@全体/.test(text), from_self: false };
  });
  if (!messages.length) throw new Error('输入为空');
  const extract = createExtractor(config.claude);
  const result = await extract({ group: { id: '0', name: values.group || '测试群' }, self: { id: '0', names: ['我'] }, messages,
    now: nowSeconds, timeZone: config.timezone });
  console.log(JSON.stringify(result.todos, null, 2));
  log.info(`模型 ${result.model}；输入 ${result.usage?.input_tokens} tokens，输出 ${result.usage?.output_tokens} tokens`);
}

const usage = `用法: openmuse-qq <命令>
  start              启动 QQ 并开始收群消息、抽待办
  doctor             检查 QQ、原生引导器、Claude 配置
  todos [--all] [--json]   列出待办（默认只列未完成的）
  done <编号>        把待办标成已完成（reopen <编号> 取消）
  try [文件|-]       不启动 QQ，用一段"名字: 内容"聊天记录试跑 Claude 抽取
选项: --config <路径>  --data <目录>  --verbose`;

try {
  const command = positionals[0] ?? 'help';
  const config = loadConfig(values.config);
  if (command === 'start') process.exitCode = await start(config);
  else if (command === 'doctor') {
    let qq;
    try { qq = checkQQ(config); } catch (error) { qq = { error: error.message }; }
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, qq, native: probeNative(projectDir),
      qqRunning: isQQProcessRunning(), claude: { credentials: hasClaudeCredentials(), baseUrl: process.env.ANTHROPIC_BASE_URL ?? null, ...config.claude },
      groups: config.groups.length ? config.groups : 'all', webhook: Boolean(config.webhook.url), dataDir }, null, 2));
  } else if (command === 'todos') printTodos(createStore(dataDir).list({ all: values.all }));
  else if (command === 'done' || command === 'reopen') {
    if (positionals.length < 2) throw new Error(`用法: openmuse-qq ${command} <编号>`);
    const store = createStore(dataDir);
    for (const id of positionals.slice(1)) {
      const todo = store.setStatus(id, command === 'done' ? 'done' : 'open');
      console.log(`${command === 'done' ? '✔ 已完成' : '○ 已重新打开'} [${todo.id}] ${todo.title}`);
    }
  } else if (command === 'try') await tryExtract(config, positionals[1]);
  else { console.log(usage); if (command !== 'help') process.exitCode = 2; }
} catch (error) {
  log.error(describeError(error));
  process.exitCode = 1;
}
