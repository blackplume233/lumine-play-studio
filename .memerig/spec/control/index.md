# Control & Game Process Specs

本目录记录控制系统（Control Kernel）与 Windows 游戏进程执行端的**当前可执行契约**与演进约束。涉及未来重构目标的方向见 [attractor.md](../attractor.md)，具体运行与打包约定见 [windows-runtime.md](../windows-runtime.md)。

## Pre-Development Checklist

在修改 `services/control/`、`services/session/`、`services/mcp/`、`services/planner/` 或 `app/src-tauri/src/` 之前，逐项核对：

1. 阅读 [.memerig/rules/index.md](../../rules/index.md) 及适用的规则正文（`core.md` 始终适用）。
2. 阅读 [game-process-control.md](./game-process-control.md) 确认双层授权、焦点熔断、代次隔离、定时按键与 Runner 的 Action 时间窗口。
   小脑队列、SASH 与模型上下文相关修改同时阅读 [subbrain.md](subbrain.md)，先区分主分支契约和未提交候选实现。
3. 若改动涉及架构拆分、TS SDK 内化或新增操作，同步参阅 [guides/ai-friendly-architecture.md](../guides/ai-friendly-architecture.md) 与 [attractor.md](../attractor.md)。
4. 禁止在只读/建议路径、无有效授权或失焦状态下发出任何键鼠输入。

## Spec Index

| 文档 | 覆盖范围 |
| --- | --- |
| [game-process-control.md](./game-process-control.md) | 游戏进程绑定、20ms 安全看门狗、授权状态机、定时按键、Runner Action 时间窗口与 Lumine2 协议边界 |
| [native-obs.md](native-obs.md) | 原生采集、MJPEG 与取证归档、UIPI 检测、CLI/MCP 诊断快照 |
| [subbrain.md](subbrain.md) | HTN 队列、DAG/前置条件、完成/失败/求助信号、SASH 上下文及验证边界 |
| [windows-runtime.md](../windows-runtime.md) | WSL2 运行时、Windows 打包、JSONL 协议与录像对时契约 |

## Quality Check

提交控制链路或执行端改动前必须验证：

- Control 单测：`node --test services/control/control.test.mjs`
- 原生执行与 OBS 单测：`cargo test --manifest-path app/src-tauri/Cargo.toml`
- SASH、预设及模型服务单测：`node --test services/control/sash.test.mjs services/control/profiles.test.mjs services/control/model-runtime.test.mjs`
- MCP 构建（如涉及操作或 Schema 变动）：`npm --prefix services/mcp run build`
- Tauri / 前端检查：`npm --prefix app run typecheck && cargo check --manifest-path app/src-tauri/Cargo.toml`
- 核对错误返回均保持 `input_sent: false`，且 `api_token` / 凭据未泄漏至日志、时间轴或 AG-UI 事件。
