# 常驻小脑（SubBrain）HTN 与 SASH 执行契约

本文记录 Control 与常驻小脑之间的**当前可执行契约**：HTN 目标队列、DAG 与前置条件、完成/失败/求助信号、SASH 上下文与动作节拍、观察模式、代次校验和验证边界。它不是能力验收报告；测试代码、历史实机观察与会话自述必须分开阅读。

## 版本与证据边界

| 标记 | 含义 |
| --- | --- |
| `[HEAD]` | 归档时已提交基线 `e0c8657`，固定用 `git show e0c8657:<path>` 核对；不是随仓库推进而变化的 HEAD。 |
| `[工作区]` | 归档时未提交的候选实现，主要包括 `mode: observe`、稳定 SASH 系统提示、HTN 停滞求助与相关状态字段。当前退避策略见第 4.3 节。 |
| `[配置]` | 随本轮归档选择性提交的提示词/扩展配置：`services/control/lumine-prompt.mjs` 的 CRLF 规范化、`services/control/prompts/reasoning*.txt` 与 `extensions/petit-planet.json` 调优。提示词/扩展专用测试 7/7 通过；该结果不覆盖 Kernel/SASH 执行链。 |
| `[分支 ae22f66]` | 仅存在于 `feat/speed-optimization` 的未合并提交，不是主分支，也不等于当前工作区。它包含活动输入后停滞自动推进前置条件、`#handleHtnIdleStall` 等改动。 |
| `[反馈改动]` | 按阶段等待模型反馈。工作区已移除之前每阶段 24 批的限制。 |
| `[未验证]` | 本文按源码静态核对，但没有为该项运行测试或实机验证。不能据此宣布能力对齐。 |

本文不采信会话自述作为能力证明；不把「模型说完成」当作游戏目标完成，也不把 `cerebellum_analyze` 的候选动作当作已发送输入。真实日志、录像、截图和本机路径不进入本文件。

## 1. 范围

- 覆盖 `services/control/game-tools.mjs` 暴露的小脑工具、`services/control/kernel.mjs` 的 HTN 调度与唤醒、`services/control/sash.mjs` 的推理/切片/预取，以及 `app/src-tauri/src/actuator/{state,context}.rs` 的目标、世界与输入租约代次。
- 覆盖 `add_goal` 单个/批量、DAG 依赖、`precondition`、`fail_fast`、`reset_goal`、`clear_goal`、`get_cerebellum_status`、`start_motor`、`update_goal`、`pause_motor`、`stop_motor`、`cerebellum_analyze` 与 `watch_game` 的 `lookahead_seconds`。
- 实际符号是 `clear_goal`。仓库没有 `remove_goal` 或 `clear_goals` 导出；`clear_goal` 通过 `goal_id`、`scope` 覆盖单项目标与全部队列。
- 不覆盖 AgentBrain 的黑板/长期记忆实现、游戏扩展内容、OBS 采集和录像设置。它们分别属于 [AgentBrain 规范](../brain/index.md)、[游戏进程控制规范](game-process-control.md) 与 [原生 OBS 规范](native-obs.md)。

## 2. 接口签名

### 2.1 工具与 RPC

所有工具都接受可选 `session_id`（32 位十六进制；省略时使用当前附加会话）。Control RPC 与 Planner 工具共用 `services/control/game-tools.mjs` 的 Schema；RPC 目录由 `rpc-catalog.mjs` 从 `GAME_TOOLS` 生成。

| 操作 | 类型 | 必填 | 可选 | 结果要点 |
| --- | --- | --- | --- | --- |
| `get_cerebellum_status` | 只读 | — | `session_id` | `executor` 当前/最近状态、`queued_goals`、`completed_goals`、`help_request`、`helpers` |
| `start_motor` | 输入 | `instruction` | `mode`、`expected_epoch`、`thinking_mode`、`allow_ui`、`session_id` | 立即返回 `motor_id`；`mode: 'observe'` 为只读 `[工作区]` |
| `add_goal` | HTN 写 | `instruction` 或 `goals` 至少一个 | `mode`、`goals`、`position`、`expected_epoch`、`thinking_mode`、`allow_ui` | 无小脑时自动启动；有则入队。`queued` 区分两种路径 |
| `reset_goal` | HTN 写 | `instruction` | `mode`、`clear_queue`、`expected_epoch`、`thinking_mode`、`allow_ui` | 无小脑时自动启动；有则原子替换当前目标 |
| `clear_goal` | HTN 写 | — | `goal_id`、`scope`、`reason` | 删队列项、清队列、推进下一项或停止；`input_sent: false` |
| `update_goal` | 输入 | `instruction`、`expected_epoch` | `mode`、`clear_queue`、`session_id` | 热更新当前目标；不自动启动 |
| `pause_motor` | 输入 | — | `paused`、`session_id` | 只暂停/恢复，不改变队列 |
| `stop_motor` | 输入 | — | `reason`、`session_id` | 停止并释放输入 |
| `cerebellum_analyze` | 只读 | `question` 或 `queries` 至少一个 | `queries`、`frame_id`、`session_id` | 并行只读分析；`read_only:true`、`has_input_authority:false`、`input_sent:false` |
| `watch_game` | Goal 工具 | `seconds` | `condition`、`lookahead_seconds`、`task_id`、`prompt` | 登记后台唤醒；`lookahead_seconds` 提前唤醒 |

### 2.2 参数范围（以实现为准）

