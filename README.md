# Agent Workbench

在自己的 Mac（或 Linux）上，使用本机已经安装的 AI 命令行工具创建并管理多个独立智能体（角色）。不同角色可以共享同一份本机工具安装与登录，各自隔离系统指令、模型与思考强度、Skills、MCP / 托管记忆、权限策略与对话上下文，无需 Docker、额外数据库服务或云端控制面。

## 当前支持范围（Mac / Linux 首版）

工作台底层运行时已统一接入 `@botiverse/oar@0.143.0`，自动发现并支持 14 类主流本机 AI CLI。能发现本机工具不等于该工具的所有能力都受支持；工作台按每个适配器的真实能力矩阵开放对应操作：

| 运行时（Runtime） | 当前真实支持能力 | 当前不支持 / 边界 |
| --- | --- | --- |
| **Codex CLI / Claude Code** | 本机发现与登记、沿用 CLI 原生登录（`native_current`）或可选工作台凭据、模型目录与配额窗口状态检查、多轮流式协议对话、无人值守工具执行、跨目录会话迁移（`/cd`）、动态 PNG 图片输入、角色 MCP（`claude` 带凭据走严格 POSIX FIFO 零落盘交付）与按需 `workbench-skill-v1` Skills（`serveMcpTools`）、运行用量聚合；**Codex CLI** 在 macOS 上另支持 **自有交互终端（`/terminals`）**（经隔离 `herdr-core` 运行 `codex --no-daemon`，默认只读被动观察、显式接管单写者输入租约、重建与关闭） | 统一采用无人值守工具权限模型，不提供交互审批卡片（`oar_noninteractive_permissions`）；Claude Code 不支持交互终端 |
| **OpenCode（`v1` / `v2`）** | 本机发现与登记、原生登录或工作台凭据、模型目录探测、多轮流式协议对话、角色 MCP 与按需 Skills、动态 PNG 图片输入（支持图片的 `v2`）、运行用量聚合与显式开启新上下文（Context Restart） | 不支持跨目录会话迁移（`oar_resume_cwd_unsupported`）、交互终端或交互审批卡片 |
| **Pi** | 本机发现与状态检查、协议对话执行、按模型能力判断的 **PNG 图片附件**、角色 MCP 与按需 Skills（在可选 Pi SDK 就绪时）、运行用量聚合 | 缺少可选 Pi SDK 时保留登记与版本探测，但执行能力诚实降级为 `pi_sdk_dependency_missing`；不支持跨目录会话迁移或交互终端 |
| **其余 10 类 OAR CLI（`antigravity` / `agy`、`kimi`、`grok`、`qwen`、`dsh`、`factory` / `droid`、`qoder` / `qodercli`、`codebuddy`、`devin`、`bottega`）** | 统一被动本机发现与登记（含品牌与建议最低版本信息）、原生账号状态/配额窗口与模型检查、多轮流式协议对话、按适配器真实能力开放的动态 PNG 图片输入（如 `grok`/`factory`）、角色 MCP（`qoder` 带凭据同样走严格 POSIX FIFO）与按需 Skills（受 OAR 拒绝项约束诚实门禁）、运行用量聚合 | 外部凭据型 CLI（如 `dsh`、`bottega`）不提供原生登录向导；不支持跨目录会话迁移（仅 `codex`/`claude` 支持）、交互终端或交互审批卡片 |

## 环境前提、安装与启停

### 环境要求

- **Node.js `>= 24.16.0`**（Node 24 LTS）与 **npm**（已在 Node 24.19 / npm 11 验证）。
- **macOS 从源码构建**需要 Xcode Command Line Tools（可运行 `xcrun --find clang` 检查，用于编译本机进程身份观测辅助程序与原生依赖）。
- **使用交互终端（`/terminals`）**需要本机已安装 `hc`（`herdr-core`）及 Codex CLI；工作台默认按 `WORKBENCH_HERDR_CORE_PATH` → `~/.local/bin/hc` → `PATH` 顺序定位可执行文件，不会扫描或接管开发者自己正在使用的 Herdr 终端。

### 安装、构建与启动

在普通用户终端进入项目根目录后依次执行：

