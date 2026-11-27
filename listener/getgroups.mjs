// 拉取 QQ 账号加入的群列表（群号 + 群名 + 人数），只打印，不改任何东西。
// 用它来填 groups.json：先跑一遍，对着输出挑要监听的群。
//
// 用法：node getgroups.mjs
// 环境变量 OPENQQ_CONFIG / WS_URL 和 listener.mjs 相同。
import WebSocket from "ws";
import { readFileSync } from "node:fs";

const OPENQQ_CONFIG = process.env.OPENQQ_CONFIG || "../OpenQQ/config/openqq.json";
const WS_URL = process.env.WS_URL || "ws://127.0.0.1:3001";

let token = "";
try { token = JSON.parse(readFileSync(OPENQQ_CONFIG, "utf8")).accessToken || ""; } catch {}
const ws = new WebSocket(WS_URL, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const timer = setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 20000);
ws.on("open", () => ws.send(JSON.stringify({ action: "get_group_list", params: {}, echo: "grouplist" })));
ws.on("message", (data) => {
  let ev; try { ev = JSON.parse(data.toString()); } catch { return; }
  if (ev.echo === "grouplist") {
    clearTimeout(timer);
    for (const g of ev.data || []) console.log(`${g.group_id} | ${g.group_name} | ${g.member_count}人`);
    console.log(`TOTAL ${(ev.data || []).length}`);
    process.exit(0);
  }
});
ws.on("error", (e) => { console.log("ws error:", e.message); process.exit(1); });
