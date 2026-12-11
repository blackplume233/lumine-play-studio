# 游戏进程控制与双层安全边界（当前实现契约）

## Scenario: Control Kernel + Windows Session Actuator

### 1. Scope / Trigger

- **Trigger**：覆盖 Tauri、React、CLI、MCP 和 Pi 经 Control 与 Windows Session 发起的观察和输入，涉及进程身份、授权、失焦、热键、有界动作、连续电机和语义 UI。
- **实现文件** `services/control/{main,kernel,session,worker,sash,game-tools}.mjs`、`services/planner/main.mjs`、`app/src-tauri/src/bin/{lumine-win,lumine-obs}.rs`、`app/src-tauri/src/actuator/` 与 `app/src-tauri/src/{control,hotkey,overlay}.rs`。

### 2. Signatures

- **Control HTTP RPC**：`POST http://127.0.0.1:<port>/rpc`，Body：`{ "operation": string, "args": object }`（最大 256 KiB）。
- **Control 授权/执行关键操作**：
  - `attach_window({ extension_id, profile_id, hwnd })`
  - `set_autonomy({ mode: 'advise' | 'approve' | 'delegate', allow_external?: boolean })` 与 `set_external_access({ allow_external: boolean })`
  - `set_auto_focus({auto_focus: boolean})` 与 `focus_game({session_id?})`，分别对应 CLI `access auto-focus` 和 `window focus`。
  - `resolve_approval({id,approved})`、`resume({allow_external?})`、`finish_session({session_id?})`、`clear_logs({})`
  - `planner_config({provider?,model?,thinking_level?,system_prompt?,slow?,fast?})` 读取或更新大脑配置。`fast:null` 恢复单模型设置。
  - `execute_subgoal({ instruction, session_id?, max_steps?, max_seconds?, thinking_mode?, reset? })`
  - `stop_execution({ session_id?, reason? })` / `focus_pause({})`
  - `start_motor({ instruction, expected_epoch?, thinking_mode?, session_id? })`、`update_goal({ instruction, expected_epoch, session_id? })`、`pause_motor({ paused?, session_id? })`、`stop_motor({ reason?, session_id? })`
  - `get_game_context({ session_id? })` 返回 `static`、`runtime`、`capabilities` 和 `motor`，以及 Control 持有的最新 `preview` 和 `latest_event`。
  - `delegate_goal({text, session_id?, run_id?, thread_id?})` 启动内置 Pi，返回稳定的 `goal_id` 与本次 `run_id`、`thread_id`。`get_goal_status({run_id})` 查询当次运行。
  - `ui_click`、`ui_type_text`、`ui_tap_key`、`ui_scroll` 的共享参数契约见 `services/control/game-tools.mjs`。`target` 使用物理客户区内归一化的 `{x, y}` 坐标。战略 Pi 与 MCP 可调用 `ui_hold_keys({ keys, duration_ms, expected_epoch, intent?, session_id? })`。
  - `ui_sequence({steps,expected_epoch,stop_on_epoch_change?,max_duration_ms?,background?,session_id?})` 执行 1–12 个 `click`、`tap`、`hold` 或 `wait` 步骤。每项 hold/wait 为 1–3000ms，总预算默认 8000ms，范围 1–10000ms。`background:true` 在生效的委托挡位下返回 `task_id`。
  - `diag_snapshot({})` 返回窗口完整性级别、OBS 与 Pi 状态、租约、世界版本和最近 20 条脱敏日志。详见 [原生 OBS 与诊断快照](native-obs.md)。
  - `get_decision_evidence({session_id, request_id, step?})` 读取请求证据。传入从 1 开始的步号时返回同一请求的单步证据；CLI `evidence inspect --step` 和 MCP 使用相同字段。
