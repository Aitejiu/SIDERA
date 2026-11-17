# 产品界面 apps/web

更新：2026-11-18（W06 限定验收）。Vite + React。

## 所有权

页面、交互、导航、客户端草稿和同源 API 消费。W06 提供本机桌面聊天外壳：宽侧栏、聊天列表、neutral/欢迎态、对象标签、真实聊天历史、SSE 续订、pending 编辑/撤回、stop/resume、设置覆盖、审批/失败/UNKNOWN 核对、rename/archive。W07 以后的配置大页、Skills、Runtime、资源、附件、`/cd` 和完整 Trace 不在本模块冒充已实现；侧栏对应入口明确禁用。

## 边界

- 只通过同源 HTTP/SSE `/api/...` 消费后端能力；不导入 `@workbench/*` 后端包、SQLite、Fastify、OpenCode SDK 或任何厂商协议。
- API 客户端只处理公开 DTO、取消/错误/游标；不复制后端执行状态机、claim、Session 或队列事实。
- 不显示虚构 Agent、聊天、在线状态或成功状态；服务不可用时展示可操作的错误。`/cd` 输入保留并提示未开放，不作为普通 prompt 提交。
- 开发模式 Vite 监听 `127.0.0.1:5173`，代理目标读取与 server 相同的 `WORKBENCH_PORT`/`WORKBENCH_HOST`，默认 `127.0.0.1:4519`；非法端口在启动时明确报错。W06 实际联调使用 `WORKBENCH_HOST=127.0.0.1 WORKBENCH_PORT=36557`，不是默认端口，也不启动第二个后端。

## 当前文件

- `src/App.tsx`：路由 `/chats`、`/chats/:chatId`、对象标签、聊天列表、创建/关闭/归档和页面状态。
- `src/app/workspaceTabsState.ts`：纯 tab open/activate/close/rename/hydrate；关闭当前优先右邻，再左邻，最后 neutral。
- `src/features/chat/ChatWorkspace.tsx`、`ChatList.tsx`、`ChatComposer.tsx`、`ChatSettingsDialog.tsx`：聊天主列、列表、输入、覆盖设置和操作。
- `src/features/chat/useChatData.ts`：公开 HTTP 历史分页、SSE 去重/断线补缺、记录与输入刷新；不创建执行。
- `src/features/chat/chatRecords.ts`：记录到用户/助手时间线的纯投影；首次核对回复从 `status.gap=stream_gap` 的 `finalText` 展示一次，正常轮从 `reply.delta` 拼接且 reasoning 分离。
- `src/features/chat/ChatMarkdown.tsx`、`ChatTable.tsx`、`ChatCopyButton.tsx`：从 SIDERA 固定来源迁入的 Markdown/表格/复制组件；来源与哈希见 `docs/private/evidence/w06/reuse-manifest.json`。
- `src/styles/`：浅色 Multica 固定基线的本地 token、外壳、消息与迁移组件样式；Inter 字体在 `public/fonts/inter/`。
- `apps/server/src/app.ts`：仅对 GET `/chats` 和 GET `/chats/:chatId` 做已批准 SPA fallback；`/api` 与缺失资源仍 JSON/404，非 GET 不 fallback。测试在 `apps/server/test/web-static.test.ts`。

## 验证边界

Web 单测按文件使用 jsdom，不把既有 node tests 改到 DOM 环境。Main 已接受 W06 的桌面聊天工程、已有固定参考覆盖面和一次真实 Web 提交至终态的消费链；独立审查的全部稳定发现已闭合。真实单轮沿用原聊天与原生 Session，没有以重发或替代上下文完成验证。

此接受不代表全部页面的像素一致或人工体验完成。缺少固定参考的状态、真实原生 IME、长时间或异常网络流、完整跨进程/daemon/主机恢复仍未验；审批与 pending/stop 的 Web 消费有隔离 HTTP 证据，完整真实 UI 旅程另验。W07 配置页及后续模块仍按各自计划推进。