| 字段 | 范围/取值 |
| --- | --- |
| `instruction` | 1–2000 字符；`add_goal.goals[].instruction` 同样必填 |
| `goals` | 1–16 项；每项 `id` 1–64 字符、`depends_on` 0–8 项、`precondition.mode` 为 `ui`/`3d`/`any`、`cursor_visible` 为布尔 |
| `position` | `back`（默认）、`front`、`replace` |
| `expected_epoch` | 0–`Number.MAX_SAFE_INTEGER` 的整数；`update_goal` 必填 |
| `thinking_mode` | `adaptive`/`instant`；观察模式强制 `adaptive` |
| `clear_queue` | 布尔；`reset_goal` 默认 `true`，`update_goal` 默认 `false` |
| `scope` | `pending`（默认）、`current`、`all` |
| `goal_id` | 1–64 字符 |
| `reason` | 1–500 字符 |
| `question` | 1–2000 字符；`queries` 1–6 项，每项 `question` 必填、`role`/`id` 可选、`frame_id` 为 0–99,999,999 |
| SASH `max_steps` | 1–40，默认 12；诊断固定 1 |
| SASH `max_seconds` | 有界 `execute` 为 1–25 秒，默认 8。诊断固定 75 秒。`start_motor` 在 `lumine_sash` 下为每个常规或预取批次独立提供 120 秒，`openai_compat` 的常驻批次为 25 秒。 |
| 连续阶段批次 | 同一 `goal_epoch` 可持续推理，直到收到模型反馈、外部暂停或停止，或遇到不可恢复错误。 |
| `watch_game.seconds` | 0.05–3600；`lookahead_seconds` 0.05–120，且仅当小于 `seconds` 时提前触发 |
| `condition` | `task`、`any_task`、`world_epoch`、`state`；`watch_game` 默认 `state` |

补充语义（源码事实，不是 Schema 承诺）：

- `mode` 缺省为 `execute`。`start_motor` 的 `allow_ui` 缺省为 `false`；`add_goal`/`reset_goal` 自动启动小脑时缺省为 `true`。
- `add_goal` 同时给顶层 `instruction` 和 `goals` 时，`goals` 优先，顶层 `instruction` 不参与建节点。
- 已有小脑时，`add_goal.expected_epoch` 不会被校验或转发；只有无小脑的自动启动路径会把它传给 `start_motor`。
- 已有小脑时，`reset_goal.expected_epoch` 同样不直接使用；代码会重新读取最新 `world_epoch`，失败时重试一次。自动启动路径才使用传入值。
- 已有小脑时，`allow_ui` 只更新 Control 侧的 `motor.allowUi`，不会重启原生 Motor；不要把它当作原生 `allow_ui` 已热切换。
- 顶层 `thinking_mode` 只影响自动启动的首个目标。后续排队目标推进时没有把该字段传给原生 `update_goal`；已排队节点不要依赖逐目标思考模式切换。
- `add_goal` 的 `goals[].depends_on` 只做批次内显式 `id` 的环/自环检查；不存在的目标 ID 不会在入队时被拒绝，会在后续推进时表现为 `dependency_blocked`。
- `clear_goal.goal_id` 指向不存在的队列项时返回 `cleared: 0`，不是错误。`goal_id` 等于当前活动目标时，实际按 `scope: 'current'` 处理，忽略传入的 `scope`。

### 2.3 返回与状态形状

`get_cerebellum_status` 返回：

```json
{
  "session_id": "…",
  "executor": {
    "agent_id": "…",
    "role": "executor",
    "mode": "execute | observe | idle",
    "has_input_authority": true,
    "state": "running | paused | idle | completed | failed | cancelled",
    "allow_ui": true,
    "active_goal": { "goal_id": "…", "mode": "execute", "instruction": "…", "started_at": 0 },
    "queued_goals": [],
    "completed_goals": [],
    "feedback": { "kind": "help_request", "frame_id": 0, "message": "…" },
    "last_observation": { "frame_id": 0, "summary": "…", "at": 0 },
    "help_request": null,
    "last_thoughts": [],
    "recent_thoughts": [],
    "stats": null
  },
  "helpers": []
}
```

`mode`、`last_observation`、`recent_thoughts` 是 `[工作区]` 字段；`[HEAD]` 的 `executor` 没有这些字段，且 `has_input_authority` 只表示是否存在 Motor。`completed_goals` 只返回最近 8 条历史（内部历史上限 16）；`queued_goals` 返回当前队列全部项；`helpers` 最多 12 条。

HTN 回执常见字段：

- `add_goal`：`motor_id`、`queued`、`goal`、`added`、`queue`、`active_goal`、`input_sent`。
- `reset_goal`：原生 `update_goal`/`start_motor` 回执加 `queue`。
- `clear_goal`：`motor_id`、`state`、`cleared`、`queue`、`input_sent`；`scope: 'current'` 且有下一项时另有 `advanced: true`、`active_goal`。
- `cerebellum_analyze`：`parallel`、`count`、`read_only`、`has_input_authority`、`input_sent`、`results`；单查询时把单条结果字段展开到顶层。

### 2.4 SASH 协议