```bash
npm ci
npm run build
npm start
```

启动后在浏览器打开 `http://127.0.0.1:4519/roles`。

- 服务默认**仅监听本机回环地址**（`127.0.0.1:4519`），拒绝非回环 `WORKBENCH_HOST`（如 `0.0.0.0`）以防外网暴露。
- 端口被占用时可通过 `WORKBENCH_PORT=4520 npm start` 切换端口；启动校验会在绑定前拒绝非法端口或无效目录配置。
- 空闲或常规运行态下，在启动终端按 `Ctrl-C` 或向服务进程发送 `SIGTERM`，服务会有序关闭活跃流、回收工作台自有的受管子进程（含全部 OAR 受管会话子进程、按需 Skill HTTP MCP 服务及隔离的 `herdr-core` / Codex 交互终端），并在确认全部回收成功后以退出码 `0` 退出。需注意两项例外：
  1. 当服务前台终端正在运行原生 CLI 官方登录向导时，**首次 `Ctrl-C` 仅取消该登录向导**，HTTP 服务继续运行（再次在空闲态按 `Ctrl-C` 或发送 `SIGTERM` 才会关闭服务）；
  2. 若关闭活跃流或核实受管子进程退出/清理过程中出现失败，服务会记录 `shutdown failed` 并以退出码 **`1`** 退出，不会伪装为 `0`。
- 首次安装依赖需要网络；后续是否联网、是否产生模型费用取决于所选 CLI 工具及账号。导入或安装本仓库不会读取系统密钥，也不会自动发起任何模型调用。

## 日常使用指南

### 1. 登记运行时与检查账号状态

1. 通过 `npm start` 启动后，工作台会在后台自动扫描并登记本机可用的 Agent CLI 安装（不阻塞端口启动；单条坏路径隔离到告警）。同一工具的多份安装按规范路径独立保留，并可通过 `PUT /api/runtimes/preferences/:kind` 指定该品牌的默认版本；新装工具后可随时触发 `POST /api/runtimes/sync` 重新扫描。
2. 被动发现列表（`GET /api/runtime-discovery`）仍保持零执行、不查登录、不启会话；也可继续通过 `POST /api/runtimes` 按绝对路径显式登记任意安装。
3. **优先沿用本机登录（`native_current`）**：工作台通过对应适配器提供的只读命令检查当前登录与原生配置目录状态。已登录时直接沿用，无需再次粘贴 API Key。
   - 「未登录」与「无法确认」分开提示，「无法确认」不等于没有账号。
   - 若明确未登录且界面提示支持，可在前台服务终端打开该 CLI 的官方登录向导，或复制界面给出的带作用域命令在自己的终端执行，完成后再回工作台重新检查。
4. **可选工作台受控凭据（`/connections`）**：对于支持工作台凭据模式的适配器（如 OpenCode 模型凭据或 MCP 密钥），可通过「连接」页登记凭据引用（模型凭据支持可选 `providerId` 标识以辅助按厂商归类），密钥写入系统受控存储（macOS Keychain / Linux Secret Service），不落盘到 SQLite、普通接口响应或日志中。**切勿在聊天输入框、项目文件或命令行参数里粘贴密钥。**

### 2. 创建角色、Skills、MCP 与托管记忆

- **角色与运行配置（`/roles`、`/runtime-configs`）**：在运行配置中绑定已登记的运行时、账号来源（`native_current` 或工作台凭据）与默认模型/思考强度；在角色中设置名称、指令与可选模型/思考覆盖。同一安装下可建立多个角色，保存角色不会发送模型请求。
- **Skills 包（`/skills`）**：支持创建、导入多文件 `SKILL.md` 包（需保留合法 YAML frontmatter，如 `name` 与 `description`），可在文件树中编辑、新增辅助文件并保存新修订。角色绑定固定到精确修订号，需在角色「能力 → Skills」中显式升级保存，不会静默覆盖既有绑定。
- **普通 MCP 定义（角色详情「能力」页签）**：在角色详情页（`/roles/:roleId` →「能力」页签）创建、编辑与绑定 `workbench-mcp-v1` 的 `stdio` / `http` MCP 定义。
- **托管记忆（`/connections?view=memory`）**：在 `/connections?view=memory` 创建与管理内置托管记忆连接（固定封装 `@modelcontextprotocol/server-memory@2.1.1`，数据隔离保存于工作台数据目录），随后在角色「能力」页签显式绑定；`/connections` 主视图用于管理受控凭据引用。