- **Control → Rust 执行端 JSONL** 请求为 `{ op, id, ...fields }`，响应为 `{ type: "result", id, result }` 或 `{ type: "result", id, error }`。
  - `windows({profile})`、`attach({hwnd,session_id,profile})`、`grant`、`stop`、`focus`、`status`、`finish`、`get_game_context`。
  - `set_obs_source({session_id,snapshot_url})` 安装只读 OBS 取证地址。`ui_*` 动作在硬件驱动之上执行复合输入并核验画面。
  - Pi 的 `stop_execution` 携带当前 `session_id` 和 `grant_id` 调用原生 `stop({preserve_delegate:true})`。该操作取消当前键鼠请求、电机和序列并释放输入，保留匹配的委托授权。租约代次更新，旧批次、旧序列和迟到回复无法继续写入。释放失败撤销授权。人工停止与 `request_handoff` 继续走撤销路径。
  - `ui_sequence` 使用同一原生输入租约和单调时钟截止时间。`cancel_ui_sequence({session_id,sequence_id})` 只取消匹配的待执行或活动序列。部分结果保留 `steps_executed`、`input_sent`、`released`、`stop_reason` 和可用的最终录像帧。
  - `begin_execution` 取得有界或连续执行的租约检查点。`apply_slice` 逐片提交 `dx`、`dy`、`wheel`、`keys`，附带 `session_id`、`grant_id`、`request_id` 及相应 Motor / 世界 / 目标 / 租约版本。`end_execution` 释放键鼠。`complete:false` 保留同一有界执行供下一批，连续 Motor 生命周期由 `start_motor`、`update_goal`、`pause_motor`、`stop_motor` 管理。
  - 连续批次可在 `end_execution` 中传入 `bridge_movement: true`。若原生端暂留移动键，回执为 `released: false, movement_bridged: true`。其余成功回执表示该批已按常规释放。

### 3. Contracts

- **目标进程身份锁定**：窗口绑定与每步执行校验 HWND、PID、Windows 进程创建时间与预设 `executable`。关闭窗口、进程身份失效或 UIPI 不足终止授权。最小化与其他失焦情况暂停物理输入。
- **本机认证与来源**：`LUMINE_UI_TOKEN` 仅由 Rust 宿主使用。外部 CLI/MCP 使用 `runtime.json` 发布的令牌。同一认证入口开放配置、日志、授权、审批及会话操作，记录实际调用来源。提交外部执行仍需要 `allow_external` 及当前会话的委托或一次审批。模型工具不能调用授权或审批操作。
- **授权生命周期与参数约束**：
  - `grant({session_id, grant_id, mode:"delegate"})` 对当前绑定会话持续有效。`duration_ms` 缺省或为 `null`，回执中的 `duration_ms`、`arm_ms` 及状态中的 `remaining_ms`、`arm_remaining_ms` 均为 `null`。等待前台与激活后的授权均无时限。
  - `once` 保留独立的等待激活和执行时限，只能消费一次。
  - 有界 `execute_subgoal` 的 `max_steps` 范围为 `[1, 40]`（默认 `12`），`max_seconds` 范围为 `[1, 25]`（默认 `8`）。常驻 SASH 为每批独立提供 120 秒推理等待窗口，动作片仍按原生输入租约校验。
  - `delegate` 首次等待前台时为 `pending`，失焦释放输入并进入 `suspended`。目标再次满足前台、身份和完整性校验时，原生端自动激活同一授权。旧动作租约失效，后续动作重新核对 `world_epoch`。退出委托挡位、主动停止或结束会话、`Ctrl+F12`、切换或关闭目标都会收回授权。`/events` 连接关闭只清理订阅。单次操作等待前台超时只结束该请求。
  - `auto_focus` 默认开启，存入 `control-settings.json` 并广播至 `state.auto_focus`。授予委托后主动请求聚焦，动作开始前有界重试。关闭开关时等待目标回到前台，显式 `focus_game` 仍可使用。CLI/MCP 显式聚焦需要当前会话委托和 `allow_external`。Windows 未授予前台时不发键鼠，也不收回授权。