- 推理使用 `POST /v1/chat/completions`。`[工作区]` 在重试和换目标时保留模型历史。`[HEAD]` 会在运行代次、Instant/Adaptive 模式切换、分析前后和冷启动空步恢复时调用 `/reset`。
- `lumine_sash` 的 `[工作区]` 系统提示按游戏绑定缓存一次，正文使用固定指令「以最新画面随附的指令为当前目标…」；每次请求把真实 `instruction` 作为 user 文本随 JPEG 追加。`[HEAD]` 的系统提示包含真实目标并按目标重新编译。
- `[HEAD]` 的 SASH 每批首个有界请求与诊断使用 200 ms；连续执行和后续批次按观测/推理耗时取 200–360 ms。`[工作区]` 对 `lumine_sash` 固定 200 ms；`openai_compat` 仍保留 200–360 ms 的自适应窗口。
- 动作窗口常量：`ACTION_FPS = 30`、`NUM_CHUNK = 6`、`BASE_WINDOW_MS = 6 * 1000 / 30 = 200`；片间隔约 33.333 ms。
- Adaptive Thinking 提交 `include_reasoning_context: true`；Instant 提交 `action_only: true`；观察模式强制 Adaptive 且不发送 `action_only`。
- 历史轮数来自 SASH `/health` 的 `reasoning_history_rounds`，缺省 15；Control 每 1500 ms 采样一次 `/health` 并广播 `sash` 快照。`[工作区]` 的稳定系统提示在首次编译时读取该值，之后 `??=` 缓存不会随健康检查变化刷新；`openai_compat` 的编译提示会在历史轮数变化时重建。

### 2.5 `watch_game` 与 lookahead

- `watch_game` 登记 `BackgroundTasks.watcher`，立即返回 `task_id` 和 `turn_end_required: true`；同一轮后续的 `observe_game`、`update_goal`、`add_goal`、`reset_goal`、`clear_goal` 等轮询工具会被 `WAKE_POLLING_GUARD` 拒绝，直到本轮结束或取消任务。
- `lookahead_seconds` 仅在 `0 < lookahead_seconds < seconds` 时生效；定时器在 lookahead 到点时以 `trigger: 'lookahead'` 结算，而不是等满 `seconds`。条件提前命中时以条件事件结算。
- lookahead 是「提前唤醒大脑检查」，不是目标完成信号，也不会延长原 watcher；需要持续等待时必须重新登记。唤醒提示会把事件 JSON 交给大脑，由大脑重新观察和决策。

## 3. 字段与状态

### 3.1 HTN 节点

`#buildGoalNodes` 创建节点：

| 字段 | 含义 |
| --- | --- |
| `goal_id` | 显式 `id` 或随机 UUID；同一小脑的 `nodes` 中唯一 |
| `mode` | `execute`（默认）或 `observe`；`[工作区]` 支持逐节点模式 |
| `instruction` | 目标正文 |
| `depends_on` | 前置 `goal_id` 列表；默认依赖上一节点或队尾/活动目标 |
| `precondition` | 进入节点前由 Control 直接判断，不交给模型 |
| `status` | `pending`、`active`、`completed`、`failed`、`cancelled`；被替换的历史节点可记为 `replaced` |
| `position` | 入队位置；`back`/`front`/`replace` |
| `thinking_mode` | 仅作节点快照；当前推进路径不逐节点应用 |
| `added_at` | Control 入队时间 |

### 3.2 DAG、默认依赖与位置

- 无小脑：先建节点，首个节点立即 `start_motor`（或观察模式 `#startObserveMotor`），其余入队；首个节点默认无依赖。
- 已有小脑、`position: 'back'`（默认）：新节点追加；首个新节点默认依赖「队尾节点或当前活动目标」，后续节点默认依赖批次内上一项。
- 已有小脑、`position: 'front'`：新节点插到队首；首个新节点默认无依赖，后续默认依赖批次内上一项。
- 已有小脑、`position: 'replace'`：首个节点成为新当前目标并清空旧队列，其余追加；首个节点的 `depends_on` 被清空。
- 显式 `depends_on` 覆盖默认值；`depends_on: []` 表示无依赖。依赖图按「所有依赖都 `completed`」选择下一个可推进节点，不要求数组顺序。
- 批次内显式 `id` 重复、显式依赖成环或自环由 `validateGameTool` 拒绝。跨批次引用不存在或已失败的目标：失败目标在追加时直接 `precondition_failed`；不存在/未完成目标在推进时触发 `dependency_blocked` 并整链熔断。

### 3.3 前置条件

`evaluateGoalPrecondition` 只支持：

- `mode: 'ui'` → 要求 `runtime.interaction_mode === 'ui_cursor_free'`。
- `mode: '3d'` → 要求 `runtime.interaction_mode === '3d_camera'`。
- `mode: 'any'` → 不检查模式。
- `cursor_visible: true/false` → 与 `runtime.cursor_state.visible` 严格比较；字段缺失时布尔前置视为不满足。

首个目标在自动启动前检查；后续目标在 `#advanceQueuedGoal` 中、发送 `update_goal`/升级执行前检查。检查失败走整链失败，不会带着不满足的前置继续执行。

### 3.4 失败、完成与求助信号

`parseCerebellumSignal` 只解析思考文本**开头**的信号（大小写不敏感，允许 `[DONE]`、`[FAIL]`、`[HELP]` 及中文 `已完成`、`失败`、`求助`）：

| 信号 | 解析结果 | Control 行为 |
| --- | --- | --- |
| `[DONE] <摘要>` | `{ kind: 'goal_done', message }` | 释放本批输入并冻结旧阶段。Control 按依赖与前置条件尝试推进；队列空时唤醒调用方核验。后续追加可运行节点时自动推进。 |
| `[FAIL] <原因>` | `{ kind: 'goal_failed', message }` | 零输入反馈。`#failGoalSequence` 标记失败、取消待办、停止 Motor 并唤醒协调方。 |
| `[HELP] <问题>` | `{ kind: 'help_request', message }` | 零输入反馈，保留队列与当前目标。调用方查看证据后可 `reset_goal`、`update_goal` 或停止。 |
| 原生空闲 `motor_stalled`/`no_input` | 不是模型信号 | `[HEAD]` 的 HTN 目标整链失败并唤醒；`[工作区]` 的 HTN 目标写入 `kind: 'stalled'` 的帮助请求并保留队列，不停止 Motor |

