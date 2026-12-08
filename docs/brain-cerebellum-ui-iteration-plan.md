# 大脑—小脑双环并行与离散 UI 执行迭代方案

> 本文保留早期问题分析和迭代方案，部分 Python Session、同步委派及重置策略描述已被后续实现演进。当前接口与主分支/工作区差异见 [SubBrain 契约](../.memerig/spec/control/subbrain.md)，实际提交、实机结果和未完成项见[小脑迭代总档](subbrain-iterations.md)。方案条目不代表当前已实现或已验收能力。

## 1. 背景与核心问题

基于《星布谷地》（`PetitPlanet.exe`）实机离散点击/输入实验以及当前 `lumine-play-studio` 运行链路核查，目前系统存在两类结构性瓶颈：

### 1.1 离散 GUI 点击与输入链路脆弱（5 层叠加失效）
1. **模型职责错配**：试图通过 Lumine 2（30Hz 连续动作策略）输出非标准协议（如 `thought` 内嵌指令或 `9999 5001 105` 哨兵映射静态 `ui_objects.json`）触发 GUI 操作，但服务端开启了强 `action-only` 语法守卫且预训练动作分布不包含该哨兵编码，实机极不稳定。
2. **DPI 与客户区坐标基准不统一**：未统一使用物理客户区坐标系（`GetClientRect + ClientToScreen`）对齐截图与输入点；部分路径混用包含边框标题栏的 `GetWindowRect` 或不同 DPI 上下文下的逻辑坐标（例如 `3840×2160` 与 175% 缩放后的 `2194×1234`），导致抓图裁切或点击落点偏移。
3. **Win32 注入未覆盖“游标解锁 + Hover + 输入模式”**：裸 `win32api.SetCursorPos` + 瞬时点击在 3D 游戏隐藏/锁定光标模式下无法先激活系统指针或触发 UI `OnPointerEnter`；仅依赖覆盖剪贴板 `Ctrl+V` 在禁止粘贴或未聚焦输入框时静默失败。
4. **视觉语义与装饰元素混淆**：VLM 直接输出裸比例小数易把对话气泡边角的装饰引号（如 `”`）误认为“继续按钮”，漏掉真正的可交互选项胶囊或键盘提示。
5. **缺少局部有效性闭环**：缺少 Hover 高亮核验与“位置微调 → 快捷键兜底 → 解锁游标 → 交还玩家”的退避升级链。

### 1.2 串行乒乓阻塞与多时间尺度冲突
- 当前 [`services/planner/main.mjs`](../services/planner/main.mjs) 的 `execute_subgoal` 与 [`services/session/main.py`](../services/session/main.py) 的 `Studio.execute()` 采用**同步阻塞 RPC**：Pi 发起子目标后被 `await` 挂起；小脑执行满 `max_steps`（默认 12 / 上限 40）或 `max_seconds`（默认 8s / 上限 25s）后通过 `send_state(set())` 全松手停车，等待大脑完成下一轮慢推理。
- 当战略大脑的思考/规划周期拉长到**数分钟乃至十分钟级别**时，串行等待会导致游戏长时间停顿；而遇到突然弹出的对话框或输入框时，又无法等待十分钟级战略周期才响应。

---

## 2. 核心架构原则：三层正交解耦 + 三时间尺度并行

与规划中的控制重构任务（[AI 友好模块化控制内核 PRD](../.memerig/tasks/12-06-ai-friendly-control-actuator/prd.md)）对齐，严格拆分三个正交概念层，绝不混层：

### 2.1 三层概念严格拆离

