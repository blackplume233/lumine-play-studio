# Lumine Play Studio 无头入口（CLI / MCP）

本包提供与 Tauri 工作台平级的两个外部入口：

- `lumine-cli` 提供中文命令行，任何子命令都接受 `--json`。
- `lumine-mcp`：官方 `@modelcontextprotocol/sdk` 实现的 MCP Server，支持 stdio 与本地 Streamable HTTP。

二者只通过统一 Control 服务的 `POST /rpc` 调用能力，携带：

- `Authorization: Bearer <runtime.token>`
- `x-lumine-caller: cli` 或 `x-lumine-caller: mcp`

Control 验证 `runtime.json` 中的外部令牌、操作和参数，并记录实际调用来源。持有令牌的 CLI/MCP 调用方可配置模型与外部访问、切换自主挡位、授权委托、处理当前审批、关闭会话与清空日志。请将令牌只交给受信任的本地调用方。发出键鼠时仍校验当前会话授权、窗口身份、前台焦点、UIPI、租约和世界版本。`advise` 禁止发送键鼠，`Ctrl+F12` 与失焦会触发原生释放。

## 固定版本

- Node.js `22.17.1`（`engines >=22.17.1`）
- `@modelcontextprotocol/sdk` `1.32.2`
- `zod` `4.6.7`
- 运行时依赖只有以上两项；`typescript` 与 `@types/node` 仅用于构建。

## 构建与安装

```powershell
cd services/mcp
npm ci
npm run build
npm run typecheck   # tsc --noEmit
npm test            # 构建后运行 node:test 单元测试
```

`package.json` 的 `bin` 指向编译后的 `dist/cli.js` 与 `dist/mcp.js`：

- `npm link` 或安装该包后，会生成 `lumine-cli` / `lumine-mcp` 命令（Windows 为 `.cmd` shim）。
- `npm pack` 产出的 tgz 保留 `bin` 字段；解包后需先安装依赖，且 `dist/` 必须已由构建步骤生成。
- 打包进独立产品时，直接把 `services/mcp`（含 `dist` 与生产依赖）放入安装目录，推荐显式调用内置 Node：

```powershell
& "<安装目录>\runtime\node.exe" "<安装目录>\services\mcp\dist\cli.js" window list --json
& "<安装目录>\runtime\node.exe" "<安装目录>\services\mcp\dist\mcp.js"
```

若在同一目录执行过 `npm install --omit=dev`，也可以使用 `services\mcp\node_modules\.bin\lumine-cli.cmd`，但产品内不依赖全局 PATH。

## Control 服务发现

按以下顺序查找 `{version:1,pid,url,token}`：

1. `--url` + `--token`（CLI）或环境变量 `LUMINE_CONTROL_URL` + `LUMINE_CONTROL_TOKEN`
2. `--lock <path>`（CLI）或 `LUMINE_CONTROL_LOCK`
3. `%LUMINE_STUDIO_DATA%/runtime.json`
4. `%LOCALAPPDATA%/LuminePlayStudio/runtime.json`

从桌面工作台使用时，先启动 Lumine Play Studio。应用会启动自己的 Control 并发布 `runtime.json`，CLI 和 MCP 从同一个文件发现该实例。使用自定义数据目录时，把这份文件传给 `--lock` 或 `LUMINE_CONTROL_LOCK`。

独立运行 Control 的入口为 `node services/control/main.mjs`。

已安装产品也可在无工作台窗口的情况下运行同一 Control。启动时显式设置 `LUMINE_STUDIO_DATA`，并让控制进程和客户端使用同一目录。

```powershell
$env:LUMINE_STUDIO_DATA = 'D:\Lumine\headless-data'
& '<安装目录>\Lumine Play Studio.exe' --headless
```

启动方应保持 Studio 的 stdin 打开，等待该数据目录下的 `runtime.json` 可用后，再从另一个进程运行 CLI 或 MCP。用进程管理器启动时，将 stdin 接到管道并保持写端打开。关闭写端发送 EOF 可结束无头实例。

