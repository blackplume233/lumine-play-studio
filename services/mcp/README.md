# Lumine Play Studio 无头入口（CLI / MCP）

本包提供与 Tauri 工作台平级的两个外部入口：

- `lumine-cli`：全部能力的中文命令行，任何子命令都接受 `--json`。
- `lumine-mcp`：官方 `@modelcontextprotocol/sdk` 实现的 MCP Server，支持 stdio 与本地 Streamable HTTP。

二者只通过统一 Control 服务的 `POST /rpc` 调用能力，携带：

- `Authorization: Bearer <runtime.token>`
- `x-lumine-caller: cli` 或 `x-lumine-caller: mcp`

Control 独立校验 operation 与 args，并在服务端确定调用来源。CLI/MCP 不会读取 Tauri 的私有 UI 令牌，也不提供授予输入权限、放行审批或修改自主挡位的工具。`execute_subgoal` 只有在玩家已通过可信 UI 授予当前会话输入权限时才会执行；否则 Control 明确拒绝并保持零键鼠。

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

Control 需先启动：

```powershell
node services/control/main.mjs
```

服务地址必须是本机回环（`127.0.0.1`、`localhost`、`::1`）根地址；带路径、账号或非回环地址会被拒绝，避免令牌外泄。

## CLI

```powershell
node dist/cli.js --help
node dist/cli.js window list --json
node dist/cli.js window attach <hwnd> --preset azur-promilia/azur-pc
node dist/cli.js game launch --preset samsara-room/steam-pc
node dist/cli.js preset list --json
node dist/cli.js preset import .\extensions\my-game.json
node dist/cli.js preset select samsara-room/steam-pc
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
node dist/cli.js session list --json
node dist/cli.js session show <session_id>
node dist/cli.js session replay <session_id> --json
node dist/cli.js evidence inspect <session_id> <request_id> --json
```

- `--json` 可出现在任意位置，输出与 `/rpc` 一致的信封：成功 `{ok:true,result}`，失败 `{ok:false,error:{code,message,input_sent:false}}`。
- 常用对象支持直观位置参数：窗口句柄、导入路径、启动文件、`扩展/预设`、指令、交接原因、目标文本、会话与请求标识。
- 退出码：`0` 成功，`1` Control 拒绝/不可用，`2` 参数错误。
- 人类可读模式同样输出中文摘要；错误写入 stderr，`--json` 模式下错误信封写入 stdout。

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

21 个工具：`list_windows`、`attach_window`、`launch_game`、`list_presets`、`import_extension`、`select_preset`、`model_health`、`verify_shards`、`repair_shard`、`control_server`、`test_single_frame`、`observe_game`、`execute_subgoal`、`stop_execution`、`request_handoff`、`delegate_goal`、`get_goal_status`、`abort_goal`、`list_sessions`、`get_decision_evidence`、`session_replay`。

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
