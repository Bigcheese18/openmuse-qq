# openmuse-qq

把 QQ 群消息自动整理成待办。没有 WebUI、没有机器人框架接口，只做一件事：

```
QQ 群消息 ──▶ 按群攒一小批 ──▶ 关键词预筛 ──▶ Claude 抽取 ──▶ data/todos.json ──▶ （可选）Webhook 推给 Muse
```

精简自 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ)，沿用它的 C++ 原生挂接（`LD_PRELOAD` 注入 QQ NT 的 `wrapper.node`，不开调试端口、不改 QQ 安装目录），其余部分全部去掉或重写，见 [NOTICE.md](NOTICE.md)。

> [!WARNING]
> 非官方项目，与腾讯无关。挂接 QQ 客户端可能违反《QQ 软件许可及服务协议》，账号有被限制或封禁的风险。建议用小号，风险自负。

## 和 OpenQQ 比，留下了什么

| 保留 | 去掉 |
| --- | --- |
| Linux x64 / arm64 原生启动器与引导库（原样） | WebUI、配置向导、终端交互 |
| QQ 会话挂接（只注册消息和群列表监听） | OneBot v11 全部接入方式（WS / 反向 WS / HTTP / 上报） |
| 群消息 → 文本（@、回复、文件名、卡片标题等） | 发送消息、90+ 个动作、群管 |
| Docker 镜像（Xvfb 虚拟屏幕） | 图形化 Bot、AI 生图、MCP、SDK、媒体下载、noVNC、Windows 支持 |

QQ 里运行的脚本只往外送一种东西：已经转成文本的群消息。登录凭据和会话初始化参数不会离开 QQ 进程，也没有任何能让外部控制 QQ 发消息的通道。

## 在 Muse 的机器上部署（Docker）

需要：Linux x64 或 arm64，Docker 和 Docker Compose v2.24 以上。镜像构建时会从腾讯官方 CDN 下载 Linux QQ。

**1. 放代码和密钥**

```bash
git clone <本仓库地址> openmuse-qq
```

```bash
cd openmuse-qq && cp .env.example .env
```

编辑 `.env`，至少填 `ANTHROPIC_API_KEY`。服务器在国内、直连不了 Claude API 的话，再填 `ANTHROPIC_BASE_URL`（你的中转网关）。不填 Key 也能跑，只是退化成关键词规则。

**2. 选要盯的群（可选，强烈建议）**

```bash
mkdir -p docker-data/config && cp config/openmuse-qq.example.json docker-data/config/openmuse-qq.json
```

把群号写进 `groups`，例如 `"groups": [123456789, 987654321]`。留空表示所有群：群多的话很费 API 调用。

**3. 构建并首次登录**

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

然后用任意 VNC 客户端（macOS 自带的「屏幕共享」、RealVNC、TigerVNC 都行）连 `localhost:5900`，用手机 QQ 扫码。建议在 `.env` 里设 `OPENMUSE_VNC_PASSWORD`。

看到日志里出现 `QQ xxxxx 已登录，开始监听` 就成了：

```bash
docker compose logs -f
```

**4. 关掉 VNC，正常运行**

```bash
docker compose up -d
```

登录状态存在 `docker-data/qq/`，重启容器不用重新扫码。如果某次重启后日志一直停在「等待登录」，说明 QQ 停在了需要点「登录」按钮的界面：再用第 3 步的方式开一次 VNC 点一下即可。

## 查看和处理待办

待办在服务器的 `docker-data/data/todos.json`，也可以用命令看：

```bash
docker compose exec openmuse-qq node src/main.mjs todos
```

```
○ [a1b2c3] 周五 18:00 前把 Q3 周报发给张三
    @我 · ⏰ 2026-11-28 18:00 · 项目群 · 2026-11-27 15:31
```

做完了：

```bash
docker compose exec openmuse-qq node src/main.mjs done a1b2c3
```

`todos --all` 连已完成的一起列，`--json` 输出 JSON。`reopen <编号>` 取消完成。

上线前想先看看 Claude 抽得准不准，可以不启动 QQ，直接喂一段聊天记录（每行 `名字: 内容`）：

```bash
printf '张三: @全体成员 周五下班前把周报发我\n李四: 收到\n王五: 明早九点评审会别迟到\n' | docker compose exec -T openmuse-qq node src/main.mjs try -
```

## 待办长什么样

`todos.json` 里每一条：

```json
{
  "id": "a1b2c3",
  "status": "open",
  "title": "周五 18:00 前把 Q3 周报发给张三",
  "assignee": "我",
  "due": "2026-11-28 18:00",
  "dueText": "周五下班前",
  "forMe": true,
  "group": { "id": "123456789", "name": "项目群" },
  "sources": [
    { "msgId": "7301…", "time": "2026-11-27T07:30:12.000Z", "senderId": "20002", "senderName": "张三", "text": "@全体成员 周五下班前把周报发我" }
  ],
  "extractor": "claude",
  "createdAt": "2026-11-27T07:31:40.000Z"
}
```

