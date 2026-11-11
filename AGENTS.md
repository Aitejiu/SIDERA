# Agent Workbench 开发规则

本规则仅适用于此独立项目。开始项目工作前先读 ARCHITECTURE.md，再读当前计划及受影响模块说明。零工具 READY 先于任何项目读取；Main 发 GO 后才开始。

## 三角色与最新模型决定（2026-11-11）

- Main：需求、架构、设计、实施/修复计划、源码检查、诊断、调度和最终验收。Main 不写产品实现代码或测试。
- Executor：代码和测试，严格按 Main 当前有界计划。用户最新指定本机 OpenCode，`opencode-go/deepseek-v4.1-flash#max`；实际模型名 DeepSeek V4.1 Flash 1017，reasoningEffort=max。先 READY、核对真实 Session/消息元数据再 GO；无匹配路由则停止派发，不能自行换模型或 Provider。
- Reviewer：只读独立代码/UI 审查，显式 `gpt-6.1-sol`、reasoning effort=max、`--no-daemon`，Main 核对实际元数据后 GO。每轮 UI 使用新的审查模型上下文；执行者不能审自己的改动。

所有开发角色在可见 Herdr/hc 终端中运行。启动参数/原生会话设置选模型，提示词不算模型选择。不改全局配置，不复用不同模型的旧执行上下文。终端身份和模型证据写 docs/private/development。任一角色均不得派生额外 Agent。

## 推进与回执

按 docs/private/progress.md 的顺序推进。用户已经授权普通开发、真实模型验证和局部修复，无需反复申请批次/prompt上限。执行者遇到 bug 返回事实给 Main，由 Main 诊断、写修复计划后再执行；不能为跑通而改模块职责、缩减已确认能力或绕过权限。

任务必须写清目标、公开接口、精确写路径、基线、保留行为、验证和停点。超出边界或真正产品决策交 Main；普通实现选择和计划内修复不用问用户。暂停时停止 owned 角色工作并保留编辑；超时先检查同一终端，不重复派发。

Reviewer 报 ACCEPT、REPAIR、INCOMPLETE、STOP_SCOPE 或 NEEDS_USER，并给具体证据；测试通过不等于真实功能通过。Multica 对齐逐轮使用原始初始化消息加有界 brief，核对对应源码及同状态/视口渲染；缺参考状态标未验证，不能自行创造新美学。三轮上限及评分规则以私有 reviewer 初始化消息为准。

本机已有 SIDERA、Multica 是只读参照，不修改其源码/数据库，不恢复其暂停任务。产品使用与开发角色的模型配置是两回事。

用户要求现有代码/数据合同可复用则复用，并能后续逐模块拼回 SIDERA。按 docs/private/references/sidera-reuse-and-composition.md 的清单迁入/抽取并记录来源；基础运行能力必须可被无 chat/Web 的宿主使用。不能因独立仓库而全量重写，也不能依靠运行时 import兄弟仓库来假装独立。

## 私有资料

docs/private 保存设计、计划、运行/模型/审查证据和进度，保持本地。秘密使用受控来源，不贴回执。README 面向用户，公开 API 文档面向消费者。本轮仅个人本地使用，不创建远端或推送。
