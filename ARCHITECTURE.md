# SIDERA 净室（Cleanroom）四层正交架构总纲

- **状态**：唯一权威架构规范（Cleanroom Greenfield V2）
- **核心目标**：以严格单向依赖与双向可替换（向上可抛、向下可换）的四层架构，构建可独立拆包开源、亦可无缝聚合为全功能研发工作台的下一代 AI Agent 平台。

---

## 1. 全栈通用开发铁律

> **⚠️ 原则适用域声明**：全栈只有 **L1 (`@sidera/runtime`)** 是多厂商 CLI 抹平层，而 **L2 / L3 / L4** 均是构建在统一契约之上的**能力层与应用层**。本节为四层通用底线；凡涉及「多 CLI 横纵正交分解（能力轴 × 厂商方言轴）」「借力原厂最小创口」等抹平层专属法则，**仅限 L1 内部使用（见第 3.1 节）**，绝不套用到 L2~L4。

### 1.1 净室全新构建准则（Cleanroom Greenfield Standard）
1. 本工作树（`cleanroom/v2`）为彻底剔除历史业务包袱的净室分支。
2. **严禁读取、搜索、复制或引用主工作树 `/Users/aitejiu/sidera/{packages,apps,ui-redesign}` 下的任何旧源码或旧测试**。所有需要复用的客观环境事实、CLI 参数契约与配置清洗字典，均已提炼沉淀至本仓 `docs/` 规格文档中。

### 1.2 层间双向解耦试金石（向上可抛、向下可换）
每一层（$L_k$）的设计与验收必须同时通过两道硬测试：
- **向上可抛（Upward Independence）**：删掉 $L_k$ 之上的所有层（$L_{k+1..4}$），$L_k$ 必须能作为功能完整、逻辑自洽的独立无头 SDK / 工具包闭环运行；
- **向下可换（Downward Substitutability）**：将 $L_k$ 底下的具体实现整层换掉（如换掉底层驱动、换掉存储引擎），$L_k$ 自身的业务代码**零行修改**即可继续工作。

### 1.3 真接缝隔离第三方库 & 重度借力开源、克制 YAGNI
1. **只在「真接缝（Real Seam）」设适配器，拒绝无脑套娃**：
   - 凡背后对接**外部第三方开源库、操作系统底层命令、多并存后端**之处，采用**零逻辑纯 TypeScript `interface`/函数类型（Port）+ 单文件可替换 `Adapter`**（不使用脆弱的 `abstract class + extends` 继承链），确保更换开源库或底层方案**只改 1 个实现文件**；
   - 凡不依赖外部库的纯内部逻辑，直接写成**窄接口、深实现的单文件模块**，拒绝无意义的 `IService + ServiceImpl` 双文件二传手套娃。
2. **优先调成熟开源库 + 克制 YAGNI**：有成熟开源库解决的问题绝不重复造轮子；不为尚未发生的假设性需求提前加重负担。

### 1.4 四层单向依赖拓扑
- **L1 `@sidera/runtime`**（`packages/runtime`）：无头物理运行时挂载与跨 CLI 会话执行层
- **L2 `@sidera/agent`**（`packages/agent`）：无头单智能体完整 Harness（装备库、权威公共账本、跨 CLI 无损交接、横向策略插件）
- **L3 `@sidera/orchestration`**（`packages/orchestration`）：无头多智能体协作积木层（通讯唤醒、Worktree 工位租约、公共任务板、权限裁剪与薄配方）
- **L4 `SIDERA`**（`apps/*`）：模块化分栏工作台外壳、独立 UI 面板 Mods 与非智能体周边 Sidecar 服务
- **编译期边界硬门禁（`npm run check:boundaries`）**：严格锁死 `L1 <- L2 <- L3 <- L4` 单向依赖，支持随时将任意单层独立拆包发布。

---

## 2. 四层全局职责边界与负面清单