| 层次 | 职责与概念边界 | 禁止放入的内容 | 代表接口 / 数据结构 |
| --- | --- | --- | --- |
| **1. 硬件输入驱动层（`InputDriver`）** | 只负责**可插拔的纯领域无关 OS / 虚拟硬件输入后端**，对外声明能力（`backend_id`、`requires_foreground`、`supports_background` 等）并由驱动上下文承担对应通道的前景校验。默认提供同桌面 `SendInput` 后端（支持未来平滑扩展 `PostMessage`、`ViGEmBus`、WTS Child Session、Hyper-V GPU-P 代理驱动，但 M1–M4 不实现远程沙盒运行时）。 | 禁止出现“对话框”、“游标解锁”、“确认/取消”、“提交表单”、“游戏ID/提示词”或任何硬编码坐标与业务重试逻辑；禁止让 `GetForegroundWindow() == hwnd` 硬编码散落到上层。 | `HardwareInputDriver`（可插拔契约）:<br>- 能力声明：`backend_id`, `requires_foreground`, `can_inject(target_ctx)`<br>- `move_abs_virtual(px, py, micro_jiggle=True)`<br>- `mouse_button(button, down)`<br>- `key_state(key, down)`<br>- `send_unicode_text(text)`<br>- `paste_clipboard_text(text)`<br>- `send_scan_slices(slices)`<br>- `release_all()` |
| **2. 业务语义复合动作层（`SemanticActionExecutor`）** | 负责将**游戏交互意图**编排为对 `InputDriver` 硬件原语的**原子时序事务**（持 `InputArbiter` 租约、注入前后等待、客户区换算、前后视觉校验与退避升级）。 | 禁止自己直接调 `ctypes.windll` / `SendInput` 细节；禁止写死某一款特定游戏的键位或逻辑，必须从 `GameContext` 注入策略参数。 | `SemanticAction` 规范：<br>- `unlock_cursor_and_click(target, button, click_type, game_ctx)`<br>- `focus_and_input_text(target, text, clear_first, submit, game_ctx)`<br>- `advance_dialogue(game_ctx, candidate_target?)`<br>- `select_ui_choice(index_or_target, game_ctx)`<br>- `scroll_panel(target, delta, game_ctx)` |
| **3. 游戏专属上下文（`GameContext`）** | 显式定义**“因游戏而异的静态操作契约 + 运行时交互状态”**，成为连接大脑规划、小脑策略、语义动作与安全围栏的单一上下文载体。 | 禁止散落硬编码在 `if profile_id == ...` 或驱动代码分支中；所有游戏特有规则统一从扩展清单加载并在运行时更新快照。 | 详见 **2.2 游戏专属上下文契约** |

---

### 2.2 明确定义：游戏专属上下文（`GameContext`）

`GameContext` 由两部分组成：**静态契约（`GameProfile.game_context`）** 与 **动态运行时上下文（`RuntimeGameContext`）**。

#### A. 静态游戏上下文（`StaticGameContext`，声明于 `extensions/*.json`，由 `profiles.py` 校验加载）
向后兼容现有 `label` / `executable` / `pi_prompt` / `lumine_prompt` / `controls` / `scenario`，新增结构化可选字段 `game_context`（缺省时提供保守通用默认契约）：
- `cursor_unlock`:
  - `mode`: `"hold"` | `"toggle"` | `"none"`（3D 锁定视角下如何呼出系统鼠标指针）
  - `key`: `"ctrl"` | `"alt"` | `"tab"` | `null`（如《星布谷地》/部分 3D 游戏需按住 `ctrl` 或 `alt` 解锁指针）
  - `settle_ms`: 整型（默认 `70`，按下解锁键后等待游戏 UI 接管指针的稳定时间）
- `text_input`:
  - `mode`: `"auto"` | `"unicode"` | `"clipboard_paste"`（首选输入机制；`auto` 先 `SendInput(KEYEVENTF_UNICODE)`，需要 IME 或粘贴时走剪贴板保护回退）
  - `clear_chord`: 默认 `["ctrl", "a"]` + `"backspace"`
- `semantic_bindings`:
  - `dialogue_advance_keys`: string[]（如 `["space", "f"]`，遇到纯对话时优先尝试的推进键）
  - `choice_keys`: string[]（如 `["1", "2", "3", "4"]`）
  - `confirm_keys`: string[]（如 `["enter", "f"]`）
  - `cancel_keys`: string[]（如 `["esc"]`）
- `safety_fences`:
  - `forbidden_intents`: string[]（如 `["login", "payment", "purchase", "delete_account", "reset_settings"]`，命中立即禁止输入并触发交接）
- `timing_hints`:
  - `pre_hover_ms`: 默认 `60`
  - `click_hold_ms`: 默认 `60`
  - `post_action_settle_ms`: 默认 `180`
