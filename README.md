# Lumine Play Studio

面向 Windows 的 AI **Player Studio**：利用多种 AI 能力快速构建各类游戏的自动游玩适配器，并在适配完成后真正实现自主游玩。以**全权托管**为核心目标，同时支持逐步迭代**人类陪伴助手**模式。Tauri 工作台、`lumine-cli` 和 `lumine-mcp` 连接同一个本机控制服务，Pi 负责规划与观察，Lumine 2 生成有界键鼠动作，授权、录像和证据由本机管理。

## 新设备一键部署与打包

换到新 Windows 电脑时，安装步骤、显存建议和依赖版本见部署指南和锁定清单。 [新设备部署指南](SETUP.md) · [外部参考锁定清单](docs/references.lock.json)

```powershell
# 一键检查环境、克隆固定版本 Lumine2、安装全部依赖并构建 CLI/MCP
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -Verify

# 可选：同时下载校验 18GB 权重、安装 WSL2 推理环境并打包独立安装包
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -DownloadModel -InstallWslServer -BuildPackage
```

如需手动安装与开发启动，需准备 Node.js 22.x、Rust/MSVC、WebView2 和 FFmpeg。打包脚本使用 Python，官方 Lumine 2 检出供可选本机推理服务使用。

```powershell
npm --prefix services/control ci
npm --prefix services/planner ci
npm --prefix services/mcp ci
npm --prefix services/mcp run build
npm --prefix app ci
cargo build --no-default-features --manifest-path app/src-tauri/Cargo.toml --bin lumine-win --bin lumine-obs
npm --prefix app run tauri -- dev
```

Windows 安装包与便携包使用同一份捆绑运行时。在仓库根目录运行以下命令，`--lumine` 默认取相邻的 `Lumine2` 检出。

```powershell
$env:CARGO_BUILD_JOBS = "2"
python tools/package-windows.py --output .local/release-tauri
```

只运行 `cargo check` 时，可先用同样的参数替换 `--output` 为 `--stage-only` 准备资源。旧 NSH 源码存于 `legacy/app-nsh/`。
## 安装与配置

1. 在支持 x64 的 Windows 10 或 11 运行 `LuminePlayStudio-0.1.0-win64-setup.exe`。便携包解压后打开 `Lumine Play Studio.exe`。产品包附带 Node.js、`lumine-win`、`lumine-obs` 和 FFmpeg。需要向管理员权限游戏发送输入时，以管理员身份启动 Studio。
2. 在「环境 → 推理 API」中管理连接档案并运行健康检查或首帧测试。「远端隧道与本机部署」提供可选的 SSH 隧道、WSL2 启停、权重管理和启动参数。顶部「日志」可在任务、游戏库和环境页面随时打开。
3. Pi 的模型沿用标准 `~/.pi/agent/auth.json` 与 `models.json`。在「环境」中会自动列出本机已认证可用的模型并标注视觉/思考能力，可下拉一键切换。自定义 provider 配置格式见 [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)。
4. 游戏库内置《星布谷地》（[petit-planet.json](extensions/petit-planet.json)）、《蓝色星原：旅谣》（[azur-promilia.json](extensions/azur-promilia.json)）与 Steam 版《Samsara Room》（[samsara-room.json](extensions/samsara-room.json)），也可导入任意声明式 JSON 扩展。

推理连接可独立配置 HTTP(S) 地址、协议、思考模式与令牌。通过 `lumine-cli model config --api-profile <id> --endpoint <url> --protocol <协议>` 保存并切换档案。`openai_compat` 使用兼容的视觉聊天接口，模型需要返回 Lumine 动作协议。启动工作台托管的 SSH 隧道或 WSL 服务时，工作台会更新当前档案的地址。

## 共玩与复盘

- 「仅建议」禁止发送键鼠。「审批执行」每次仅授权一个 Pi 工具请求。「委托托管」在当前游戏会话内持续有效。失焦立即停止动作并释放键鼠，回到符合输入条件的前台窗口后自动恢复同一授权。`Ctrl+F12`、停止或切换会话后需要重新授权。
- 工作台可切换左右贴边浮窗并收为胶囊。浮窗在输入、审批交互前暂停执行。工作台默认收起实时输出流，可用「输出流」切换。拖动时间轴可浏览当前会话的事件帧，从游戏库可打开历史录像。点选事件可检查 Pi 对话与工具结果、Lumine 逐步决策、执行前后画面、外部操作和控制交接。
- 游戏库通过“导入扩展”读入本地 JSON 清单。内置清单可作为示例，包含 `schema_version`、`extension_id`、`version`、`target_id` 和 `profiles`。修改扩展内容时提升版本，再重新附加以使用该版本。
- 会话数据默认位于 `%LOCALAPPDATA%\LuminePlayStudio\sessions`。录像与决策日志留在本机。

