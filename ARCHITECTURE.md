# Agent Workbench 架构入口

更新：2026-11-18。Agent Workbench（工作台）是独立的本地 Agent 使用产品，一种 Harness。OpenCode、Codex、Pi 等后端称为 Runtime；“工作区”仅指用户本机项目目录。

任何需求、设计、诊断、实现、测试、审查或验收前先读本文，再读受影响模块说明。初次创建模块按下表补充就近文档并保持索引可达。

## 目标与职责

用户登记本机 Runtime，配置可复用角色与其指令、Skills、MCP、记忆连接和权限，然后进行持久日常聊天及项目工作。首版 OpenCode、本机桌面 Web；用户项目在原目录工作。SIDERA 的任务控制面、Planner、任务体系和数据库不是依赖。

原生上下文组织、历史、压缩和模型/工具循环归 Runtime。工作台按真实能力交付配置，不建立统一上下文引擎。记忆通过 MCP 引擎提供；正文、组织与检索归引擎，不预设个人/角色/项目三层。

## 模块索引与允许依赖

| 模块 | 就近说明 | 所有权 | 状态 |
| --- | --- | --- | --- |
| 配置目录 packages/catalog | packages/catalog/ARCHITECTURE.md | 角色、运行配置、完整资源包/绑定/凭据引用、有效设置解析 | W03 + W08 A1 资源持久基础 |
| Runtime 接入 packages/runtime | packages/runtime/ARCHITECTURE.md | 安装/能力、原生适配、执行/Session/进程及事件；共享资源 ABI/reader 合同 | W04A/W04B及W07显式模型元数据检查已接受；W08 A1 共享 ABI 已固定，A2 工程 headless 资源交付已接，待 Main checkpoint/首次独立审查 |
| 聊天管理 packages/chat | packages/chat/ARCHITECTURE.md | 聊天、输入、附件、队列、控制、记录和原生关联 | W05 工程：持久队列/记录/HTTP/SSE；Web 留 W06 |
| 产品入口 apps/server | apps/server/ARCHITECTURE.md | 启动注入、本机管理连接、HTTP/SSE | 安装/配置、W04B 执行、A1 资源包路由及 A2 preparation 资源只读状态路由 |
| 产品界面 apps/web | apps/web/ARCHITECTURE.md | 页面、交互、导航和客户端草稿 | W06聊天及W07配置维护工程/可核验桌面范围已接受；完整视觉与人工体验仍未验 |

产品入口消费各模块公开接口；chat 可调用 catalog/runtime；catalog 可读取 runtime 的公开能力描述；runtime 不依赖 catalog/chat 的内部对象或存储。Web 只消费公开 API，不导入后端或厂商协议。server/web 属于同一产品层，不是新增两块业务内核。

一个事实一个所有者。共用 SQLite 连接不授权跨模块表查询/修改，存储工厂在启动处注入。禁止把原生 SDK、内部 ORM 或流程判断塞入通用 common 包规避依赖。

## 复用与后续拼装（用户 2026-11-11 再次明确）

独立交付同时必须可组合。先检查现有 SIDERA 代码和公开接口，能直接复用的带来源迁入，需抽离的保留通用逻辑与回归案例，不为独立仓库而全部重写。运行时不得依赖兄弟仓库路径或原 SIDERA 数据库。

catalog/runtime 提供不依赖 chat/Web/浏览器身份的公开能力和显式宿主工厂。外部调用可使用稳定角色与指定修订，传入工作目录、输入和授权端口，启动/观察/停止执行；聊天是消费者，不是全部运行能力的必经入口。宿主注入权限，基础包不反向导入 Task、WorkerItem 或 SIDERA 内部数据模型。

未来 SIDERA 在宿主装配/集成边界消费这些能力，沿用或明确映射既有 Profile/Resource/操作/事件合同。旧 Run、新单轮 execution、原生 Session 不机械视为同一对象。控制面管理任务排序与流控，工作台 runtime 管实际运行与容量；不为 Worker 另建原生执行内核。

本轮保留迁入来源清单、合同映射和无聊天的 headless 宿主验证。后续接回时角色/Runtime真源只保留一套；历史与数据迁移另写计划，不现在双写或删除旧数据。细节见 docs/private/references/sidera-reuse-and-composition.md。

## 核心不变量

1. 角色是共享可更新配置。每轮真正开始时读取当前值；运行中的配置保持。聊天显式模型/思考覆盖仅影响对应字段。
2. chatId、inputId、executionId、原生 Session/Thread 引用、进程身份各自独立。新建/打开聊天不启动模型；完成一轮不删除聊天。
3. 同角色同项目可以多开独立聊天，上下文/草稿独立、实际项目文件共享。同聊天仅一轮执行，产品队列只派发当前输入。
4. 普通停止中断当前轮并暂停队列；用户主动继续。关页不停止、不重发。结果不明先核对原操作。
5. 已有聊天换项目通过 `/cd` 有序控制输入，和消息按提交顺序执行；成功才更新目录，失败暂停后续。中断优先不越过目录命令。
6. 角色选中的 Skill/MCP 原生交付且不串角色；配置与项目/全局 CLI 分开。完整 Skill 按需加载，不把全部文本拼到提示词。
7. 工具选择、原生审批和真实沙箱分别表达。能力不足明确提示，权限不静默放宽；cwd 不是 OS 沙箱。
8. 实际 provider/model/variant 明确，不隐式换 Key、换 Provider 或 fallback。凭据不进入普通 DTO、日志、URL或进程参数。
9. 只有真实原生事件支撑运行/停止/恢复/工具结果。产品记录不是第二套模型历史；恢复失败需明确新上下文分界。
10. 一条配置解析→Runtime 原生执行链；接新 Runtime 主要改 Adapter/注册/能力说明。新增公共能力先改合同，不在界面铺厂商分支。

## 交付与变更

单仓库、模块化本机服务，TypeScript/Node24、React/Vite、Fastify、SQLite。无 Docker/额外数据库服务要求；不按模块数量拆服务，也不每聊天一套常驻产品网关。

每个实现/修复任务写清归属、公开入口、写路径、保留行为及验证。模块新增补就近说明；合同变化同步说明与边界检查。职责、依赖方向或已确认产品行为有实质变化时，交 Main 带具体事实请用户决定；普通局部修复按已有授权继续。

详细私有设计和顺序计划见 docs/private/specs/2026-11-11-agent-workbench-design.md 与 docs/private/plans/2026-11-11-agent-workbench-implementation.md；进度唯一入口 docs/private/progress.md。缺少私有文档的消费者仍可从本架构及未来公开 API 文档理解模块边界。

已实现接口说明见 [公开模块 API](docs/api/README.md)。文档只描述已接受的接口，不把配置记录或接口预留当成真实模型/页面验收。

首版尚在建立阶段，设计不是完成声明。独立审查、真实使用与用户人工体验分别记录。