- 原生聚焦在独立线程尝试激活目标。回退路径临时关联当前线程、前台窗口和目标窗口的输入队列，短轮询确认焦点，退出时解除关联。聚焦操作只调用窗口 API，物理键鼠仍走授权和前台校验。
- **Runner 构造与节拍**：已提交基线 `e0c8657` 的系统提示包含当前目标，目标/模式变化可触发 SASH 重置；连续执行与后续批次按观测/推理耗时使用 200–360 ms 窗口。工作区同一游戏绑定复用系统提示，真实目标随 JPEG 提交，SASH 固定 200 ms/6 片。Adaptive Thinking 使用 `include_reasoning_context:true`，Instant 使用 `action_only:true`。服务端裁剪与容量独立于客户端重试策略。`openai_compat` 保留 200–360 ms 窗口和空步骤停止条件。版本差异、连续推理和退避重试详见 [SubBrain 契约](subbrain.md)。
- **扩展提示**：预设可选 `lumine_profile`，`language` 为 `zh` 或 `en`，`game_name` 为显示名，`control_groups` 为 `{label,controls:string[]}` 数组，`gameplay_tips` 和 `safety_rules` 为文本数组。旧扩展继续提供 `lumine_prompt` 与 `controls`。编译器把快捷键和交互约定与运行模式拼接成系统提示。
- 连续和有界执行都可在上一批首片成功后，基于更新取证帧发出一次下一批推理。同一运行的模型请求串行。取用结果前，连续执行核对新的 `begin_execution` 回执，有界执行核对上一批的 `end_execution` 回执。两条路径都校验运行代次、输入租约、世界与目标代次，以及当前指令。仅连续执行可请求续持，`movement_bridged` 来自实际原生回执。
- 原生端只暂留已持有的 WASD 或方向键，立即释放其余键鼠。续持截止时间为 66 ms，由原生看门狗检查，下一批 `begin_execution` 和 `apply_slice` 也会检查截止时间。失焦、急停、撤销、语义抢占、暂停或代次变化释放暂留键。下一批仍需重新通过全部输入检查。
- **定时按键**：`keys` 为 1–4 个互异的游戏键名，修饰键按调用顺序先按，`duration_ms` 范围为 1–3000。`expected_epoch` 必须来自本次观察。原生占用 `semantic_ui` 租约期间拒绝 Motor 写入，并按单调时钟释放。前台、热键、授权、租约和世界代次均参与熔断。`input_sent` 表明是否实际发过键，`released` 表明是否成功松键。完整执行返回 `held_ms`；动作之后再获取画面并报告 `after_frame_id` 或取证错误。
- `ui_hold_keys` 还接受单独的 `lmb`、`rmb` 或 `mmb`。原生端要求光标隐藏、交互模式为 `3d_camera`，按下前确认系统指针所在的根窗口是已绑定游戏。按键保持和释放走同一定时租约，不移动或解锁光标。鼠标键不可加入键盘组合或 `ui_sequence` 的 `hold` 步骤。
- **热键双保险**：Tauri `hotkey.rs` 注册 `Ctrl+F12` 并向 Control 请求停止。`lumine-win` 独立维护约 20 ms 的物理热键与焦点看门狗。
- **三层输入边界**：`HardwareInputDriver` 负责原语与释放，`InputArbiter` 管理 `motor` / `semantic_ui` 租约，`SemanticActionExecutor` 负责复合事务及 OBS 图像核验。`GameContext` 提供静态配置、客户区、交互模式及代次。网络、剪贴板及审计磁盘 I/O 在输入安全锁之外执行。
- **两个代次**：`runtime.world_epoch` 随交互模式、客户区、窗口、失焦、卡滞或已核验的语义结果更新。`goal_register.goal_epoch` 随指令热更新递增。推理在途遇到新世界版本、新目标或租约变化时丢弃旧切片。系统提示的缓存与目标注入位置须按 [SubBrain 版本边界](subbrain.md#版本与证据边界)核对；它们与原生目标代次不是同一机制。
- **两条规划通道**：战略 Pi 后台运行，Control 保存最新帧与状态摘要。战术通道从本地事件触发，独立暂停同一 `motor_id`，从最新画面提出一次语义动作、交接或 `continue_motor({})`。`continue_motor` 只在 Planner 与 Control 的战术响应中有效，参数必须为空，时间轴记录 `input_sent: false`。Control 丢弃已被更新事件取代的提议。恢复前校验当前会话、Motor 和授权，只解除战术暂停，手动暂停仍生效。
- 原生执行端在动作组中途返回 `motor_paused` 时，连续执行丢弃该组尚未发送的切片。恢复后先读取新帧，再计算下一组。审计保留暂停前已发送的切片，焦点丢失和权限撤销仍终止执行。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| `advise` 挡位调用 `execute_subgoal` | HTTP 403，`code: "input_not_authorized"`，`input_sent: false` |
| UI/Pi 在 `approve` 挡位请求连续执行 | HTTP 403，`code: "input_not_authorized"`，提示切换到「委托托管」；不提示 CLI/MCP 权限 |
| UI/Pi 在 `delegate` 挡位但当前会话授权缺失、失效或绑定到其他会话 | HTTP 403，`code: "input_not_authorized"`，提示重新授权或切回前台；不提示 CLI/MCP 权限 |
| CLI/MCP 缺少 `allow_external` 或未授权 `delegate` | HTTP 403，`code: "input_not_authorized"`，`input_sent: false`，提示对应外部权限或委托授权要求 |
| 本机 RPC 令牌缺失或无效 | HTTP 401，`unauthenticated`，`input_sent: false` |
| 审批标识不匹配、已处理或会话切换 | HTTP 409，`stale_approval`，`input_sent: false` |
| 执行过程中失焦、按 `Ctrl+F12` 或端点切换 | 中止循环、清空 `self.held`，返回 `stop_reason: "focus_lost" \| "revoked"`，`input_sent` 如实反映中断前已发片段 |
| 模型响应无法解析动作块 | 本批零动作发送；SASH Runner 在调用预算内退避，重新取帧并保留模型上下文 |
| 模型诊断、切片未获发送或只执行部分提议 | `phase: "step"` 决策事件独立记录模型 `actions` 与实际 `slices` 回执，零发送时保留真实 `input_sent: false` |
| Pi 停止执行后重新委派，当前委托仍有效 | 保留相同 `grant_id`，重新读取画面和代次后执行新请求 |
| `diagnostic=True`（`model_test`） | 最多推理 1 帧，`steps_executed = 1`，`input_sent = false`，`slices = []` |
| `update_goal` 或新语义动作携带过期 `expected_epoch` | HTTP 409 `stale_world_epoch`，`input_sent: false`，写入时间轴 |
| 定时按键在第一键之前被拒绝 | 返回具体错误，`input_sent: false` |
| 定时按键在部分或全部按下之后被中断 | 保留错误码、`input_sent: true`、`released`，由原生安全路径释放输入 |
| `action_unverified` 或其他可恢复的语义错误 | 释放语义租约，保留委托和 Goal。已发输入的回执保留错误码、实际 `input_sent` 及可用的动作后帧。Pi 可重新观察并选择下一步。 |
| 在光标可见的界面请求大世界鼠标保持 | `scene_mouse_unavailable`，零输入 |
| 语义安全围栏命中或原生输入安全熔断 | 释放语义租约并按事件触发交接。会话审计记录实际 `accepted_primitives`。 |

### 5. Good/Base/Bad Cases

- **Good**：用认证 CLI 或工作台选定预设并 `attach_window` → 发出 `set_autonomy` → 游戏回前台激活 `grant` → 执行多步子目标后切换游戏或按 `Ctrl+F12`。原 `grant_id` 失效，在途迟到结果被 `generation` 拦截。
- **Base**：`approve` 挡位下每次 `execute_subgoal` 触发 `requires-action` 审批（120s 超时），放行后签发一次性 `mode: "once"` 授权，执行完毕立即 `consumed` 并释放按键。
- **Bad**：外部脚本直接 POST `/rpc` 触发 `execute_subgoal` 但未开启 `allow_external` → 直接被 403 拒绝且写审计日志，零键鼠发送。
- **连续执行示例**：取得 `get_game_context().runtime.world_epoch` 后调用 `start_motor({instruction, expected_epoch})`。看到下一阶段画面时，读取新 `world_epoch` 并传给 `update_goal({instruction, expected_epoch})`。过期请求需重新观察。
- **定时按键示例**：开阔方向已确认时，`ui_hold_keys({keys:["w"], duration_ms:1200, expected_epoch})` 一次完成按下和释放。使用返回的画面确认角色位移，画面变化本身不能证明每日任务计分。
- **场景鼠标示例**。在池边装备鱼竿、面向水面并确认光标隐藏后，使用 `ui_hold_keys({keys:["lmb"], duration_ms:150, expected_epoch})`，再看动作后的画面是否出现鱼线或浮标。
- **时间轴 Action**：每个实时及回放 `decision` 步骤记录 `request_id`、可选 `motor_id`、`instruction`、`thought`、`cursor_frame`、`actions`、`slices`、`frame_id` 和真实的 `input_sent`。原始回复脱敏后在时间轴最多显示 800 字符，按需查看完整决策。诊断可有六段提议和零段回执。
- **Pi 的语义工具**：提供给模型的 Schema 省略 `session_id`，由 Control 固定当前绑定。语义工具回执按 `after_frame_id` 精确读取该会话的归档帧。视觉模型获得 JPEG 和帧编号；缺失时保留实际回执与 `after_frame_error`。`inspect_recent_decisions` 同时读取持续执行的 `motor_slice` 步骤和有界请求的汇总。
- 桌面聊天按当前会话和 `run_id` 展示外部 CLI/MCP 目标、Pi 的中间思考与回复、工具调用及结果。用 `tool_call_id` 连接工具，执行步骤还带 `request_id` 或 `motor_id`。规划用 `goal_checkpoint` 保存跨屏路线，`execute_subgoal` 与 `start_motor` 接收当前阶段动作与视觉停止条件。

### 6. Tests Required

- `node --test services/control/control.test.mjs` 验证未授权零输入、失焦恢复同一授权、订阅断开与前台等待超时后授权保留、主动接管后不可恢复，以及调用方审计和脱敏。原生单测用单调时间跨越旧授权期限验证 `pending`、`active`、`suspended`。
- `cargo test --manifest-path app/src-tauri/Cargo.toml` 验证原生授权、租约、文本和几何等边界。`node --test services/control/sash.test.mjs` 运行生产 SASH 路径的有界推理和迟到片段用例。保留的 Python 会话测试作为旧版规则回归基线。
- 子目标测试覆盖提示词与目标注入、模式切换、空步/停滞行为、旧批次丢弃与独立战术暂停。断言需对应所测基线或工作区候选契约，不能同时要求目标进入稳定系统前缀与仅随用户图像提交。Control 与原生测试验证 Pi 停止后保留原授权并可继续执行。回放契约通过 `get_decision_evidence` 读取独立 `motor_slice` 决策。历史失败与取消见[客户端对照报告](../../../docs/evidence/subbrain-client-parity/report.md)。
- 战术继续的跨层回归由 `node --test services/planner/tool-registration.test.mjs services/control/control.test.mjs` 验证。带参数或多工具的继续提议交接，过期提议被更新事件替代，有效提议只恢复同一个 Motor 的战术暂停，无语义输入。
- 节拍回归覆盖预取帧晚于上一批首片、一次仅有一个推理请求、目标更新丢弃旧批、急停后零后续输入及有界调用的顺序。原生 `lumine-win` 测试覆盖暂留的键范围、截止时间和租约检查。实机节拍取相邻原生回执的时间戳，并按组内和组间分别计算。
- 基线的慢 Runner 回归使用约 445 ms 的取帧与推理验证 360 ms 窗口上限及实际片长；工作区固定 SASH 200 ms 的候选应按对应协议核对，不把旧 360 ms 断言失败直接当成执行正确。定时按键回归覆盖审批、过期代次、部分执行回执、租约抢占、失焦、急停、授权到期和 1200 ms 截止。
- 场景鼠标回归覆盖 UI 模式零输入，以及相机模式鼠标键按下和释放且指针不移动。
- `python tools/studio-external-e2e.py` 启动真实 Tauri 工作台，使用该实例发布的锁文件检查外部授权、同一 Pi 运行的原生聊天回复以及只读测试的零输入回执。

### 7. Known Tech Debt & AI-Friendly Guardrails（现状债务与防错边界）

- **现状已知债务（记录现状，改造由专项任务承接）**：
  - `services/control/kernel.mjs` 同时维护授权、操作路由、模型运维配置与回放。
  - `Kernel.#waitForGrant` 仍通过 60 ms 轮询原生 `status` 同步焦点状态。

#### Wrong vs Correct

- **错误**：在 OS 授权之外增加可写通道，或者持有输入安全锁等待 HTTP、OBS、模型和剪贴板 I/O。
- **正确**：把编排和协议留在 Node，把身份、焦点、租约、代次与输入留在原生执行端。每一批只能使用与其观测和租约匹配的片段。
- `ui_click` 用于有可见控件的点位。大世界工具动作使用 `ui_hold_keys` 的单个鼠标键。

## Scenario: 持久 Goal 与后台 Task

1. **范围**。Control 的目标存储与后台任务登记表供工作台、CLI、MCP 和 Pi 使用。
2. **接口**。`list_goals`、`goal_status({goal_id})`、`resume_goal({goal_id,session_id?})`、`pause_goal`、`cancel_goal` 操作持久目标。`list_tasks({goal_id?,session_id?,active?})`、`task_status({task_id})`、`cancel_task({task_id})` 操作进程内任务。Pi 使用 `goal_checkpoint`、`set_timer`、`watch_game` 和 `cancel_timer`。
3. **契约**。每条 Goal 以原子替换保存 `active`、`paused`、`handoff`、`completed`、`failed`、`aborted` 或 `interrupted` 状态、已核验子目标及帧引用。重启时将残留 active 记录标为 interrupted。Goal 挂起或结束回收计时器及输入任务。Motor、Watcher、Timer、Sequence 共享结构化任务事件。Pi 串行处理唤醒回合。动作、租约和世界代次属于当前会话。
   `goal_checkpoint` 单独接收 `subgoals` 和计划 `summary`，已核验检查点仍持有独立的 `summary`、`frame_id` 和 `session_id`。将子目标首次标为完成或提交 `finish: 'completed'` 时，调用须提供当前会话中实际存在的取证帧和摘要。Planner 请求异常会取消活动回合，RPC 超时将未结束的 Goal 标为 `interrupted`，从当前会话的新观察恢复。
4. **错误**。并发恢复返回 `busy`。不匹配预设返回 `goal_preset_mismatch`。无有效图像时返回 `observation_unavailable`。过期审批和输入代次分别返回 `stale_approval` 和 `stale_world_epoch`。
5. **场景**。重启后通过原 Goal ID 查询检查点，在相同游戏预设和本次最新画面上恢复。旧会话的未核验效果需要重新观察。
6. **验证**。`goal-runtime.test.mjs` 模拟失败写入和重启。Control 测试覆盖并发恢复、后台事件、取消和流程权限。Rust 序列测试覆盖验证、截止、取消范围和代次早停。MCP 测试覆盖同一操作的真实 Schema 和 CLI 参数。
7. **约束**。持久 Goal 仅保存业务状态与证据引用。每次输入使用当期原生授权、绑定会话与最近观察。
