> 把 QQ 群消息交给 Muse：Muse 负责部署，Muse 的空间负责看。仓库里没有任何界面。

这个仓库是给 Muse 的部署包：把仓库发给 Muse，Muse 就能把它装到沙盒、VPS 或者自己的机器上跑起来，QQ 群消息自动变成待办；待办只在 Muse 的空间里看，所以部署的东西完全不要 UI。

## 两条路

- **A 路（已验证，正在跑）**：完整 OpenQQ + `listener/`。OpenQQ 以 OneBot 正向 WebSocket 推出群消息，`listener/` 按关键词规则抽成待办写 `todos.json`，Muse 再导进空间。2026-11-27 起在一台 InstaBox 免费机上跑通，真号登录，41 个群。
- **B 路（精简版，未在真号上验证过）**：本仓库的 `src/`。只做一件事：把群消息收下来写成 `data/messages/YYYY-MM-DD.jsonl`（另有 `groups.json`、`status.json`），不调任何大模型 API，不抽待办；抽待办、排截止时间、提醒、界面，都是 Muse 读消息后自己做的事。

两条路的抽取默认都是**关键词规则**，免费；总结是 Muse 做的。不需要 Anthropic API Key。注意：精简版去掉了 OneBot，所以 `listener/` 接不上精简版，只能接完整 OpenQQ——这是已知缺口，见 [docs/SPACE.md](docs/SPACE.md)。

## 部署到哪里

Muse 本机、InstaBox、Altare、VPS 都可以，哪个能跑放哪个。Muse 本机实测 QQ 登录域名不通（见 [docs/DEPLOY.md](docs/DEPLOY.md)），仍保留为目标，部署前先验证登录。部署步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)，空间接入见 [docs/SPACE.md](docs/SPACE.md)。

---

# openmuse-qq

把 QQ 群消息交给 Muse。没有 WebUI、不调任何大模型 API，只做一件事：

```
QQ 群消息 ──▶ data/messages/YYYY-MM-DD.jsonl ──▶ Muse 读取、整理成待办
                    └──▶（可选）按群攒一批，POST 给 Muse 的 Webhook
```

抽待办、排截止时间、提醒、界面，都是 Muse 的事；openmuse-qq 只负责稳定地把消息收下来、写成 Muse 好读的格式。

精简自 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ)，沿用它的 C++ 原生挂接（`LD_PRELOAD` 注入 QQ NT 的 `wrapper.node`，不开调试端口、不改 QQ 安装目录），其余部分全部去掉或重写，见 [NOTICE.md](NOTICE.md)。没有任何 npm 依赖，只用 Node.js 自带的标准库。

> [!WARNING]
> 非官方项目，与腾讯无关。挂接 QQ 客户端可能违反《QQ 软件许可及服务协议》，账号有被限制或封禁的风险。建议用小号，风险自负。

## 和 OpenQQ 比，留下了什么

| 保留 | 去掉 |
| --- | --- |
| Linux x64 / arm64 原生启动器与引导库（原样） | WebUI、配置向导、终端交互 |
| QQ 会话挂接（只注册消息和群列表监听） | OneBot v11 全部接入方式（WS / 反向 WS / HTTP / 上报） |
| 群消息 → 文本（@、回复、文件名、卡片标题等） | 发送消息、90+ 个动作、群管 |
| Docker 镜像（Xvfb 虚拟屏幕） | 图形化 Bot、AI 接入、AI 生图、MCP、SDK、媒体下载、noVNC、Windows 支持 |

QQ 里运行的脚本只往外送一种东西：已经转成文本的群消息。登录凭据和会话初始化参数不会离开 QQ 进程，也没有任何能让外部控制 QQ 发消息的通道。

## 在 Muse 的机器上部署（Docker）

需要：Linux x64 或 arm64，Docker 和 Docker Compose v2.24 以上。镜像构建时会从腾讯官方 CDN 下载 Linux QQ。

