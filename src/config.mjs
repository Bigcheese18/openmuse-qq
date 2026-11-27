import { readFileSync } from 'node:fs';

export const defaults = {
  qqRoot: '',
  // Decides the date in messages/YYYY-MM-DD.jsonl and the offset written into each message's time.
  timezone: 'Asia/Shanghai',
  // QQ group numbers to save. Empty = every group the account is in.
  groups: [],
  ignoreSelf: true,
  // Offline sync replays missed messages when QQ starts; older than this are skipped.
  maxAgeMinutes: 720,
  // messages/*.jsonl older than this many days are deleted.
  keepDays: 30,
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
  if (!Array.isArray(groups) || groups.length > 500) fail('groups 必须是群号数组');
  const config = {
    qqRoot: text(env.OPENMUSE_QQ_ROOT ?? raw.qqRoot ?? defaults.qqRoot, 'qqRoot'),
    timezone,
    groups: groups.map(value => {
      if (!/^[1-9]\d{4,11}$/.test(String(value))) fail(`群号 ${value} 无效`);
      return String(value);
    }),
    ignoreSelf: bool(raw.ignoreSelf ?? defaults.ignoreSelf, 'ignoreSelf'),
    maxAgeMinutes: int(raw.maxAgeMinutes ?? defaults.maxAgeMinutes, 'maxAgeMinutes', 1, 7 * 24 * 60),
    keepDays: int(raw.keepDays ?? defaults.keepDays, 'keepDays', 1, 3650),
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

export function loadConfig(path, env = process.env) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`读取配置 ${path} 失败：${error.message}`);
  }
  return validateConfig(raw, env);
}