- `input_backend`（可向后兼容缺省，预留未来方案 3 分级降级及方案 1/2 隔离后台扩展位，M1–M4 默认同桌面 `sendinput`）：
  - `preferred_backend`: `"sendinput"` | `"post_message"` | `"vigembus"` | `"child_session"` | `"gpu_p_proxy"`（当前默认 `"sendinput"`）
  - `background_policy`: `"foreground_only"` | `"action_ladder"` | `"isolated_session"`（当前默认 `"foreground_only"`；保持观察抓帧与输入前景校验解耦）

#### B. 动态运行时上下文（`RuntimeGameContext`，由会话与控制中枢实时维护并注入给大脑/语义执行器/小脑）
- `window_geometry`: `{ client_screen_origin: [cx0, cy0], client_size: [w, h], dpi_scale: float, dpi_awareness: str }`（截图与物理点击唯一共用的客户区坐标真源）
- `interaction_mode`: `"3d_camera"` | `"ui_cursor_free"` | `"modal_dialogue"` | `"text_input"` | `"unknown"`（由本地探测器结合 `GetCursorInfo()` 指针可见性、小脑连续 `no_input` 与帧差停滞实时推断）
- `cursor_state`: `{ visible: bool, pos_fraction: [fx, fy] | null }`
- `goal_register`: `{ instruction: str, goal_epoch: int, updated_at: float, source: "strategic_brain" | "tactical_ui" | "user" }`
- `input_lease`: `{ owner: "idle" | "motor" | "semantic_ui", lease_id: str | null }`
- `world_epoch`: 单调递增状态版本号（发生 `focus_lost`、窗口重启、`interaction_mode` 跳变或关键目标达成时递增，用于校验长周期大脑指令是否已过期）

---

### 2.3 三时间尺度并行运行图

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 时间尺度 1：十分钟级 · 战略大脑（Strategic Brain）                        │
│  · 完全后台异步并行，绝不阻塞游戏与小脑                                   │
│  · 消费里程碑帧、长程轨迹摘要与 RuntimeGameContext                        │
│  · 异步热更新 GoalRegister（携带 world_epoch 校验，过期自动丢弃重算）     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ set_goal(instruction, expected_epoch)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 控制与会话中枢（services/control + services/session）                    │
│                                                                         │
│  [本地零成本事件探测器] ──触发──▶ 时间尺度 2：秒级 · 战术/UI 反射层      │
│   · GetCursorInfo() 指针显示态变化   · 平时 0 开销休眠，仅事件瞬间唤醒   │
│   · 连续 no_input / 帧差停滞         · 读取 GameContext 语义契约        │
│   · focus_lost / world_epoch 跳变    · 借用 InputArbiter 租约           │
│                                      · 调 SemanticActionExecutor        │
│                                      · 校验后立即还锁，小脑原地续跑      │
│                                                                         │
│  [InputArbiter 单写者输入仲裁锁]                                         │
│   · 思维全并行，写键鼠强互斥（motor 与 semantic_ui 绝不同时发送输入）     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ 抢占/归还租约（毫秒级交接）
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 时间尺度 3：200ms / 33ms · 常驻小脑（Continuous Motor Cerebellum）        │
│  · 在全局授权与前台安全区内永不因 max_steps 自行停车                       │
│  · 持续消费 GoalRegister 最新指令，支持无缝热切换与 SASH KV 前缀复用      │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 分阶段实施规范（必须全部落地并可端到端验证）

保留既有安全红线不变（`advise` 零键鼠、`approve` 需审批、`delegate` 受激活窗口与 `Ctrl+F12` 全局急停/失焦释放保护、所有被拒/失败路径保持 `input_sent: false`、兼容现有 `/rpc`、AG-UI、MCP 与历史回放格式）：

### 切片 M1：DPI 物理客户区基准 + 严格拆层的 `InputDriver` / `SemanticActionExecutor` / `GameContext`
1. **建立强契约 `GameContext` Schema 与 Profile 解析**
   - 在 `services/session/profiles.py`（及控制侧预设加载）校验并规范化 `game_context`（`cursor_unlock`、`text_input`、`semantic_bindings`、`safety_fences`、`timing_hints`），缺省返回规范默认值，保持对旧版扩展包 100% 向后兼容。
   - 更新 [`extensions/petit-planet.json`](../extensions/petit-planet.json) 补充《星布谷地》的 `game_context` 声明。