注意：

- 信号必须在思考文本开头；写在动作之后的说明不会被解析。
- `[DONE]` 不校验游戏事实；Control 只按模型自报推进。调用方必须用画面/任务状态核验，不能把 `[DONE]` 当作完成证据。
- SASH 在发切片前解析信号。同批动作仍存为候选供诊断；实际动作、预取和移动续持均停在反馈边界。收到同一 Motor 的新 `goal_epoch` 才开始下一阶段，清除手动暂停不会解除反馈等待。
- `[FAIL]` 与前置/依赖失败都会清空整个待办队列，不只跳过当前节点。
- `get_cerebellum_status().executor` 等待反馈时返回 `state: 'paused'` 和 `feedback`，含 `kind`、`message`、`frame_id` 以及可选 `code`。`[DONE]` 的明确摘要更新观察状态；观察中的过程回报仍随相应取证帧提供。
- `[HEAD]` 的 HTN 停滞失败是 `cerebellum_goal_failed`/`motor_stalled`；`[工作区]` 改为 `cerebellum_help_request`/`kind: 'stalled'`。`[分支 ae22f66]` 另加「活动输入后按前置条件自动推进」，不是本文基线。
- 文档中若出现 `[NEED_HELP]`，当前解析器不识别；实现使用 `[HELP]`/`求助`。

### 3.5 当前目标、队列与暂停状态

- Control 的 Motor 持有 `activeGoalId`、`currentInstruction`、`queue`、`nodes`、`history`、`thoughts`、`helpRequest`、`paused`、`allowUi`、`mode`（`[工作区]`）、`observeOnly`（`[工作区]`）。
- `pause_motor` 管理手动暂停并保留队列与目标。等待模型反馈时，由目标换代解除等待；若同时开着手动暂停，还需恢复手动暂停才能执行。
- `stop_motor` 终止 Motor 并释放输入；不保留活动目标。队列在 `clear_goal` 或失败路径中显式清理。
- `clear_goal` 的 `scope` 语义：
  - `pending`：只清空未开始队列，当前目标继续。
  - `current`：当前目标结束；队列非空时推进下一项，队列空时停止。
  - `all`：清空全部并停止。
  - `goal_id`：只删除指定队列项；若指向当前目标，按 `current` 处理。

### 3.6 世界、目标与输入租约代次

| 代次 | 归属 | 递增/校验 |
| --- | --- | --- |
| `world_epoch` | 原生 `State` | 新执行端用随机 64 位命名空间；交互模式、客户区、窗口、失焦、卡滞或已核验语义结果时递增。`start_motor` 若带 `expected_epoch` 必须精确相等；`update_goal` 接受 `[hard_epoch, world_epoch]`，容忍软帧变化；其余输入操作精确校验。错误 `stale_world_epoch` |
| `hard_epoch` | 原生 `State` | 除 `motor_stalled/local_frame_delta` 外的世界事件都会推进；用于判断硬边界。`reset_goal` 不依赖旧值，重新观察 |
| `goal_epoch` | 原生 `Goal` | `start_motor`/`update_goal` 每次调用 `Goal::next` 递增 1；切片必须匹配执行开始时捕获的 `goal_epoch`。错误 `stale_goal_epoch` |
| `lease_revision` | 原生 `InputArbiter` | `begin_motor`、`end_motor`、暂停 park/unpark、语义输入开始/结束都会递增；切片必须精确匹配。错误 `lease_changed` |
| `generation` | Control/SASH 运行 | SASH `cancel` 或新运行递增；用于丢弃迟到结果和预取。不是原生输入错误码 |
| `request_id`/`motor_id` | Control/原生 | 绑定一次执行；不匹配返回 `stale_motor`、`revoked` 或 `stale_session` |

`expected_epoch` 必须来自制定动作时的观察。不要缓存跨画面；`update_goal` 失败后重新 `get_game_context`，不要拿旧值重试。

### 3.7 `source` 与战术通道路由

- `start_motor` 的 `source` 由 Control 写入原生 `Goal`，合法值为 `user`、`tactical_ui`、`strategic_brain`；其他值由原生拒绝（`目标来源无效`）。
- `add_goal`/`reset_goal` 默认 `source = 'strategic_brain'`；这是已提交 `4dff7dc` 的规则。Planner 工具路径也显式传 `strategic_brain`。
- 直接 `start_motor` RPC 未指定内部来源时按 `user`；控制台/外部调用与 HTN 的差别会影响 `ui_mode_entered`/`motor_stalled` 是否走战术通道。
- `source === 'strategic_brain'` 时，Control 不走本地战术通道：`ui_mode_entered` 由 `allow_ui` 决定是否停止/继续，`motor_stalled` 由 HTN/帮助逻辑处理。其他来源仍可能触发战术事件。
- 时间轴里的小脑事件使用 `source: 'strategic_goal'`（事件类别），不要与目标来源 `strategic_brain` 混淆。

### 3.8 观察模式 `[工作区]`