服务地址必须是本机回环（`127.0.0.1`、`localhost`、`::1`）根地址；带路径、账号或非回环地址会被拒绝，避免令牌外泄。

## CLI

```powershell
node dist/cli.js --help
node dist/cli.js window list --json
node dist/cli.js diag --lock C:\path\to\runtime.json --json
node dist/cli.js window attach <hwnd> --preset azur-promilia/azur-pc
node dist/cli.js game launch --preset samsara-room/steam-pc
node dist/cli.js preset list --json
node dist/cli.js preset import .\extensions\my-game.json
node dist/cli.js preset select samsara-room/steam-pc
node dist/cli.js model install --model-dir D:\models\lumine2
node dist/cli.js model config --patch-file .\model-config.json --json
node dist/cli.js model health --endpoint http://127.0.0.1:8000
node dist/cli.js model verify --model-dir D:\models\lumine2
node dist/cli.js model repair --model-dir D:\models\lumine2 --shard model-00002-of-00004.safetensors
node dist/cli.js model start --model-dir D:\models\lumine2
node dist/cli.js model stop
node dist/cli.js model test-frame
node dist/cli.js observe --json
node dist/cli.js execute "打开背包并确认任务列表" --json
node dist/cli.js stop --reason "玩家接管"
node dist/cli.js handoff "Boss 信号出现，请玩家接管"
node dist/cli.js agent prompt "完成今天的日常任务"
node dist/cli.js agent status
node dist/cli.js agent abort
node dist/cli.js agent config --json
node dist/cli.js agent config --provider <provider> --model <model> --thinking medium --fast-thinking minimal --json
node dist/cli.js goal list --json
node dist/cli.js goal status <goal_id> --json
node dist/cli.js goal resume <goal_id> --session-id <session_id> --json
node dist/cli.js goal pause <goal_id> --json
node dist/cli.js goal abort <goal_id> --json
node dist/cli.js task list --goal-id <goal_id> --session-id <session_id> --active true --json
node dist/cli.js task status <task_id> --json
node dist/cli.js task cancel <task_id> --json
node dist/cli.js session list --json
node dist/cli.js session show <session_id>
node dist/cli.js session replay <session_id> --json
node dist/cli.js session frame <session_id> <frame_id> --json
node dist/cli.js session finish --session-id <session_id> --json
node dist/cli.js evidence inspect <session_id> <request_id> --json
```

- `--json` 可出现在任意位置，输出与 `/rpc` 一致的信封：成功 `{ok:true,result}`，失败 `{ok:false,error:{code,message,input_sent:false}}`。
- 常用对象支持直观位置参数：窗口句柄、导入路径、启动文件、`扩展/预设`、指令、交接原因、目标文本、会话与请求标识。
- 退出码：`0` 成功，`1` Control 拒绝/不可用，`2` 参数错误。
- 人类可读模式同样输出中文摘要；错误写入 stderr，`--json` 模式下错误信封写入 stdout。
- `diag` / `diag_snapshot` 使用同一份 `runtime.json` 连接同一 Windows 主机上的 Studio。返回窗口完整性级别、OBS 后端与帧变化、Pi 最近错误、租约、`world_epoch` 和最近 20 条脱敏日志。`obs.stream_url` 带有当前会话的只读 OBS 访问令牌。
- 向内置 Pi 发起任务前，先附加目标窗口并开启外部执行。选择 `approve` 可逐次审批操作，选择 `delegate` 则需为当前会话授予有效委托并确认游戏位于前台。工作台提供相同的授权操作。
- `agent prompt <目标> --session-id <id> --json` 返回 `run_id` 和 `thread_id`。`agent status --run-id <id> --json` 查询同一运行。MCP 对应工具为 `delegate_goal`、`get_goal_status` 和 `abort_goal`，沿用同一授权。
- Studio 的「任务」聊天面板会显示外部指令、调用来源和内置 Pi 已写入的回复。同一运行的工具调用和键鼠回执可在时间轴查看。
- 后续消息复用正在运行的 Studio 和同一份 `runtime.json`。用 `agent status --run-id <id>` 确认上一轮已结束，再提交下一条 `agent prompt`。同一游戏会话内保留内置 Pi 的对话上下文。观察画面可随时使用 `observe --session-id <id>`。