2. **纯化硬件层 `InputDriver`（可插拔后端 + 驱动侧前景语义解耦）**
   - 将原生 Win32 注入从业务代码抽离为可插拔硬件原语接口（如 `services/session/input_driver.py`，默认实现同桌面 `SendInputHardwareDriver`，安全复用经过白名单校验的扫描码映射，**不混入业务语义、也不在 M1–M4 提前实现 WTS/GPU-P/ViGEmBus 重运行时**）：
     - 驱动能力描述符：`backend_id`（默认 `"sendinput"`）、`requires_foreground`（默认 `True`）及 `can_inject_input(target_ctx)` / 驱动侧输入前置守卫，将“宿主机 `GetForegroundWindow() == hwnd`”收口进驱动/目标上下文能力判定中，**严禁把前台窗口硬编码散落到 `SemanticActionExecutor`、`MotorRunner`、`InputArbiter` 与上层控制链路**，并保持“画面观察抓帧”与“输入前景要求”彻底解耦；
     - 进程统一 Per-Monitor V2 DPI Awareness（回退 `SetProcessDPIAware()`）；
     - 客户区几何工具：`get_client_geometry(hwnd)` 基于 `GetClientRect + ClientToScreen` 算出唯一物理坐标基准，抓图与点击共用同一基准；
     - 纯硬件方法：`move_abs_virtual(px, py, jiggle=True)`、`mouse_button(button, down)`、`wheel(delta)`、`key_state(key, down)`、`send_unicode_text(text)`、`paste_text_via_clipboard(text)`（带备份恢复）、`execute_scan_slices(slices)`、`release_all()`、`get_cursor_info()`。
3. **实现业务语义复合层 `SemanticActionExecutor`**
   - 位于控制/执行调度与 `InputDriver` 之间（如 `services/session/semantic_actions.py`），**专门表达业务交互语义与复合编排**，每次执行通过 `InputArbiter` 获取 `semantic_ui` 租约、读取 `GameContext` 参数并按原子事务调用 `InputDriver` 硬件原语，且在 `finally` 块中无条件释放临时修饰键、校验前台与授权：
     - `unlock_cursor_and_click`：依据 `GameContext.cursor_unlock` 决定是否按住/切换 `ctrl`/`alt` $\rightarrow$ 等待 `settle_ms` $\rightarrow$ 物理坐标移动+Hover $\rightarrow$ 点击 $\rightarrow$ 释放修饰键；
     - `focus_and_input_text`：先点聚焦输入框（按需解锁游标） $\rightarrow$ 清空原有文本 $\rightarrow$ 按 `GameContext.text_input.mode` 注入文本 $\rightarrow$ 可选提交键；
     - `advance_dialogue` / `select_ui_choice` / `scroll_panel`：支持基于 `GameContext.semantic_bindings` 的“快捷键优先 / 语义点击”编排及前后画面局部对比信息返回。
4. **Pi / Control / MCP 暴露语义工具并废除 `9999` 黑魔法**
   - 在 [`services/planner/main.mjs`](../services/planner/main.mjs)、[`services/control/kernel.mjs`](../services/control/kernel.mjs) 与 `services/mcp/` 暴露离散语义工具（如 `ui_click`、`ui_type_text`、`ui_tap_key`、`ui_scroll`），内部映射为 `SemanticActionExecutor` 语义动作，统一走 `authorize` 授权门禁与审计日志（包含明确的语义动作名与 `input_sent` 客观结果）。

### 切片 M2：常驻连续小脑 + `GoalRegister` / `InputArbiter` 双环并行
1. **常驻 `MotorRunner` 与无限续跑模式（不因 `max_steps` 自杀）**
   - 将 [`services/session/main.py`](../services/session/main.py) 中仅受 `max_steps=12 / max_seconds=8` 限制的同步 `execute` 演进为支持两种模式：
     - **保留向后兼容的有限步模式**（供现有单测、诊断 `model_test` 与短时 RPC 直接兼容）；
     - **新增常驻连续模式（Continuous Motor Loop）**：在有效授权与前台安全前提下持续消费 `GoalRegister` 运行，不因步数或 8 秒到达就停车松键。
2. **`GoalRegister` + 热更新（不打断小脑、尽量不重置 SASH KV）**
   - 新增异步操作 `start_motor` / `update_goal` / `pause_motor` / `stop_motor`；
   - `update_goal` 支持携带 `expected_epoch`：校验 `world_epoch` 未过期后原地原子替换 `GoalRegister.instruction`，小脑下一帧即平滑切换，保持 `system prompt` 前缀不变以免频繁触发 SASH 重置。
