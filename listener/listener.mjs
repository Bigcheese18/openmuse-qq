// QQ 群消息 -> 待办监听器
// 接 OpenQQ 的 OneBot 正向 WS，把群消息记到 messages.jsonl，
// 把带截止/作业/提交字眼的通知抽成待办写到 todos.json。
//
// 配置（环境变量，都有默认值）：
//   DATA_DIR      数据目录，默认 ./data
//   GROUPS_FILE   要监听的群列表，默认 ./groups.json（先按 groups.example.json 填）
//   OPENQQ_CONFIG OpenQQ 配置文件，默认 ../OpenQQ/config/openqq.json（读里面的 accessToken）
//   WS_URL        OpenQQ 正向 WS 地址，默认 ws://127.0.0.1:3001
//
// 用法：node listener.mjs
import WebSocket from "ws";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { textOf, extractDue, NOTICE_RE, AD_RE } from "./lib/extract.mjs";

const DATA_DIR = process.env.DATA_DIR || "./data";
const GROUPS_FILE = process.env.GROUPS_FILE || "./groups.json";
const OPENQQ_CONFIG = process.env.OPENQQ_CONFIG || "../OpenQQ/config/openqq.json";
const WS_URL = process.env.WS_URL || "ws://127.0.0.1:3001";
const MSG_LOG = `${DATA_DIR}/messages.jsonl`;
const TODO_FILE = `${DATA_DIR}/todos.json`;

mkdirSync(DATA_DIR, { recursive: true });

// groups.json: [{ "id": 123456789, "name": "模电群" }, ...]
// 只监听这里列出的群，其他群一律不碰。
let ALLOWED_GROUPS = new Set();
let GROUP_NAMES = new Map();
try {
  const groups = JSON.parse(readFileSync(GROUPS_FILE, "utf8"));
  for (const g of groups) {
    ALLOWED_GROUPS.add(g.id);
    GROUP_NAMES.set(g.id, g.name || String(g.id));
  }
} catch {
  console.error(`[listener] 读不到 ${GROUPS_FILE}：先复制 groups.example.json 改成 groups.json，填上要监听的群号`);
  process.exit(1);
}
console.log(`[listener] 监听 ${ALLOWED_GROUPS.size} 个群，数据写到 ${DATA_DIR}`);

const seen = new Set();
let todos = [];
if (existsSync(TODO_FILE)) {
  try { todos = JSON.parse(readFileSync(TODO_FILE, "utf8")); todos.forEach(t => seen.add(t.message_id)); } catch {}
}

function handleEvent(ev) {
  appendFileSync(MSG_LOG, JSON.stringify(ev) + "\n");
  if (ev.post_type !== "message" || ev.message_type !== "group") return;
  if (!ALLOWED_GROUPS.has(ev.group_id)) return;
  const text = textOf(ev).trim();
  if (!text) return;
  const sender = ev.sender?.card || ev.sender?.nickname || String(ev.user_id);
  console.log(`[group ${ev.group_id}] ${sender}: ${text.slice(0, 80)}`);
  if (!NOTICE_RE.test(text) || AD_RE.test(text)) return;
  if (seen.has(ev.message_id)) return;
  seen.add(ev.message_id);
  const { due, label } = extractDue(text, ev.time * 1000);
  const todo = {
    message_id: ev.message_id,
    title: text.replace(/\s+/g, " ").slice(0, 100),
    group_id: ev.group_id,
    group_name: GROUP_NAMES.get(ev.group_id) || String(ev.group_id),
    sender,
    due, due_label: label,
    created_at: new Date(ev.time * 1000).toISOString(),
  };
  todos.push(todo);
  writeFileSync(TODO_FILE, JSON.stringify(todos, null, 2));
  console.log(`  -> TODO: ${todo.title} | due: ${due || "未识别"}`);
}

function connect() {
  // OpenQQ 正向 WS 需要 accessToken，从 OpenQQ 配置文件里读，不打印出来。
  let token = "";
  try { token = JSON.parse(readFileSync(OPENQQ_CONFIG, "utf8")).accessToken || ""; } catch {}
  const ws = new WebSocket(WS_URL, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  ws.on("open", () => console.log(`connected to OpenQQ ${WS_URL}`));
  ws.on("message", (data) => {
    try { handleEvent(JSON.parse(data.toString())); }
    catch (e) { console.log("bad frame:", String(data).slice(0, 100)); }
  });
  ws.on("close", () => { console.log("ws closed, retry in 5s"); setTimeout(connect, 5000); });
  ws.on("error", (e) => console.log("ws error:", e.message));
}

connect();
