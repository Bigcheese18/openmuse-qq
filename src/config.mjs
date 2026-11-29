import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const defaults = {
  qqRoot: '',
  // Decides the date in messages/YYYY-MM-DD.jsonl and the offset written into each message's time.
  timezone: 'Asia/Shanghai',
  // Groups to save: QQ numbers, or { "id": 123, "name": "模电群" } (the name then wins in todos.json).
  // Empty = every group the account is in.
  groups: [],
  // A separate JSON file holding the list in the same form (config/groups.example.json); merged with `groups`.
  groupsFile: '',
  ignoreSelf: true,
  // Offline sync replays missed messages when QQ starts; older than this are skipped.
  // 24 hours covers a machine that sleeps on a schedule and catches up when it wakes.
  maxAgeMinutes: 1440,
  // After login, and after the machine was suspended, fetch each watched group's history for the time it was away
  // (at most maxAgeMinutes): QQ's own catch-up may give a busy group only its latest messages.
  backfill: true,
  // messages/*.jsonl, images/<day>/ and files/<day>/ older than this many days are deleted.
  keepDays: 30,
  // Days to keep images/ and files/ when that should be shorter than keepDays (they take most of the disk, and the
  // assistant reads them at the next sync). 0 = keepDays.
  mediaKeepDays: 0,
  // Extra work for watched groups only: expand merged forwards; download photos (not stickers, not under imageMinKB),
  // announcement pictures and files (up to fileMaxMB each) for Muse to look at and read;
  // poll group announcements every noticePollMinutes (0 = off).
  expandForwards: true,
  downloadImages: true,
  imageMinKB: 10,
  downloadFiles: true,
  fileMaxMB: 30,
  noticePollMinutes: 30,
  // Announcements published longer ago than this are not recorded (the first poll returns the latest 20).
  noticeMaxAgeDays: 14,
  // Only used for the webhook: messages of one group are pushed together.
  batch: { idleSeconds: 90, maxWaitSeconds: 600, maxMessages: 40 },
  webhook: { url: '', token: '', secret: '' },
};

const fail = message => { throw new Error('配置错误：' + message); };
const int = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) fail(`${name} 必须是 ${min}..${max} 的整数`);
  return value;
};
const bool = (value, name) => { if (typeof value !== 'boolean') fail(`${name} 必须是 true/false`); return value; };
const text = (value, name) => {
  if (typeof value !== 'string' || value.length > 2048 || /[\0\r\n]/.test(value)) fail(`${name} 格式无效`);
  return value.trim();
};

