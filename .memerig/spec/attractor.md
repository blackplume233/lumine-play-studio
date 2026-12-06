# Repository attractor

> 本文档记录项目长期设计方向与工程取舍，遵循 [attractor-guide.md](../attractor-guide.md)。当前已上线代码的实际契约见 [windows-runtime.md](windows-runtime.md) 与 [control/index.md](control/index.md)；本文件不代表这些理想设计已经落地。

## Purpose and confirmed direction

- **外部 Agent → Studio 内部 Agent → Studio 内部 Runner**。外部 Agent 通过受支持的接口向已启动的 Studio 内部 Agent 提交目标、观察进度和结果，并可停止任务。内部 Agent 负责理解目标与推进任务，内部 Runner 执行实际操作并返回结果。Studio 内的对话与外部委托应进入同一内部 Agent 运行路径。
- **AI 友好的程序架构（用户明确确立）**：代码库必须以**模块化、高内聚、低耦合、可扩展**为第一架构准则，让人类开发者与 AI Coding Agent 都能在单一模块边界内安全理解、局部修改并独立验证，避免跨多层大文件联动修改。
- **控制内核与游戏执行端职责收窄**：控制中枢只负责鉴权、授权状态机、操作注册与事件流；游戏进程执行端只负责与 Windows 游戏窗口的物理交互（绑定、抓帧、安全看门狗、输入注入），不再混杂 WSL2 部署、SSH 隧道、分片校验与历史回放组装。
- **Lumine2 SDK 内化为 TypeScript（用户明确确立）**：将上游 `Lumine2/client` 中的纯协议与推理客户端能力（`action_protocol` 解析与 6×33ms 切片、SASH `/health`/`/reset`/`/v1/chat/completions`、思考上下文与错误分类、默认提示词模板）内化为仓内独立 TypeScript 模块，消除控制平面/规划层对外部 `../Lumine2/client` 路径的运行时硬依赖。

## Design qualities

- **目录即边界，接口即契约**：每个领域模块对外只通过明确入口（如 `index.ts`）和显式 Schema/TypeScript 类型暴露能力，不跨边界直接读写内部可变状态。
- **单一契约真源（Schema-First）**：操作入参、校验规则、错误码、调用方信任边界（`ui_only` / `delegate_or_ui` / `external_mutating` / `readonly`）只定义一次，同时服务 Control Registry、MCP Tool 与 CLI。
- **Studio 全部操作可由 CI 驱动**。包括启动游戏、绑定窗口、调整权限、审批、撤销、观察和执行。新增或修改 Studio 操作时，对应的 CI 路径应能触发真实操作、核验结果并识别拒绝原因。权限变更必须通过具有对应授权的受信入口执行，外部 Agent 和内部 Agent 都不能自行提升执行权限。涉及真实游戏窗口的场景使用具备相应桌面条件的 Windows CI 执行环境。
- **可插拔的采集、输入与策略后端**：
  - 采集接口（`FrameSource`）与输入接口（`InputDriver`）相互正交，支持新增 WGC 采集或虚拟手柄（如 ViGEm）驱动而不改微内核主循环；
  - 动作策略（`PolicyRunner`）与物理切片执行器解耦，使执行端不感知具体模型协议。
- **热路径与冷路径隔离**：键鼠物理状态与急停释放锁绝不跨越磁盘 I/O（JSONL/JPEG/日志）或跨进程阻塞调用；实时帧传递与录像归档分离。
- **独立可测性**：状态机（授权、挂起、代次隔离）、协议解析、错误分类可在纯内存中完整测试，不依赖真实游戏窗口或外部推理服务。

## Tradeoffs and boundaries

- **安全性永远高于吞吐与便利**：`advise` 零键鼠、`Ctrl+F12` 全局硬释放、失焦即时撤销并清键、无授权外部调用 403 拒绝（`input_sent: false`）在任何重构中都不可退让。
- **渐进切片演进，拒绝推倒重来**：新架构通过 `12-06-ai-friendly-control-actuator` 等获批任务按可验证切片推进，过渡期保持 `/rpc`、AG-UI `/events`、`/media`、MCP/CLI 及历史 `sessions/<id>/` 兼容。
- **反对过度抽象**：抽象只服务于明确存在的变化轴（控制域拆分、采集/输入后端、TS SDK 协议内化、单一契约），不制造无消费者的中间层。

## Open questions and proposals

- **Proposed interpretation — 原生执行端最终收口语言**：在完成“TS Lumine2 SDK 上移 + Python 执行端去运维瘦身”（Phase A）后，长期可评估将纯 Win32 执行端（WGC 抓帧 + `SendInput`/ViGEm + `SetWinEventHook` + `RegisterHotKey`）统一收口到 Rust 原生层，彻底去除嵌入式 Python 运行时并消除 Rust/Python 两份 Win32 逻辑（待阶段验证与成本评估后决定）。
- **Open question — ViGEm 虚拟手柄优先级**：针对屏蔽 `SendInput` 或需连续摇杆输入的游戏，何时引入 `ViGEmDriver` 及其扩展清单声明字段（如 `input_driver`）。
- **Open question — UIPI 提权探测交互**：绑定管理员权限游戏进程时，在 `attach_window` 直接硬拒绝还是返回结构化 `elevation_required` 提示以兼容只读观察模式。

## Evolution notes

- 2026-12-06：基于对 `services/control/kernel.mjs`（1330 行单体）、`services/session/main.py`（1394 行单体）与 `../Lumine2/client/` 的架构拆解，确立 AI 友好模块化方向及 Lumine2 Python SDK 的 TypeScript 内化路线，关联规划任务 `.memerig/tasks/12-06-ai-friendly-control-actuator/`。
