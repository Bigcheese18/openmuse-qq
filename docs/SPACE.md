# 空间接入说明

> 待办只在 Muse 的空间里看（Space，slug `qqqun-dai-ban-jian-ting-2`）。仓库里没有任何查看界面。
> 空间本身是 Muse 的全栈应用（前端 + 数据库 + 服务端接口），导不出单文件；改部署只改 OpenQQ 和监听器这两头，空间那头不用动。
> 新版页面（`space/index.html`）的接口、字段、导入规则和按钮清单见 [SPACE-UI.md](SPACE-UI.md)。

## 链路总览

- **A 路**：OpenQQ → listener 按关键词写 `listener/data/todos.json` → Muse 读到 → 调空间接口导进去。
- **B 路（推荐用法）**：Muse 每次同步用 `new` 命令读**上次之后的全部新消息**，自己一条条判断哪些是通知、作业、活动，再总结进空间。群里的量不大，不需要关键词预筛；课设、实训、截图通知这类关键词表认不出的，Muse 都能看出来。
- B 路也照样按关键词写一份 `data/todos.json`（格式同 A 路，见下文），只当参考或过渡用。Muse 改成逐条判断后就别再导入它，否则同一条通知会进空间两次。

## B 路：Muse 每次同步怎么读

在部署机器上执行（InstaBox 用 exec、Altare / VPS 用 SSH、Docker 前面加 `docker compose exec -T openmuse-qq`）：

```bash
node src/main.mjs new --since 上次的游标 --text
```

输出每条一行（转发内容、图片路径缩进在下面），最后一行是新游标：

```
[11-28 09:00] 25电气2模电群 | 辅导员: [合并转发]〔123456789:7301234567890123456〕
    ↳ 转发 老师 11-27 20:00: 明天交实验报告
[11-28 09:01] 25电气2模电群 | 张三（@全体）: 通知见图[图片]〔123456789:7301234567890123457〕
    ↳ 图片 images/2026-11-28/123456789_7301234567890123457_1.jpg
[11-28 09:02] 25电气2模电群 | 群公告: 周五开班会〔123456789:notice:a1b2c3〕
[11-28 09:03] 25电气2模电群 | 撤回了〔123456789:7301234567890123457〕
# cursor=2026-11-28:4096 count=4 more=false
```

- **游标**：把 `cursor=` 后面的值存在空间里，下次 `--since` 带上。第一次没有游标时不带 `--since`，读最近 24 小时（`--hours` 可改）。只返回写完整的行，所以不会读到半条、也不会漏。
- **分批**：一次最多 500 条（`--limit` 可改）；`more=true` 说明还有，用新游标接着读。
- **游标过期**：游标指向的文件超过 `keepDays`（默认 30 天）被删了，会提示「中间可能漏了消息」并从现存最早的文件读起。
- **程序读**：去掉 `--text` 输出 JSON：`{ "cursor", "more", "count", "lines": [每行的完整记录] }`，记录格式见下文「B 路的其他文件」。
- **〔…〕里是消息 id**：Muse 在空间里建待办时把它一起存下，用来去重和处理撤回。
- **撤回**：看到「撤回了〔id〕」，把用这条消息建的待办标「已撤回」或删掉（`updatetodo` / `deletetodo`）。
- **图片**：路径相对数据目录（`data/`，Docker 是 `docker-data/data/`），把图片读过来看；只有在收群的照片，表情包和 20 KB 以下的小图不下。
- **群公告**：每 30 分钟拉一次在收群的公告，新的会出现在这里；公告里的图片只有张数，没有下载。
- **改读取哪些群**（页面上「读取哪些群」保存时）：执行 `node src/main.mjs watch 群号1 群号2 …`，列出保存后**所有**在读的群号。正在运行的程序立即换名单，不重启 QQ。`node src/main.mjs groups` 给出这个号加入的全部群（群号、群名、人数、在不在读），就是页面那份列表的数据。

## todos.json

A 路导入用的就是它；B 路也按同样的关键词规则写一份，只作参考（见上文）。每条待办（两条路都由 `src/todo-rules.mjs` 的 `todoFrom` 生成）：

```json
{
  "message_id": 12,
  "title": "第3次作业已发布，截止12月7日23点59分。",
  "group_id": 123456789,
  "group_name": "25电气2模电群",
  "sender": "张三",
  "due": "2026-12-07",
  "due_label": "12月7日",
  "created_at": "2026-11-23T13:22:05.000Z"
}
```

- `message_id`：A 路是数字；B 路是 `"群号:消息号"`；合并转发里的第 n 条通知是 `"群号:消息号#n"`；群公告是 `"群号:notice:公告编号"`。
- `title` 是原文前 100 字（空白压成一个空格）。
- `sender`：群名片 / 昵称；转发里的通知是原作者；群公告是 `群公告`。
- `due` 是抽到的截止日期 `YYYY-MM-DD`，可能带 ` 24:00`（今晚 12 点前）或 ` 晚`（今晚）；抽不到为 `null`。按北京时间算，跨年的「1月5日」算到下一年。
- `group_name`：白名单（`groups.json`）里写了名字就用它，否则用 QQ 的群名。
- `created_at` 是消息发送时间（UTC）；转发里的通知用原消息的发送时间，所以「明天」按老师原本发通知那天算。
- `recalled_at`（只有 B 路，可能没有）：原消息被撤回的时间。
- 文件是一个数组，只追加（除了补 `recalled_at`）；同一条消息只会有一条待办。打勾、编辑、删除都在空间里做，不回写这个文件。

关键词表和截止时间算法见 [`src/todo-rules.mjs`](../src/todo-rules.mjs)。