export function validateConfig(raw = {}, env = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('顶层必须是 JSON 对象');
  const known = new Set(Object.keys(defaults));
  for (const key of Object.keys(raw)) if (!known.has(key) && !key.startsWith('_')) fail(`未知字段 ${key}`);
  const batch = { ...defaults.batch, ...(raw.batch ?? {}) };
  const webhook = { ...defaults.webhook, ...(raw.webhook ?? {}) };
  const timezone = raw.timezone ?? defaults.timezone;
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }); } catch { fail('timezone 不是有效的 IANA 时区'); }
  const groups = raw.groups ?? defaults.groups;
  if (!Array.isArray(groups) || groups.length > 2000) fail('groups 必须是群号或 { id, name } 的数组');
  const groupNames = {};
  const config = {
    qqRoot: text(env.OPENMUSE_QQ_ROOT ?? raw.qqRoot ?? defaults.qqRoot, 'qqRoot'),
    timezone,
    groups: [...new Set(groups.map(entry => {
      const id = String(entry !== null && typeof entry === 'object' ? entry.id : entry);
      if (!/^[1-9]\d{4,11}$/.test(id)) fail(`群号 ${id} 无效`);
      if (typeof entry?.name === 'string' && entry.name.trim()) groupNames[id] = entry.name.trim();
      return id;
    }))],
    groupNames,
    groupsFile: text(raw.groupsFile ?? defaults.groupsFile, 'groupsFile'),
    ignoreSelf: bool(raw.ignoreSelf ?? defaults.ignoreSelf, 'ignoreSelf'),
    maxAgeMinutes: int(raw.maxAgeMinutes ?? defaults.maxAgeMinutes, 'maxAgeMinutes', 1, 7 * 24 * 60),
    backfill: bool(raw.backfill ?? defaults.backfill, 'backfill'),
    keepDays: int(raw.keepDays ?? defaults.keepDays, 'keepDays', 1, 3650),
    mediaKeepDays: int(raw.mediaKeepDays ?? defaults.mediaKeepDays, 'mediaKeepDays', 0, 3650),
    expandForwards: bool(raw.expandForwards ?? defaults.expandForwards, 'expandForwards'),
    downloadImages: bool(raw.downloadImages ?? defaults.downloadImages, 'downloadImages'),
    imageMinKB: int(raw.imageMinKB ?? defaults.imageMinKB, 'imageMinKB', 0, 100 * 1024),
    downloadFiles: bool(raw.downloadFiles ?? defaults.downloadFiles, 'downloadFiles'),
    fileMaxMB: int(raw.fileMaxMB ?? defaults.fileMaxMB, 'fileMaxMB', 1, 2048),
    noticePollMinutes: int(raw.noticePollMinutes ?? defaults.noticePollMinutes, 'noticePollMinutes', 0, 24 * 60),
    noticeMaxAgeDays: int(raw.noticeMaxAgeDays ?? defaults.noticeMaxAgeDays, 'noticeMaxAgeDays', 1, 3650),
    batch: {
      idleSeconds: int(batch.idleSeconds, 'batch.idleSeconds', 5, 3600),
      maxWaitSeconds: int(batch.maxWaitSeconds, 'batch.maxWaitSeconds', 10, 24 * 3600),
      maxMessages: int(batch.maxMessages, 'batch.maxMessages', 1, 500),
    },
    webhook: {
      url: text(env.OPENMUSE_WEBHOOK_URL ?? webhook.url, 'webhook.url'),
      // Secrets are better kept in the environment than in the config file.
      token: text(env.OPENMUSE_WEBHOOK_TOKEN ?? webhook.token, 'webhook.token'),
      secret: text(env.OPENMUSE_WEBHOOK_SECRET ?? webhook.secret, 'webhook.secret'),
    },
  };
  if (config.batch.idleSeconds > config.batch.maxWaitSeconds) fail('batch.idleSeconds 不能大于 batch.maxWaitSeconds');
  if (config.webhook.url) {
    let url;
    try { url = new URL(config.webhook.url); } catch { fail('webhook.url 不是有效 URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('webhook.url 需为 http(s)://，且不能带账号密码');
  }
  return config;
}

// What the in-QQ receiver fetches, and for which groups (empty list = all). Sent at start and on every reload,
// so every field here must pass validOptions in native/session.cjs.
export const receiverOptions = config => ({ watch: config.groups, forwards: config.expandForwards, images: config.downloadImages,
  imageMinBytes: config.imageMinKB * 1024, files: config.downloadFiles, fileMaxBytes: config.fileMaxMB * 1024 * 1024,
  noticePollMinutes: config.noticePollMinutes, backfill: config.backfill, backfillMinutes: config.maxAgeMinutes });

export function loadConfig(path, env = process.env) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`读取配置 ${path} 失败：${error.message}`);
  }
  // OPENMUSE_GROUPS_FILE is relative to the working directory, groupsFile to the config file.
  const groupsFile = env.OPENMUSE_GROUPS_FILE ? resolve(env.OPENMUSE_GROUPS_FILE) : raw.groupsFile ? resolve(dirname(path), raw.groupsFile) : '';
  if (groupsFile) {
    let list;
    try { list = JSON.parse(readFileSync(groupsFile, 'utf8')); } catch (error) { throw new Error(`读取群列表 ${groupsFile} 失败：${error.message}`); }
    if (!Array.isArray(list)) throw new Error(`群列表 ${groupsFile} 必须是数组，格式见 config/groups.example.json`);
    raw = { ...raw, groups: [...(raw.groups ?? []), ...list], groupsFile };
  }
  return validateConfig(raw, env);
}
