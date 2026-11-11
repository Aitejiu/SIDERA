# 产品入口 apps/server

更新：2026-11-11（W01）。公共包 `@workbench/server`。

## 所有权

启动装配、本机数据目录、SQLite 连接与迁移账本、单服务写入锁、HTTP/SSE 入口和构建后 Web 的同源静态服务。路由只映射模块公开入口，不在 handler 中实现第二套业务流程。

## 装配

`createWorkbenchModules()` 创建 runtime/catalog/chat 三个公开模块；`createWorkbenchApp({ dataDir, webDistDir })`：

1. 取得数据目录锁（`workbench.lock`，拒绝第二个写入服务；陈旧锁按 PID 判断回收）。
2. 打开 `workbench.sqlite3`，启用 WAL、外键和 `busy_timeout`。
3. 校验 `PRAGMA user_version`：高于本构建支持版本时关闭并报错，不修改原库。
4. 按模块注册顺序在事务中应用各自迁移，失败回滚并保留原库。
5. 注册 `GET /api/health` 和静态 Web；默认只监听 `127.0.0.1`。

数据目录默认 macOS `~/Library/Application Support/Agent Workbench`，可用 `WORKBENCH_DATA_DIR` 显式覆盖；不读取或改写 OpenCode 全局配置。端口默认 `4519`（`WORKBENCH_PORT`），Web 构建目录可用 `WORKBENCH_WEB_DIST` 覆盖。

## 公开入口

- `createWorkbenchApp`、`WorkbenchApp`、`createWorkbenchModules`。
- `resolveDataDir`、`resolveServerConfig`。
- `openDatabase`、`DatabaseVersionError`、`DatabaseMigrationError`、`acquireServiceLock`、`ServiceLockError`。

## 健康接口的真实语义

`GET /api/health` 只报告本服务与数据库存活、合同版本、schema 版本和各模块装配状态。未实现的模块标 `not_implemented`，不返回虚构角色/聊天/Runtime。数据库探测失败时 HTTP 503。

## 依赖

允许依赖 catalog/chat/runtime 的公开入口、Fastify、better-sqlite3 和 Node 标准库。Web 只消费 HTTP，server 不把存储或原生实现暴露给 Web 构建。
