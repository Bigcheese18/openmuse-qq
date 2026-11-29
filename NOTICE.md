# NOTICE

openmuse-qq 是 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ) 的修改版（基于提交 `3f31bcd`，OpenQQ v0.5.0 之后），
沿用 GNU Affero General Public License v3.0 或更高版本（见 [LICENSE](LICENSE)）。

2026-11-27 起的修改：

- 删除 WebUI、配置向导、终端交互、OneBot v11（正向/反向 WebSocket、HTTP、HTTP 上报）、全部发送与群管理动作、
  图形化 Bot 与 AI 接入、AI 生图、MCP Server、SDK、发送用的媒体处理与媒体文件服务，以及 Windows 原生部分。
- `native/launch_linux.cpp`、`native/bootstrap_linux.cpp`、`test/native-fixture.cpp`、`docker/install-qq.mjs` 原样保留。
- `native/session.cjs` 只保留会话挂接，去掉动作通道，主程序发进 QQ 的只剩「更新读取名单」一种消息；`native/receive.cjs` 只把群消息转成文本事件，
  其中 UID → QQ 号的查询顺序、合并转发获取（`getMultiMsg`）、图片和文件下载（`downloadRichMedia`，文件用下载类型 2）、撤回识别取自 OpenQQ 的
  `native/events.cjs`，群公告获取（`getGroupBulletinList` 与 pskey）取自 `native/extended.cjs`，补收用的历史消息获取
  （`getAioFirstViewLatestMsgs`、`getMsgsIncludeSelf`）取自 `native/events.cjs` 的 `fetchHistory`，都只对读取名单里的群执行。
- `src/qq.mjs`、`src/ipc.mjs` 由 OpenQQ 的 `src/qq.mjs`、`src/env.mjs`、`src/ipc.mjs` 精简而来。
- 新增消息输出：`src/collector.mjs`、`src/outbox.mjs`（按天写 JSONL、图片和文件、`groups.json`、`status.json`）、`src/reader.mjs`（`new` 命令）、
  `src/extract.mjs`（从文件中提取文字）、`src/media.mjs`（下载群公告图片）、`src/health.mjs`（`health` 命令）、`src/review.mjs`（`review` 命令）、`src/todos.mjs`、`src/todo-rules.mjs`、`src/batcher.mjs`、
  `src/webhook.mjs`。不调用任何大模型 API。
- `scripts/install.sh`、`scripts/run.sh`：不用 Docker 时的安装和启动；`docker/entrypoint.sh` 改为调用 `run.sh`。
- 新增待办页面 `space/index.html` 及接入文档 `docs/`。

OpenQQ 是非官方项目，与腾讯无关；本项目同样如此。