- `add_goal`/`reset_goal` 的首个节点为 `mode: 'observe'` 时走 `#startObserveMotor`：不申请原生输入授权、不调用原生 `start_motor`、不发送 `begin_execution`/`apply_slice`/`end_execution`。
- SASH `#startMotor` 在观察模式设置 `nativeSubmitted = false`、`goalEpoch = 1`，异步运行 `#infer`；`#motorBatch` 合成 `{ instruction, world_epoch: undefined, goal_epoch, observe_only: true }`。
- 每步指令追加「只读观察 Goal：零键鼠输入…观察明确后用 `[DONE]` 完成」。步事件标记 `mode: 'observe'`、`read_only: true`、`input_sent: false`；仍会解析并发出 `cerebellum_signal`。
- 观察中的 `update_goal` 只更新 `run.currentInstruction` 并使 `goalEpoch` 递增，不触达原生；`pause_motor`/`stop_motor`/`clear_goal` 也在 Control/SASH 本地完成。
- 观察的 `[DONE]` 会把摘要写入 `executor.last_observation`；有后续执行节点时，`#advanceQueuedGoal` 调 `#upgradeObserveMotor`：
  - 需要当前调用方取得委托授权；没有授权时整链失败（`input_not_authorized`），不会停在观察模式等待。
  - 有授权时先停止观察运行，再以 `mode: 'execute'` 启动原生 Motor；节点/队列/历史被保留，`[工作区]` 的稳定系统提示仍复用同一绑定。
- 对照：`[HEAD]` 没有观察模式；`start_motor`/`update_goal` 始终是执行路径。
- `[未验证/风险]` 直接 RPC `start_motor({ mode: 'observe' })` 仍经过 `#gameOperation` 的 `#ensureDelegate`：在 `advise` 且未开 Bypass 时会返回 `input_not_authorized`。免授权路径目前是 `add_goal`/`reset_goal` 的 observe 节点，不是任意 `start_motor`。

## 4. 验证错误矩阵

### 4.1 参数与 HTN 写入

| 条件 | 结果 |
| --- | --- |
| `add_goal` 既无 `instruction` 也无 `goals` | 400 `invalid_argument`：`add_goal 需要至少提供 instruction 或 goals 之一` |
| `goals` 为空、超过 16 项、缺 `instruction`、`id` 为空或重复、`depends_on` 含空串 | 400 `invalid_argument` |
| 批次内显式 `id` 成环或自环 | 400 `invalid_argument`：`add_goal.goals 依赖图包含环或自环` |
| 目标项包含未声明字段 | 400 `invalid_argument`：`包含不支持的字段` |
| `precondition.mode` 非 `ui`/`3d`/`any`，或 `cursor_visible` 非布尔 | 400 `invalid_argument` |
| `mode` 非 `execute`/`observe` | 400 `invalid_argument` |
| `session_id` 不符合 32 位十六进制 | 400 `invalid_argument` |
| `start_motor` 在已有 Motor 时调用 | 409 `busy`：`连续执行已经启动` |
| `update_goal`/`pause_motor` 在 Motor 尚未提交 | 409 `busy`：`连续执行正在启动` |
| `update_goal`/`add_goal`/`reset_goal` 引用已停止、取消中或切换的 Motor | 409 `stale_motor`：`连续执行已停止或切换`；`clear_goal` 在没有 Motor 时返回 `{cleared:0,state:'idle'}` `[工作区]`，不走这个错误 |
| 执行路径没有委托授权/外部权限 | 403 `input_not_authorized` |
| 首个目标 `precondition` 不满足 | 409 `precondition_failed`，不启动 Motor |
| 追加目标的显式依赖已 `failed` | 409 `precondition_failed`：`前置依赖目标 … 已失败，无法追加` |
| `update_goal` 的 `expected_epoch` 过期 | 409 `stale_world_epoch`，`input_sent: false` |
| 观察运行被直接 `update_goal({ mode: 'execute' })` | 400 `mode_upgrade_required`，`input_sent: false`；应走 `reset_goal` 升级 |
| `cerebellum_analyze` 无 `question`/`queries` | 400 `invalid_argument` |
| `cerebellum_analyze` 需要实时帧但没有可用画面 | 503 `observation_unavailable` |
| 分析指定的归档帧不存在/不可读 | 读取归档错误向上返回；不发送输入 |

### 4.2 推进与熔断（属于唤醒载荷，不是 HTTP 状态）

| `code` | 触发 | 行为 |
| --- | --- | --- |
| `goal_failed` | `[FAIL]` | 标记当前失败；清空待办；停止 Motor；唤醒 `cerebellum_goal_failed` |
| `precondition_failed` | 推进节点时 `precondition` 不满足 | 同上，`reason` 带期望/当前模式或光标状态 |
| `dependency_blocked` | `[DONE]` 后没有任何依赖全部完成的队列项 | 整链失败；唤醒载荷含 `dropped_goals` |
| `advance_failed` | 推进时 `update_goal`/升级启动抛错 | 使用实际错误码（如 `stale_world_epoch`）或 `advance_failed`；整链失败 |
| `motor_stalled` | `[HEAD]` 的 HTN 空闲停滞 | 整链失败并唤醒；`[工作区]` 改为 `cerebellum_help_request` + `kind: 'stalled'`，保留队列 |
| `cerebellum_goal_done` | 队列空时 `[DONE]` | 唤醒大脑，Motor 保留上下文并等待下一目标。 |
| `cerebellum_help_request` | `[HELP]` | 唤醒大脑，Motor 停止输入与推理，等待新目标。已有原生 `no_input` 提醒仍通过帮助事件上报。 |

失败载荷包含 `failed_goal`、`dropped_goals`、`frame_id`；时间轴事件为 `cerebellum_sequence_failed`，任务事件为 `cerebellum_goal_failed`。

回归向连续执行发送携带移动动作的 `[DONE]` 和 `[HELP]`，断言同批无切片，等待期间无新推理。连续执行超过 24 批后仍接收模型反馈。

### 4.3 SASH/推理停止原因