- `assignee`：群里的称呼；`我` = 挂着的这个 QQ 号，`全体` = 面向全体成员，空 = 看不出来。
- `due` 是推算出的绝对时间（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm`），推不出就空着，原话在 `dueText`。
- `extractor` 为 `rules` 表示这条是 Claude 调用失败时关键词规则兜底产生的。
- 同一个群 72 小时内标题相同的待办只记一次。

### Webhook

设了 `OPENMUSE_WEBHOOK_URL`，每次有新待办就 POST：

```json
{ "type": "todos.created", "source": "openmuse-qq", "sentAt": "…", "todos": [ /* 同上 */ ] }
```

- 设了 `OPENMUSE_WEBHOOK_TOKEN`：带 `Authorization: Bearer <token>`。
- 设了 `OPENMUSE_WEBHOOK_SECRET`：带 `X-Signature: sha256=<对原始 body 的 HMAC-SHA256>`，和 OneBot HTTP 上报同一种算法。
- 5xx、超时会重试 3 次；失败只记日志，待办已经先写进 `todos.json` 了，不会丢。
- Muse 跑在同一台机器的宿主上时，地址写 `http://host.docker.internal:端口/...`。

## 配置

`docker-data/config/openmuse-qq.json`（不放也行，全用默认值）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `groups` | `[]` | 要盯的群号；空 = 所有群 |
| `timezone` | `Asia/Shanghai` | 推算"明天""周五"用的时区 |
| `myNames` | `[]` | 这个号在群里的称呼（最多 5 个），没被 @ 但被点名时也能认成「我」 |
| `ignoreSelf` | `true` | 忽略挂着的这个号自己发的消息 |
| `onlyForMe` | `false` | 只保留和这个号有关的待办（@我、点名我、面向全体） |
| `maxAgeMinutes` | `720` | QQ 启动时会补收离线消息，早于这个时间的跳过 |
| `batch.idleSeconds` | `90` | 群里安静这么久就把攒的消息送去抽取 |
| `batch.maxWaitSeconds` | `600` | 一批最多等这么久（群一直很热闹时） |
| `batch.maxMessages` | `40` | 一批最多这么多条 |
| `batch.contextMessages` | `10` | 附带的上文条数，帮 Claude 理解"好的我来"这类回复 |
| `prefilter.enabled` | `true` | 一批里没有任何消息命中关键词/@我/@全体，就不调用 Claude |
| `prefilter.keywords` | `[]` | 追加的预筛关键词 |
| `claude.model` | `claude-opus-5-5` | 抽取用的模型 |
| `claude.effort` | `medium` | `low` / `medium` / `high` / `xhigh` / `max`，越高越准越贵 |
| `claude.fallbacks` | `true` | Claude 因安全策略拒答时由服务端自动换模型重试（`server-side-fallback` beta） |

环境变量（放 `.env`）：

| 变量 | 说明 |
| --- | --- |
| `ANTHROPIC_API_KEY` | Claude API Key |
| `ANTHROPIC_BASE_URL` | 可选，Claude API 网关地址 |
| `OPENMUSE_WEBHOOK_URL` / `_TOKEN` / `_SECRET` | 可选，Webhook |
| `OPENMUSE_VNC` / `OPENMUSE_VNC_PASSWORD` | 首次登录用的 VNC 开关和密码 |
| `OPENMUSE_CLAUDE_MODEL` | 覆盖 `claude.model` |
| `OPENMUSE_VERBOSE=1` | 打印调试日志（跳过了哪些批次、同步状态等） |

### 费用

每一批（不是每一条）消息调用一次 Claude，没命中预筛的批次不调用。默认 `claude-opus-5-5`、`effort: medium`。群很多、很吵的话，想省钱可以把 `claude.model` 换成 `claude-haiku-5-5` 或把 `effort` 调到 `low`，代价是漏抽、错抽会多一些；建议先用 `try` 命令拿真实聊天记录对比一下再决定。

## 运行时行为

- QQ 被踢下线（别处登录）时进程以退出码 3 退出，QQ 自己退出时以 1 退出；`restart: unless-stopped` 会把容器拉起来。
- `docker compose stop` 时会先把已收到、还没抽取的消息处理完（最多等 60 秒）。
- 日志：容器日志看流程；QQ 自身输出在 `docker-data/data/qq.log`。

## 已知限制

- 只认文本：图片、语音（除非 QQ 给了语音转文字）、视频内容不会被理解，只显示为 `[图片]` 等占位。
- 合并转发不展开，只显示 `[合并转发]`。
- 撤回消息不会撤销已经生成的待办。
- QQ 版本：上游在 `9.9.33-52230`、`9.9.37-54395` 上做过实机验证；构建镜像时下载的是腾讯当前最新版，版本不同时启动会提示，挂接原理不变但不保证。
- 这个仓库的测试用模拟的 QQ 宿主和模拟会话验证挂接链路和整条待办流水线，没有在真实 QQ 账号上跑过。

## 不用 Docker 直接跑

需要 Linux QQ NT（默认 `/opt/QQ`）、Node.js 22+、`cmake`、`g++`，以及 `xvfb`（无显示器的机器）：

```bash
npm ci && npm run build:native
```

```bash
ANTHROPIC_API_KEY=... xvfb-run -a node src/main.mjs start
```

`node src/main.mjs doctor` 会检查 QQ、原生引导器和 Claude 配置。

## 开发

```bash
npm test
```

会先编译原生组件，然后跑：原生启动器 + `LD_PRELOAD` 引导对模拟 QQ 宿主的挂接测试、QQ 内脚本对模拟会话的消息转换测试、IPC 端到端测试，以及分批、预筛、Claude 请求格式、规则兜底、去重、Webhook 签名的单元测试。测试不会启动真实 QQ，也不会调用真实的 Claude API。

## 许可证

[GNU Affero General Public License v3.0 或更高版本](LICENSE)，与上游 OpenQQ 相同。修改说明见 [NOTICE.md](NOTICE.md)。