**1. 拉代码，选要收的群**

```bash
git clone git@github.com:Bigcheese18/openmuse-qq.git
```

```bash
cd openmuse-qq && mkdir -p docker-data/config && cp config/openmuse-qq.example.json docker-data/config/openmuse-qq.json
```

把群号写进 `groups`，例如 `"groups": [123456789, 987654321]`。留空表示所有群都收。不收的群也会出现在 `groups.json` 里（标 `"watched": false`），方便 Muse 决定要不要加。

**2. 构建并首次登录**

首次登录要扫 QQ 窗口里的二维码。QQ 跑在容器的虚拟屏幕上，所以这一次临时打开 VNC：

```bash
docker compose build
```

```bash
OPENMUSE_VNC=1 docker compose up -d
```

VNC 端口只绑在服务器的 `127.0.0.1:5900`，在你自己的电脑上开 SSH 隧道：

```bash
ssh -L 5900:127.0.0.1:5900 你的用户名@Muse的机器
```

然后用任意 VNC 客户端（macOS 自带的「屏幕共享」、RealVNC、TigerVNC 都行）连 `localhost:5900`，用手机 QQ 扫码。建议在 `.env` 里设 `OPENMUSE_VNC_PASSWORD`（`cp .env.example .env` 后编辑）。

看到日志里出现 `QQ xxxxx 已登录，开始保存…` 就成了：

```bash
docker compose logs -f
```

**3. 关掉 VNC，正常运行**

```bash
docker compose up -d
```

登录状态存在 `docker-data/qq/`，重启容器不用重新扫码。如果某次重启后日志一直停在「等待登录」，说明 QQ 停在了需要点「登录」按钮的界面：再用第 2 步的方式开一次 VNC 点一下即可。

## Muse 读什么

都在服务器的 `docker-data/data/` 下（不用 Docker 时是项目里的 `data/`）。

### `messages/YYYY-MM-DD.jsonl`

每天一个文件（按 `timezone` 的本地日期），每行一条群消息，收到就追加：

```json
{"id":"123456789:7301234567890123456","time":"2026-11-23T21:22:05+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"张三"},"text":"@全体成员 第3次作业已发布，截止12月7日23点59分。","atMe":false,"atAll":true}
```

- `id` 是「群号:消息号」，全局唯一；同一条消息只会写一次，重启也不会重复。
- `time` 带时区偏移的本地时间，不用再换算。
- `text` 是转好的纯文本：@ 保留原样，图片、文件、语音等变成 `[图片]`、`[文件:周报.docx]`、`[语音:转写文字]`，引用回复变成 `[回复:被引用的话]`，卡片变成 `[卡片:标题]`。
- `atMe`：@了挂着的这个号；`atAll`：@全体成员。
- 只在 `ignoreSelf: false` 时，这个号自己发的消息才会写进来，并带 `"fromSelf": true`。

Muse 可以记住自己读到哪个文件的第几行，下次从那里接着读。超过 `keepDays` 天的文件会被删掉。

### `groups.json`

见过的每个群：

```json
{ "updatedAt": "…", "groups": [ { "id": "123456789", "name": "25电气2模电群", "watched": true, "messages": 211, "lastMessageAt": "2026-11-27T18:44:10+08:00" } ] }
```

### `status.json`

```json
{ "state": "online", "qq": "2123862754", "since": "…", "lastMessageAt": "…", "savedSinceStart": 211, "watching": "all", "updatedAt": "…" }
```

`state`：`starting` → `waiting_login`（QQ 已启动，等扫码/点登录）→ `online`；停下来时是 `stopped`、`offline`（被踢下线）或 `failed`。

### Webhook（可选）

在 `.env` 里设 `OPENMUSE_WEBHOOK_URL`，每个群攒一小批（群里安静 90 秒、最多等 10 分钟或满 40 条）就 POST 一次：

