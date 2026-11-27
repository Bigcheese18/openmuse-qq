import { readFileSync } from 'node:fs';

export const defaults = {
  qqRoot: '',
  timezone: 'Asia/Shanghai',
  // QQ group numbers to watch. Empty = every group the account is in.
  groups: [],
  ignoreSelf: true,
  // Names this account goes by in the groups, so "小明你来弄一下" counts as "我" without an @.
  myNames: [],
  // Offline sync replays missed messages when QQ starts; older than this are skipped.
  maxAgeMinutes: 720,
  // Only keep todos the model marks as concerning this account (@me, named, or addressed to everyone).
  onlyForMe: false,
  batch: { idleSeconds: 90, maxWaitSeconds: 600, maxMessages: 40, contextMessages: 10 },
  prefilter: { enabled: true, keywords: [] },
  claude: { model: 'claude-opus-5-5', effort: 'medium', fallbacks: true },
  webhook: { url: '', token: '', secret: '' },
};

const fail = message => { throw new Error('配置错误：' + message); };
const int = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) fail(`${name} 必须是 ${min}..${max} 的整数`);
  return value;
};
const bool = (value, name) => { if (typeof value !== 'boolean') fail(`${name} 必须是 true/false`); return value; };
const text = (value, name, pattern = /^[^\0\r\n]*$/) => {
  if (typeof value !== 'string' || value.length > 2048 || !pattern.test(value)) fail(`${name} 格式无效`);
  return value.trim();
};

export function validateConfig(raw = {}, env = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('顶层必须是 JSON 对象');
  const known = new Set(Object.keys(defaults));
  for (const key of Object.keys(raw)) if (!known.has(key) && !key.startsWith('_')) fail(`未知字段 ${key}`);
  const pick = (key, sub) => ({ ...defaults[key], ...(sub ?? {}) });
  const batch = pick('batch', raw.batch);
  const prefilter = pick('prefilter', raw.prefilter);
  const claude = pick('claude', raw.claude);
  const webhook = pick('webhook', raw.webhook);
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: raw.timezone ?? defaults.timezone }); } catch { fail('timezone 不是有效的 IANA 时区'); }
  const groups = raw.groups ?? defaults.groups;
  if (!Array.isArray(groups) || groups.length > 500) fail('groups 必须是群号数组');
  const config = {
    qqRoot: text(env.OPENMUSE_QQ_ROOT ?? raw.qqRoot ?? defaults.qqRoot, 'qqRoot'),
    timezone: raw.timezone ?? defaults.timezone,
    groups: groups.map(value => {
      if (!/^[1-9]\d{4,11}$/.test(String(value))) fail(`群号 ${value} 无效`);
      return String(value);
    }),
    ignoreSelf: bool(raw.ignoreSelf ?? defaults.ignoreSelf, 'ignoreSelf'),
    myNames: (Array.isArray(raw.myNames ?? []) ? raw.myNames ?? [] : fail('myNames 必须是数组')).slice(0, 5)
      .map((name, i) => text(name, `myNames[${i}]`)).filter(Boolean),
    maxAgeMinutes: int(raw.maxAgeMinutes ?? defaults.maxAgeMinutes, 'maxAgeMinutes', 1, 7 * 24 * 60),
    onlyForMe: bool(raw.onlyForMe ?? defaults.onlyForMe, 'onlyForMe'),
    batch: {
      idleSeconds: int(batch.idleSeconds, 'batch.idleSeconds', 5, 3600),
      maxWaitSeconds: int(batch.maxWaitSeconds, 'batch.maxWaitSeconds', 10, 24 * 3600),
      maxMessages: int(batch.maxMessages, 'batch.maxMessages', 1, 200),
      contextMessages: int(batch.contextMessages, 'batch.contextMessages', 0, 50),
    },
    prefilter: {
      enabled: bool(prefilter.enabled, 'prefilter.enabled'),
      keywords: (Array.isArray(prefilter.keywords) ? prefilter.keywords : fail('prefilter.keywords 必须是数组'))
        .map((word, i) => text(word, `prefilter.keywords[${i}]`)).filter(Boolean),
    },
    claude: {
      model: text(env.OPENMUSE_CLAUDE_MODEL ?? claude.model, 'claude.model', /^[\w.:@/-]{1,100}$/),
      effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(claude.effort) ? claude.effort : fail('claude.effort 只能是 low/medium/high/xhigh/max'),
      fallbacks: bool(claude.fallbacks, 'claude.fallbacks'),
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
