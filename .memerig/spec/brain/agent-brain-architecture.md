# AgentBrain 内聚架构与黑板记忆搜索设计

> 本文记录 AgentBrain 的架构重构目标与模块契约（关联任务 `.memerig/tasks/12-07-agent-brain-cohesion-memory/`）。控制内核与 HTN 执行契约见 [控制规范](../control/game-process-control.md)。

## 1. 现状问题与职责收敛目标

### 当前实现痛点（合并 `feat/speed-optimization` 后的现状）
1. **逻辑分散**：AgentBrain 逻辑散落在 [services/control/kernel.mjs](../../../services/control/kernel.mjs)（`#plannerBinding`、`#runPrompt`、`#plannerTool`、`#tool`、`#ask`、`#gameContext`、`#runTactical`）、[services/control/ag-ui.mjs](../../../services/control/ag-ui.mjs) 与 [services/planner/main.mjs](../../../services/planner/main.mjs)（783 行单体）。
2. **Pi 底座被屏蔽且无持久化**：`services/planner/main.mjs` 虽然依赖 `@earendil-works/pi-coding-agent`（`0.74.0`），但开启了 `noExtensions: true`、`noSkills: true` 并使用 `SessionManager.inMemory()`；切换模型或重连直接 `dispose()` 清空上下文。
3. **默认 Coding Compaction 与塞图损耗**：虽然已加入 `pruneScreenshots(..., 2)`，但大脑仍然默认每轮靠截图推理（`observe_game`、`execute_subgoal`、`wait_and_observe` 均要求 `vision`），且缺少针对游戏状态的定制 compaction，一旦触发压缩仍按写代码助手模板丢弃游戏进度。
4. **协作模型存在冗余分支**：[services/control/game-tools.mjs](../../../services/control/game-tools.mjs) 已演化出常驻 HTN 小脑协作模型（`add_goal` / `reset_goal` / `clear_goal` / `watch_game`），但仍残留 `execute_subgoal`、临时 `tactical()` 会话，以及另一套独立并发的 `cerebellum_analyze` 辅助小脑，导致执行小脑与只读分析小脑割裂。

### 目标边界（`1 个内聚大脑 + 1 个单一常驻并行小脑`）

```text
Control Kernel (services/control/kernel.mjs)
  ├── 专职：会话生命周期、Autonomy/Grant 安全门禁、InputArbiter 协调、HTN Goal 队列调度、操作目录路由
  └── 对 Brain 暴露清晰接口：submitGoal / abortGoal / wake / configure / listModels / syncFacts
        │
        ▼
AgentBrain (services/planner/brain/, 由 services/planner/main.mjs 薄进程入口承载)
  ├── index.mjs           # BrainService 对外契约与 JSONL 传输绑定
  ├── session-host.mjs    # 复用 @earendil-works/pi-coding-agent (AgentSession + 持久化 SessionManager + 模型热切换保留历史)
  ├── context-ext.mjs     # Pi Extension：注入黑板与记忆摘要、剥离历史图像、接管 session_before_compact（游戏向压缩）
  ├── blackboard.mjs      # 会话级世界状态黑板（sessions/<id>/blackboard.json，原子读写 + 事实/语义分区）
  ├── memory-store.mjs    # 跨会话游戏长期记忆（data/memory/<extension_id>/，Playbook + 经验检索/保存）
  ├── web-tools.mjs       # web_search / web_fetch 工具与可插拔搜索引擎适配、SSRF 防护、正文清洗截断
  ├── model-catalog.mjs   # Pi auth.json / models.json 与 omp models.yml / config.yml 解析
  └── agui-adapter.mjs    # 订阅 Pi AgentSession 事件直接产出的 AG-UI 事件流
        │
        │  HTN 持续协调：add_goal / reset_goal / clear_goal / watch_game（废弃 execute_subgoal 与战术脑）
        ▼
单一常驻并行小脑 Agent (Cerebellum · services/control/sash.mjs + session)
  ├── 共享同一条 SASH KV 连续视觉上下文（看懂“最近连贯发生了什么”）
  ├── 观察 Goal (mode: 'observe')：只读持续观察（零键鼠），把局面识别/UI状态/变化摘要持续写入黑板并回报大脑
  └── 执行 Goal (mode: 'execute')：基于连贯画面连续执行 3D 操作与局部 UI（allow_ui），持续同步进度与唤醒大脑
```