| 层级与包名 | 核心定位（一句话边界） | 向下唯一依赖端口（Port） | 严禁越界塞入本层的负面清单（防腐红线） |
| :--- | :--- | :--- | :--- |
| **L1 `@sidera/runtime`**<br>物理挂载与进程执行层 | **“给我现成物理原料，我按目标 CLI 的原生规矩无冲突挂上去，并驱动进程跑通单轮/多轮对话流。”** | 内部 `RuntimeDriverPort`（默认封入 `@botiverse/oar`）、`SandboxPort`、`McpBridgePort` | ❌ **0 数据库**（不引 `better-sqlite3` / `node:sqlite`，不建任何表）<br>❌ **0 策略大脑**（不监控水位自动触发压缩、不自动重开会话）<br>❌ **0 资产管理**（不扫本机野生技能导入、不管理技能库、不做外部 MCP 探针测试、不存多账号凭据库）<br>❌ **0 上层业务概念**（无跨 CLI 公共账本、无自动起标题、无 Web PTY 终端、无用量报表） |
| **L2 `@sidera/agent`**<br>单智能体完整 Harness | **“管理单智能体的装备库与个性化策略插件，维护权威单会话公共账本，实现跨 CLI 丝滑无损切换。”** | `RuntimePort`（对接 L1 或任意假驱动）<br>`SessionStorePort`（默认本地 JSONL，可换 SQLite） | ❌ **不直接 `import @botiverse/oar`** 或感知各 CLI 私有配置文件路径<br>❌ **不含多 Agent 派单、群聊房间或 Git Worktree 调度**（归 L3）<br>❌ **不含 HTTP 路由或前端界面逻辑**（归 L4） |
| **L3 `@sidera/orchestration`**<br>多智能体协作积木层 | **“提供多 Agent 协同干活的 4 块基础积木（通讯唤醒、工位隔离、公共任务板、权限裁剪）与组合配方。”** | `ActorPort`（唤醒/投递/中断/订阅状态） | ❌ **不在内核写死单一协作拓扑**（不把固定主从拓扑焊死在核心类）<br>❌ **不关心单个 Agent 内部如何挂技能、压缩或切 CLI**（归 L2） |
| **L4 `SIDERA` (Host & UI)**<br>模块化工作台与附属工具 | **“提供 `herdr-app / orca` 式分栏面板工作台外壳，以及与智能体推理无关的周边工程辅助服务。”** | 消费 L2 / L3 标准状态流与命令接口 | ❌ **各 UI 面板模块之间严禁互相网状 `import`**<br>❌ **附属工具（终端、文件空投、多机联邦、远程配对）严禁反向污染 L1~L3** |

---

## 3. Stage 1 / L1 `@sidera/runtime` 架构准则

### 3.1 L1 专属三大抹平层法则（仅限 L1 内部适用）
1. **借力原厂、最小创口**：中间段 Agent Loop、Prompt Cache 断点与原生会话历史（`.jsonl` / `.db`）100% 原厂直通，绝不篡改每轮用户输入；L1 只负责开局把装备按原厂规矩挂进隔离持久配置仓、结尾透传压缩参数与抓取压缩帧。
2. **能力轴 × 厂商方言轴正交分解**：`src/modules/*`（横向能力机制）内部**严禁互相 `import`，严禁 `import harnesses/*` 或 `drivers/*`，严禁出现 `if (cli === 'codex')` 等任何厂商 CLI 名字**；每家 CLI 的路径、鉴权文件与参数差异全部内聚在 `src/harnesses/<cli>/` 方言声明包中。
3. **存在即能力（Presence-as-Capability）**：不同 CLI 的可选动作（如 `steer?`、`compact?`、`fork?`、`stopTask?`、`injectHistory?`）通过会话句柄上的可选方法表达，由 TypeScript 编译器强制调用方判空。

### 3.2 L1 标准目录结构
```text
packages/runtime/src/
├── index.ts                    # 唯一公开入口（导出 contracts + createRuntime + 内置挂载模块与方言装配）
├── contracts/                  # 纯 TypeScript 接口契约（runtimeId 为开放 string，0 OAR 类型泄漏）
├── core/                       # 微内核：engine.ts、mount-builder.ts、codecs.ts（唯一 smol-toml 接缝）、session-handle.ts、redaction.ts
├── drivers/                    # 底层通信驱动层（真接缝）：driver-port.ts、oar/（唯一 @botiverse/oar 接缝）、scripted/
├── modules/                    # 横向物理挂载模块（严禁含厂商名）：auth-mount、env-mount、instruction-mount、skill-mount、mcp-mount/、permission-mount/
└── harnesses/                  # 纵向厂商方言声明包：claude/、codex/、antigravity/、opencode/、pi/、dsh/
```

详细接口定义、数据资产表与分批验收要求见 [docs/l1-runtime-cleanroom-spec-and-assets.md](docs/l1-runtime-cleanroom-spec-and-assets.md)。
