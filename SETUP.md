# Lumine Play Studio 新设备部署与运行指南

本文档帮助你在新 Windows 设备上从零复现完整的 **Lumine Play Studio**（桌面工作台 + Headless Control 内核 + `lumine-cli` / `lumine-mcp` + Lumine 2 推理服务）。所有外部依赖的版本与地址统一锁定在 [references.lock.json](references.lock.json) 和 [models/lumine2-checksums.sha256.json](models/lumine2-checksums.sha256.json)。

---

## 1. 硬件与显存建议

| 场景 | 推荐显卡显存 | 建议 Lumine 2 档位 |
|---|---|---|
| 单机同时运行 **大型 3D 游戏（如《星布谷地》《蓝色星原》）+ Lumine 2** | **≥ 24 GB**（RTX 4090 / 5090 / 3090） | `RTX 5080 共存`（32K）或 `满血 128K` |
| 单机运行 **2D / 轻量游戏（如《Samsara Room》）+ Lumine 2** | **16 GB**（RTX 5080 / 4080） | `RTX 5080 共存`（32K / FP8） |
| 16 GB 显卡玩大型 3D 游戏 | 本机只跑游戏 + Studio，**Lumine 2 跑在远端 ≥24 GB GPU** | SSH 本地端口转发 `127.0.0.1:8000` |

> **说明**：`LumineResearch/Lumine2` 官方权重为 BF16 格式（4 个 safetensors 分片，约 **17.98 GiB**），官方 `sash` 后端仅对 KV Cache 使用 FP8 量化，不对模型权重做 INT4/FP8 量化。因此单张 16 GB 显卡与大型 3D 游戏共存会触发 Windows WDDM 显存换页，推荐在 **24 GB+** 显卡上单机共存，或采用「游戏机 + 远端推理机」双机模式。

---

## 2. 基础依赖（新 Windows 机器）

