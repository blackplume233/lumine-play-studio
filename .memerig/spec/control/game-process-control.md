# 游戏进程控制与双层安全边界（当前实现契约）

## Scenario: Control Kernel + Windows Session Actuator

### 1. Scope / Trigger

- **Trigger**：覆盖 Tauri、React、CLI、MCP 和 Pi 经 Control 与 Windows Session 发起的观察和输入，涉及进程身份、授权、失焦、热键、有界动作、连续电机和语义 UI。
- **实现文件**：`services/control/{main,kernel,worker,game-tools}.mjs`、`services/planner/main.mjs`、`services/session/{main,input_driver,input_arbiter,semantic_actions,game_context,motor_runner,local_events}.py` 及 `app/src-tauri/src/{control,hotkey,overlay}.rs`。

### 2. Signatures

- **Control HTTP RPC**：`POST http://127.0.0.1:<port>/rpc`，Body：`{ "operation": string, "args": object }`（最大 256 KiB）。
- **Control 授权/执行关键操作**：
  - `attach_window({ extension_id, profile_id, hwnd })`
  - `set_autonomy({ mode: 'advise' | 'approve' | 'delegate', allow_external?: boolean })`（仅 `'ui'` 可调用）
  - `set_external_access({ allow_external: boolean })`（仅 `'ui'` 可调用）
  - `execute_subgoal({ instruction, session_id?, max_steps?, max_seconds?, thinking_mode?, reset? })`
  - `stop_execution({ session_id?, reason? })` / `focus_pause({})`
  - `start_motor({ instruction, expected_epoch?, thinking_mode?, session_id? })`、`update_goal({ instruction, expected_epoch, session_id? })`、`pause_motor({ paused?, session_id? })`、`stop_motor({ reason?, session_id? })`
  - `get_game_context({ session_id? })` 返回 `static`、`runtime`、`capabilities` 和 `motor`，以及 Control 持有的最新 `preview` 和 `latest_event`。
  - `ui_click`、`ui_type_text`、`ui_tap_key`、`ui_scroll` 的共享参数契约见 `services/control/game-tools.mjs`。`target` 使用物理客户区内归一化的 `{x, y}` 坐标。
- **Session Worker JSONL 命令（`services/session/main.py`）**：
  - `attach`: `{ op: "attach", id, extension_id, profile_id, hwnd }`
  - `grant`: `{ op: "grant", id, session_id, grant_id?, mode: "once"|"delegate", duration_ms?, resume_grant_id? }`
  - `execute`: `{ op: "execute", id, session_id, grant_id, instruction, max_steps, max_seconds, thinking_mode, reset }`
  - `stop` / `focus` / `status` / `observe` / `finish`
  - 新工具沿用 RPC 名称。受控写入由 Control 注入 `grant_id` 和 `source`，连续电机事务绑定 `motor_id`。失败返回 `{code, error, input_sent: false}`。

### 3. Contracts

- **目标进程身份锁定**：窗口绑定与每步执行校验三元组 `(hwnd, pid, process.create_time())` 与预设 `executable`；窗口关闭、最小化或 PID/创建时间变化立即失效。
- **双令牌调用方隔离**：
  - `LUMINE_UI_TOKEN` 仅驻留于 Rust 宿主与 Control 进程，且仅接受无 `Origin` 头的本机请求，判定 `caller = 'ui'`；
  - `runtime.json` 发布的外部 `token` 供 CLI/MCP/WebView 只读通道使用；CLI/MCP 发起修改或执行操作受 `allow_external` 开关与已激活的 `delegate` 授权双重门禁约束。
- **授权生命周期与参数约束**：
  - 等待激活窗口 `GRANT_ARM_MS = 30_000`（30 秒内需目标游戏处于前台）；
  - 授权上限 `GRANT_MAX_MS = 3_600_000`；`delegate` 默认 30 分钟；
  - `max_steps` 范围 `[1, 40]`（默认 `12`），`max_seconds` 范围 `[1, 25]`（默认 `8`）；
  - `delegate` 模式失去前台焦点时进入 `suspended`（保留原 `grant_expires`），仅允许携带同一 `session_id` 与 `resume_grant_id` 恢复；主动 `stop`、`Ctrl+F12`、切换预设/窗口、或过期永久清除恢复资格。
- **30 Hz 动作切片执行契约**：
  - 采集观察节拍 `FRAME_INTERVAL = 0.2s`（5 Hz）；每步动作解析为 6 个 33 ms 切片（`NUM_CHUNK = 6`, `ACTION_FPS = 30`）；
  - 每个切片在发送前必须在 `self.lock` 下通过 `check_inference()`（验证 `generation`、`execution`、`granted`、`grant_expires` 和 `foreground()`）；
  - 按键通过驱动持有集合做差集释放与按下。有界模式连续 2 步空动作以 `stop_reason: "no_input"` 结束。连续模式上报事件并保留电机状态，由战术通道决定是否暂停和交接。
