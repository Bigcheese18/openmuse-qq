# 空间接入说明

> 待办只在 Muse 的空间里看（Space，slug `qqqun-dai-ban-jian-ting-2`）。仓库里没有任何查看界面。
> 空间本身是 Muse 的全栈应用（前端 + 数据库 + 服务端接口），导不出单文件；改部署只改 OpenQQ 和监听器这两头，空间那头不用动。

## 链路总览

- **A 路**：listener 写 `todos.json` → Muse 读到 → 调空间接口导进去。
- **B 路**：精简版写 `data/messages/YYYY-MM-DD.jsonl` → Muse 读消息 → Muse 自己抽成待办 → 同样导进空间。

## A 路：todos.json

`listener/` 写出的每条待办：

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

- `title` 是原文前 100 字；`due` 是抽到的截止日期（`YYYY-MM-DD`，可带时间），抽不到为 `null`。
- 关键词表和截止时间抽取逻辑见 `listener/lib/extract.mjs`。

Muse 按部署位置读文件：

- Muse 本机：直接读文件；
- InstaBox：通过 InstaBox API（exec）在机器上读文件；
- Altare / VPS：通过 SSH 读文件。

导入（空间接口）：

1. `requestsync`：发起一次刷新；
2. `importlistenertodos`：真正导入——先把群消息原文总结成标题 + 说明 + 标签，再按标题相似度 + 截止日期去重，**只新增、不覆盖**，不动页面上已有的打勾、编辑和日历标记；已过期的直接进已过期；
3. `getsyncstatus`：查同步状态（有没有在更新、上次更新时间、新增了几条）。

触发方式两种：用户在页面上点“更新”，或每 30 分钟自动刷新。

## B 路：messages jsonl

精简版每天写一个文件（按 `timezone` 的本地日期），每行一条群消息，收到就追加：

```json
{"id":"123456789:7301234567890123456","time":"2026-11-23T21:22:05+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"张三"},"text":"@全体成员 第3次作业已发布，截止12月7日23点59分。","atMe":false,"atAll":true}
```

- `id` 是「群号:消息号」，全局唯一；同一条消息只会写一次，重启也不会重复。
- `time` 带时区偏移的本地时间，不用再换算。
- `text` 是转好的纯文本：@ 保留原样，图片、文件、语音等变成 `[图片]`、`[文件:周报.docx]`、`[语音:转写文字]`，引用回复变成 `[回复:被引用的话]`，卡片变成 `[卡片:标题]`。
- 另有 `groups.json`（见过的每个群、是否在监听）和 `status.json`（online / waiting_login / offline 等状态）。

Muse 读法：记住读到哪个文件的第几行，下次从那里接着读；超过 `keepDays` 天的文件会被删。Muse 读到消息后，按关键词规则抽待办、排截止时间，再走上面同一套导入接口进空间。

可选 Webhook：配了 `OPENMUSE_WEBHOOK_URL` 后，每个群攒一批 POST 给 Muse（群里安静 90 秒、最多等 10 分钟或满 40 条）；Token / HMAC 签名见 README；失败重试 3 次，消息已落盘不会丢。

## 格式对照与已知缺口

- 精简版去掉了 OneBot，所以 `listener/` 接不上精简版，只能接完整 OpenQQ。想让精简版直接出 `todos.json`，需要另加一个按关键词写 `todos.json` 的小功能（待做），或直接让 Muse 读 jsonl（现在就是这么做的）。
- 空间导入目前按 A 路的 `todos.json` 格式验证过；B 路是 Muse 现读现抽，不依赖 `todos.json` 格式。
- 空间去重只认标题相似度 + 截止日期；两条路不要同时往同一个空间导同一批消息，会重复。

## 空间接口一览（给 Muse 看的）

`requestsync`、`importlistenertodos`、`getsyncstatus`、`listtodos`、`addtodo`、`updatetodo`、`deletetodo`、`settodostatus`、`seedtodos`、`summarizeexistingtodos`、`repairSyncDuplicates`（共 11 个）。
