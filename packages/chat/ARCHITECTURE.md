# 聊天管理模块

更新：2026-11-11（W01）。公共包 `@workbench/chat`。

## 所有权

聊天、消息、附件、输入队列、聊天级覆盖设置、目录命令、执行与原生引用关联，以及用户可见记录。聊天只是 catalog/runtime 能力的消费者；同一聊天最多一个活动执行。

## 公开入口

`packages/chat/src/index.ts` 导出：

- `createChatModule(options)`：不打开数据库、不启动模型、不建立原生 Session。
- `ChatService`：W01 固定 `create`、`read`、`submit` 三个入口；队列编辑、停止/继续、设置和核对在 W05 补齐。
- `ChatSummary`、`ChatInputRequest`、`ChatInputReceipt`（稳定 inputId 幂等）、`chatMigrations`。

W01 默认 service 明确返回 `chat_unavailable` / `not_implemented`，不伪造聊天或队列状态。

## 依赖

- 允许依赖：catalog、runtime 的公开入口。
- 禁止依赖：server、web；不直接导入 SQLite 驱动、原生协议或厂商 SDK。
- 表与迁移归本模块所有；server 只注入连接和迁移账本。

## 与 SIDERA 的边界

SIDERA 的 Task/WorkerItem/控制面不是本模块依赖。未来 SIDERA 通过宿主适配层消费 catalog/runtime，不把任务阶段塞进聊天记录。旧 Run 与单轮 execution 的映射由宿主适配层保存，聊天不宣称二者是同一对象。
