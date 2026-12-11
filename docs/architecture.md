# Lumine Play Studio 技术架构规划

Lumine Play Studio 的核心定位是 **Player Studio**：利用各种 AI 能力**快速为各类游戏构建自动游玩适配器**，并在适配完成后**真正把游戏玩好**。游玩模式以**全权托管**为核心目标，**人类陪伴助手**模式在此基础上渐进迭代。

Studio 将游戏会话、目标规划、局部执行、游戏适配与取证做成可独立调用、验证和组合的模块。桌面工作台、外部 Agent 和 CI 通过同一套操作契约驱动 Studio。外部 Agent 可以代玩家向 AgentBrain 提交目标，也可以自己规划并直接驱动 SubBrain，还可以制作、校验、试跑和启用游戏适配。本文记录演进目标，当前可执行契约见 [Control 规范](../.memerig/spec/control/index.md)。

## 目标架构与数据流

```mermaid
flowchart TD
    U["桌面工作台 / 外部 Agent / CI"] --> C["Control · 操作目录、鉴权、授权与路由"]
    C -->|"提交玩家级目标"| B["AgentBrain"]
    C -->|"直接委托和控制执行"| S["SubBrain"]
    C -->|"校验、试跑、启用"| A["游戏适配库"]
    B <-->|"委托、更新上下文、执行反馈"| S
    B <-->|"读取游戏事实、发布目标"| W["共享游戏会话"]
    S <-->|"读取执行状态、回写进度"| W
    A -->|"绑定版本与能力"| W
    S -->|"动作提案"| E["原生执行端"]
    E -->|"实际输入"| G["游戏窗口"]
    G -->|"OBS 观察"| W
    E -->|"实际输入回执"| W
    W --> M["输入输出监控与回放"]
```

| 模块 | 拥有的职责和公开能力 |
| --- | --- |
| Control | 发现操作、校验调用、判定角色和会话授权、路由请求、发布事件。桌面、CLI、MCP 和 CI 共用操作语义。 |
| AgentBrain | 管理玩家级目标、优先级和上下文。暴露提交、查询、取消目标及进度反馈。按目标和最新证据委托 SubBrain，决定更新目标、重规划或交接。Pi SDK 承载当前规划实现。 |
| SubBrain | 管理局部任务生命周期，接收目标和执行上下文，循环观察、决策、推进、核验和恢复。公开能力查询、启动、更新、暂停、恢复、停止、状态与结果。Lumine 2 是当前主要方案，其他实现走同一生命周期契约。 |
| 游戏适配库 | 管理游戏适配版本、兼容性和校验诊断，提供候选适配的校验、试跑与启用。适配定义基础上下文、工具、Action 集和输入约定。Action 描述语义、前置条件、预期效果及核验方式。 |
| 共享游戏会话 | 提供同一份游戏事实，包括绑定的扩展版本、窗口身份、现行目标、授权摘要、世界版本、最新观察、执行状态和证据引用。AgentBrain 或获准的外部协调者提交目标，SubBrain 回写局部进度，Control 和执行端分别持有授权与物理状态。 |
| Windows 执行与观察 | `lumine-win` 执行窗口绑定、输入租约、语义操作和键鼠注入。`lumine-obs` 独立采集画面、提供取证帧并录像。两者通过窗口和会话身份关联。 |
| 输入输出监控 | 记录两层模型的实际请求、回复、工具调用、动作提案、系统接受的输入和核验结果。通过会话、任务、请求与帧引用串联到同一时间轴，支持授权读取和本地回放。 |

**共享会话与模型上下文各有职责。** 共享会话提供版本化状态和证据引用，各模块通过命令与事件更新自己负责的数据。Studio 控制 AgentBrain 每轮的系统指令、技能、对话、任务历史、画面、状态、工具和回执。AgentBrain 从这些信息中选择 SubBrain 执行所需的目标、完成条件、约束与观察。外部 Agent 直接驱动时提供同一份委托契约所需的信息。监控关联每次实际提交的上下文、模型回复和执行证据，凭据在记录边界排除。

**可组合性以可替换的职责为单位。** 增加一种 SubBrain 时，只需接入其能力声明、任务生命周期和执行结果。模型协议、动作表示和局部调度由实现封装。增加一种游戏时，优先增补适配和验收场景。只有现有驱动无法表达该游戏的输入需求时才增加驱动能力。AgentBrain 和 SubBrain 的接口保持独立，两种入口复用同一个 SubBrain 实例的会话约束与执行租约。

