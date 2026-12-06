# Repository attractor

> 本文档记录项目长期设计方向与工程取舍，遵循 [attractor-guide.md](../attractor-guide.md)。当前已上线代码的实际契约见 [windows-runtime.md](windows-runtime.md) 与 [control/index.md](control/index.md)；本文件不代表这些理想设计已经落地。

## Purpose and confirmed direction

- **核心定位：AI 驱动的 Player Studio（用户明确确立）**。项目的首要目标不是做一个普通的桌面辅玩外壳，而是作为一个 **Player Studio**：利用各种 AI 能力**快速为各类游戏构建自动游玩适配器（Adapter）**，并且在适配完成后**能真正把这类游戏玩好**。
- **游玩模式与优先级（用户明确确立）**：
  - **全权托管（核心目标）**：AI 端到端理解游戏规则、界面与当前局势，自主规划、持续执行并完成目标，真正把游戏玩好。
  - **人类陪伴助手（次要目标，渐进迭代）**：在人类主导游玩时提供建议、局部托管、接管/交还与复盘交互，作为在核心能力之上慢慢迭代的模式。
- **AgentBrain 与 SubBrain 协作**。AgentBrain 理解玩家意图、制定目标与优先级，管理 SubBrain 的执行上下文并委托中轴任务。SubBrain 在目标和玩家授权范围内自主安排局部步骤、观察结果并判断继续、重试、恢复或结束，向 AgentBrain 回报进度、结果和需要交接的情况。AgentBrain 根据反馈决定更新目标、重规划、停止或交接。
- **AgentBrain 管理完整模型上下文**。Studio 应能控制 AgentBrain 每轮推理使用的系统指令、通用与游戏专属技能、对话和任务历史、画面、状态、工具定义与执行回执。AgentBrain 按当前任务和绑定游戏为 SubBrain 选择并更新所需的上下文。切换游戏时，游戏专属上下文、工具和执行能力一并切换，旧会话的在途决策与动作失效。
- **游戏适配是一整套能力契约**。为一个游戏提供基础上下文（游戏知识、状态与观察）、工具支持、Action 集（动作语义、适用条件与可观察结果），以及输入约定（如何把 Action 映射为该游戏支持的物理输入）。模型可见的工具和 Action 应与当前会话的实际执行能力对应。执行器编排并核验动作，输入驱动发出物理输入，沿用玩家授权和原生输入安全边界。
- **SubBrain 支持多种实现**。Lumine 2 是当前主要方案。长期通过稳定的任务、上下文和反馈约定接入其他 SubBrain 实现，根据游戏适配和任务所需能力装配。AgentBrain 的委托和监督逻辑应能复用，具体模型协议与动作表示由各实现处理。
- **输入输出可追踪**。监控覆盖 AgentBrain 和 SubBrain 的模型输入与输出、委托与回执，以及游戏画面、动作提案、实际输入与执行结果。通过关联同一任务的上下文、决策和执行证据，支持实时观察与历史复盘。
- **外部 Agent 可组合 Studio 的全部产品操作**。外部 Agent 可以代玩家向 AgentBrain 提交目标，也可以直接委托和控制 SubBrain，还可以制作、校验、试跑及启用游戏适配。桌面和外部委托共用能力契约。各调用主体按身份、会话授权和操作权限执行。具体边界与验收见 [技术架构规划](../../docs/architecture.md)。
- **AI 友好的程序架构（用户明确确立）**：代码库必须以**模块化、高内聚、低耦合、可扩展**为第一架构准则，让人类开发者与 AI Coding Agent 都能在单一模块边界内安全理解、局部修改并独立验证，避免跨多层大文件联动修改。
- **控制内核与游戏执行端职责收窄**：控制中枢只负责鉴权、授权状态机、操作注册与事件流；游戏进程执行端只负责与 Windows 游戏窗口的物理交互（绑定、抓帧、安全看门狗、输入注入），不再混杂 WSL2 部署、SSH 隧道、分片校验与历史回放组装。
- **Lumine2 SDK 内化为 TypeScript（用户明确确立）**：将上游 `Lumine2/client` 中的纯协议与推理客户端能力（`action_protocol` 解析与 6×33ms 切片、SASH `/health`/`/reset`/`/v1/chat/completions`、思考上下文与错误分类、默认提示词模板）内化为仓内独立 TypeScript 模块，消除控制平面/规划层对外部 `../Lumine2/client` 路径的运行时硬依赖。