## CLI 与 MCP

桌面启动后在 `%LOCALAPPDATA%\LuminePlayStudio\runtime.json` 写入本机连接信息。独立运行时也可执行 `node services/control/main.mjs`。CLI 和 MCP 共用只限本机的连接，调用产生 `caller` 审计记录。外部执行需要在「环境」开启外部权限，并在当前会话授予「委托托管」。外部权限开关和自主权挡位会保存。每次重新绑定游戏后都需要重新授予会话执行权。

```powershell
node services/mcp/dist/cli.js window list --json
node services/mcp/dist/cli.js diag --json
node services/mcp/dist/cli.js session list --json
node services/mcp/dist/mcp.js
```

MCP 客户端可配置标准 stdio 或本机 Streamable HTTP。完整工具、参数和安装目录示例见 [无头入口说明](services/mcp/README.md)。

## 排障

| 现象 | 检查 |
|---|---|
| 模型安装或健康检查失败 | 确认 WSL2 能使用 NVIDIA GPU，Windows 能访问 `GET /health`，并核对设置中的地址。“查看运行状态”显示安装或启动的退出码和日志。若 Ubuntu 首装要求 `sudo` 交互认证，在 WSL 终端按官方说明运行工作台准备的 `~/.local/share/lumine-play-studio/server/install.sh`，把 `--model-path` 指向权重目录的 WSL 路径。 |
| 找不到游戏窗口 | 先在发行平台进入游戏。检查目标进程是不是清单指定的可执行文件，窗口是否最小化。 |
| Pi 报告模型只支持文本 | 改用 Pi 注册表中声明支持图像输入、也能调用工具的模型。 |
| 启动游戏后没有动作 | 确认前台是已附加的游戏并已授权。检查决策记录中是否收到空动作、发生焦点丢失或旧请求被取消。 |
| 实时画面停住或输入受限 | 运行 `lumine-cli diag --json` 查看采集后端、FPS、画面变化和窗口与执行端的完整性级别。跨权限观察需要游戏处于前台且客户区可见。 |
| 录像没有 MP4 | 查看会话目录中的 `frames/` 与帧索引。编码失败时逐帧数据仍会保留。 |

## 组件与许可

| 组件 | 版本和来源 |
|---|---|
| Tauri / WebView2 | Rust 2.12.5，WebView2 随系统或安装程序准备。 [Tauri](https://v2.tauri.app/) |
| React / Vite / Tailwind | 19.2.0 / 7.3.8 / 4.3.5。 [React](https://react.dev/) · [Vite](https://vite.dev/) · [Tailwind](https://tailwindcss.com/) |
| assistant-ui / AG-UI | 0.15.38 / 1.0.5。 [assistant-ui](https://www.assistant-ui.com/) · [AG-UI](https://github.com/ag-ui-protocol/ag-ui) |
| 官方 MCP TypeScript SDK | 1.32.2。 [源码](https://github.com/modelcontextprotocol/typescript-sdk) |
| Pi SDK | 0.74.0，MIT。 [源码](https://github.com/earendil-works/pi) |
| Undici | 7.30.5，MIT。 [源码与许可](https://github.com/nodejs/undici) |
| Lumine 2 | `149cc3e`，Apache-2.0。 [源码与许可](https://github.com/LumineResearch/Lumine2) |
| Node.js | 22.17.1，MIT 与第三方声明。 [许可](https://github.com/nodejs/node/blob/v22.17.1/LICENSE) |
| Python | 供打包和旧版回归测试使用。 [许可](https://docs.python.org/3.13/license.html) |
| FFmpeg | 本机验证使用 Gyan 9.0.1 full build，启用 GPL 组件。 [FFmpeg 法律说明](https://ffmpeg.org/legal.html) · [构建来源](https://www.gyan.dev/ffmpeg/builds/) |
| NSIS | Tauri Windows 安装程序。 [构建说明](https://v2.tauri.app/distribute/windows-installer/) |

本机验收进度见 [实施计划](docs/plan.md#里程碑)。

## 开源许可与引用说明

- 本仓库源码采用 [Apache License 2.0](LICENSE) 开源。
- 所有集成、改编、参考的第三方项目、SDK、设计规范、模型权重索引、示例截图及游戏商标归属见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 向 GitHub 等外部远端上传前，必须遵循 [发布脱敏、版权与第三方引用标注规范](.memerig/spec/publishing-and-attribution.md) 完成脱敏检查与引用核对。