1. **Git for Windows**
2. **Node.js 22.x**（推荐 `22.17.1`）与 `npm`
3. **Python 3.13**（推荐 `3.13.5`）
4. **Rust 工具链 + MSVC Build Tools**（仅在源码开发 `tauri dev` 或重新打包 `.exe` 时需要）
5. **FFmpeg**（用于同局 MP4 录制与打包，可从 [Gyan FFmpeg Builds](https://www.gyan.dev/ffmpeg/builds/) 安装并加入 `PATH`）
6. **WSL2（Ubuntu）+ NVIDIA CUDA 驱动**（仅在本机托管运行 Lumine 2 服务端时需要；建议在 `%USERPROFILE%\.wslconfig` 开启 `networkingMode=mirrored`）

---

## 3. 一键初始化

克隆本仓库后，在仓库根目录运行 PowerShell：

```powershell
# 最小开发初始化（克隆固定版本 Lumine2 + 安装全部 Node/Python 依赖 + 构建 CLI/MCP）
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -Verify
```

常用组合参数：

```powershell
# 全量初始化：同时下载并 SHA-256 校验 18GB 模型权重 + 安装 WSL2 推理环境 + 打 Windows 安装包/便携包
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -DownloadModel -InstallWslServer -BuildPackage

# 仅打包 Windows 桌面便携包与 NSIS 安装包（自动下载嵌入式 Python 3.13.5，限制 Cargo 并行度避免卡顿）
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -BuildPackage -CargoJobs 2

# 如果 Lumine 2 部署在远端服务器，不需要本机克隆上游仓库
powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -SkipLumine
```

外部上游参考清单（均由 `references.lock.json` 统一锁定，不会提交进本仓库）：

- **Lumine 2 服务端与官方游戏提示词**：`https://github.com/LumineResearch/Lumine2.git` @ `149cc3e`（默认克隆到相邻目录 `../Lumine2`）
- **Lumine 2 模型权重**：`https://huggingface.co/LumineResearch/Lumine2` @ `64536d015fde3c5b519b05b314ada4c64beb646f`（默认放到相邻目录 `../Lumine2-model`，4 个分片哈希见 `models/lumine2-checksums.sha256.json`）

---

## 4. 配置 Pi 规划模型凭据（视觉 + 工具调用）

Pi SDK 使用标准本机配置目录 `%USERPROFILE%\.pi\agent\`，**凭据绝不写入本仓库、日志或审计文件**：

- `%USERPROFILE%\.pi\agent\auth.json`：各 Provider 的 API Key / OAuth 凭据
- `%USERPROFILE%\.pi\agent\models.json`：自定义模型注册（含 `input: ["text", "image"]` 声明）

配置完成后打开 Studio → 左下角 **「环境」** → **「规划模型 · Pi SDK」**，会自动扫描并列出本机已认证可用的模型（带 `视觉 ✓` / `思考` 标记），一键切换即可。

> 若需要让 Pi 调用 `observe_game` 看懂游戏画面，请选择支持图像输入（`视觉 ✓`）且支持工具调用的模型（如 Claude / GPT-4o / Gemini 或本机 Ollama 视觉模型 `gemma4:latest`）。

---

## 5. 启动与游戏控制

### 5.1 启动工作台

- **开发模式**：`npm --prefix app run tauri -- dev`
- **打包后的独立版**：运行 `.local\LuminePlayStudio-release\LuminePlayStudio-0.1.0-win64\Lumine Play Studio.exe`（或运行 `-setup.exe` 安装到用户目录）

> **管理员权限游戏提示**：如果目标游戏通过 HoYoPlay（如《星布谷地》`PetitPlanet.exe`）、WeGame（如《蓝色星原：旅谣》）等以**管理员权限**启动，必须**右键「以管理员身份运行」** `Lumine Play Studio.exe`，否则 Windows UIPI 会阻止非管理员进程发送键鼠输入。

### 5.2 在工作台内管理 Lumine 2 模型与参数

打开左侧底部 **「环境」**：

1. 在 **「本地权重目录」** 中选择或添加权重文件夹（含 `config.json`），支持保存多个模型目录并一键 **「启动 / 切换」**。
2. 选择 **「启动档位预设」**（`RTX 5080 共存` / `满血 128K` / `Instant 极速`）或展开 **「高级启动参数」** 细调 `PORT`、`MAX_LEN`、`KV_CACHE_DTYPE`、`action_window_frames`、`reasoning_history_rounds`、`force_thinking_steps`、温度与 `top_p`。
3. 点击 **「启动模型」** 并观察下方实时日志，待「健康检查」返回正常后即可切回 **「游戏库」** 附加游戏窗口。

### 5.3 远端 GPU 双机模式（支持内置 SSH 隧道与直连 HTTPS / 局域网）

在远端 Linux/GPU 机器（如 AutoDL 5090/4090、Vast.ai、RunPod 或局域网第二台电脑）运行官方 `Lumine2/server/start.sh` 后，打开 Studio 左侧 **「环境」** → 顶部切换到 **「远端 GPU（云端 / 局域网）」**：

- **SSH 端口转发（推荐 AutoDL / Vast.ai）**：填写远端主机、SSH 端口、用户名与模型端口，点击 **「建立 SSH 隧道」**（免密私钥自动托管并随 Studio 退出清理）；如云主机仅支持密码登录，点 **「复制命令（密码登录）」** 粘贴到 PowerShell 终端运行即可。
- **直连 HTTP(S) 端点（推荐 RunPod HTTPS / 局域网 / Tailscale）**：直接填写 `https://...` 或 `http://192.168.x.x:8000`（可选填 Bearer 访问令牌，仅存本机不写入日志），点击 **「保存并应用端点」**。
- 支持将常用云主机保存为快捷档案，点击 **「健康检查（测延迟）」** 会实测并显示 **RTT 往返耗时（ms）**，直观判断当前机房延迟是否适合实时游玩。
- 同样支持 CLI / MCP 管理：
  ```powershell
  node services\mcp\dist\cli.js model tunnel start --host <云主机> --ssh-port <端口> --user root --remote-port 8000 --local-port 8000 --json
  node services\mcp\dist\cli.js model config --backend remote --endpoint https://<远端地址> --json
  node services\mcp\dist\cli.js model health --json
  ```

---

## 6. CLI 与 MCP 外部 Agent 接入

Studio 启动后会自动在 `%LOCALAPPDATA%\LuminePlayStudio\runtime.json` 写入本机回环地址与外部令牌，外部 Agent 可直接通过 CLI 或 MCP（23 个工具 + 2 个只读资源模板）调用工作台全部能力：

```powershell
# 查看模型配置与可用 Pi 模型
node services\mcp\dist\cli.js model config --json
node services\mcp\dist\cli.js agent models --json

# 切换模型/参数并重启 Lumine 2
node services\mcp\dist\cli.js model restart --max-len 65536 --mode reasoning --json

# 扫描并附加游戏窗口
node services\mcp\dist\cli.js preset list --json
node services\mcp\dist\cli.js window list --preset petit-planet/pc-cn --json

# 启动 MCP Server（stdio）
node services\mcp\dist\mcp.js

# 或启动本机 Streamable HTTP MCP Server
node services\mcp\dist\mcp.js --http --port 39281
```

更多工具参数与客户端配置示例见 [services/mcp/README.md](services/mcp/README.md)。