- **热键双保险**：Rust `hotkey.rs`（`RegisterHotKey(Ctrl+F12)` → `stop_execution`）与 Python `Studio.monitor()`（每 20 ms 轮询 `GetAsyncKeyState(0x11 & 0x7B)`）独立生效，释放不等待网络、Pi 或 UI。
- **两种输入写入者**：`InputArbiter` 在同一安全锁下管理 `motor` 和 `semantic_ui` 租约。语义事务接管前清键，完成后释放临时键并恢复可写的电机租约。每次物理写入检查授权、目标身份、驱动就绪和租约。HTTP、剪贴板 I/O、抓帧和审计写盘在安全锁外执行。
- **两个代次**：`runtime.world_epoch` 随交互模式、客户区、窗口、失焦、卡滞或已核验的语义结果更新。`goal_register.goal_epoch` 随指令热更新递增。推理在途遇到新世界版本、新目标或租约变化时丢弃旧切片。SASH 系统前缀保持稳定。
- **两条规划通道**：战略 Pi 后台运行，Control 保存最新帧与状态摘要。战术通道从本地事件触发，独立暂停同一 `motor_id`，从最新画面提出一次语义动作或交接。恢复时再次校验会话、电机和授权，保留手动暂停。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `advise` 挡位调用 `execute_subgoal` | HTTP 403，`code: "input_not_authorized"`，`input_sent: false` |
| UI/Pi 在 `approve` 挡位请求连续执行 | HTTP 403，`code: "input_not_authorized"`，提示切换到「委托托管」；不提示 CLI/MCP 权限 |
| UI/Pi 在 `delegate` 挡位但当前会话授权缺失、失效或绑定到其他会话 | HTTP 403，`code: "input_not_authorized"`，提示重新授权或切回前台；不提示 CLI/MCP 权限 |
| CLI/MCP 缺少 `allow_external` 或未授权 `delegate` | HTTP 403，`code: "input_not_authorized"`，`input_sent: false`，提示对应外部权限或委托授权要求 |
| 非 `'ui'` 调用 `CONTROLLED` 操作（如 `set_autonomy`） | HTTP 403，`code: "input_not_authorized"`，`input_sent: false` |
| 执行过程中失焦、按 `Ctrl+F12` 或端点切换 | 中止循环、清空 `self.held`，返回 `stop_reason: "focus_lost" \| "revoked"`，`input_sent` 如实反映中断前已发片段 |
| 模型响应无法解析动作块 | 抛 `parse_error`，零动作发送 |
| `diagnostic=True`（`model_test`） | 最多推理 1 帧，`steps_executed = 1`，`input_sent = false`，`slices = []` |
| `update_goal` 或新语义动作携带过期 `expected_epoch` | HTTP 409 `stale_world_epoch`，`input_sent: false`，写入时间轴 |
| 语义围栏命中、动作无法核验或局部退避用尽 | 释放语义租约，触发交接，失败响应 `input_sent: false`。会话审计的 `accepted_primitives` 记录已获系统接受的原语数 |

### 5. Good/Base/Bad Cases

- **Good**：玩家在可信 UI 选定预设并 `attach_window` → 切 `delegate` → 游戏回前台激活 `grant` → 执行多步子目标后切换游戏或按 `Ctrl+F12`，旧 `grant_id` 不可再恢复，在途迟到模型响应被 `generation` 拦截。
- **Base**：`approve` 挡位下每次 `execute_subgoal` 触发 `requires-action` 审批（120s 超时），放行后签发一次性 `mode: "once"` 授权，执行完毕立即 `consumed` 并释放按键。
- **Bad**：外部脚本直接 POST `/rpc` 触发 `execute_subgoal` 但未开启 `allow_external` → 直接被 403 拒绝且写审计日志，零键鼠发送。
- **连续执行示例**：取得 `get_game_context().runtime.world_epoch` 后调用 `start_motor({instruction, expected_epoch})`。看到下一阶段画面时，读取新 `world_epoch` 并传给 `update_goal({instruction, expected_epoch})`。过期请求需重新观察。

### 6. Tests Required

- `node --test services/control/control.test.mjs`：断言未授权 403（`input_sent: false`）、`suspended` 挂起与 `resume_grant_id` 恢复、主动接管后不可恢复、多调用方审计及脱敏。
- `python services/session/session.test.py`：断言连续两帧空动作早停（`no_input`）、每步之间按键全部释放（`held` 为空）、失焦丢弃迟到动作、解析失败零输入、诊断模式零输入、`max_seconds` 截断。
- 新路径断言语义抢占与恢复、旧批次丢弃、连续 13 步仍运行、独立战术暂停、热更新复用前缀、画面与输入坐标一致。MCP 构建和测试验证工具 Schema 及向 Control 转发参数。回放契约测试通过原有 `get_decision_evidence` 读取独立 `motor_slice` 决策。

### 7. Known Tech Debt & AI-Friendly Guardrails（现状债务与防错边界）

- **现状已知债务（记录现状，改造由专项任务承接）**：
  - `services/control/kernel.mjs` 同时维护授权、操作路由、模型运维配置与回放。
  - `services/session/main.py` 同时维护输入安全、窗口抓帧、推理、运行环境和回放。业务 UI 编排、驱动原语、上下文和租约各由专用模块维护。
  - `Kernel.#waitForGrant` 仍通过 60 ms 轮询 `session.request('status')` 同步焦点状态。

#### Wrong vs Correct

- **Wrong**：在 `Kernel.#dispatch` 或 `Studio.command` 中继续直接耦合新的环境运维脚本、第三方模型私有逻辑或未校验的快捷键注入；或在持 `Studio.lock` 期间做长耗时阻塞操作。
- **Correct**：新增操作遵循单一职责与显式输入校验，将“逻辑契约/协议”留在 Node/TS 侧，将“物理窗口与输入安全边界”留在执行端并维持 `generation`/`epoch`/`foreground()` 三重守卫；架构重构演进按 [attractor.md](../attractor.md) 与对应任务推进。