## 外部 Agent 操作契约

所有面向用户的 Studio 操作应有机器可发现、可调用、可验证的入口。接口公开入参、结果、事件、能力前置条件、所需权限和稳定错误码。Control 的操作描述与校验规则作为真源，CLI 和 MCP 从中派生机器接口，桌面只附加交互呈现。产品动作完成后返回可查询的状态、版本或证据引用，调用方可以在重连后确认结果。

| 外部 Agent 场景 | 调用与验收 |
| --- | --- |
| 代玩家发目标 | 绑定会话后提交目标给 AgentBrain，拿到运行引用，查询或订阅进度，按需取消。和桌面聊天使用同一 AgentBrain 路径。验收检查任务实际完成、明确等待审批或明确交接，并核对同一会话的结果。 |
| 直接驱动 SubBrain | 读取 `get_game_context`，按当前游戏与任务能力选择实现，再启动、更新、暂停、恢复或停止。调用可进入 SubBrain 而无须启动内置 AgentBrain。结果包含执行状态、拒绝原因和证据引用。 |
| 直接制作游戏适配 | 获取扩展契约与目标游戏的观察证据，提交候选版本，校验上下文、工具、Action 和输入映射；经无物理输入的试跑或已授权实机试跑后启用。启用返回版本与能力集合，游戏会话按该版本绑定，并能读取校验和试跑结果。 |
| 自动化 Studio 操作 | 外部 Agent 或 CI 通过同一接口完成游戏启动与绑定、模型配置、授权工作流、取证和回放。授予权限、审批和撤销由拥有相应权限的主体经受信入口执行，CI 使用有明确权限的测试主体。 |

控制权随会话和执行租约生效。多个调用方对同一执行提出更新时，按明确的当前操作者、目标版本和世界版本判定，拒绝已失效的请求。外部 Agent 的能力来自已授予的权限，切换会话、撤销、失焦和 `Ctrl+F12` 继续由 Control 与原生执行端执行各自的校验和释放。机器入口保留这些结果及调用来源，以便外部 Agent 和 CI 验证拒绝路径。

