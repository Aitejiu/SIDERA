# 产品界面 apps/web

更新：2026-11-18（W08 B1 Skills 库/详情/完整包编辑工程；完整视觉参考与用户人工体验仍未验）。Vite + React。

## 所有权

页面、交互、导航、客户端草稿和同源 API 消费。W06 提供本机桌面聊天外壳：宽侧栏、聊天列表、neutral/欢迎态、对象标签、真实聊天历史、SSE 续订、pending 编辑/撤回、stop/resume、设置覆盖、审批/失败/UNKNOWN 核对、rename/archive。W07 B 增加角色目录/详情（概览/工作/能力/设置）、Runtime 目录/详情、运行配置列表/详情与连接管理；W08 B1 增加 Skills 目录/详情、完整文件包树、UTF-8 编辑、手工 `SKILL.md` 草稿与本机目录导入；对象标签扩展为 chat/role/runtime/runtime-config/skill 的 `kind+id` 身份。MCP 编辑、角色选择/固定修订、附件、`/cd` 和完整 Trace 仍未实现；Native 账号导入在 2.2.7 当前合同下不支持，只保留手工凭据录入。

## 边界

- 只通过同源 HTTP/SSE `/api/...` 消费后端能力；不导入 `@workbench/*` 后端包、SQLite、Fastify、OpenCode SDK 或任何厂商协议。
- API 客户端只处理公开 DTO、取消/错误/游标；不复制后端执行状态机、claim、Session 或队列事实。
- 不显示虚构 Agent、聊天、在线状态或成功状态；服务不可用时展示可操作的错误。`/cd` 输入保留并提示未开放，不作为普通 prompt 提交。
- 开发模式 Vite 监听 `127.0.0.1:5173`，代理目标读取与 server 相同的 `WORKBENCH_PORT`/`WORKBENCH_HOST`，默认 `127.0.0.1:4519`；非法端口在启动时明确报错。W06 实际联调使用 `WORKBENCH_HOST=127.0.0.1 WORKBENCH_PORT=36557`，不是默认端口，也不启动第二个后端。
- W07 B工程初期使用provider-free具名HTTP fixture；当时旧宿主没有A1路由。Main随后受控接续同一组事实数据库，完成真实页面读取、一次显式A1元数据匹配和具名配置/角色保存重开后归档；这不证明真实Provider认证或推理。模型元数据检查只在用户显式点击时 POST；目录读取、保存、切换配置和打开聊天都不调用模型。

## 当前文件

- `src/App.tsx`：路由 `/chats`、`/chats/:chatId`、`/roles`、`/roles/:id`、`/runtimes`、`/runtimes/:id`、`/runtime-configs`、`/runtime-configs/:id`、`/skills`、`/skills/:id`、`/connections`；全局公开 metadata 刷新、对象 tabs 和页面状态。
- `src/app/workspaceTabsState.ts`：W06 chat-only 纯状态，保留已接受语义；`src/app/workspaceObjectTabs.ts`：W07 泛化 `kind+id` open/activate/close/rename/hydrate，兼容旧 `workbench.chat-tabs.v1` sessionStorage，关闭当前优先右邻，再左邻，最后对应 neutral 目录。
- `src/app/objectDrafts.ts`：仅内存、非秘密的对象草稿；不写 session/localStorage；关闭 dirty tab 时由 App 提供保留/放弃/取消。
- `src/features/roles/`：角色目录、概览/工作/能力/设置；工作只读公开 chat/inputs/execution，能力只编辑单一 Catalog instructions 字段，Skill/MCP 只读。
- `src/features/skills/`：Skills 目录、详情概览/文件树、手工 `SKILL.md` 草稿、本机目录导入和完整快照保存；创建后固定同一资源 ID，第二步失败保留 known ref 与内存草稿。包读取强制原 revision，写只通过现有资源/包 HTTP；打开、读取、保存不调用 Native，zip/URL/远程仓库和任意主机路径不提供假入口。
- `src/features/runtimes/`：Runtime 目录/详情、运行配置列表/详情；登记是显式 POST 版本探测，详情读取不探测/不启动；模型检查卡只显式点击后 POST A1 inspection。
- `src/features/connections/`：凭据 alias/source/status/version 与实际运行配置引用；新建/轮换/撤销只走现有 API，Secret 仅在当前提交生命周期存在并在成功/失败/关闭后清空。
- `src/features/config/`：共享格式、SettingsCard/Row 版式、显式 ModelInspectionCard。
- `src/app/ObjectTabs.tsx`、`Sidebar.tsx`：通用对象 tabs 与 W07 导航。
- `src/features/chat/ChatWorkspace.tsx`、`ChatList.tsx`、`ChatComposer.tsx`、`ChatSettingsDialog.tsx`：聊天主列、列表、输入、覆盖设置和操作。
- `src/features/chat/useChatData.ts`：公开 HTTP 历史分页、SSE 去重/断线补缺、记录与输入刷新；不创建执行。
- `src/features/chat/chatRecords.ts`：记录到用户/助手时间线的纯投影；首次核对回复从 `status.gap=stream_gap` 的 `finalText` 展示一次，正常轮从 `reply.delta` 拼接且 reasoning 分离。
- `src/features/chat/ChatMarkdown.tsx`、`ChatTable.tsx`、`ChatCopyButton.tsx`：从 SIDERA 固定来源迁入的 Markdown/表格/复制组件；来源与哈希见 `docs/private/evidence/w06/reuse-manifest.json`。
- `src/styles/`：浅色 Multica 固定基线的本地 token、外壳、消息与迁移组件样式；`skills.css` 只作用 Skills 目录/文件树/编辑器（目录 48 头、36 表头、48 行、文件树 208、工具栏 40），不改变其它页面；Inter 字体在 `public/fonts/inter/`。
- `apps/server/src/app.ts`：仅对 GET chats、roles、runtimes、runtime-configs、skills 及其单 id 深链和 `/connections` 做已批准 SPA fallback；`/api`、缺失资源、未批准路径和非 GET 仍 JSON/404。测试在 `apps/server/test/web-static.test.ts`。

## 验证边界

Web 单测按文件使用 jsdom，不把既有 node tests 改到 DOM 环境。W06 的桌面聊天工程、固定参考覆盖面和一次真实 Web 提交至终态的消费链已接受；W07 B 增加对象 tabs、角色/运行配置 null/省略、409/迟到 ACK、dirty close、工作空阶段、指令保存、凭据 secret 清空/unknown、显式模型检查和 SPA 边界用例，同时保留 W06 回归。

W07 B 的工程证据是 provider-free fixture 和只读 Vite，不是旧 host 36557/A1 的真实联调，也不证明真实凭据、Native 账号导入或 Provider 推理。Main已完成同库宿主接续、1440/1280页面与最终局部补证；普通三轮及一次定向确认历史保留，Main最终CSS/精确行为核对后接受工程及可核验范围。W08 B1 用临时真实模块数据库和合成资源验证 Skills 目录/创建/目录导入/详情文件树/显式保存与 1440/1280 截图；没有 W08 Skills 专属原图，独立错误态视觉和详情/非空目录渲染仍为 U，不输出全量视觉分。完整48项视觉评分仍因固定参考欠缺而INCOMPLETE；缺少固定参考的状态、真实 IME、长时/异常网络流、完整恢复和 A2 选中账号导入仍未验。
