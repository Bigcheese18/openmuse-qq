# 部署文档

> 目标：把 open-muse-qq 跑起来，QQ 群消息持续变成待办，最后在 Muse 的空间里看。
> 部署分两条路（见 README）：A 路是完整 OpenQQ + `listener/`（已验证），B 路是精简版 `src/`（未在真号上验证）。
> 无论哪条路，都没有界面；登录那一步需要人用手机 QQ 扫码。

## 0. 部署前先确认

- 一台 Linux 机器（x64 或 arm64）：Muse 本机、InstaBox 免费机、Altare 沙盒、任意 VPS。
- 一个 QQ 号（建议小号；非官方挂接有被限制或封禁的风险）。
- Node.js 22+；B 路 Docker 方式另需 Docker + Compose v2.24+。
- 扫码登录必须人来做：二维码显示在屏幕上后，用**手机 QQ 摄像头对着屏幕扫**；扫保存的图片、长按识别会被 QQ 安全限制拒绝；二维码约 2 分钟过期，过期重刷。

## 1. 选部署位置（哪个能跑放哪个）

| 位置 | 状态 | 说明 |
| --- | --- | --- |
| Muse 本机 | 保留目标，**登录实测不通** | 出站走代理，`ssl.ptlogin2.qq.com` / `api.q.qq.com` 在 TLS 握手后挂起（2026-11-27 实测）；且本机无 Docker。部署前先验证登录，不通就换地方。 |
| InstaBox 免费机 | **已验证，能跑（A 路）** | Debian 13，4 vCPU / 8 GiB，Docker 29，Node 22，直连互联网；2026-11-27 起跑通完整 OpenQQ + listener，真号登录。限制：30 分钟空闲休眠、单次运行最长 8 小时，需定时 resume。 |
| Altare 沙盒 | 待验证 | Ubuntu 26.04，1.25 vCPU / 4 GiB / 40 GiB，常驻不休眠、不过期；容器内不能跑 Docker，只有默认 SSH 端口入站，出口 IP 共用。QQ 登录还没验证过，先验证再决定。B 路只能走非 Docker 方式。 |
| VPS | 未验证，按需 | 任意能直连互联网的 Linux；有 Docker 就能跑 B 路 Docker 方式，否则走原生方式。 |

## 2. A 路：完整 OpenQQ + listener/（已验证）

上游 OpenQQ：https://github.com/feijx3/OpenQQ（v0.5.0，AGPL-3.0）。

```bash
# 1. 装 Linux QQ（实测版本 3.2.34-53644，装到 /opt/QQ）
#    OpenQQ 提示该版本“未经过完整实机验证”，已验证版本是 9.9.33-52230、9.9.37-54395
# 2. 起 Xvfb 虚拟显示（Linux QQ 是 GUI 程序，无头机器也需要它）
Xvfb :99 -screen 0 1280x800x24 &
# 3. 克隆上游 OpenQQ，安装、构建
git clone https://github.com/feijx3/OpenQQ.git
cd OpenQQ && npm install && npm run build
# 4. 配 config/openqq.json：webPort、ws（127.0.0.1:3001）、accessToken（至少 16 位 ASCII）
# 5. 启动（以下是在 InstaBox ev 上跑通的实际命令）
node src/main.mjs start --config ./config/openqq.json --qq-root /opt/QQ --web-port 17860 --web-host 127.0.0.1 --no-sandbox
/opt/QQ/qq --no-sandbox --disable-gpu --disable-dev-shm-usage
```

WebUI 只绑在 `127.0.0.1:17860`，外面连不上；不用它就等于没有。

```bash
# 6. 装监听器（本仓库的 listener/ 目录）
cd listener && npm install   # 唯一依赖：ws
cp groups.example.json groups.json   # 填上要监听的群号，只读这些群
node listener.mjs
```

验证：日志出现 `connected to OpenQQ ws://127.0.0.1:3001`；群里发一条带“作业/截止”字眼的消息，`todos.json` 多一条。想把登录前已有的群消息也抽进来：`node replay.mjs [OpenQQ 启动日志]`。拉群列表填 `groups.json`：`node getgroups.mjs`。

保活：用 `setsid` + `nohup` 或 systemd 挂着；OpenQQ 和 listener 断线都会自动重连。InstaBox 上记得定时 resume（QQ 会话保留，不用重扫）。

## 3. B 路：精简版（Docker / 原生）

步骤见本仓库 README 的“在 Muse 的机器上部署（Docker）”和“不用 Docker 直接跑”两节。补充两点：

- Docker 方式：`docker compose build`，首次登录临时开 VNC（`OPENMUSE_VNC=1 docker compose up -d`），VNC 只绑 `127.0.0.1:5900`，用 SSH 隧道连过去扫码；看到日志里出现登录成功就关掉 VNC 正常跑。登录状态存在 `docker-data/qq/`，重启不用重扫。
- 非 Docker 方式：需要 Linux QQ、Node.js 22+、`cmake`、`g++`、`xvfb`；`npm run build:native` 后 `xvfb-run -a node src/main.mjs start`；`node src/main.mjs doctor` 会检查 QQ、原生引导器和配置。

Altare 上只能走非 Docker 方式；Muse 本机上两条都不满足（无 Docker、登录域名不通），先验证登录再决定。

## 4. 登录与保活

- 二维码显示在屏幕上后，手机 QQ 摄像头对着屏幕扫；不要扫保存的图片、不要长按识别。
- 登录状态存在磁盘，重启一般不用重扫。被踢下线（别处登录）时 B 路进程以退出码 3 退出，QQ 自己退出时以 1 退出；`restart: unless-stopped` 会把容器拉起来。
- 换部署位置 = 重新扫码登录一次。

## 5. 常见问题

- Muse 本机登录不通 → 不是内存问题，是网络；换 InstaBox / Altare / VPS。
- 二维码过期 → 重刷再扫。
- 扫保存的图片被拒绝 → 必须用手机 QQ 摄像头对着屏幕扫。
- listener 连不上 WS → 检查 OpenQQ 的 ws 配置（`127.0.0.1:3001` + token）和 listener 的 `WS_URL` / `OPENQQ_CONFIG`。
- `todos.json` 不长 → 检查群号在不在 `groups.json` 白名单、关键词命中、listener 日志。
- QQ 版本提示未验证 → 先跑 doctor（B 路）或直接试，换版本重测。

## 6. 已知限制

- 非官方项目，账号有被限制或封禁的风险，建议小号，风险自负。
- B 路只有文本；图片、语音、视频只显示占位；合并转发不展开；撤回不删已写消息。
- B 路未在真实 QQ 账号上跑过（模拟 QQ 测过）；A 路已在真号上跑通。