### 3. 对话、项目引用、附件与排队控制

- **新建对话与首轮前切换角色（`/chats`）**：创建或打开对话不会启动模型进程。在**尚未发送首轮消息前**，可通过聊天页角色选择器在同一运行时安装内切换负责角色；一旦已派发过轮次，当前版本暂不支持中途更换角色。
- **本地命令与有序 `/cd`**：
  - `/help` 与 `/status` 为即时本地命令，直接记录到当前聊天视图，不占用队列也不调用模型。
  - `/cd <路径>` 作为有序控制输入进入队列，按提交顺序在队列头部执行目录切换（支持绝对路径、相对路径及 `~/...`）；切换失败时保持原目录并暂停后续排队输入，防止误在错误目录执行。
- **项目文本行段引用**：默认仅授权服务自建的聊天工作区。若需在聊天中引用自己的本地项目目录，请在启动前显式设置绝对路径：

  ```bash
  WORKBENCH_PROJECT_ROOT=/path/to/your-project npm start
  ```

  若还希望在输入框的 `/cd` 提示菜单中展示该已授权根目录，请同时显式开启：

  ```bash
  WORKBENCH_PROJECT_ROOT=/path/to/your-project WORKBENCH_SHOW_PROJECT_ROOTS_IN_COMPOSER=1 npm start
  ```

  在输入框点击「项目引用」并指定相对路径及可选 1 起始起止行号，服务在提交受理时读取 UTF-8 普通文件快照（不跟随符号链接；单次最多 20 项、单文件上限 2 MiB、所选文本合计上限 256 KiB）。
- **附件与图片**：支持选择、粘贴或拖入文件（单文件上限 100 MiB、单次最多 10 个）。`.txt` / `.md` 以提交时完整 UTF-8 正文随提示词进入模型（与项目引用共享 256 KiB 文本选段上限及 100,000 UTF-16 单元总长度上限）；PNG 图片（每输入合计上限 8 MiB）按所选运行时的真实能力约束（`capabilities.execution.constraints.images`）及模型目录的 `input` 模态动态判定，不支持时会拒绝并保留草稿。未发送草稿按聊天保存在当前浏览器标签页，切换聊天或刷新页面不会自动发送。
- **队列管理、中断与执行权限模型**：
  - 队列中尚未被消费的待发输入支持在线编辑或撤回。
  - 点击 `Stop` 会暂停队列并向当前原生执行发出中断；点击排队消息上的「中断并发送」可安全中断当前轮并优先推进目标消息（不会越过前序未完成的 `/cd`）。
  - 正常编码会话采用 OAR 无人值守工具执行模型（`oar_noninteractive_permissions`），不提供虚假交互审批流；跨目录迁移/只读核验打开时则自动收紧为最小只读/plan 核验模式。
- **执行记录（Trace）、运行用量汇总与上下文重启**：
  - 每轮助手回复下可展开「执行记录」，查看持久化的请求/实际模型、原生用量（原生未提供时诚实标缺）、公开思考与可展开的工具调用详情（调用 ID、记录片段、输入/输出/错误预览）。
  - `GET /api/runtimes/:runtimeId/usage?days=7|30|90` 与品牌级 `GET /api/runtimes/kinds/:kind/usage?days=7|30|90` 提供真实运行用量聚合（按单次执行最新 `usage` 事件去重、`totalTokens = inputTokens + outputTokens`、UTC 逐日零填充统计、按角色与模型拆分及绑定角色清单；在 `npm start` 启动模式下同步只读汇总 OpenCode/Claude Code/Codex/Pi 本机原生 CLI 历史用量并与工作台会话严格去重）。
  - 若旧原生会话在底层丢失并触发精确的 `session_resume_not_found`，聊天会暂停队列并提示用户显式「开启新上下文」，旧历史原样保留，新会话仅在下一次显式发送消息后建立。

