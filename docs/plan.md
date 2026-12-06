# Lumine Play Studio 实施计划

以 [产品目标](goal.md) 为准。《蓝色星原：旅谣》用于完整日常、Boss 交接与回放验收，《Samsara Room》用于可重复的短任务回归。《星布谷地》作为新增支持目标，独立验收游戏识别、短任务和跨游戏切换。

标准 NSH Windows 包、Pi 视觉工具调用、Lumine 分片校验与单帧推理，以及《Samsara Room》实机观察、接管、短任务与原生回放已有证据。阶段状态以表内验收门槛为准。

## 发散候选

| 方案 | 收益 | 对完成目标的限制 |
|---|---|---|
| 复用官方 Lumine 客户端和现有 HTML 预览 | 最快验证单帧推理、画面与原始动作协议 | 缺少独立桌面产品、Pi 长时任务、统一交接和真实会话回放 |
| 用标准 NSH 原生视图自绘全部 Agent 交互 | 纯原生 Direct2D 渲染、不依赖 WebView（前期已做基线验证） | 成熟 React Agent 交互包（`assistant-ui` / `AffectUI`）无法直接挂载，思考流、审批门禁、Liquid Glass 贴边浮窗和回放维护成本高 |
| **Tauri v2（Rust + WebView2）+ React（`assistant-ui` + `AG-UI` + `AffectUI`）+ 统一无头核心（GUI / CLI / MCP 平级）+ Pi SDK + 官方 Lumine 2** | **直接复用完整 Agent 交互运行时与审批闭环，原生支持透明贴边无焦点浮窗与硬件解码回放；同时把全部工作台能力暴露为 CLI 与 MCP Server，供外部 Agent 复用** | 需补充验证 Tauri v2 贴边无焦点浮窗（`WS_EX_NOACTIVATE`）、AG-UI 桥接及 CLI/MCP 外部调用安全门禁 |
| 在原生工作台里硬编码各游戏配置 | 首个游戏接入步骤少 | 每款游戏或项目改动都要求发新应用包，难以独立升级和验证预设 |

## 收敛决策

经用户确认，桌面外壳与交互层演进为 **Tauri v2 + React（`@assistant-ui/react` + `@ag-ui/core` / `@assistant-ui/react-ag-ui` + `AffectUI`）+ Apple HIG × Liquid Glass 视觉体系**，并坚持 **Headless-First（无头能力优先）**：工作台所有能力同时通过 **Tauri 双形态 UI、CLI 与 MCP Server** 对外暴露，使 Lumine Play Studio 既可独立使用，也可作为外部 Agent 的标准工具。游戏库继续采用可独立导入的声明式轻量扩展，复用既有已验证的 Windows 执行端、Pi 工具链路、Lumine 2 服务和《Samsara Room》实机证据。[交互预览](preview/index.html) 作为双形态（完整工作台 ↔ 贴边浮动侧栏 ↔ 边缘极简胶囊）设计与视觉验收参考。涉及改变已定技术栈或缩减目标的取舍由用户决定。

## 1. 技术选型与责任