| 条件 | `stop_reason`/错误 |
| --- | --- |
| 无法解析动作块 | 本批零输入。SASH 执行和连续观察在预算允许时退避并从新帧重试。诊断及耗尽步骤时保留 `parse_error` |
| SASH 请求临时失败 | HTTP 408、429、5xx、模型槽位忙的 409、暂时连接/读取错误、超时或无效 JSON。释放本批输入后按 250、500、1000、2000 ms 指数退避，之后每次最多等待 2000 ms，重新获取画面 |
| 其他 HTTP 错误 | `inference_error`；HTTP 错误回执记录 `http_status` 和 `model_slot_busy` |
| 没有新鲜取证帧 | `observation_unavailable`；有界调用按超时/错误结束 |
| 超过 `max_seconds` | `max_seconds` |
| 达到 `max_steps` | `max_steps` |
| 原生 `stale_world_epoch`/`stale_goal_epoch`/`lease_changed`/`input_preempted` | 连续执行 `step_superseded`；有界执行 `input_preempted`；迟到切片不发送 |
| 原生 `motor_paused` | `step_superseded`；本批剩余切片丢弃，恢复后先取新帧 |
| 失焦 | `focus_lost` |
| 取消/授权撤销/代次切换 | `revoked` |
| 预取窗口已过 | 内部 `prefetch_discarded`；不发送 |
| 诊断模式 | `diagnostic`；最多 1 步，零输入 |
| SASH 有界执行无输入 | `[工作区]` 不再因连续空步返回 `no_input`；由 `max_steps`/`max_seconds` 和原生空闲事件结束。`openai_compat` 仍保留 `no_input` 早停 |

重试保留 SASH 模型历史与 KV 缓存。有界执行的失败推理占用 `max_steps`，退避耗时计入 `max_seconds`。有效动作块会清空退避计时。目标变更、暂停或撤销使旧阶段退出后续重试。`model_test`、`cerebellum_analyze` 与 `openai_compat` 保持既有单次或执行路径。

常驻 SASH 的时限覆盖一次模型请求。预取从自己的计划起点计时，不继承当前动作批次的剩余时长。显式停止只读 Motor 会取消客户端的在途等待。上游仍在处理已断开的请求时，之后的槽位忙 409 按退避处理。原生端继续检查输入授权及世界、目标和租约代次。

### 4.4 观察/分析零输入

- `cerebellum_analyze` 从 `#helpers` 记录 `running` → `completed`/`failed`；`read_only: true`、`has_input_authority: false`、`input_sent: false` 始终成立。
- 任一路 `queries` 失败会使整个 `Promise.all` 拒绝；已完成的 helper 记录保留，不能把部分结果当作全部成功。
- `[工作区]` 推理超过分析预算时，`cerebellum_analyze` 返回 HTTP 504、`code: inference_timeout` 与 `input_sent: false`，对应 helper 保留 `failed` 状态和脱敏错误。Control 的 RPC 回归用只读 worker 超时验证这两个回执。
- `proposed_actions` 只是模型候选，不会发送；分析结果里的 `frame`/`frame_id` 来自指定归档帧或同一次实时取证。
- 观察 Motor 的原生调用计数应为 0；`input_sent: false` 不代表目标已完成，只代表没有键鼠输入。

### 4.5 代次与输入拒绝

| 条件 | 结果 |
| --- | --- |
| 切片 `world_epoch` 与当前不符 | 原生 `stale_world_epoch`；SASH 丢弃本批剩余切片 |
| 切片 `goal_epoch` 与当前不符 | 原生 `stale_goal_epoch` |
| 切片 `lease_revision` 与当前不符 | 原生 `lease_changed` |
| `motor_id` 不匹配 | 原生 `stale_motor` |
| 会话已切换/结束 | `stale_session` |
| 当前没有授权或外部权限 | `input_not_authorized`（403） |
| 输入租约被语义 UI 或暂停占用 | `lease_changed` 或 `motor_paused` |

## 5. 正反例

### 5.1 正确：一次性下发带 DAG 与前置条件的阶段链

本例的 `mode` 与免授权观察依赖 `[工作区]` 候选实现；基线不支持 observe。执行节点仍须委托授权。

```json
{
  "goals": [
    {
      "id": "obs-scan",
      "mode": "observe",
      "instruction": "观察当前界面，确认可交互目标与遮挡"
    },
    {
      "id": "open",
      "mode": "execute",
      "instruction": "打开目标面板并进入对应页",
      "depends_on": ["obs-scan"],
      "precondition": { "mode": "3d" }
    },
    {
      "id": "act",
      "instruction": "完成当前阶段交互并确认结果",
      "depends_on": ["open"],
      "precondition": { "mode": "ui", "cursor_visible": true }
    }
  ],
  "position": "back"
}
```

要点：显式 `id` 提供可读的 DAG；`observe` 先看清局势；前置条件由 Control 判断，失败会熔断并唤醒大脑；后续节点依赖前序完成，不依赖数组顺序。

### 5.2 正确：观察后再决定是否执行 `[工作区]`

```json
{ "goals": [{ "id": "scan", "mode": "observe", "instruction": "读取屏幕上的任务与按钮状态" }] }
```

观察结果通过 `get_cerebellum_status().executor.last_observation` 和 `[DONE]` 摘要返回。确认授权后，再 `add_goal` 执行节点或 `reset_goal({ mode: "execute" })`。

### 5.3 正确：用 `reset_goal` 纠偏，用 `clear_goal` 精确清理

```json
{ "instruction": "改为先返回安全位置", "mode": "execute", "clear_queue": true }
```

```json
{ "goal_id": "act" }
```

```json
{ "scope": "pending" }
```

`reset_goal` 是权威覆盖；`clear_goal` 的 `pending` 保留当前目标，`current` 在有下一项时推进，`all` 停止。不要在需要继续执行时误用 `all`。

