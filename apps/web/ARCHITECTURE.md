# 产品界面 apps/web

更新：2026-11-11（W01）。Vite + React。

## 所有权

页面、交互、导航、客户端草稿和同源 API 消费。W01 只提供真实服务状态页；角色、Runtime、Skills、连接与聊天界面在 W06/W07 按 Multica 固定基准接入。

## 边界

- 只通过同源 HTTP `/api/...` 消费后端能力；不导入 `@workbench/*` 后端包、SQLite、Fastify、OpenCode SDK 或任何厂商协议。
- 不显示虚构 Agent、聊天、任务或成功状态；服务不可用时展示可操作的错误。
- 开发模式 Vite 监听 `127.0.0.1:5173`，代理目标读取与 server 相同的 `WORKBENCH_PORT`/`WORKBENCH_HOST`，默认 `127.0.0.1:4519`；非法端口在启动时明确报错。生产构建由 server 同源提供。

## 当前文件

- `src/App.tsx`：读取 `/api/health`，区分加载、可用、不可用和模块未实现。
- `src/styles.css`：仅本里程碑的中性外壳；最终 Multica 视觉在 W06 对照原版建立，不把当前样式当作已通过视觉验收。
