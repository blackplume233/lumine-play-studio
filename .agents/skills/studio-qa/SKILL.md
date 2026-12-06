---
name: studio-qa
description: '执行 Lumine Play Studio 的产品 E2E 验收。启动真实 Windows Studio，直接和内部 Agent 对话，由它调用内部 Runner 推进任务，并用同一会话的状态、回执和画面判定结果。用于 Studio QA、实机联调、E2E 回归和 CI 场景验证。'
---

# Lumine Play Studio QA

先读项目 [Studio E2E 验收规范](../../../.memerig/spec/README.md#studio-e2e-验收) 和 [三层架构及 CI 覆盖要求](../../../.memerig/spec/attractor.md#design-qualities)。涉及授权、焦点或输入时，读 [当前控制契约](../../../.memerig/spec/control/game-process-control.md)。

## 运行一个场景

1. 写明场景目标、起始状态、成功时可观察的变化，以及可能出现的审批或交接。选择能验证此次变更的最小真实场景。若需要游戏窗口，使用带交互式桌面的 Windows 环境，并确认选定游戏、预设、模型和所需授权可用。启动前设置 `LUMINE_STUDIO_DATA` 指向测试数据目录，隔离配置与证据。
2. 启动对应版本的 Lumine Play Studio。按 [仓库启动说明](../../../README.md#新设备一键部署与打包) 运行 `npm --prefix app run tauri -- dev`，或启动待验便携包内的 `Lumine Play Studio.exe`。确认工作台已打开且已连上本次实例的 Control。启动独立 Control 或浏览器预览只能验证各自的集成路径。
3. 在工作台的任务聊天中向内部 Agent 提交自然语言目标及完成条件。例如，在已进入房间的《Samsara Room》会话中发送「请切换一次房间视角，并用切换后的画面确认视角已经变化。需要审批时请等我处理。」让 Agent 自己决定使用哪些工具和如何推进。QA 仅执行场景规定的审批、拒绝、接管、交还或故障注入，并观察 Agent 如何应对。验证实际窗口控制时，让目标窗口按运行契约进入前台。
4. 跟随同一会话的对话、工具调用、Runner 回执及权限变化，观察到场景的预期终态。用窗口或会话状态、游戏前后画面、时间轴、录像或诊断事件核验实际副作用。成功回执和 Agent 自报完成需要与实际状态一致。需要验证拒绝或接管时，核对拒绝原因及停止后的输入记录。
5. 报告 `PASS`、`FAIL` 或 `BLOCKED`。`PASS` 要求观察到预期终态和实际结果。已运行但结果与预期不符时标记 `FAIL`。环境或入口缺失导致场景无法运行时标记 `BLOCKED`，写明卡住的层、具体操作和实际错误。附上 Studio 版本及启动方式、目标原文、关键操作与回执、最终状态、可取得的会话/运行标识和脱敏证据路径。恢复本次测试改变的授权或设置，清理由本次测试启动的进程。

## 通过 CI 驱动内部 Agent

先由 CI 启动真实 Studio 实例，将外部调用指向该实例的 `runtime.json`，然后通过受支持的对话入口提交同一场景目标。使用已构建的 CLI 时，可从仓库根目录执行以下命令。前置授权按 [无头入口说明](../../../services/mcp/README.md) 完成。

```powershell
node services/mcp/dist/cli.js agent prompt "场景目标与完成条件" --lock "<本次 Studio 的 runtime.json 路径>" --json
node services/mcp/dist/cli.js agent status --run-id "<提交返回的 run_id>" --lock "<同一个 runtime.json 路径>" --json
```

用返回的 `run_id` 追踪本轮，再核对同一会话的工具回执和实际结果。需要取消时，使用 `agent abort --run-id`。MCP 对应工具为 `delegate_goal`、`get_goal_status` 和 `abort_goal`。当场景要验证工作台聊天或审批界面时，自动化仍从真实界面提交消息或处理审批。

启动游戏、绑定窗口、修改权限等操作均应有可由 CI 驱动并核验的正式路径。权限调整、批准与撤销通过该场景获准使用的受信入口执行。某个操作缺少可用入口时，报告具体缺口，保留能够取得的诊断证据。直接 RPC、低层工具调用和旧 `*-e2e.py` 脚本所得结果可用于定位问题。产品 E2E 的结果以完整的内部 Agent 任务流程为准。