### 5.4 正确：用 lookahead 做伴随检查

```json
{ "condition": "state", "seconds": 12, "lookahead_seconds": 4 }
```

4 秒时收到 `trigger: 'lookahead'`，大脑检查画面与队列，再决定追加、纠偏或重新登记。不要把 lookahead 当完成事件，也不要在同一轮继续轮询。

### 5.5 正确：只读并行分析

```json
{
  "queries": [
    { "id": "scene", "role": "scout", "question": "描述当前场景与障碍方位" },
    { "id": "ui", "role": "ui_locator", "question": "定位目标按钮的网格坐标" }
  ]
}
```

只用于判断；`proposed_actions` 不发送。需要执行时由大脑再发执行目标并遵守授权。

### 5.6 错误：把 `[DONE]` 当成游戏完成证据

模型说 `[DONE]` 只会推进 Control 队列或唤醒大脑；Control 不核验游戏事实。没有画面/任务状态证据就宣布完成，会把未完成目标误标为完成。正确做法是保存取证帧、核对任务状态，再决定 `[DONE]`。

### 5.7 错误：观察路径依赖直接 `start_motor`

在 `advise` 且未开 Bypass 时，直接 `start_motor({ mode: "observe" })` 仍会走委托授权检查并返回 403。免授权观察应使用 `add_goal`/`reset_goal` 的 `mode: 'observe'` 节点。`[未验证/风险]`

### 5.8 错误：把已运行目标热切到观察模式

工作区没有覆盖 `update_goal`/`reset_goal` 把原生执行热切到 `observe` 的测试。按静态路径，SASH 在 `nativeSubmitted === true` 时仍会调用原生 `begin_execution`，而观察分支不执行 `end_execution`，可能反复收到 `busy`。需要切换时优先 `stop_motor` 后重新下发观察目标，或只用 `reset_goal` 的 observe→execute 升级。`[未验证/风险]`

### 5.9 错误：依赖未定义的目标 ID

`depends_on` 指向不存在或永远不会完成的 `goal_id` 时，入队不报错，但后续 `[DONE]` 找不到可推进节点，会 `dependency_blocked` 熔断并清空队列。正确做法是显式建全节点，或只依赖已存在且会完成的目标。

## 6. 测试断言

本节记录各测试的断言。反馈专项验证目标等待、代次隔离、预算释放和 SASH 反馈零切片，归档基线仍有第 6.3 节的已知断言冲突。

### 6.1 `services/control/control.test.mjs`

| 测试 | 主要断言 |
| --- | --- |
| `HTN Cerebellum agent supports allow_ui, add_goal/reset_goal/clear_goal, two-way wakes, lookahead, and parallel analyze helpers` | 单个 `add_goal` 自动启动且 `queued:false`；`allow_ui` 下 `ui_mode_entered` 不停止；`back`/`front` 队列顺序；`[DONE]` 触发 `update_goal` 到下一项；`get_cerebellum_status` 反映活动目标与队列；并行 `cerebellum_analyze` 为只读零输入；`reset_goal` 清队列；`[HELP]` 更新 `help_request` 且不停止；`clear_goal({scope:'all'})` 停止；`watch_game.lookahead_seconds` 产生含 `lookahead` 的唤醒 |
| `batch add_goal enforces DAG dependencies, precondition guards, cycle checks, and fail-fast cancellation` | 显式环被 Schema 拒绝；三节点 DAG 的 `added`/`queue`；`ui`/`3d` 前置切换后自动推进；动态追加 `g4`；`[FAIL]` 后唤醒含 `cerebellum_goal_failed`/`dropped_goals`，`executor.state === 'failed'` |
| `an idle HTN motor asks for help without dropping its queued goals` `[工作区]` | 空闲 `motor_stalled/no_input` 后 `help_request.kind === 'stalled'`；活动目标不变；队列保留；没有发出 `stop_motor` |
| `unified cerebellum runs observe goals in advise mode without delegate grant and upgrades to execute when delegated` `[工作区]` | `advise` 下观察目标可启动且 `input_sent:false`；`mode:'observe'`、`has_input_authority:false`；思考写入 `last_observation`；授予 delegate 后 `[DONE]` 升级为 `execute` 并推进到下一节点 |

### 6.2 `services/control/sash.test.mjs`

| 测试 | 主要断言 |
| --- | --- |
| `cerebellum signals and parallel read-only helper analyze queries run without physical input` | `[DONE]`/`[HELP]` 解析；多路分析均为 `read_only`/无输入权限/零输入；原生 `begin_execution` 计数不增加 |
| `continuous prefetch overlaps slices, keeps one SASH turn, and bridges held movement` | 同一 SASH 运行不并发模型请求；预取跨切片；移动续持与释放回执 |
| SASH 错误恢复与批次回归 | 区分两类 409；预取失败释放键鼠并换新帧；连续五次无效动作仍保留上下文并退避重试；换目标退出旧退避；第 24 批之后仍执行并接受反馈 |
| 有界空动作回归 | SASH 在多个有效空动作块后仍可执行动作，耗尽调用步数后返回 `max_steps` |
| `unified persistent cerebellum supports read-only observe mode with zero hardware input and preserves SASH KV across upgrade` `[工作区]` | 观察模式没有 `begin_execution`/`apply_slice`、没有键位变化；`stop_motor` 返回 `released:true`；升级执行后仍为同一 SASH 绑定 |

### 6.3 慢推理与上下文保留

