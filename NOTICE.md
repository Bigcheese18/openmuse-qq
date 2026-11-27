# NOTICE

openmuse-qq 是 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ) 的修改版（基于提交 `3f31bcd`，OpenQQ v0.5.0 之后），
沿用 GNU Affero General Public License v3.0 或更高版本（见 [LICENSE](LICENSE)）。

2026-11-27 起的修改：

- 删除 WebUI、配置向导、终端交互、OneBot v11（正向/反向 WebSocket、HTTP、HTTP 上报）、全部发送与群管动作、
  图形化 Bot、AI 生图、MCP Server、SDK、媒体下载，以及 Windows 原生部分。
- `native/launch_linux.cpp`、`native/bootstrap_linux.cpp`、`test/native-fixture.cpp`、`docker/install-qq.mjs` 原样保留。
- `native/session.cjs` 只保留会话挂接，去掉动作通道，IPC 改为单向；`native/receive.cjs` 新写，只把群消息转成文本事件
  （UID → QQ 号的查询顺序取自 OpenQQ 的 `native/events.cjs`）。
- `src/qq.mjs`、`src/ipc.mjs` 由 OpenQQ 的 `src/qq.mjs`、`src/env.mjs`、`src/ipc.mjs` 精简而来。
- 新增待办抽取：`src/pipeline.mjs`、`src/batcher.mjs`、`src/rules.mjs`、`src/extract.mjs`（Claude API）、`src/store.mjs`、`src/webhook.mjs`。

OpenQQ 是非官方项目，与腾讯无关；本项目同样如此。
