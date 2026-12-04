# Agent Workbench 开发规则

本规则仅适用于此独立项目。开始项目工作前先读 ARCHITECTURE.md，再读当前计划及受影响模块说明。零工具 READY 先于任何项目读取；模块启动取得 Main 的 GO，模块内后续轮次按已授权闭环由原 Executor 派发，不重复等待 Main。

## 三角色与当前模型（2026-12-02）

- Main：需求、架构、设计、模块实施计划、审查结论研判与后续执行调整、争议诊断和模块最终验收。Main 不写产品实现代码或测试，也不挂起轮询等待；空闲待命，由 Executor 或 Reviewer 通过 `hc send t3d` 事件唤醒。当前运行于本机 Antigravity CLI（可见 Herdr 终端 `t3d`，稳定原生会话 `dda844c8-2a3d-428a-ba8b-2d9f75829de0`）。
- Executor：按 Main 有界模块计划写代码/测试；完成后若满足送审条件，刷新既有 Reviewer 上下文、核验零工具 READY 后发起审查；若遇执行模糊或需确认边界，直接通过 `hc send t3d` 向 Main 确认。用户指定本机 Antigravity CLI（`agy`），显式 `Gemini 4 Hydrogen (XHigh)`（`gemini-4-hydrogen-xhigh`）。先零工具 READY、核对真实原生会话/transcript 元数据再 GO；持续复用同一原生会话，不自行换模型或新建替代会话。
- Reviewer：只读独立代码/Web 功能审查，显式 `gpt-6.2-sol`、reasoning effort=`xhigh`、approval=`never`、`--no-daemon`。每轮先读 [REVIEW.md](REVIEW.md)，检查功能/合同、代码模块与 guard 消融、过度防御；审查完成后由原生回调**直接通知 Main（`t3d`）**，由 Main 根据审查结果决策并调整 Executor 的后续执行。

所有开发角色在可见 Herdr（`herdr-app` / `hc`）终端中运行。启动参数/原生会话设置选模型，提示词不算模型选择。不改全局配置，不复用不同模型的旧执行上下文。终端身份和模型证据写 docs/private/development。任一角色均不得派生额外 Agent。模块内 Executor 可按规则刷新既有 Reviewer 终端的原生聊天上下文（如 `/new`），不创建额外角色/进程；新上下文须核对零工具 READY、实际选定模型和强度与回调后再 GO。

执行者持续使用 registry 中同一个原生 Session；换任务、修复或上下文变长均沿原会话继续，需要时压缩或用原 Session ID 恢复，不自行新建替代会话。原会话确实无法恢复或模型路由不匹配时，保留现场并交 Main 判断。

新的 review 轮次默认使用独立新会话，Web 功能审查必须每轮新上下文；已在进行的轮次不因此重开。每种角色只保留一个当前终端；替换 reviewer 时保留回执并关闭本项目旧的空闲 reviewer 终端。

事件驱动闭环（2026-12-02 用户确认）：Main 派发后立即结束回合保持空闲，不挂起等待；Executor 完成后按情况转交 Reviewer 检查，或就模糊点直接通知 Main；Reviewer 检查完成后由回调直接通知 Main（不绕过 Main 直接驱动 Executor 修复），由 Main 研判审查结果并下发 Executor 下一步指令。仅在出现重大架构/产品分歧或必须用户亲自介入/授权时才停下等待用户，停下时向用户清晰总结当前卡点、待商讨事项或需用户解决的问题。

## 模块内闭环与交付（用户 2026-11-12 确认）

Main 先定义模块目标、可写路径、公开接口、保留行为、验证/完成条件和争议边界。模块内每轮 review 后由 Executor 核实发现并记录执行/审查反馈，Reviewer 独立复核；需要改进时先沉淀本模块的迭代措辞、规则和修复小计划，再开始下一轮。按 [迭代规则](docs/private/development/iteration-rules.md) 保留记录。

普通修复/补证无需 Main 逐轮确认。涉及新产品行为、模块职责/接口/权限改变，双方有无法用既有依据解决的争议，或达到既定三轮上限仍不能收敛时，保留证据和双方意见交 Main。模块完成提交固定commit、证据、全部发现处理/迭代记录与未验项，Main再汇总检查两方表现和接受模块；独立审查仍不代替人工体验。

## 推进与回执

按 docs/private/progress.md 的顺序推进。用户已经授权普通开发、真实模型验证和局部修复，无需反复申请批次/prompt上限。范围内的确定性bug由执行/审查闭环；争议和超范围事项交 Main。不能为跑通而改模块职责、缩减已确认能力或绕过权限。

卡点分流：范围内可核实的选择由 Executor 处理。遇到模型/配置冲突、交付阻塞、授权不明或需要改变产品范围时，Executor 按[卡点投递](docs/private/development/reviewer-notifications.md#执行者卡点)直接交 Main，附固定目标、事实、已尝试项和建议；只暂停依赖该决定的工作，不开面向用户的选择弹窗。Main 能在既有授权内决定就接续原会话；只有确需用户授权、偏好或亲自操作时才由 Main 询问用户。

模块完成或需要讨论时交付回 Main。Main 核对交付和独立审查，验收后按计划在既有授权内继续推进；需要用户共同决策时，先归纳事实、影响、可选方案和建议，再直接与用户讨论。原始报告和回执作为 Main 内部核验材料；重复或迟到通知登记去重，对用户报告实质结果和待决策事项。

任务必须写清目标、公开接口、精确写路径、基线、保留行为、验证和停点。超出边界或真正产品决策交 Main；普通实现选择和计划内修复不用问用户。暂停时停止 owned 角色工作并保留编辑；超时先检查同一终端，不重复派发。

实现与审查优先用最小改动满足已承诺行为。新增 guard、包装层、兼容分支或校验须能对应本项目支持的用法/真实数据；静态消融先判断删去后影响哪个合同。已有结论与检查复用，额外运行须能改变下一步决定。必要授权、秘密边界、异步所有权与真实旧数据兼容照常保留。方法见 REVIEW.md，不以减少行数代替正确性。

Reviewer 按 [REVIEW.md](REVIEW.md) 给出判定与证据；同一有界改动最多三轮。功能阶段只验功能、合同和实际可用性，不做 Multica 视觉评分，缺对照图不阻断交付。前端设计另开模块时，可读 [Multica 设计语言参考](docs/private/references/multica-design-language.md)。

本机已有 SIDERA 与 `/Users/aitejiu/new_repo/{multica,t3code,munder-difflin}` 均为只读参照，不修改其源码/数据库，不恢复其暂停任务。产品使用与开发角色的模型配置是两回事。

设计新功能或模块方案前，先查 `/Users/aitejiu/harness-knowledge/harness-knowledge/wiki/project-studies/reference-projects-guide.md`（及对应 `multica.md`、`t3code.md`、`munder-difflin.md`），再到 `/Users/aitejiu/new_repo/` 阅读对应成熟项目的真实源码实现，直接借鉴其已验证的设计机制与边界处理，避免凭空反复重设计。

用户要求现有代码/数据合同可复用则复用，并能后续逐模块拼回 SIDERA。按 docs/private/references/sidera-reuse-and-composition.md 的清单迁入/抽取并记录来源；基础运行能力必须可被无 chat/Web 的宿主使用。不能因独立仓库而全量重写，也不能依靠运行时 import兄弟仓库来假装独立。

## 私有资料

docs/private 保存设计、计划、运行/模型/审查证据和进度，保持本地。秘密使用受控来源，不贴回执。README 面向用户，公开 API 文档面向消费者。本轮仅个人本地使用，不创建远端或推送。
