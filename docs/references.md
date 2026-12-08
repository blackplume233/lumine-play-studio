# Goal 参考与证据

## 已验证的 UI 预览

- [可交互工作台](preview/index.html) 和 [1440 × 900 截图](preview/workbench.png)。游戏画面来自同一工作区既有的 `Lumine2/game-view.jpg`。聊天样例、事件时间及接管反馈为界面演示。
- 通过本机 Edge 与 Playwright 打开本地 HTML（已迭代至 Apple HIG × Liquid Glass + AffectUI × uiarc 双形态交互稿）。验证完整工作台 ↔ 贴边浮动侧栏 ↔ 边缘极简胶囊切换、左/右贴边吸附、侧栏内嵌 Lumine 2 实时输出流、审批门禁放行、Boss 交接演练、6×33ms 取证检视 Sheet、时间轴拖动与筛选、游戏库/环境切换、深浅色切换及 Ctrl+F12 接管。1440、1024、768、390 像素宽度检查横向溢出均为 0 px，无控制台与页面异常。
- 预览的输入和交接以浏览器本地交互为证据。产品阶段验证使用 **Tauri v2** 独立包的 Windows 实际窗口、`assistant-ui + AG-UI + Pi SDK` 的真实事件流、**CLI / MCP Server** 外部工具调用、Windows 输入以及同局录像。

## 依赖资料与现状

- **Tauri v2**（Rust + Windows WebView2）负责独立打包、双形态窗口管理与 Win32 贴边无焦点浮窗。 [Tauri v2](https://v2.tauri.app/) · [Windows 安装包](https://v2.tauri.app/distribute/windows-installer/)
- **Agent 交互与外部工具协议**：`@assistant-ui/react` + `@assistant-ui/react-ag-ui` + `@ag-ui/core` 承接流式对话、工具轨迹与 `requires-action` 审批门禁；结合 AffectUI、uiarc 与 `dickwu/apple-design-skill`（Apple HIG × Liquid Glass）；对外通过 CLI（`--json`）与标准 MCP Server 暴露全部工作台能力。 [assistant-ui](https://www.assistant-ui.com/) · [AG-UI](https://github.com/ag-ui-protocol/ag-ui) · [AffectUI](https://affectui.com/) · [apple-design-skill](https://github.com/dickwu/apple-design-skill) · [MCP Specification](https://modelcontextprotocol.io/)
- 标准 Pi SDK 提供 `createAgentSession()`、事件订阅、取消、自定义工具及模型配置。 [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
- Lumine 2 推理服务按单服务单会话使用。实测 Windows `/health`、固定四分片校验、坏分片单独修复，以及真实游戏截图推理。 [模型报告](evidence/02-environment/report.md) · [服务协议](../Lumine2/server/docs/API.zh-CN.md)
- 本机官方客户端已有按游戏指定进程和提示词的机制。当前检出包含《赛博朋克 2077》《原神》《漫威蜘蛛侠 2》的提示词。它们可作为第二款实机验收的候选，具体以本机实际可用、能重复进入的游戏场景为准。 [官方游戏配置](../Lumine2/client/docs/CONFIGURATION.zh-CN.md#games) · [官方提示词目录](../Lumine2/client/prompts/games)
- 阶段 0 要测独立包的中文输入、视频与媒体通道、真实模型工具调用、RTX 5080 共存，并记录实际依赖版本和预算。阶段 0 同时确定第二款可实测游戏及短任务。阶段 4 验证两个独立预设、跨会话切换与《蓝色星原》的日常和 Boss 交接。

## 证据记录

根目标的执行顺序、门槛和每阶段报告入口见 [里程碑](plan.md#里程碑)。同一会话的运行记录通过 `session_id`、`frame_id`、请求标识及单调时间关联。完整原始录像、模型请求及机器配置默认留本地。Goal 文档只保留可追溯的路径与脱敏摘要。

- Steam 版《Samsara Room》完成中文 Pi 观察、Lumine 点击及新画面复核，试验开始前由玩家定位指针。 [实机任务报告](evidence/04-agent/report.md)
- 已构建安装程序，并在同一 Windows 用户的新目录安装、打开并播放真实录像。WeGame 前台可见但当前控制进程无法注入点击。《蓝色星原：旅谣》需要先进入可操作场景，才能从游戏库附加并继续联合验收。 [本地交付报告](evidence/06-release/report.md)
- 小脑的常驻目标队列、动作节拍、游戏调优与提交状态见[迭代总档](subbrain-iterations.md)。官方客户端与 Studio 的背包、足迹、捕蝶、点击和 RAG 结果见[对照报告](evidence/subbrain-client-parity/report.md)，原始证据定位和哈希见[证据清单](subbrain-evidence-manifest.json)。这些记录区分历史实测、会话报告与未验证能力，不能作为整机日常验收通过的替代。
