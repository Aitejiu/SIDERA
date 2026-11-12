# Agent Workbench 开发规则

本规则仅适用于此独立项目。开始项目工作前先读 ARCHITECTURE.md，再读当前计划及受影响模块说明。零工具 READY 先于任何项目读取；模块启动取得 Main 的 GO，模块内后续轮次按已授权闭环由原 Executor 派发，不重复等待 Main。

## 三角色与最新模型决定（2026-11-11）

- Main：需求、架构、设计、模块实施计划、争议诊断和模块最终验收。Main 不写产品实现代码或测试。用户最新授权模块内普通修复由 Executor/Reviewer 直接闭环，不再每轮交回 Main。
- Executor：按 Main 有界模块计划写代码/测试，核实普通review发现、记录范围内修复小计划和轮次改进，并组织同一审查岗位复核。用户指定本机 OpenCode，`opencode-go/deepseek-v4.1-flash#max`；实际模型名 DeepSeek V4.1 Flash 1017，reasoningEffort=max。先 READY、核对真实 Session/消息元数据再 GO；无匹配路由则停止派发，不能自行换模型或 Provider。
- Reviewer：只读独立代码/UI 审查，显式 `gpt-6.1-sol`、reasoning effort=max、`--no-daemon`。模块启动由 Main 核对实际元数据并授权；模块内后续新上下文由原 Executor 按同一规则核验后 GO，不逐轮等待 Main。每轮先读 [REVIEW.md](REVIEW.md)，按风险深度、证据筛选和增量复核流程执行；执行者不能审自己的改动。

所有开发角色在可见 Herdr/hc 终端中运行。启动参数/原生会话设置选模型，提示词不算模型选择。不改全局配置，不复用不同模型的旧执行上下文。终端身份和模型证据写 docs/private/development。任一角色均不得派生额外 Agent。模块内 Executor 可按 Main 预置规则刷新既有 Reviewer 终端的原生聊天上下文（如已核实的 `/new`），不创建额外角色/进程；新上下文仍须零工具 READY 和实际模型/max核验后再 GO。

执行者持续使用 registry 中同一个原生 Session；换任务、修复或上下文变长均沿原会话继续，需要时压缩或用原 Session ID 恢复，不自行新建替代会话。原会话确实无法恢复或模型路由不匹配时，保留现场并向用户报告，再决定替换。

新的 review 轮次默认使用独立新会话，UI 审查必须每轮新上下文；已在进行的轮次不因此重开。每种角色只保留一个当前终端；替换 reviewer 时保留回执并关闭本项目旧的空闲 reviewer 终端。

模块内 Executor 完成一轮后通知已核实的 Reviewer；普通 REPAIR/补证直接回原 Executor。模块 ACCEPT 由 Reviewer 完成回调直接通知 Main，并同步 Executor；范围/产品争议和已到停点的阻断也直接通知 Main。Executor另交实现与验证材料，Main最终验收。地址从本项目 registry 读取：Main使用稳定原生会话ID，Executor使用原终端；按消息接续，不持续轮询/阻塞等待，不改全局配置。

## 模块内闭环与交付（用户 2026-11-12 确认）

Main 先定义模块目标、可写路径、公开接口、保留行为、验证/完成条件和争议边界。模块内每轮 review 后由 Executor 核实发现并记录执行/审查反馈，Reviewer 独立复核；需要改进时先沉淀本模块的迭代措辞、规则和修复小计划，再开始下一轮。按 [迭代规则](docs/private/development/iteration-rules.md) 保留记录。

普通修复/补证无需 Main 逐轮确认。涉及新产品行为、模块职责/接口/权限改变，双方有无法用既有依据解决的争议，或达到既定三轮上限仍不能收敛时，保留证据和双方意见交 Main。模块完成提交固定commit、证据、全部发现处理/迭代记录与未验项，Main再汇总检查两方表现和接受模块；独立审查仍不代替人工体验。

## 推进与回执

按 docs/private/progress.md 的顺序推进。用户已经授权普通开发、真实模型验证和局部修复，无需反复申请批次/prompt上限。范围内的确定性bug由执行/审查闭环；争议和超范围事项交 Main。不能为跑通而改模块职责、缩减已确认能力或绕过权限。

模块完成或需要讨论时交付回 Main。Main 核对交付和独立审查，验收后按计划在既有授权内继续推进；需要用户共同决策时，先归纳事实、影响、可选方案和建议，再直接与用户讨论。原始报告和回执作为 Main 内部核验材料；重复或迟到通知登记去重，对用户报告实质结果和待决策事项。

任务必须写清目标、公开接口、精确写路径、基线、保留行为、验证和停点。超出边界或真正产品决策交 Main；普通实现选择和计划内修复不用问用户。暂停时停止 owned 角色工作并保留编辑；超时先检查同一终端，不重复派发。

Reviewer 报 ACCEPT、REPAIR、INCOMPLETE、STOP_SCOPE 或 NEEDS_USER，并给具体证据；测试通过不等于真实功能通过。Multica 对齐逐轮使用原始初始化消息加有界 brief，核对对应源码及同状态/视口渲染；缺参考状态标未验证，不能自行创造新美学。三轮上限及评分规则以私有 reviewer 初始化消息为准。

本机已有 SIDERA、Multica 是只读参照，不修改其源码/数据库，不恢复其暂停任务。产品使用与开发角色的模型配置是两回事。

用户要求现有代码/数据合同可复用则复用，并能后续逐模块拼回 SIDERA。按 docs/private/references/sidera-reuse-and-composition.md 的清单迁入/抽取并记录来源；基础运行能力必须可被无 chat/Web 的宿主使用。不能因独立仓库而全量重写，也不能依靠运行时 import兄弟仓库来假装独立。

## 私有资料

docs/private 保存设计、计划、运行/模型/审查证据和进度，保持本地。秘密使用受控来源，不贴回执。README 面向用户，公开 API 文档面向消费者。本轮仅个人本地使用，不创建远端或推送。
