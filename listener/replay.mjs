// 一次性回放：把 OpenQQ 启动日志里的群消息 JSON 行喂给待办抽取，
// 生成/追加到 todos.json。用于刚部署完、想把登录前已有的群消息也抽成待办。
//
// 用法：node replay.mjs [日志文件路径]
//   日志默认是 OpenQQ 启动时输出的 openqq-start.log（里面混着 OneBot 事件 JSON 行）。
//   环境变量 DATA_DIR / GROUPS_FILE 和 listener.mjs 相同。
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { textOf, extractDue, NOTICE_RE, AD_RE } from "./lib/extract.mjs";

const DATA_DIR = process.env.DATA_DIR || "./data";
const GROUPS_FILE = process.env.GROUPS_FILE || "./groups.json";
const LOG = process.argv[2] || "./openqq-start.log";
const TODO_FILE = `${DATA_DIR}/todos.json`;

mkdirSync(DATA_DIR, { recursive: true });

let ALLOWED_GROUPS = new Set();
let GROUP_NAMES = new Map();
try {
  const groups = JSON.parse(readFileSync(GROUPS_FILE, "utf8"));
  for (const g of groups) {
    ALLOWED_GROUPS.add(g.id);
    GROUP_NAMES.set(g.id, g.name || String(g.id));
  }
} catch {
  console.error(`[replay] 读不到 ${GROUPS_FILE}：先复制 groups.example.json 改成 groups.json，填上要监听的群号`);
  process.exit(1);
}

let todos = [];
if (existsSync(TODO_FILE)) { try { todos = JSON.parse(readFileSync(TODO_FILE, "utf8")); } catch {} }
const seen = new Set(todos.map(t => t.message_id));

const lines = readFileSync(LOG, "utf8").split("\n");
let scanned = 0, added = 0;
for (const line of lines) {
  if (!line.startsWith("{")) continue;
  let ev; try { ev = JSON.parse(line); } catch { continue; }
  if (ev.post_type !== "message" || ev.message_type !== "group") continue;
  if (!ALLOWED_GROUPS.has(ev.group_id)) continue;
  scanned++;
  const text = textOf(ev).trim();
  if (!text || !NOTICE_RE.test(text) || AD_RE.test(text) || seen.has(ev.message_id)) continue;
  seen.add(ev.message_id);
  const { due, label } = extractDue(text, ev.time * 1000);
  todos.push({
    message_id: ev.message_id,
    title: text.replace(/\s+/g, " ").slice(0, 100),
    group_id: ev.group_id,
    group_name: GROUP_NAMES.get(ev.group_id) || String(ev.group_id),
    sender: ev.sender?.card || ev.sender?.nickname || String(ev.user_id),
    due, due_label: label,
    created_at: new Date(ev.time * 1000).toISOString(),
  });
  added++;
}

writeFileSync(TODO_FILE, JSON.stringify(todos, null, 2));
console.log(`scanned ${scanned} group messages, added ${added} todos, total ${todos.length}`);