```json
{ "type": "qq.group_messages", "group": { "id": "123456789", "name": "25电气2模电群" }, "messages": [ /* 和 jsonl 每行同样的结构 */ ], "source": "openmuse-qq", "sentAt": "…" }
```

- 设了 `OPENMUSE_WEBHOOK_TOKEN`：带 `Authorization: Bearer <token>`。
- 设了 `OPENMUSE_WEBHOOK_SECRET`：带 `X-Signature: sha256=<对原始 body 的 HMAC-SHA256>`，和 OneBot HTTP 上报同一种算法。
- 5xx、超时会重试 3 次；失败只记日志。消息在推送前已经写进 jsonl 文件，不会丢。
- Muse 跑在同一台机器的宿主上时，地址写 `http://host.docker.internal:端口/...`。

## 配置

`docker-data/config/openmuse-qq.json`（不放也行，全用默认值）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `groups` | `[]` | 要收的群号；空 = 所有群 |
| `timezone` | `Asia/Shanghai` | 决定按哪天分文件、`time` 写哪个时区 |
| `ignoreSelf` | `true` | 不收挂着的这个号自己发的消息 |
| `maxAgeMinutes` | `720` | QQ 启动时会补收离线消息，早于这个时间的跳过 |
| `keepDays` | `30` | 消息文件保留天数 |
| `batch.idleSeconds` / `maxWaitSeconds` / `maxMessages` | `90` / `600` / `40` | 只影响 Webhook 的攒批 |

环境变量（放 `.env`）：

| 变量 | 说明 |
| --- | --- |
| `OPENMUSE_WEBHOOK_URL` / `_TOKEN` / `_SECRET` | 可选，Webhook |
| `OPENMUSE_VNC` / `OPENMUSE_VNC_PASSWORD` | 首次登录用的 VNC 开关和密码 |
| `OPENMUSE_VERBOSE=1` | 在容器日志里逐条打印收到的消息 |

## 运行时行为

- QQ 被踢下线（别处登录）时进程以退出码 3 退出，QQ 自己退出时以 1 退出；`restart: unless-stopped` 会把容器拉起来。`status.json` 会先写上对应状态。
- `docker compose stop` 时，消息早已落盘；只会等 Webhook 把攒着的批次推完（最多 30 秒）。
- 日志：容器日志看流程；QQ 自身输出在 `docker-data/data/qq.log`。

## 已知限制

- 只有文本：图片、语音（除非 QQ 给了语音转文字）、视频内容不会被理解，只显示为 `[图片]` 等占位。
- 合并转发不展开，只显示 `[合并转发]`。
- 撤回不会从文件里删掉已经写入的消息。
- QQ 版本：上游在 `9.9.33-52230`、`9.9.37-54395` 上做过实机验证；构建镜像时下载的是腾讯当前最新版，版本不同时启动会提示，挂接原理不变但不保证。
- 这个仓库的测试用模拟的 QQ 宿主和模拟会话验证挂接链路和消息输出，没有在真实 QQ 账号上跑过。

## 不用 Docker 直接跑

需要 Linux QQ NT（默认 `/opt/QQ`）、Node.js 22+、`cmake`、`g++`，以及 `xvfb`（无显示器的机器）：

```bash
npm run build:native
```

```bash
xvfb-run -a node src/main.mjs start
```

`node src/main.mjs doctor` 会检查 QQ、原生引导器和配置。

## 开发

```bash
npm test
```

会先编译原生组件，然后跑：原生启动器 + `LD_PRELOAD` 引导对模拟 QQ 宿主的挂接测试、QQ 内脚本对模拟会话的消息转换测试、IPC 端到端测试，以及配置、攒批、按天分文件、去重、`groups.json` / `status.json`、Webhook 签名的单元测试。测试不会启动真实 QQ。

## 许可证

[GNU Affero General Public License v3.0 或更高版本](LICENSE)，与上游 OpenQQ 相同。修改说明见 [NOTICE.md](NOTICE.md)。