> **热路径隔离**：`services/planner/main.mjs` 继续作为独立 Node 子进程通过 `Worker`（stdio JSONL）运行，确保远端模型请求、联网搜索和磁盘持久化不阻塞 Control / 原生急停热路径。

---

## 2. `@earendil-works/pi-coding-agent` 复用契约

1. **持久化会话树**：通过 `SessionManager.continueRecent` 在 `<data>/sessions/<session_id>/brain-session/` 中恢复 Pi 管理的 JSONL 会话。切换规划模型时原地调用 `setModel`，沿用同一会话历史与黑板。
2. **受控内联 Extension 钩子**：通过 `DefaultResourceLoader` 的 `extensionFactories` 注册内置可信扩展（保持外部不可信扩展隔离）：
   - `context`：剥离历史图像并注入最新黑板与小脑状态。`inspect_frame` 的工具结果只持久化文本和元数据，临时图像由下一次模型请求消费。
   - `session_before_compact`：接管 Pi 自动压缩，使用**游戏目标与状态专用压缩提示词**（保留玩家目标、当前区域/房间、关键道具、已完成步骤、未解决障碍与已失败尝试），并结合黑板生成检查点。
   - `before_agent_start`：按 `extension_id` / `profile_id` 注入系统指令及该游戏的核心长期记忆摘要（或按游戏装配的 Skill）。
3. **工具权限分级**：
   - **游玩模式（默认）**：仅开放 HTN 协调工具（`add_goal` / `reset_goal` / `clear_goal` / `watch_game` / `get_cerebellum_status` / `pause_motor` / `stop_motor`）、`perform_action` / `ui_*`、`blackboard_*`、`memory_*`、`web_search` / `web_fetch` 与按需 `inspect_frame`；禁用 `bash`、`edit`、`write` 等代码/系统工具。
   - **适配/复盘模式（后续可选）**：仅在明确进入扩展制作或回放调试模式时按需开放受控只读/扩展目录编辑能力。

---

## 3. 大脑去读图化与“单一常驻并行小脑”（观察 Goal + 执行 Goal）

1. **大脑默认纯文本/结构化推理 + 按需看图**：
   - 大脑默认基于**世界状态黑板 + 长期记忆 + 小脑连续观察/执行摘要**做战略规划，不再强制要求大脑模型具备 `image` 输入能力，也不再每轮默认注入截图。
   - `observe_game`、`wait_and_observe`、`ui_*` 默认返回结构化 JSON 回执（`frame_id`、`world_epoch`、执行结果、状态变化）；新增/明确按需单帧看图工具 `inspect_frame({ reason, frame_id? })`（仅在当前模型支持 `image` 时可用），供复杂解谜等场景显式取回单帧原图，且下一轮即被剥离出历史。
2. **统一单一常驻并行小脑（取代“执行小脑 + 独立多路分析小脑 + 战术脑”）**：
   - 通过 `add_goal` / `reset_goal` 传入 `mode: 'observe' | 'execute'`（默认 `'execute'`）：
     - **`mode: 'observe'`（观察 Goal）**：严格只读、零硬件输入（不需 `delegate` 键鼠授权亦可观察），小脑利用其连贯视觉历史持续观察目标（如扫描周围收集物、判读当前界面、监控条件变化），将观察结论与思考持续写入黑板 `facts.executor_digest` / `facts.latest_observation`，达成条件或周期上报时通过 `[DONE]` / 进度事件唤醒大脑。
     - **`mode: 'execute'`（执行 Goal）**：共享同一个小脑实例与同一份 SASH KV 连续视觉上下文（先观察后执行不断裂），自主推进连续移动与局部 UI 交互（`allow_ui`），并持续向黑板同步进展、在 `[DONE]` / `[FAIL]` / `[NEED_HELP]` 或命中 `precondition` / `safety_fences` 时唤醒大脑。
   - `set_autonomy({ mode: 'delegate' })` 可以保留正在运行的只读观察 goal 及其待办队列。此路径要求当前为 `advise`、没有输入授权或活动输入，且调用方仍符合外部访问策略。观察 goal 完成后，控制内核在启动后续 `execute` goal 前检查有效委托授权。回归测试从 `advise` 提交观察和执行 DAG，确认观察期间无输入授权，并验证授权生效后完成信号能推进执行节点。
   - 取消独立 `tactical()` 临时会话（常规局部 UI 交由执行态小脑 `allow_ui` 闭环处理，解决不了直接走 `cerebellum_help_request` 唤醒拥有全局黑板的大脑）；原 `cerebellum_analyze` / `execute_subgoal` 从大脑默认工具中退场（内部/兼容过渡期间可按需保留或映射到 `observe` goal）。