| 组件 | 选型与职责 |
|---|---|
| 桌面外壳与无头调度内核 | **Tauri v2（Rust + Windows WebView2）** 与统一本地控制服务。负责独立打包、双形态窗口管理（完整工作台、透明贴边无焦点浮窗 `WS_EX_TOPMOST \| WS_EX_NOACTIVATE`、边缘极简胶囊）、监督 Planner 与 Session 本地子进程、全局热键兜底及统一本地 Control API |
| Agent 交互与视觉界面 | **React + TypeScript + Tailwind CSS + shadcn/ui**。采用 **`@assistant-ui/react` + `@assistant-ui/react-ag-ui`**（基于 **`@ag-ui/core`**）承接流式对话、思考折叠、工具轨迹与 `requires-action` 审批门禁；融合 **AffectUI** 与 **Apple HIG × Liquid Glass** 视觉规范，支持双形态切换、侧栏内嵌实时输出流、硬件解码回放与 6×33ms 取证 Sheet |
| CLI 与 MCP 工具层 | 与桌面 UI 平级的无头入口：**`lumine-cli`**（机器可读 `--json` 输出，适合脚本/子进程/Agent 编排）与 **MCP Server**（标准 Model Context Protocol，支持 `stdio` 与本地 Streamable HTTP），把工作台全部能力映射为标准 Tool / Resource，复用同一执行端安全边界 |
| 游戏库与预设加载 | 管理游戏条目、启动或附加、按窗口匹配预设、验证并启用轻量扩展。为每局生成同一份确定的预设供 Pi、外部 CLI/MCP 调用方和 Windows 执行端使用 |
| 游戏 Agent | 上游标准 Pi SDK `@earendil-works/pi-coding-agent`，由产品 Node.js 进程托管并外包薄层 **AG-UI 适配层**。理解意图、维护目标、选择能力、判断进展、重规划及请求交接 |
| Windows 执行端 | Python 进程，复用官方 Lumine 2 客户端适用的采集、解析和输入代码。绑定窗口、采集录像、调用 Lumine、统一发送和撤销按键，推送 30Hz 遥测与 SASH 状态并报告客观结果 |
| Lumine 2 | 官方推理服务，保留 WSL2 镜像网络。按当前画面和短时指令生成动作片段，维护推理历史 |