3. **`InputArbiter` 单写者互斥租约**
   - 明确锁层次：**思维线程、网络与审计 I/O 不阻塞 `SafetyLock`**；
   - `semantic_ui` 动作请求到来时，`InputArbiter` 暂停 `MotorRunner` 下发新切片并立即 `release_all()` 清零按住键 $\rightarrow$ 执行语义复合动作 $\rightarrow$ 归还 `motor` 租约自动续跑；
   - 任何时刻触发 `Ctrl+F12` 或 `focus_lost`，仲裁器立即撤销所有租约并清键停机。

### 切片 M3：本地零成本事件探测器与秒级 GUI 反射闭环
1. **会话进程内本地事件探测器（不调用大模型，零推理延迟）**
   - 在抓帧循环中持续更新 `RuntimeGameContext.interaction_mode` 与 `cursor_state`：
     - 检测 `GetCursorInfo()` 指针从隐藏变为显示（高置信进入 UI/对话/菜单态）；
     - 检测连续 `no_input`（如连续 2 步空动作）；
     - 检测持续输入移动键下局部/中心区域像素几乎零位移（卡滞探测）。
   - 状态跳变时自增 `world_epoch` 并异步向外发射结构化事件（如 `ui_mode_entered`、`motor_stalled`、`cursor_visibility_changed`）。
2. **事件驱动秒级 UI 反射与局部校验闭环**
   - Control / Planner 在收到 `ui_mode_entered` 等实时事件后立即软暂停小脑（而非等十分钟大脑），唤醒战术 UI 反射通道看最新客户区截图；
   - 调用 `SemanticActionExecutor`（配合点击前 Hover 局部差值/结果核对与最多 2 次退避升级：`微调重定位 -> GameContext.semantic_bindings 快捷键 -> 触发 request_handoff 交还玩家`），消化弹窗或输入后立即恢复 `MotorRunner`。

### 切片 M4：十分钟级战略大脑异步调度、过期裁决与测试全绿
1. **战略大脑异步并行调度（[`services/control/kernel.mjs`](../services/control/kernel.mjs) & [`services/planner/main.mjs`](../services/planner/main.mjs)）**
   - 建立战略大脑与常驻小脑解耦的并行协调机制：战略大脑不通过同步阻塞等待 `execute_subgoal` 结果来卡死游戏，而是可以低频/长周期（分钟至十分钟级）异步思考并通过 `update_goal`（带 `expected_epoch`）下发阶段性目标；
   - 期间若战略大脑还在长耗时思考，事件通道通过 **覆盖式邮箱（Latest-State Coalescing）** 始终保留最新一帧与事件摘要，避免旧截图排队堆积；过时 `expected_epoch` 的下发会被安全拒绝并写入可观测时间轴。
2. **回放与可观测性同步**
   - 审计与时间轴事件清晰标注三类轨迹来源（`strategic_goal`、`semantic_ui`、`motor_slice`）及 `world_epoch` 变更原因，保持回放读取与现有前端组件兼容。

---

## 4. 全量验收门槛（实现完成后必须全部实跑通过）

1. Python 单元测试：`python services/session/session.test.py`（必须新增并覆盖：DPI 客户区坐标换算、纯硬件 `InputDriver` 与 `SemanticActionExecutor` 分层测试、修饰键 `ctrl+click` 顺序及异常释放、Unicode/剪贴板恢复、`GameContext` 解析兼容、`InputArbiter` 互斥租约、`GoalRegister` 热切换与 `world_epoch` 过期拒绝、本地事件探测 `cursor_visibility` / `stalled`）。
2. Control 单元测试：`node --test services/control/control.test.mjs`（覆盖新增语义工具与异步电机控制 RPC、双令牌与 `input_not_authorized` 403 边界、授权撤销与恢复）。
3. MCP 测试：`npm --prefix services/mcp run build && npm --prefix services/mcp test`（契约与单测一致）。
4. 前端与宿主检查：`npm --prefix app run typecheck && npm --prefix app run build`、`cargo check --manifest-path app/src-tauri/Cargo.toml`。