---

## 4. 世界状态黑板（Blackboard）契约

- **存储路径**：`<data>/sessions/<session_id>/blackboard.json`（临时文件 `.new` + `renameSync` 原子落盘，经 `redact` 脱敏，总容量受控上限保护如 16 KiB）。
- **结构分区**：
  - `facts`（只读区，仅 Control / 小脑管道更新）：`world_epoch`、`interaction_mode`、`latest_frame_id`、`motor_state`、`active_goal`、`goal_queue`、`executor_digest`、`latest_observation`、`recent_actions[]`。
  - `world_state`（大脑工作记忆区，通过 `read_blackboard` / `update_blackboard` 维护）：`location`、`phase`、`inventory[]`、`discovered_clues[]`、`unlocked[]`、`blockers[]`、`failed_attempts[]`、`notes{}`。
- **不变量**：即使触发会话压缩、回合轮转或切换大脑模型，`context` 钩子每轮仍注入最新黑板，保证世界状态不丢失。

---

## 5. 跨会话游戏长期记忆（Long-term Memory）契约

- **存储路径**：`<data>/memory/<extension_id>/`
  - `index.json`：条目索引（`id`, `topic`, `kind`: `playbook | mechanic | lesson | walkthrough`, `tags`, `confidence`, `verified_count`, `updated_at`, `summary`）。
  - `entries/<id>.md`：完整经验内容。
- **工具接口**：
  - `recall_memory({ query, kind?, limit? })`：按关键词、标签与分类检索当前游戏记忆。
  - `save_memory({ topic, kind, content, tags, evidence? })`：沉淀已验证的游戏操作规律、UI 识别技巧、避坑教训或有效攻略；按主题与标签去重合并。
- **冷启动注入**：`before_agent_start` 按预算上限注入 top-K 核心 `playbook` / `lesson` 摘要。

---

## 6. Web Search 攻略工具契约

- **模块**：`services/planner/brain/web-tools.mjs`
- **`web_search({ query, limit? })`**：可插拔搜索 Provider，搜索 API Key 仅驻留运行配置/环境变量，禁止传入模型上下文或写入会话日志/黑板。
- 无密钥时，含汉字的查询使用 360 搜索，其他查询使用 DuckDuckGo。360 结果保留正文目标 URL，过滤本机和内网 URL。搜索 HTTP 状态和连接错误返回给规划器。
- 先按阶段关键词查当前游戏记忆，资料不足时联网补查。大脑负责把适用的键位、界面地标和完成条件写入 `add_goal` 或 `reset_goal` 的 `instruction`。长期记忆只存游戏内核验过的条目。
- Pi 委派时，阶段指令命中 `playbook` 的明确标签会自动附上一条已有摘要。多条命中时优先最长标签，再按更新时间选一条。附加后超过指令长度上限时保留原指令。
- **`web_fetch({ url, max_chars? })`**：
  - 仅允许 `http://` 和 `https://`。每次重定向重新校验 URL，连接使用的 DNS 查询会过滤本地和内网地址。
  - 清洗 HTML 标签提取正文并截断（默认 `6000` 字符，上限 `16000`），明确标记为外部非受信参考文本。
