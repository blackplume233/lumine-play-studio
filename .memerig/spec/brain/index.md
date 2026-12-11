# AgentBrain Specs

本目录记录 AgentBrain（`services/planner/brain/` 与 `services/planner/`）的模块边界、上下文工程、世界状态黑板、长期记忆与外部检索的工具契约与演进设计。

> 遵循 [Spec 总览](../README.md) 原则：本文区分**当前已上线契约**与**演进中目标设计**（关联任务 `.memerig/tasks/12-07-agent-brain-cohesion-memory/`），不把规划中的目标结构当作已实现行为。

## Pre-Development Checklist

修改 `services/planner/brain/`、`services/planner/` 或 `services/control/` 中的大脑调度代码前，逐项核对：

1. 阅读 [.memerig/rules/index.md](../../rules/index.md) 及适用的规则正文（`core.md` 始终适用）。
2. 阅读 [agent-brain-architecture.md](./agent-brain-architecture.md) 确认 AgentBrain 与 Control Kernel / SubBrain 的职责边界、Pi 底座复用方式、黑板分区与安全红线。
3. 阅读 [../control/game-process-control.md](../control/game-process-control.md) 确认 `delegate_goal`、授权门禁、`world_epoch` 与热路径隔离约束。
4. 游走态大脑严禁暴露任意文件系统写工具或 Shell（`bash`/`edit`/`write`）；外部网页内容与截图文字均按不可信数据处理。

## Spec Index

| 文档 | 覆盖范围 |
| --- | --- |
| [agent-brain-architecture.md](./agent-brain-architecture.md) | `@earendil-works/pi-coding-agent` 底座复用、内聚模块边界、去图化与执行者摘要上浮、收口战术脑、黑板、长期记忆与 Web Search 设计 |

## Quality Check

提交大脑层改动前必须验证：

- Brain 与 Planner 单测：`node --test services/planner/brain/*.test.mjs services/planner/*.test.mjs`
- Control 与 MCP 回归：`node --test services/control/control.test.mjs services/mcp/test/units.test.mjs`
- 核对无凭据（`api_token`、搜索密钥等）写入黑板、记忆库、Pi 会话 JSONL 或时间轴日志。