### 授权、审批与日志

| CLI | Control RPC / MCP 工具 |
| --- | --- |
| `access mode <advise\|approve\|delegate> [--allow-external true\|false]` | `set_autonomy({mode, allow_external?})` |
| `access external <true\|false>` | `set_external_access({allow_external})` |
| `access auto-focus <true\|false>` | `set_auto_focus({auto_focus})` |
| `window focus [--session-id <id>]` | `focus_game({session_id?})` |
| `access pause` | `focus_pause({})` |
| `access resume [--allow-external true\|false]` | `resume({allow_external?})` |
| `approval resolve <id> <true\|false>` | `resolve_approval({id, approved})` |
| `logs clear` | `clear_logs({})` |

`access pause` 释放当前输入。`access resume` 为当前会话请求委托托管，仍需原生授权和前台检查。`approval resolve` 使用当前待审批 ID，过期或会话不匹配的审批会被拒绝。`logs clear` 清空本机 `studio.log`。

委托授权在当前绑定会话内持续有效。失焦释放输入，窗口回到安全前台后恢复同一授权。`auto-focus` 默认开启，授予委托后及动作等待前台时会请求 Windows 聚焦。关闭后可手动聚焦，`window focus` 仍需要当前会话委托和外部执行权限。

### 配置、会话与任务