Muse 按部署位置读文件：

- Muse 本机：直接读文件；
- InstaBox：通过 InstaBox API（exec）在机器上读文件；
- Altare / VPS：通过 SSH 读文件。

导入（空间接口）：

1. `requestsync`：发起一次刷新；
2. `importlistenertodos`：真正导入——先把群消息原文总结成标题 + 说明 + 标签，再按标题相似度 + 截止日期去重，**只新增、不覆盖**，不动页面上已有的打勾、编辑和日历标记；已过期的直接进已过期；
3. `getsyncstatus`：查同步状态（有没有在更新、上次更新时间、新增了几条）。

触发方式两种：用户在页面上点“更新”，或每 30 分钟自动刷新。

## 格式对照与要注意的地方

- **`message_id` 类型不同**：A 路是 OpenQQ 给的数字（`12`）；B 路是字符串 `"群号:消息号"`（`"123456789:7301234567890123456"`），因为 QQ 原始消息号超过 JS 能精确表示的整数范围。**请 Muse 确认 `importlistenertodos` 收到字符串 `message_id` 不会出错**（比如存进数字列、或按数字比较）。去重本身按标题相似度 + 截止日期，不看这个字段。
- **截止时间修过一次**（2026-11-27）：之前北京时间 0–8 点发的「今晚/明天」会差一天，跨年日期会进「已过期」。空间里已经导入的旧待办不会自动更正；需要的话用 `summarizeexistingtodos` / `updatetodo` 处理。
- **两条路不要同时往同一个空间导同一批消息**：同一个号也不能同时跑两条路，正常情况下不会发生；主号切换验证（[DEPLOY.md 第 5 节](DEPLOY.md#5-主号切换验证-b-路)）那段时间只导入 B 路那份。
- B 路的标题里 @ 显示的是名字（`@张三`），A 路是 QQ 号（`@123456`）；空间导入时会重新总结标题，影响不大。

## B 路的其他文件

### `messages/YYYY-MM-DD.jsonl`

每天一个文件（按 `timezone` 的本地日期），每行一条，收到就追加；超过 `keepDays`（默认 30）天的文件和 `images/` 下同日期的目录会被删。普通消息：

```json
{"id":"123456789:7301234567890123456","time":"2026-11-23T21:22:05+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"张三"},"text":"@全体成员 第3次作业已发布，截止12月7日23点59分。","atMe":false,"atAll":true}
```

- `id` 和 B 路待办的 `message_id` 是同一个值，可以从待办找回原消息。
- `text` 是转好的纯文本：图片、文件、语音等变成 `[图片]`、`[文件:周报.docx]`、`[语音:转写文字]`，引用回复变成 `[回复:被引用的话]`，卡片变成 `[卡片:标题]`。
- `atMe`：@了挂着的这个号；`atAll`：@全体成员。
- `forwarded`（合并转发才有）：展开后的每条 `{ sender, time, text }`，嵌套转发展开一层，最多 100 条。
- `images`（在收群的照片才有）：`["images/2026-11-23/123456789_7301234567890123456_1.jpg"]`，相对数据目录。

群公告（每 30 分钟拉一次在收群的公告，按发布日期进对应的文件；超过 14 天的旧公告不记）：

```json
{"kind":"notice","id":"123456789:notice:a1b2c3","time":"2026-11-23T09:00:00+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"群公告"},"text":"下周一交实验报告","imageCount":1}
```

撤回（只记在收群、程序运行期间发生的撤回）：

```json
{"kind":"recall","id":"123456789:7301234567890123456","time":"2026-11-23T21:30:00+08:00","group":{"id":"123456789","name":"25电气2模电群"}}
```

### `groups.json`

这个号加入的群（QQ 登录后推送的群列表）和收到过消息的群：

```json
{ "updatedAt": "…", "groups": [ { "id": "123456789", "name": "25电气2模电群", "memberCount": 120, "watched": true, "messages": 211, "lastMessageAt": "2026-11-27T18:44:10+08:00" } ] }
```

### `status.json`

```json
{ "state": "online", "qq": "2123862754", "since": "…", "lastMessageAt": "…", "savedSinceStart": 211, "todosSinceStart": 3, "watching": ["123456789"], "updatedAt": "…" }
```

`state`：`starting` → `waiting_login`（QQ 已启动，等扫码 / 点登录）→ `online`；停下来时是 `stopped`、`offline`（被踢下线，要人重新登录）或 `failed`。

### 可选 Webhook

在 `.env` 里设 `OPENMUSE_WEBHOOK_URL`，每个群攒一小批（群里安静 90 秒、最多等 10 分钟或满 40 条）就 POST 一次，`messages` 里是和 jsonl 同样的行（包括群公告和撤回）：

```json
{ "type": "qq.group_messages", "group": { "id": "123456789", "name": "25电气2模电群" }, "messages": [ /* 和 jsonl 每行同样的结构 */ ], "source": "openmuse-qq", "sentAt": "…" }
```

- 设了 `OPENMUSE_WEBHOOK_TOKEN`：带 `Authorization: Bearer <token>`。
- 设了 `OPENMUSE_WEBHOOK_SECRET`：带 `X-Signature: sha256=<对原始 body 的 HMAC-SHA256>`。
- 5xx、超时会重试 3 次；失败只记日志，消息已经先写进文件。

## 空间接口一览（给 Muse 看的）

`requestsync`、`importlistenertodos`、`getsyncstatus`、`listtodos`、`addtodo`、`updatetodo`、`deletetodo`、`settodostatus`、`seedtodos`、`summarizeexistingtodos`、`repairSyncDuplicates`（共 11 个）。