产品使用 Tauri v2 的 Windows 构建与安装包路径（NSIS / MSI），Rust 宿主监督本地子进程并暴露统一本地控制接口：Tauri UI 通过 AG-UI / 本地 WebSocket 订阅事件与预览流，CLI 与 MCP Server 连接同一核心服务执行操作，stdout 仅传协议记录，诊断走 stderr；本地分段录像直接通过 WebView2 硬件解码回放。 [Tauri v2](https://v2.tauri.app/) · [assistant-ui](https://www.assistant-ui.com/) · [AG-UI](https://github.com/ag-ui-protocol/ag-ui) · [MCP Specification](https://modelcontextprotocol.io/) · [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)

## 2. 上层 Agent 管理能力

“我来玩”“给我建议”“帮我执行”都是发给同一个 Agent 的自然语言意图。Pi 根据当前对话调用所需工具并判断下一步。用户只需要聊天与接管、交还入口。界面显示当前目标、最新工具结果和输入授权。窗口、模型、录像和回放的反馈直接来自各自的实际运行结果。

| Pi 工具 | 请求与结果 |
|---|---|
| `observe_game` | 取得目标窗口的新画面及近期执行反馈。模型缺少图像输入能力时明确返回限制 |
| `execute_subgoal` | 提交当前目标关联的短时指令和期限。仅在有玩家授权时执行，返回画面引用、实际发送结果及是否被中断 |
| `stop_execution` | 取消当前短时请求并返回按键释放结果 |
| `request_handoff` | 停止当前执行，记录原因、关联画面与当前进展，再请玩家接管 |

1. 用 Pi `createAgentSession()` 建立会话，注册产品游戏工具，关闭无关的默认编码工具和资源发现。用 `session.subscribe()` 接收文本增量、工具结果及完成消息。验证取消、重新提交和旧轮次结果隔离。
2. Pi 根据当前游戏预设、画面、目标和执行反馈，决定是否给建议、执行、改计划或请求接管。预设提供术语、操作提示、场景和验收线索。每次有界执行结束即返回结果，Pi 再观察并决定下一步。按游戏实测执行上限与观察间隔，画面不明确时请玩家确认或接管。
3. 玩家改变目标时，先取消旧执行和旧 Pi 轮次，迟到调用不得作用于新一轮。人工介入后 Pi 保留长时目标，交还后先取新画面。
4. Pi 使用标准 provider/model 配置和本地凭据。用户选择远端 provider 时明确说明它会接收提交给 Pi 的游戏观察，验证选定模型的图片和工具能力。凭据不进入会话日志与导出记录。

## 3. 实机执行边界

Windows 执行端只维护目标窗口身份、玩家给出的输入授权、当前执行请求及自身持有的键鼠。业务上的目标、能力选择和进度归 Pi。用户从可信的 UI 操作或全局热键授予、收回操作权，Pi 工具不能自行授权。

- 游戏原窗口接收前台键鼠。执行端在每个动作片段发送前检查窗口身份、前台焦点、输入授权和请求有效性。窗口绑定以 PID、进程启动时间和窗口句柄确认，窗口替换后重新绑定。
- 全局热键、失焦、窗口退出、UI 断开和停止立即作废当前请求、清空待发动作、释放本程序持有的键鼠。释放路径不等待 HTTP、Pi 或 UI。玩家交还时重新核对授权、焦点及最新画面，迟到回复不再发送。
- Windows 执行端统一调度 Lumine 的 `GET /health`、`POST /v1/chat/completions`、`POST /reset`。每次推理发送最终系统提示和当前帧。服务单会话且同一时刻只处理一个请求。遇到 409 记录忙，后续取新画面，避免积压旧帧。
- 系统提示改变会触发服务重置。交还后续玩、窗口更换或服务重启时，先作废旧请求，确认在途推理结束，再重置历史和采集新画面。Pi 对话保留长时上下文。记录重置原因和具体请求。
- 复用官方动作解析，协议使用 5 Hz 观察，每次返回六个约 33 ms 动作片段。实际吞吐按本机测量。空动作、解析失败、超时、过期和拒绝发送分别记录。`SendInput` 的结果表示系统接受输入，是否推进任务由后续画面判断。
- 正常退出、子进程崩溃和进程强制终止分别验证。硬终止时进程内清理不一定能执行，阶段 3 用真实 Windows 输入测试确认释放与必要的补偿做法。无法确认释放须报告故障。 [Lumine 服务 API](../Lumine2/server/docs/API.zh-CN.md) · [动作协议](../Lumine2/client/lumine2_client/model/action_protocol.py)

## 4. 双形态工作台与设置

- **完整工作台 ↔ 贴边浮动侧栏 ↔ 边缘极简胶囊**：
  - **完整工作台（复盘 / 取证 / 配置）**：顶部常驻 Live Activity 控制权状态岛、工作台/贴边浮窗切换、Autonomy Dial（仅建议 / 审批执行 / 委托托管）与 `Ctrl+F12` 急停按钮。最左活动栏切换任务、游戏库与环境设置；左栏为 Pi 任务流与 Mission Stepper；右上为游戏画面与悬浮 Liquid Glass 遥测 HUD；右下为三轨任务与取证时间轴（可折叠、调高、点选唤起 6×33ms 取证 Sheet）。
  - **贴边浮动侧栏（单屏实玩）**：一键隐藏右侧画布与时间轴，保留吸附在目标游戏原窗口左/右边缘的透明 Liquid Glass 浮窗，侧栏内嵌 **Lumine 2 实时输出流**（30Hz 迷你按键灯、鼠标位移、SASH 记忆水位与可点击取证的协议滚动流）。默认采用 Win32 `WS_EX_TOPMOST | WS_EX_NOACTIVATE` 不抢游戏焦点；玩家主动点击输入框或审批卡时自动按游戏失焦处理并释放键鼠，提交后归还游戏焦点。
  - **边缘极简胶囊（Boss 激战零遮挡）**：浮窗可一键收起为单条边缘 Liquid Glass 状态药丸，仅保留控制权灯、SASH 水位、`Ctrl+F12` 急停与展开入口。
- 游戏库把已安装的游戏、可附加窗口和可用预设关联到游戏条目。支持 Playnite 启动及按进程、窗口附加，包括 WeGame 启动的游戏。多版本或多窗口同时匹配时，由玩家确认目标及预设。识别结果区分启动器、已找到游戏窗口与可操作场景。 [Playnite CLI](https://api.playnite.link/docs/manual/advanced/cmdlineArguments.html)
- 模型设置对接官方客户端 `install.ps1`、服务端 `install.sh` 和 `start.sh`。显示下载、文件校验、环境检查、GPU 自检、加载、预热、健康和单帧测试的真实结果。固定权重来源与 hash 清单，在隔离副本上验证坏分片单独恢复。停止只作用于本产品管理的服务，外部已有服务允许附加查看。Pi provider/model 与 Lumine 执行模型分别配置。 [Lumine 服务端说明](../Lumine2/server/README.zh-CN.md)

### 每游戏与项目预设

首期采用声明式轻量扩展。内置与本地导入走同一个加载器。一个扩展可提供同一游戏或自有项目的多个预设，例如不同发行渠道、测试构建、键位或任务目标。游戏库条目显示扩展版本、当前预设及匹配情况，支持导入、升级、禁用，新会话使用玩家选定的版本。

| 清单字段 | 契约 |
|---|---|
| `schema_version`, `extension_id`, `version`, `target_id` | 版本化 JSON 清单和稳定标识。`target_id` 对应游戏库中的游戏或项目，版本区分可追溯的扩展内容 |
| `profiles[]` | 每项以 `profile_id` 标识，包含 `label`、匹配条件、可选启动引用、Pi 提示词、Lumine 提示词和键位。提示词资源使用扩展目录内的相对路径 |
| 匹配与启动 | 匹配使用实际可执行文件与窗口条件，Playnite ID 作为启动关联。可声明宿主已实现的启动方式，用户确认执行文件或从已配置的 Playnite 条目启动。附加时验证实际 PID、启动时间和窗口 |
| 操作与场景 | 配置存放按键说明、观察线索、短任务建议与交接条件。输入由 Windows 执行端经统一授权和焦点检查发送。首期可通过官方 Lumine 前台键鼠完成验收，后续经验证的输入方式可由宿主提供，再由预设引用 |

加载时拒绝不支持的 schema、冲突的标识、缺失资源、越界路径和非法键位。导入失败保留先前可用版本。启动器或无法匹配的窗口可由用户确认和配置，未绑定有效预设时只允许观察。首期扩展内容为清单、提示词和其他静态资源，宿主提供工具和输入接口。

新会话锁定 `extension_id`、`version`、`profile_id` 及配置摘要。切换游戏、项目或活动预设时，先撤销旧授权、释放输入、拒绝迟到工具调用与推理结果，待旧推理结束后清空 Lumine 历史。建立新的会话上下文并采集新画面。用户重新授权后才执行。更新扩展文件不改写历史录像及决策归属。 [Lumine 按游戏配置与提示词](../Lumine2/client/docs/CONFIGURATION.zh-CN.md#games)

### 《星布谷地》接入与验收

1. 阶段 2 在可用的 Windows 游戏版本上记录发行渠道、启动入口、实际进程和窗口，由玩家确认默认键位。用这些实测值编写独立扩展；能通过库启动与能附加已打开窗口分别记录结果。
2. 阶段 4 选一个当前版本可重复的短任务，例如在确有地图功能时“打开地图，再返回角色场景”。先保存起始画面，从聊天下达目标，用中间画面和返回后的画面分别验证两步，记录实际使用的键位、模型输出与发送结果。
3. 阶段 5–6 从另一款游戏切入《星布谷地》，检查旧授权撤销、新预设绑定和首帧来源；重新授权后执行短任务。重启工作台，在同局录像中点选决策帧，核对游戏、预设版本、画面和输入记录。当前状态为待验证；《Samsara Room》的现有证据继续用于原有回归。

### 组件包与视觉系统

- **Agent 交互核心包**：采用 **`@assistant-ui/react`** + **`@assistant-ui/react-ag-ui`**（配合 **`@ag-ui/core` / `@ag-ui/client`**）作为前端 Agent 交互运行时，使用 `makeAssistantToolUI` 原生承接 `observe_game`、`execute_subgoal`（含 `requires-action` 审批门禁）、`stop_execution`、`request_handoff` 的流式状态与审批回传。
- **Agent 控制原语与设计语言**：融合 **AffectUI**（Autonomy Dial / Approval Gate / Handoff Relay / Mission Timeline）、**uiarc**（Mission Stepper / Thinking Disclosure / Tool Call Trace）以及 **[apple-design-skill](https://github.com/dickwu/apple-design-skill)** 的 **Apple HIG × Liquid Glass** 视觉体系（深色炭灰默认 + 浅色分组白可切换、同心圆角几何、严格不玻璃叠玻璃、Apple 语义色、无紫罗兰霓虹），底层以 Tailwind CSS v4 + shadcn/ui 令牌实现。

## 5. 连续录像与决策证据

Windows 端分配 `session_id` 和实际提交的 `frame_id`，用单调时钟对齐采集、推理、动作、交接和媒体。预览、录像与模型共用采集源，分别按需求采样、裁剪和编码。录像频率独立于模型观察节拍。

| 产物 | 最低记录内容 |
|---|---|
| 会话清单 | 记录 schema 版本、游戏或项目、扩展与预设标识、实际配置摘要、目标窗口、模型版本和运行配置、时钟及结束原因 |
| 事件与决策日志 | 序号、时间、子目标和执行请求引用、关联输入帧、原始回复、解析动作、分阶段耗时、各动作实际发送结果、操作权交接和模型重置 |
| 模型输入 | 实际提交的编码图像、最终提示、参数和必要的历史请求引用 |
| 录像与时间索引 | 可独立播放的录像分段，单调时间与媒体 PTS 的映射，缺帧或损坏范围 |

采用本地分段视频、追加事件和可重建的时间索引。预览只保留有限数量的待显示画面。只记录目标游戏会话内玩家操作。关键记录写入失败时结束当前执行、释放输入并报告。崩溃恢复已完成分段，标记截断日志。复盘可追溯实际请求和结果。

## 6. CLI 与 MCP 外部 Agent 接口契约

工作台的所有核心能力均围绕同一套本地无头服务实现，同步提供 **CLI（`lumine-cli`，所有命令支持 `--json` 机器可读输出）** 与 **MCP Server（`lumine-mcp`，支持 `stdio` 与本地 Streamable HTTP）**，使 Claude Code、Codex、Cursor 或任意第三方 Agent 能直接把 Lumine Play Studio 挂载为标准工具：

| 能力域 | CLI 子命令示例 | MCP Tool / Resource | 安全边界与约束 |
|---|---|---|---|
| 游戏库与窗口 | `lumine window list/attach`、`lumine game launch` | `list_windows`、`attach_window`、`launch_game` | 返回 PID、启动时间、HWND 与场景就绪判定；多候选返回列表供确认 |
| 预设与轻量扩展 | `lumine preset list/import/select` | `list_presets`、`import_extension`、`select_preset` | 与 UI 走同一校验器；切换预设自动作废旧授权与推理历史 |
| Lumine 2 运维 | `lumine model health/verify/repair/start/stop/test-frame` | `model_health`、`verify_shards`、`repair_shard`、`control_server`、`test_single_frame` | 停止仅作用于本产品托管服务；返回真实分片哈希与耗时 |
| 观察与执行控制 | `lumine observe`、`lumine execute`、`lumine stop`、`lumine handoff` | `observe_game`、`execute_subgoal`、`stop_execution`、`request_handoff` | **核心安全门禁**：外部 Agent 调用 `execute_subgoal` 必须持有玩家预先在可信 UI/本地显式授予的输入授权；无授权直接拒绝（零键鼠）；全局 `Ctrl+F12`、失焦或客户端断连立刻硬释放 |
| 内置 Pi 规划委托 | `lumine agent prompt/status/abort` | `delegate_goal`、`get_goal_status`、`abort_goal` | 外部 Agent 提交目标、观察进度并可停止任务。内置 Pi 推进任务并委托内部 Runner 执行实际操作。 |
| 会话录像与取证 | `lumine session list/show`、`lumine evidence inspect` | `list_sessions`、`get_decision_evidence`、`resource://session/{id}/frame/{fid}` | 只读返回单调时间、输入帧引用、原始协议、6×33ms 切片发送结果与耗时；自动脱敏不包含凭据 |

- 外部调用默认仅绑定本机回环或本地 stdio 管道，不暴露公网端口；每次 CLI/MCP 调用同样写入会话审计日志并标明调用来源（`ui` / `pi` / `cli` / `mcp:<client>`）。
- CI 应能操作工作台的全部能力，包括权限调整经由有相应授权的受信入口执行。三层架构及 CI 覆盖目标见 [长期设计方向](../.memerig/spec/attractor.md#design-qualities)。

## 里程碑

下表证据路径相对于仓库根目录。每份 `report.md` 记录版本、配置、实际命令或步骤、断言结果、原始产物路径和未运行项。阶段通过后更新状态。

| ID | 工作与可观察结果 | 预期证据 | 依赖 | 状态 |
|---|---|---|---|---|
| 0 | 锁定工具链和第二款游戏，验证原生运行、Pi、媒体、健康与首帧 | [本机基线](evidence/00-baseline/report.md) | 已确认 `goal.md` | 已验证基础链路，IME 和资源预算待验 |
| 1 | 原生三页切换、草稿和播放头保留、IME 与分栏 | [原生工作台](evidence/01-workbench/report.md) | 0 | 原生窗口、中文输入值、草稿、Pi 回复和取消隔离已验证，物理 IME 和拖动待验 |
| 2 | 模型安装、校验、修复、启停，游戏库启动、附加与扩展导入 | [模型与游戏库](evidence/02-environment/report.md) | 1 | 两款预设、隔离导入、哈希修复、第二款附加已验证，安装启停待验 |
| 3 | 真实键鼠、录制和接管，验证失焦、异常退出及断连 | [Windows 控制](evidence/03-control/report.md) | 2 | 实机输入、录制、在途接管及失焦已验证，动作中失焦、硬终止与同局续玩待验 |
| 4 | 蓝色星原日常及 Boss 交接，第二款短任务与跨游戏隔离 | [实机任务](evidence/04-agent/report.md) | 3 | Samsara Room 聊天短任务已验证，蓝色星原及跨游戏待验 |
| 5 | 重启后回放、交接定位、决策输入及响应详情 | [回放](evidence/05-replay/report.md) | 3、4 | 原生加载和决策点选已验证，完整交接场景待验 |
| 6 | 干净 Windows 安装、两款游戏联合验收与性能复测 | [本地交付](evidence/06-release/report.md) | 1–5 | 已在本机新目录安装并启动，独立用户环境、联合验收与全套指标待验 |

目录拟采用 `app/`（Tauri v2 前端：React + Tailwind + `assistant-ui` + `AffectUI`）与 `app/src-tauri/`（Tauri v2 Rust 壳、子进程监督、Win32 贴边无焦点浮窗与安装包）、`services/planner/`（Node.js Pi SDK + AG-UI 适配层）、`services/session/`（Windows Python 执行端）、`services/mcp/`（CLI 与 MCP Server 统一无头入口）与 `tools/`（打包和验收）。使用 `tauri dev` 迭代、`tauri build` 生成 Windows 安装包。固定依赖版本和来源，产品包不依赖开发机工作区，运行数据留在用户目录。 [Tauri v2 Windows 打包](https://v2.tauri.app/distribute/windows-installer/)

## 7. 最终验收脚本

Studio 产品 E2E 按 [验收规范](../.memerig/spec/README.md#studio-e2e-验收) 从真实工作台的内部 Agent 对话开始。准备环境、人工授权和交接按场景执行，业务任务步骤由内部 Agent 推进。

1. 从独立 Windows 产品包启动，确认执行模型健康，提交实际游戏截图做一次推理。通过游戏库进入选定日常场景。
2. 在同一聊天先请求建议，再提交“帮我查看并做一项日常，遇到 Boss 交给我”。验证建议时零键鼠。授权后观察 Pi 的游戏工具调用及至少一个能从游戏画面确认的日常推进动作。
3. 推理在途时按接管热键，确认键鼠释放且迟到回复不会发送。玩家手动改变位置或场景，再交还助手，确认助手从新画面继续。
4. 进入已选定的 Boss 触发片段，观察助手主动停止并请求接管。以实际游戏反馈判定日常是否完成，分别报告任务完成与控制链路的结果。
5. 停止会话并确认无迟到按键。用时间轴找到接管、交还及 Boss 交接。还原至少一个模型决策的实际输入、原始输出、解析动作、发送结果和耗时。重启应用后验证录像和决策仍可读取。
6. 保持同一产品包，通过游戏库导入并启用第二款游戏独立扩展，重新附加或启动对应游戏。使用其专属预设在聊天下达短任务，验证实际目标完成、可回放，以及两款游戏的窗口、提示词、授权和证据分离。验证错误版本或冲突的扩展不会替换当前可用版本。
7. 保存安装包版本、两款游戏的扩展版本与预设摘要、录像、事件和指标。分别报告模型健康、单帧推理、两款游戏的进展、交接及回放证据。共存测量记录推理 p50/p95、热键到释放时延、预览延迟、游戏帧时间、显存峰值、录像掉帧和磁盘增长，按阶段 0 预算判定。
8. 单列《星布谷地》的验收结果，按[接入步骤](#星布谷地接入与验收)附上窗口匹配、短任务、切换隔离和重启回放证据。未取得可操作版本时，记录渠道与访问条件，将该游戏保留为待验。

## 8. 关键风险与开工点

| 待实测 | 验证方法 |
|---|---|
| Tauri v2 贴边无焦点浮窗、硬件解码回放与 IME | 阶段 0/1 用真实游戏窗口验证 `WS_EX_TOPMOST \| WS_EX_NOACTIVATE` 不抢焦点、点击交互暂停并归还焦点、WebView2 录像回放与中文物理输入 |
| Pi + AG-UI 审批闭环与 CLI/MCP 外部调用安全 | 阶段 0/4 验证 Pi SDK → `@ag-ui/core` → `@assistant-ui/react-ag-ui` 审批中断，以及外部 CLI/MCP 无授权调用 `execute_subgoal` 被拒绝、授权后受 `Ctrl+F12` 熔断 |
| RTX 5080 共存资源 | 5080 未列在 Lumine 公布的保证配置。阶段 0 记录同机基线，阶段 6 复测同场景，按实测调预览、编码和推理上下文 |
| 停止、失焦和硬终止时的 Windows 输入释放 | 阶段 3 用真实窗口实测，并为撤销与迟到动作并发增加确定性回归 |
| Boss 与日常完成的视觉证据 | 阶段 4 固定可重复场景、明确触发画面与成功条件，阶段 6 用同一局完整脚本验证 |

## 终止规则

- 阶段通过需有真实命令或操作、观察结果与可访问的原始证据。自动检查验证包和日志结构、时间关联、取消及回放边界。人为检查确认游戏可见进展、中文输入、交接及产品体验。演示状态、旧截图和仅 `/health` 成功只证明各自覆盖的事实。
- 最终核对阶段 0–6 报告、[验收脚本](#7-最终验收脚本) 和 [根目标](goal.md)。最终报告明确实际任务是否完成、每条完成证据的路径、资源预算与实测对照。所有强制证据通过才使用 `goal_state.py terminate ... complete` 并保留 `last_verified_loop`，随后运行 `validate_goal_file.py goal.md --strict`。
- 若遇外部阻塞，记录实际失败、未通过门槛、解除条件和下一动作，保持 `blocked` 或 `paused`。出现关键假设被证伪时先修订方案，有新证据、替代方法或前置修正时再重试。用户取消或替换目标时记录终止原因及适用的后继入口。

## 终止记录

`blocked`。正常启动《蓝色星原：旅谣》的入口要求 Windows 提权，当前未出现可附加的游戏窗口。需要用户在 WeGame 完成提权并进入可操作场景，之后继续同局日常、接管、续玩、Boss 交接与回放。已有结果见各阶段报告。