Runner 在动作派发前处理常驻 SubBrain 的阶段反馈。完成、失败和求助均拦下同批动作。Control 根据队列与前置条件推进，或将反馈和帧编号交给协调方核验游戏终态。 [小脑反馈契约](../.memerig/spec/control/subbrain.md#34-失败完成与求助信号)

## 现状审视

下表保留早期源码审视与演进方向，不是当前能力清单。后续已增加薄 CLI/RPC 目录、常驻 HTN、DAG 和并行分析；当前接口及主分支/工作区差异见 [SubBrain 契约](../.memerig/spec/control/subbrain.md)，提交与实机结果见[小脑迭代总档](subbrain-iterations.md)。

| 边界 | 当前实现 | 目标差距与收敛方向 |
| --- | --- | --- |
| AgentBrain 目标入口 | CLI `agent prompt/status/abort` 和 MCP `delegate_goal`、`get_goal_status`、`abort_goal` 已连接 Kernel；外部委托当前要求会话委托权限与外部开关。 [CLI 命令](../services/mcp/src/cli-spec.ts#L744) · [目标路由](../services/control/kernel.mjs#L1476) | 现有路径可直接作为外部代玩家入口。把目标生命周期、上下文装配和运行状态的职责聚合到 AgentBrain 公共契约，补足机器可消费的进度与结果。 |
| SubBrain 直控 | MCP 已从 `GAME_TOOLS` 暴露 `start_motor`、`update_goal`、`pause_motor`、`stop_motor`；Control 直接调度连续执行。CLI 有有界 `execute`、停止及交接，连续执行操作尚无对应命令。 [游戏操作](../services/control/game-tools.mjs#L62) · [MCP 映射](../services/mcp/src/operations.ts#L89) · [CLI 执行入口](../services/mcp/src/cli-spec.ts#L665) | 补齐 CLI 连续执行入口与能力发现。将 SASH 专有字段留在实现内部，并验证外部 Agent 在内置 AgentBrain 空闲时可完成整个生命周期。 |
| 游戏适配 | CLI/MCP 已支持列出、导入和切换声明式预设。`Library` 校验标识、版本、内容和游戏上下文，`import_extension` 以本地文件路径为输入。 [导入工具](../services/mcp/src/operations.ts#L159) · [扩展库](../services/control/profiles.mjs#L202) | 当前入口覆盖清单导入。将候选检查、能力差异、无输入试跑、授权实机核验和启用拆成可组合操作，使 Agent 能独立完成适配验收。 |
| 契约与授权 | 游戏工具已有共享 Schema 和校验器。其他操作的定义仍分布在 Kernel 路由、MCP Schema 和 CLI 参数处理。`set_autonomy`、`set_external_access`、`resolve_approval` 等当前限可信 UI。 [共享校验](../services/control/game-tools.mjs#L124) · [MCP 定义](../services/mcp/src/operations.ts#L114) · [Control 权限检查](../services/control/kernel.mjs#L1694) | 从游戏工具契约扩展到产品操作目录，明确谁可调用与所需授权。为受信自动化补齐授权工作流，并验证普通外部调用方仍无法自授权限。 |
| 模块边界 | `lumine-win` 与 `lumine-obs` 已按进程分开。`Kernel` 同时编排目标、授权、会话、模型设置和回放；`SessionRuntime` 装配 Library、OBS、模型运维及 SASH。 [Kernel](../services/control/kernel.mjs#L418) · [会话装配](../services/control/session.mjs#L41) · [推理循环](../services/control/sash.mjs#L601) | 优先拆出能独立使用的目标运行、SubBrain、适配与取证边界。Control 收敛为操作入口与授权编排。模块可以同进程运行，进程隔离用于实际的生命周期、故障或系统权限边界。 |
| 上下文与取证 | AgentBrain 管理会话上下文、黑板、按游戏保存的长期记忆及网页检索。Control、OBS 与 SASH 记录事件、画面、模型动作和切片回执。 [AgentBrain](../services/planner/brain/session-host.mjs) · [上下文处理](../services/planner/brain/context-ext.mjs) · [回放组装](../services/control/kernel.mjs#L1242) | 建立跨两层模型的完整输入输出追踪，用同一任务和请求标识连通监控。共享会话提供版本化事实，模型上下文按权限读取和重建。 |
| 可测试性 | 仓库已有 Control 授权、SASH 在途更新、Planner 工具与 MCP 适配测试；MCP E2E 校验工具发现、只读响应和拒绝回执。 [Control 测试](../services/control/control.test.mjs) · [SASH 测试](../services/control/sash.test.mjs) · [MCP E2E](../services/mcp/e2e/run.mjs#L54) | 补齐通过公开入口完成的正向场景，以及同一生命周期由多个 SubBrain 实现通过的契约测试。以状态、事件和画面验收，覆盖超时、中止与失焦后的可观察结果。 |

## 实施顺序与验收

1. **打通已有公开能力。** 先统一现有目标委托和连续执行操作的发现、参数、结果及权限描述，补齐 CLI 覆盖。通过真实 Control 和 MCP 验证外部 Agent 可发目标、可直接启停 SubBrain、可读取结果。正向场景和拒绝场景都核对调用来源、运行状态和输入回执。
2. **分离可组合模块。** 提取 AgentBrain 目标生命周期与上下文、SubBrain 生命周期、游戏适配和证据查询的明确入口。用可替换的帧源、模型和执行回执做确定性契约测试。覆盖目标热更新、取消、挂起和过期响应，校验旧会话、旧目标和旧租约均无法发出新输入。
3. **闭合游戏适配流程。** 让外部 Agent 通过工具校验候选、做无输入试跑、启用已验证版本并读取能力与证据。用至少两个已有游戏预设测试装配和版本切换，确认工具和 Action 与实际可执行能力一致，且旧会话动作失效。
4. **验证替换与整机行为。** 用第二种 SubBrain 实现检验相同的公开契约和接线。Windows 集成测试核对真实输入、失焦和急停。Studio E2E 通过内置 AgentBrain 接收玩家级目标，另设外部直控 SubBrain 的场景，分别保留同一任务的模型输入输出、动作、实际回执与后续画面。

每新增一项产品能力，都应能回答三个问题。外部 Agent 从哪里发现并调用它，它如何与既有会话和能力组合，CI 通过什么可观察结果验证它。长期设计取舍见 [项目长期架构规范](../.memerig/spec/attractor.md)。