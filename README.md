# Lumine Play Studio

中文 Windows 游戏助手。Tauri 工作台、`lumine-cli` 和 `lumine-mcp` 连接同一个本机控制服务。Pi 负责规划与观察，Lumine 2 生成有界键鼠动作。授权、录像和证据由本机管理。

## 新设备一键部署与打包

换到新 Windows 电脑（推荐 ≥24 GB 显存用于单卡与 3D 游戏共存，或配合远端 GPU 端口转发）时，完整步骤与依赖锁定见 [新设备部署指南](SETUP.md) 与 [外部参考锁定清单](references.lock.json)。

```powershell
# 一键检查环境、克隆固定版本 Lumine2、安装全部依赖并构建 CLI/MCP
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -Verify

# 可选：同时下载校验 18GB 权重、安装 WSL2 推理环境并打包独立安装包
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -DownloadModel -InstallWslServer -BuildPackage
```

如需手动安装与开发启动（开发机需要 Node.js 22.x、Python 3.13、Rust/MSVC、WebView2、FFmpeg 与官方 Lumine 2 检出）：

```powershell
npm --prefix services/control ci
npm --prefix services/planner ci
npm --prefix services/mcp ci
npm --prefix services/mcp run build
npm --prefix app ci
python -m pip install -r services/session/requirements.txt
npm --prefix app run tauri -- dev
```

Windows 安装包与便携包使用同一份捆绑运行时。在仓库根目录运行以下命令，`--lumine` 默认取相邻的 `Lumine2` 检出。

```powershell
$env:CARGO_BUILD_JOBS = "2"
python tools/package-windows.py --python-embed .local/python-3.13.5-embed-amd64.zip --output .local/release-tauri
```

只运行 `cargo check` 时，可先用同样的参数替换 `--output` 为 `--stage-only` 准备资源。旧 NSH 源码存于 `legacy/app-nsh/`。
## 安装与配置

1. 在支持 x64 的 Windows 10 或 11 运行 `LuminePlayStudio-0.1.0-win64-setup.exe`。便携包解压后打开 `Lumine Play Studio.exe`（控制 HoYoPlay / WeGame 等管理员权限游戏时请**右键以管理员身份运行**）。产品包附带 Python、Node.js 和 FFmpeg。
2. 在工作台左侧底部 **「环境」** 中即可一站式管理 Lumine 2 执行模型：保存多个本地权重目录并一键切换/重启，选用显存档位预设（`RTX 5080 共存` / `满血 128K` / `Instant 极速`）或展开调节全部启动参数（`PORT`、`MAX_LEN`、`KV_CACHE_DTYPE`、动作窗口、思考轮数、采样温度等），实时查看 WSL2 进程日志，并校验/修复权重分片。
3. Pi 的模型沿用标准 `~/.pi/agent/auth.json` 与 `models.json`。在「环境」中会自动列出本机已认证可用的模型并标注视觉/思考能力，可下拉一键切换。自定义 provider 配置格式见 [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)。
4. 游戏库内置《星布谷地》（[petit-planet.json](extensions/petit-planet.json)）、《蓝色星原：旅谣》（[azur-promilia.json](extensions/azur-promilia.json)）与 Steam 版《Samsara Room》（[samsara-room.json](extensions/samsara-room.json)），也可导入任意声明式 JSON 扩展。

## 共玩与复盘

- 「仅建议」禁止发送键鼠。「审批执行」每次仅授权一个 Pi 工具请求，等待游戏切回前台后执行。「委托托管」按会话授权，在 10 秒内切回游戏。`Ctrl+F12`、失焦、停止或断连会撤销授权。
- 工作台可切换左右贴边浮窗并收为胶囊。浮窗在输入、审批交互前暂停执行。可从游戏库加载历史会话，点选时间轴查看输入帧、原始输出、动作切片、发送结果和耗时。
- 游戏库通过“导入扩展”读入本地 JSON 清单。内置清单可作为示例，包含 `schema_version`、`extension_id`、`version`、`target_id` 和 `profiles`。修改扩展内容时提升版本，再重新附加以使用该版本。
- 会话数据默认位于 `%LOCALAPPDATA%\LuminePlayStudio\sessions`。录像与决策日志留在本机。

## CLI 与 MCP

桌面启动后在 `%LOCALAPPDATA%\LuminePlayStudio\runtime.json` 写入本机连接信息。独立运行时也可执行 `node services/control/main.mjs`。CLI 和 MCP 共用只限本机的连接，调用产生 `caller` 审计记录。需要外部执行时，由玩家在工作台显式授予当前会话的外部权限。

```powershell
node services/mcp/dist/cli.js window list --json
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
| 录像没有 MP4 | 查看会话目录中的 `frames/` 与帧索引。编码失败时逐帧数据仍会保留。 |

## 组件与许可

| 组件 | 版本和来源 |
|---|---|
| Tauri / WebView2 | Rust 2.12.5，WebView2 随系统或安装程序准备。 [Tauri](https://v2.tauri.app/) |
| React / Vite / Tailwind | 19.2.0 / 7.3.8 / 4.3.5。 [React](https://react.dev/) · [Vite](https://vite.dev/) · [Tailwind](https://tailwindcss.com/) |
| assistant-ui / AG-UI | 0.15.38 / 1.0.5。 [assistant-ui](https://www.assistant-ui.com/) · [AG-UI](https://github.com/ag-ui-protocol/ag-ui) |
| 官方 MCP TypeScript SDK | 1.32.2。 [源码](https://github.com/modelcontextprotocol/typescript-sdk) |
| Pi SDK | 0.74.0，MIT。 [源码](https://github.com/earendil-works/pi) |
| Lumine 2 | `149cc3e`，Apache-2.0。 [源码与许可](https://github.com/LumineResearch/Lumine2) |
| Node.js | 22.17.1，MIT 与第三方声明。 [许可](https://github.com/nodejs/node/blob/v22.17.1/LICENSE) |
| Python | 3.13.5，PSF 许可。 [许可](https://docs.python.org/3.13/license.html) |
| FFmpeg | 本机验证使用 Gyan 9.0.1 full build，启用 GPL 组件。 [FFmpeg 法律说明](https://ffmpeg.org/legal.html) · [构建来源](https://www.gyan.dev/ffmpeg/builds/) |
| NSIS | Tauri Windows 安装程序。 [构建说明](https://v2.tauri.app/distribute/windows-installer/) |

本机验收进度见 [实施计划](plan.md#里程碑)。

## 开源许可与引用说明

- 本仓库源码采用 [Apache License 2.0](LICENSE) 开源。
- 所有集成、改编、参考的第三方项目、SDK、设计规范、模型权重索引、示例截图及游戏商标归属见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [references.md](references.md)。
- 向 GitHub 等外部远端上传前，必须遵循 [发布脱敏、版权与第三方引用标注规范](.memerig/spec/publishing-and-attribution.md) 完成脱敏检查与引用核对。
