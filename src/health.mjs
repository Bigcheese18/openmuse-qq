// `openmuse-qq health`: is the collector actually listening? For the AI assistant to run at every sync and alert
// the user when it is not, since a collector that stopped (kicked offline, waiting for a QR scan, crashed, out of
// disk) otherwise looks just like quiet groups.
// Levels: ok; warn (worth a look: no message for hours, little disk left, no sign of life for a while);
// fail (not listening: not running, offline, waiting to log in, almost no disk left).
import { readdirSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './outbox.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;

// Total size of the files under `dir` (0 when it does not exist).
function sizeOf(dir) {
  let total = 0;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += sizeOf(path);
    else if (entry.isFile()) { try { total += statSync(path).size; } catch { /* removed meanwhile */ } }
  }
  return total;
}

export const formatBytes = bytes => (bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : bytes >= MB ? `${Math.round(bytes / MB)} MB` : `${Math.round(bytes / 1024)} KB`);

export function formatAge(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}` : `${Math.floor(hours / 24)} 天`;
}

// `isRunning(pid)` says whether that pid is a running `openmuse-qq start`.
export function checkHealth({ dataDir, isRunning, now = Date.now(), quietHours = 8, idleMinutes = 20 }) {
  const status = readJson(join(dataDir, 'status.json'), null);
  const groups = readJson(join(dataDir, 'groups.json'), { groups: [] }).groups ?? [];
  const problems = [];
  const fail = text => problems.push({ level: 'fail', text });
  const warn = text => problems.push({ level: 'warn', text });

  const pid = Number.isInteger(status?.pid) ? status.pid : null;
  const running = pid !== null && isRunning(pid);
  const state = status?.state ?? null;
  if (!status) fail('还没有运行过（没有 status.json）：先 start 并扫码登录');
  else if (!running) fail(`程序没有在运行${state === 'offline' ? '：QQ 被踢下线后停止了，需要重新扫码登录' : state === 'online' ? '（status.json 还停在 online，进程已经不在了，可能被强行结束）' : ''}`);
  else if (state === 'waiting_login') fail('QQ 在等待登录：保存的登录失效了，需要重新扫码（node src/main.mjs qr 截屏取二维码，或用 VNC）');
  else if (state === 'starting') warn('程序正在启动');
  else if (state !== 'online') fail(`QQ 状态是 ${state}`);

  // The running program writes status.json at least every few minutes; silence means it is stuck.
  const updatedMs = Date.parse(status?.updatedAt);
  if (running && Number.isFinite(updatedMs) && now - updatedMs > idleMinutes * 60000) {
    warn(`程序在运行，但 ${formatAge(now - updatedMs)}没有动静（status.json 没有更新），可能卡住了`);
  }

  const watched = groups.filter(group => group.watched);
  const latest = watched.map(group => ({ group, ms: Date.parse(group.lastMessageAt) })).filter(item => Number.isFinite(item.ms))
    .sort((a, b) => b.ms - a.ms)[0] ?? null;
  if (running && state === 'online' && watched.length) {
    if (!latest) warn('读取的群还没有收到过任何消息');
    else if (now - latest.ms > quietHours * 3600000) warn(`读取的 ${watched.length} 个群已经 ${formatAge(now - latest.ms)}没有新消息，确认一下 QQ 是否还在正常接收`);
  }

  const data = { messages: sizeOf(join(dataDir, 'messages')), images: sizeOf(join(dataDir, 'images')), files: sizeOf(join(dataDir, 'files')) };
  let disk = null;
  try {
    const fs = statfsSync(dataDir);
    disk = { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
  } catch { /* no data directory yet */ }
  if (disk) {
    if (disk.free < 500 * MB) fail(`磁盘只剩 ${formatBytes(disk.free)}：消息可能写不进去了，删掉旧文件或调小 keepDays / mediaKeepDays`);
    else if (disk.free < 2 * GB || disk.free < disk.total * 0.05) warn(`磁盘只剩 ${formatBytes(disk.free)}，考虑调小 mediaKeepDays`);
  }

  const level = problems.some(problem => problem.level === 'fail') ? 'fail' : problems.length ? 'warn' : 'ok';
  return {
    level,
    problems,
    running,
    pid,
    state,
    qq: status?.qq || null,
    since: status?.since ?? null,
    watching: status?.watching ?? null,
    groups: { known: groups.length, watched: watched.length },
    lastMessage: latest ? { at: latest.group.lastMessageAt, group: latest.group.name || latest.group.id, minutesAgo: Math.round((now - latest.ms) / 60000) } : null,
    backfilledSinceStart: status?.backfilledSinceStart ?? 0,
    updatedAt: status?.updatedAt ?? null,
    disk: disk ? { ...disk, data } : { data },
  };
}

export function renderHealth(report, now = Date.now()) {
  const word = { ok: '正常', warn: '需要注意', fail: '有问题' }[report.level];
  const watching = report.watching === 'all' ? `读取所有群（已知 ${report.groups.known} 个）` : Array.isArray(report.watching) ? `读取 ${report.watching.length} 个群` : '';
  const sinceMs = Date.parse(report.since);
  const lines = [
    `状态：${word}`,
    `- 程序：${report.running ? `在运行（PID ${report.pid}）` : '没有在运行'}`,
    `- QQ：${report.state ?? '未知'}${report.qq ? `（${report.qq}）` : ''}${Number.isFinite(sinceMs) ? `，${formatAge(now - sinceMs)}前进入这个状态` : ''}${watching ? `，${watching}` : ''}`,
    `- 最后一条消息：${report.lastMessage ? `${formatAge(report.lastMessage.minutesAgo * 60000)}前（${report.lastMessage.group}）` : '没有'}`,
    `- 本次启动以来补收：${report.backfilledSinceStart} 条`,
    `- 磁盘：数据 ${formatBytes(report.disk.data.messages + report.disk.data.images + report.disk.data.files)}`
      + `（消息 ${formatBytes(report.disk.data.messages)}，图片 ${formatBytes(report.disk.data.images)}，文件 ${formatBytes(report.disk.data.files)}）`
      + `${report.disk.free !== undefined ? `，剩余 ${formatBytes(report.disk.free)}` : ''}`,
  ];
  if (report.problems.length) lines.push('问题：', ...report.problems.map(problem => `- ${problem.level === 'fail' ? '[有问题]' : '[注意]'} ${problem.text}`));
  return lines.join('\n');
}
