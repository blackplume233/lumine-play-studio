# Project spec

This directory is the source of truth for how code in this repository is
written. MemeRig loads files from here into the sub-agents that implement and
check each task, so what is written here is what gets followed.

## 项目目标入口

- [产品目标](../../docs/goal.md) 记录产品范围、约束与整体验收依据。
- [实施计划](../../docs/plan.md) 记录阶段顺序、依赖与验收证据。
- [技术架构规划](../../docs/architecture.md) 记录 AgentBrain、SubBrain、共享游戏会话、外部 Agent 操作与架构审视。
- 开发前读取以上文档；区分计划要求、文档记载的历史验证与本次实际验证，不把目标描述当作已实现能力。
- [Windows 运行与会话协议](windows-runtime.md) 记录独立打包、WSL 进程状态、键鼠决策和录像对时。
- [发布脱敏、版权与第三方引用标注规范](publishing-and-attribution.md) 记录上传 GitHub 前的脱敏红线、历史清理检查、开源协议与第三方引用标注契约（**所有上传与引用均须遵守**）。
- [控制内核与游戏进程控制规范](control/index.md) 记录当前控制中枢与 Windows 执行端的双层安全边界、接口契约与测试入口。
- [AgentBrain 规范](brain/index.md) 记录 AgentBrain 模块边界、Pi 底座复用、黑板、长期记忆与 Web Search 架构设计。
- [AI 友好模块化架构检查清单](guides/ai-friendly-architecture.md) 提供跨层边界与可扩展性自检要点。
- [Repository attractor](attractor.md) 记录已确认的长期演进方向，包括大小脑协作、大脑上下文管理、按游戏装配能力、小脑自主执行，以及模块化重构、游戏执行端纯化和 Lumine2 SDK TypeScript 内化。
- [SubBrain 执行契约](control/subbrain.md) 记录常驻 HTN 队列、DAG、模型信号、目标代次与 SASH 上下文，并区分已提交实现与工作区候选改动。
- [小脑迭代与证据总档](../../docs/subbrain-iterations.md) 汇总实机迭代、官方客户端对照、调优经验、验证缺口与原始证据清单。后续小脑工作从此入口恢复，录像预算与清理遵循 [OBS 规范](control/native-obs.md#8-实机取证的录像预算与清理)。

## Studio E2E 验收

每个 Studio E2E 场景从启动真实的 Lumine Play Studio 开始。在工作台聊天中直接向本次启动的 AgentBrain 提交任务，或在 CI 中通过受支持的对话入口向同一个 AgentBrain 提交任务。QA 给出目标与可观察的完成条件，由 AgentBrain 自己决定如何推进并委托 SubBrain。需要验证工作台交互的场景，从相应的真实界面操作入口进行验证。

从提交任务开始，观察 AgentBrain 的进展、工具调用和 SubBrain 回执，直至任务完成、失败或明确等待审批或交接。用同一会话的实际状态、游戏画面或其他可观察证据核对结果。Agent 声称完成、只测聊天回复、由脚本代做任务步骤或只调用底层 RPC 的结果均不可计为 Studio E2E 通过。

开发期用同一个用户级目标反复验证产品。例如只提交「完成《星布谷地》今天的日常」。Pi（AgentBrain）负责拆解、委派与调整，Runner（SubBrain）负责执行并回报。验收者观察这条链路，将点位、按键、路线、任务顺序和工具选择留给产品。定向输入测试可以用来定位故障，其证据只支持对应的输入能力。

每轮记录目标原文、起始与终止画面、总耗时、Pi 的委派与工具回执，以及首个阻断或异常等待。决策或游戏知识有误时改产品提示词或游戏适配，工具缺能力或回执误导时改工具契约，时序、授权或输入有误时改对应代码。先验证修复，再用同一个用户级目标重跑。以游戏实际完成状态和端到端耗时判断完成效果与速度。

QA 操作步骤见 [Studio QA 技能](../../.agents/skills/studio-qa/SKILL.md)。外部 Agent 直控 SubBrain 和适配游戏的能力，以及对应的独立验收场景，见 [技术架构规划](../../docs/architecture.md)。

## 协作约定

- 用户已授权助手根据实际工作范围与复杂度自行判断是否创建 MemeRig 任务，不逐轮询问建任务许可。普通问答和小范围文档修改直接处理；需要跨阶段跟踪的复杂工作由助手判断并创建任务。
- 用户明确要求本次不创建任务时，遵从该范围；不把“不创建本次任务”扩展成永久禁用任务管理。
- 目标不明或存在需要用户决定的实质取舍时才提问；可从仓库查明的信息先自行查阅。
- 此约定记录用户明确表达的协作偏好；工作流模板中重复询问建任务许可的默认提示按此约定执行。

## Desired direction

This default template explicitly adopts the repository-attractor method in
[../attractor-guide.md](../attractor-guide.md). Use that guide when the project
has a long-term design direction worth eliciting or recording. The guide is
self-contained; no platform skill is required. The project-owned result
belongs at `attractor.md` in this directory; create it only when there is
meaningful confirmed direction or concrete exploration, never as an empty
scaffold.

An attractor describes the design the project should move toward. It is not a
copy of current code, not a replacement for these code contracts, and not a
required file for ordinary work. If the project later stops adopting this
method, preserve any user-authored attractor but do not treat its presence as
activation.

## Suggested layout

```
.memerig/spec/
  index.md                      # optional: map of the spec, read first
  attractor.md                  # optional: project-wide desired direction
  <package>/<layer>/index.md     # entry point for one package + layer
  <package>/<layer>/<topic>.md    # one document per convention
  guides/index.md                # cross-package thinking guides
```

A single-package repository can drop the `<package>` level
(`.memerig/spec/backend/…`). The layer names and topic names are yours —
they only need to match what `task.py add-context` and the sub-agent manifests
reference.

## What belongs in a layer `index.md`

- A **Pre-Development Checklist** — what to read/decide before writing code.
- The rules themselves, each as a short actionable statement, with the
  path of the document that carries the detail.
- A **Quality Check** — what a reviewer must verify before the task is done.

## How to fill it honestly

1. Import existing convention docs first (`AGENTS.md`, `CLAUDE.md`,
   `.cursorrules`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`,
   `.editorconfig`, …).
2. Analyze the codebase for anything those files miss: find two or three real
   examples of each pattern and reference real paths.
3. Document what the code **does now**. These files are current code contracts,
   not aspirational rules. Sub-agents match the spec, so aspirational rules
   produce code that looks out of place. Tech debt is documented as-is; fixing
   it is a separate conversation.
4. Put desired future properties in `attractor.md` following the guide, not in
   code-spec rules. Keep confirmed direction, proposals, and open questions
   distinct. Do not manufacture conventions or an attractor that the user has
   not endorsed.

## Wiring a spec file into tasks

```
python ./.memerig/scripts/task.py add-context <task> implement .memerig/spec/<path>.md "<why>"
python ./.memerig/scripts/task.py add-context <task> check     .memerig/spec/<path>.md "<why>"
```

Only spec, rule, and research documents belong in those manifests — never code paths. Rule documents are the adopted files under `.memerig/rules/`, not the optional catalog.