- 回归让真实 HTTP 测试端点延迟超过 25 秒，核对常驻只读观察在同一请求中收到 `[DONE]`，全程零输入。另测在途只读推理可立即停止，以及有界调用按显式预算释放输入。
- 目标切换和进入 Instant 时核对系统前缀保持一致，实际目标随图像进入 user 消息。预取结果只在匹配的代次下取用，正常运行和失败重试均保留服务端上下文。

### 6.4 未覆盖项

- 观察模式在真实游戏窗口上的零输入、画面连续性和升级执行。
- `update_goal` 执行↔观察热切换。
- 直接 RPC `start_motor({mode:'observe'})` 在 `advise` 下的拒绝行为。
- 观察模式在真实游戏窗口收到 `[DONE]` 后等待新目标，以及调用方交接的完整链路。
- 预取与 `cerebellum_analyze` 并发时的 SASH 槽位延迟。
- 多目标 DAG 的深层分叉、无人可推进、重复 `[DONE]` 和失败后重发。

## 7. 错误与正确实践

### 7.1 目标与信号

- 每条 `instruction` 只描述一个可核验阶段。需要协调方看结果后再决定下一步时，只提交当前阶段。确定的自动推进才使用 `add_goal.goals`、`depends_on` 和程序可校验的 `precondition`。
- **错误**：模型输出 `[DONE]` 就认为目标完成。**正确**：用取证帧、任务状态或可观察世界变化核验；`[DONE]` 只是 Control 的队列推进信号。
- **错误**：用 `[FAIL]` 表示暂时卡住或等待。**正确**：`[FAIL]` 是终态，会清空整条链；需要指导用 `[HELP]`，暂时无输入让原生空闲/大脑处理。
- **错误**：在 `[DONE]` 后继续对同一活动目标发动作并期待自动结束。**正确**：队列空时 Motor 仍在运行；显式 `reset_goal`、`clear_goal` 或 `stop_motor`。

### 7.2 队列与模式

- **错误**：在已有小脑时用 `add_goal.expected_epoch` 期待代次保护。**正确**：已有小脑的 `add_goal` 不校验该字段；执行前用 `get_game_context` 观察，必要时先 `reset_goal`。
- **错误**：对已运行目标传 `allow_ui` 期待原生策略切换。**正确**：它只更新 Control 侧门禁；需要原生改变时重新启动或按实际原生回执处理。
- **错误**：用 `update_goal({mode:'observe'})` 把执行热切为观察。**正确**：先 `stop_motor`，再下发观察目标；或使用 `reset_goal` 的 observe→execute 升级路径。`[未验证/风险]`
- **错误**：`clear_goal({scope:'current'})` 以为只会清当前并继续。**正确**：队列空时它会停止；要继续请用 `pending` 或先追加下一项。
- **错误**：依赖一个尚未创建/永远不会完成的 `goal_id`。**正确**：建全 DAG；失败依赖在追加时会 `precondition_failed`，未知依赖会在推进时 `dependency_blocked`。

### 7.3 SASH 与节拍

- **错误**：在 `[工作区]` 上依赖 `/reset` 清理上下文。**正确**：当前工作区不调用 `/reset`；目标切换靠稳定系统提示 + user 指令，服务端按自身容量管理历史。`[HEAD]` 仍有 reset，二者不能混写。
- **错误**：把 `200 ms / 6 片` 当成所有提交、所有协议的固定值。**正确**：`[HEAD]` 只有首个有界批次/诊断固定 200 ms，连续和后续批次可到 360 ms；`[工作区]` 对 SASH 固定 200 ms，`openai_compat` 仍自适应。`[配置]` 的提示词 200 ms 文案不改变执行分支。
- **错误**：观察/诊断期间仍发投机预取。**正确**：观察和诊断不启动预取；`update_goal`/`pause_motor` 会丢弃预取；停止/取消会中止并等待在途请求。
- **错误**：并发发多个 SASH 模型请求。**正确**：`#withSashSlot` 串行化；同一运行最多一个在途推理，预取也必须等前一轮结算。
- **错误**：把预取结果直接发送。**正确**：取用前核对 generation、world/goal/lease、当前指令和新帧；任一不匹配就丢弃。

### 7.4 观察与分析

- **错误**：在 `advise` 下直接 `start_motor({mode:'observe'})`。**正确**：用 `add_goal`/`reset_goal` 的 observe 节点；直接 RPC 仍走委托检查。`[未验证/风险]`
- **错误**：把 `cerebellum_analyze` 的 `proposed_actions` 当作已执行。**正确**：分析始终只读；执行必须另发目标并经过授权/代次。
- **错误**：把多路分析的部分结果当整体成功。**正确**：`Promise.all` 任一路失败会使整体拒绝；检查 `results` 和 helper 状态。
- **错误**：观察 `[DONE]` 后不处理队列。**正确**：有后续节点时升级可能需要委托；没有委托会整链失败，不是静默等待。

### 7.5 版本与发布

- **错误**：把 `[工作区]` 的 observe/noreset/idle help 写进主分支已发布契约。**正确**：按本文标记区分；主分支以 `[HEAD]` 为准，候选实现等待回归与合并。
- **错误**：把 `[分支 ae22f66]` 的自动推进当成主分支已有。**正确**：该提交仅在 `feat/speed-optimization`；主分支和工作区都没有 `#handleHtnIdleStall`。
- **错误**：用本轮提示词/扩展 7/7 通过证明 SASH 执行链通过。**正确**：该测试只覆盖提示词编译/扩展，不覆盖 Kernel/SASH 观察模式、`/reset` 或实机输入。

维护本文时先核对固定基线 `e0c8657` 与目标版本的差异；新增/删除小脑工具、信号或代次校验时同步更新第 2、3、4 节和测试断言，并更新版本标记。不要把观察模式候选写成已发布能力。
