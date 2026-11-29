# 空间后端源码（快照）

这里是 Muse 空间「QQ群待办监听」（slug: `qqqun-dai-ban-jian-ting-2`）的后端源码快照，2026-11-29 从线上空间原样复制进来，和 `docs/SPACE-UI.md`、`docs/SPACE.md` 里的接口约定配套看：

- `server/actions.ts` — 全部 server actions：待办的增删改查、同步（读全部新消息后由 AI 逐条判断、只新增不覆盖）、真实手机日历流程（待命助手、60 秒超时判失败、按事件 ID 直删）、监听状态缓存与运行日志。
- `server/schema.ts` — Drizzle 表结构：todos / group_names / sync_state / deleted_todos / listener_state / calendar_state / agent_tasks / sync_log。
- `drizzle/` — 按编号顺序应用的 SQL 迁移，与 schema.ts 一一对应。
- `space.json` — 空间元信息（名称、slug、每 30 分钟自动同步的 managedCronJobs）。

注意：线上运行的真源是 Muse 空间本身，这份是只读快照——改这里不会影响线上页面；空间后端有更新时，再整份覆盖同步一次。前端 React 源码快照在并列的 `../frontend/`；给 Muse 的整套部署清单在 [`docs/MUSE-DEPLOY.md`](../../docs/MUSE-DEPLOY.md)；仓库 `space/index.html` 是独立的单文件版页面，与线上空间是同一设计的两个实现。