- `agent config` 无参数时读取当前配置。`--provider`、`--model`、`--thinking`、`--system-prompt` 更新主规划配置。`--fast-provider`、`--fast-model`、`--fast-thinking`、`--fast-system-prompt` 更新快脑，`--clear-fast true` 清除快脑且与 `--fast-*` 互斥。思考档为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`。CLI 和 MCP 的 `planner_config` 都返回保存后的配置。MCP 支持 `provider`、`model`、`thinking_level`、`system_prompt` 及同字段的 `fast`、`slow` 对象，`fast: null` 清除快脑。
- `model install [--model-dir <目录>]` 调用 `model_job({action:"install", model_dir?})`，省略目录时使用已保存目录。`model status` 查询安装进度。
- `model config` 无参数时读取配置。`--patch-file <json>` 与其他配置选项互斥，接受 JSON 对象并将字段交给已有 `model_config` 校验。可用字段为 `backend`、`active_model_dir`、`saved_models`、`saved_remotes`、`launch_options`、`ssh_config`、`endpoint`、`api_token`、`inference_api`、`api_profiles`、`active_api_profile`。提供列表字段会按该字段的 Control 契约更新已保存的档案。
- `session finish [--session-id <id>]` 结束当前会话并收尾录像，CLI 和 MCP 的 `finish_session` 默认等待 300 秒。提供 ID 时必须匹配当前会话。`session frame <session_id> <frame_id>` 将归档 JPEG 作为含 `mimeType`、base64 `blob` 和 `url` 的对象返回。帧 ID 支持 1–8 位数字或 `frames/00000000.jpg` 格式。
- `goal list/status/resume/pause/abort` 管理 32 位十六进制标识的持久目标。`task list/status/cancel` 查询、取消后台任务，任务标识支持 UUID 或 32 位十六进制。列表可按目标、会话和活动状态筛选。MCP 对应 `list_goals`、`goal_status`、`resume_goal`、`pause_goal`、`cancel_goal`、`list_tasks`、`task_status`、`cancel_task`。

### 游戏上下文、序列和连续执行

`game context [--session-id <id>]` 返回 `get_game_context` 的当前状态。使用最新的 `runtime.world_epoch` 制定序列或更新 Motor 目标。

```text
lumine-cli game sequence --expected-epoch <n> --steps-file <json> [--background true|false] [--max-duration-ms <n>] [--stop-on-epoch-change true|false] [--session-id <id>]
lumine-cli motor start <指令> [--expected-epoch <n>] [--thinking-mode adaptive|instant] [--session-id <id>]
lumine-cli motor update <指令> --expected-epoch <n> [--session-id <id>]
lumine-cli motor pause [--session-id <id>]
lumine-cli motor resume [--session-id <id>]
lumine-cli motor stop [--reason <原因>] [--session-id <id>]
```

`--steps-file` 接受含 1–12 步的 JSON 数组，CLI 和 MCP `ui_sequence` 使用同一契约。

| `type` | 步骤字段 |
| --- | --- |
| `click` | `target` 含归一化 `x` 和 `y`，可选 `button` 为 `left`、`right`、`middle`，可选 `intent` |
| `tap` | `key`，可选 `intent` |
| `hold` | 1–4 个键的 `keys` 列表，`duration_ms` 为 1–3000，可选 `intent` |
| `wait` | `duration_ms` 为 1–3000 |

总时长上限可设为 1–10000 ms，默认 8000 ms。默认在世界版本变化时停止，并等待序列返回。`--background true` 提交后台任务，使用返回的 `task_id` 查询或取消。Motor 命令对应 `start_motor`、`update_goal`、`pause_motor`（暂停传 `paused: true`，恢复传 `paused: false`）和 `stop_motor`。

## MCP Server

### stdio

```powershell
node dist/mcp.js
```

stdout 只包含 MCP 协议记录，诊断写入 stderr。Claude Code / Codex / Cursor 等客户端配置示例：

```json
{
  "mcpServers": {
    "lumine-play-studio": {
      "command": "node",
      "args": ["<安装目录>/services/mcp/dist/mcp.js"]
    }
  }
}
```

### Streamable HTTP

```powershell
node dist/mcp.js --http --port 8765
# 随机端口并打印 LUMINE_MCP_HTTP=http://127.0.0.1:<port>/mcp
node dist/mcp.js --http --port 0
# 可选：要求客户端携带 Bearer 令牌
node dist/mcp.js --http --port 8765 --token <本地测试令牌>
```

- 仅绑定 `127.0.0.1`。
- 校验 `Host` 与 `Origin`，只接受回环来源；网页跨源请求返回 `403`。
- `--token` 也可用 `LUMINE_MCP_TOKEN` 提供；未设置时不要求 MCP 传输层令牌（Control 仍始终验证外部访问令牌）。
- 使用官方 `StreamableHTTPServerTransport` 的有状态会话；空闲 30 分钟的会话自动关闭，`DELETE /mcp` 立即关闭。
- 工具调用期间客户端取消/断开会中止对 Control 的请求；Control 依据断连撤销在途授权并释放输入。

### 工具与资源

工具清单由 `tools/list` 返回。`diag_snapshot`、`get_logs`、`get_game_context`、`list_sessions` 和 `get_decision_evidence` 提供诊断、游戏状态及历史取证。`ui_click`、`ui_tap_key`、`ui_scroll`、`ui_type_text`、`ui_hold_keys`、`ui_sequence` 和连续 Motor 工具沿用 Studio 的输入授权校验。

只读资源模板：

- `resource://session/{id}/manifest`：`application/json` 文本。
- `resource://session/{id}/frame/{fid}`：Control 返回 `{mimeType,blob}`，MCP 以 base64 `blob` 内容返回帧画面。

工具成功返回同时包含文本 JSON 信封与 `structuredContent`；失败返回 `isError:true`，错误体内始终含 `input_sent:false`。观察结果附带 MCP `image` 内容；凭据类字段与 Bearer 字符串会被脱敏。

## 验证

```powershell
npm run typecheck
npm test
# 先运行 node services/control/main.mjs，再执行真实客户端验收：
npm run e2e
```

`npm run e2e` 使用官方 SDK 客户端分别通过 stdio 与 Streamable HTTP 验证：工具发现、资源模板、两个只读调用、`execute_subgoal` 无授权拒绝（零输入），以及 HTTP Origin 拒绝；另执行 `lumine-cli` 的 `preset list`、`window list` 与无授权 `execute`，验证锁文件发现、结构化 JSON 与安全边界。