### 4. 交互终端（`/terminals`）

- 仅对已登记且本机具备 `herdr-core`（`hc`）的 **Codex CLI** 开放创建；协议适配器（如 OpenCode）会被明确拦截并说明原因。
- 打开终端页面时**默认进入只读被动观察态**（不写入任何字节、不抢夺尺寸），多个浏览器标签页可同时观察同一终端。
- 点击「接管输入」可获取单写者控制租约，其余标签页自动保持只读直至控制方释放或断开宽限期满。持有租约时支持发送草稿文本、快捷键、中断、窗口尺寸调整，以及重建新世代或关闭终端；关闭浏览器标签页不会杀死后台正在运行的终端进程。

## 数据目录、常用环境变量与备份

### 常用环境变量

| 变量名 | 默认值 / 说明 |
| --- | --- |
| `WORKBENCH_HOST` | `127.0.0.1`（仅允许 `localhost`、`127/8` 或 `::1`） |
| `WORKBENCH_PORT` | `4519`（`1`–`65535` 整数） |
| `WORKBENCH_DATA_DIR` | macOS：`~/Library/Application Support/Agent Workbench`；Linux：`$XDG_DATA_HOME/agent-workbench`（未设置时为 `~/.local/share/agent-workbench`） |
| `WORKBENCH_PROJECT_ROOT` | 未设置（可选；允许项目行段引用与 `/cd` 访问的本机绝对目录） |
| `WORKBENCH_SHOW_PROJECT_ROOTS_IN_COMPOSER` | `0`（设为 `1` 时仅在输入框 `/cd` 提示中显示已配置的根目录，不枚举子目录） |
| `WORKBENCH_HERDR_CORE_PATH` | 未设置（可选；显式指定 `hc` 可执行文件绝对路径） |
| `WORKBENCH_LOG_LEVEL` | `info` |

### 单服务写入锁与备份说明

- 同一 `WORKBENCH_DATA_DIR` 通过独立锁库 `workbench.service-lock.sqlite3` 强制**单服务写入锁**：若已有实例持有该目录，第二个指向同一数据目录的进程会在启动阶段明确拒绝退出，防止并发损坏 SQLite 状态。
- **备份范围**（请先正常停止服务再复制整个 `WORKBENCH_DATA_DIR`）：
  - `workbench.sqlite3`（角色、运行配置、资源修订、凭据引用、聊天输入/记录与执行/终端元数据）
  - `catalog-resources/`（不可变 Skills/MCP 包提交快照）
  - `memory-connections/`（托管记忆 JSONL 图谱文件）
  - `runtime/`（工作台自有原生运行配置与持久状态）
  - `chat-attachments/`（已上传聊天附件原字节）
- **备份不包含**：系统 Keychain / Secret Service 中保存的密钥原文、各 AI CLI 在用户家目录（如 `~/.opencode`、`~/.codex`、`~/.claude`）维护的原生登录与自身配置、以及外部本地项目仓库本身。

## 已知限制

- **仅限本机回环单用户访问**：暂未开放手机端、跨机远程配对、多机总览或多用户鉴权。
- **聚焦角色与单聊工作台**：不包含复杂任务控制面、自动规划/编排或自动多角色组队。
- **已有历史轮次的对话不支持中途切换角色**：角色切换仅限尚未派发首轮消息前且在同一运行时安装内进行。
- **交互终端（`/terminals`）平台范围**：当前仅支持 macOS + `herdr-core`（`hc`）+ Codex CLI。
- **运行前真实模型与沙箱边界**：工作区目录（`cwd`）本身不是操作系统级沙箱；是否联网、工具执行边界与费用以所选底层 CLI 及账号策略为准。

## 开发者与公开模块文档

工作台底层包（`@workbench/catalog`、`@workbench/runtime`、`@workbench/chat`）面向无聊天/无 Web 的独立宿主提供可序列化的 `workbench.v1` 公开契约：

- [公开模块 API 索引](docs/api/README.md)
- [架构入口与模块依赖边界](ARCHITECTURE.md)