## Design qualities

- **模块可拆分、可组合、可调用、可测试**。领域模块各自拥有状态与规则，通过明确入口和显式 Schema 对外提供操作、状态与事件。Agent 可独立使用模块能力，也可按同一会话与版本组合完整流程。AI 与 CI 能根据真实返回、错误码和证据验证操作结果。
- **单一契约真源（Schema-First）**。操作描述、入参、校验规则、错误码、结果和权限要求来自同一契约，同时服务 Control、MCP、CLI 与桌面工作台。授权按调用主体与会话校验。
- **Studio 全部操作可由 CI 驱动（无 UI 专属操作，用户明确确立）**。后续不应存在任何仅限桌面 UI 点击才能触发的专属操作（包括启动游戏、绑定窗口、切换大脑/小脑配置、会话收尾、调整权限、审批、撤销、观察和执行）。全部 Studio 能力通过受本机凭据/会话身份认证的 CLI、MCP 与 Control RPC 对等开放，彻底消除桌面 UIA 指针模拟需求；新增或修改 Studio 操作时，对应的 CI 路径应能直接触发真实操作、核验结果并识别拒绝原因。涉及真实游戏窗口的场景使用具备相应桌面条件的 Windows CI 执行环境。
- **可插拔的采集、输入与策略后端**：
  - 采集接口（`FrameSource`）与输入接口（`InputDriver`）相互正交，支持新增 WGC 采集或虚拟手柄（如 ViGEm）驱动而不改微内核主循环；
  - 动作策略（`PolicyRunner`）与物理切片执行器解耦，使执行端不感知具体模型协议。
- **热路径与冷路径隔离**：键鼠物理状态与急停释放锁绝不跨越磁盘 I/O（JSONL/JPEG/日志）或跨进程阻塞调用；实时帧传递与录像归档分离。
- **独立可测性**：状态机（授权、挂起、代次隔离）、协议解析、错误分类可在纯内存中完整测试，不依赖真实游戏窗口或外部推理服务。

## Tradeoffs and boundaries

- **安全性永远高于吞吐与便利**：`advise` 零键鼠、`Ctrl+F12` 全局硬释放、失焦立即释放键鼠并使当前动作租约失效、无授权外部调用 403 拒绝（`input_sent: false`）在任何重构中都不可退让。
- **渐进切片演进，拒绝推倒重来**：新架构通过 `12-06-ai-friendly-control-actuator` 等获批任务按可验证切片推进，过渡期保持 `/rpc`、AG-UI `/events`、`/media`、MCP/CLI 及历史 `sessions/<id>/` 兼容。
- **反对过度抽象**：抽象只服务于明确存在的变化轴（控制域拆分、采集/输入后端、TS SDK 协议内化、单一契约），不制造无消费者的中间层。

## Open questions and proposals

- **Open question — ViGEm 虚拟手柄优先级**：针对屏蔽 `SendInput` 或需连续摇杆输入的游戏，何时引入 `ViGEmDriver` 及其扩展清单声明字段（如 `input_driver`）。

## Evolution notes

- 2026-12-06（核心目标校准）：用户明确校准项目第一性定位为 **Player Studio**——利用各种 AI 能力快速构建各类游戏的自动游玩适配器，并真正把游戏玩好；游玩模式中**全权托管**为核心目标，**人类陪伴助手**在此基础上慢慢迭代。
- 2026-12-06（无 UI 专属操作原则）：用户明确确立后续不应存在任何 UI 专属操作——`CONTROLLED` 等仅限 `'ui'` 调用的限制将迁移为基于认证凭据与可审计权限策略的对等无头契约，不再逼迫外部控制或测试走桌面 UIA 指针模拟（关联任务 `.memerig/tasks/12-06-studio-headless-cli-control/`）。
- 2026-12-06：基于对 `services/control/kernel.mjs`（1330 行单体）、`services/session/main.py`（1394 行单体）与 `../Lumine2/client/` 的架构拆解，确立 AI 友好模块化方向及 Lumine2 Python SDK 的 TypeScript 内化路线，关联规划任务 `.memerig/tasks/12-06-ai-friendly-control-actuator/`。
- 采用 Rust `lumine-win` 与 `lumine-obs` 分别承担 Windows 输入和采集归档。Node Control 调度 SASH 与会话。UIPI 更高的游戏保持只读观察，输入授权返回 `elevation_required`。当前接口见 [原生 OBS 与诊断快照](control/native-obs.md)。
