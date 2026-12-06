# 发布脱敏、版权与第三方引用标注规范

本规范定义本仓库在提交代码、编写文档、添加测试夹具或向 GitHub 等公共远端推送前必须遵守的**脱敏（Sanitization）**与**版权及引用标注（Copyright & Attribution）**可执行契约。

---

## 1. Scope / Trigger

凡涉及以下任意变更时，必须在提交与推送前执行本规范：
- 新增或修改文档、配置示例、UI 输入框 `placeholder`、单测夹具、脚本默认值或 `.memerig/spec/`；
- 新增、升级、移植、参考或内化任何第三方开源代码、协议解析器、提示词模板、UI 设计体系、依赖包或媒体素材；
- 执行 `git commit` / `git push` 或向 GitHub 发布源码/Release。

---

## 2. 脱敏规范（Sanitization Contract）

### 2.1 禁止进入版本库与 Git 历史的内容

| 类别 | 严禁出现的内容 | 合规替代写法 |
|---|---|---|
| **凭据与密钥** | API Key、Bearer Token、OAuth `auth.json`、SSH 私钥（`id_rsa` / `id_ed25519` / `PRIVATE KEY`）、`.env` 明文 | 仅保留 `.env.example` 占位名；单测使用明显假值（如 `'fixture-secret'`）且走脱敏过滤器验证 |
| **本机绝对路径与用户名** | 含真实盘符、工作区目录或本机用户名的路径（如 `D:\Work\...`、`C:\Users\<真实用户名>\...`、`/home/<真实用户>/...`） | 使用相对路径（`../Lumine2-model`）、环境变量（`%LOCALAPPDATA%\...`、`~/.pi/agent/`）或通用占位路径（`C:\path\to\Lumine2-model`、`C:\Users\you\...`） |
| **真实云主机与内网地址** | 个人租用的云 GPU 实例域名/端口（如 `<node>.<provider-domain>:<port>`、个人实例代理 URL）、真实内网/公网 IP | 文档占位用 `gpu.example.com`、`https://gpu.example.com`、`http://192.168.x.x:8000`；自动化单测用 RFC 2606 域名（`*.example.com`）与 RFC 5737 文档网段（`192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24`） |
| **个人运行态与原始证据** | `runtime.json`、`control-settings.json`、`*.log`、原始 MP4 录像、含个人桌面/账号/UID 的截图与完整 `sessions/` dump | 由 `.gitignore` 忽略；`evidence/**/report.md` 只保留脱敏后的指标与可追溯相对路径 |

### 2.2 上传前强制扫描（Pre-Push Verification）

向 GitHub 或任何外部远端推送前，必须在干净检出上核对工作区与提交历史：

1. 检查跟踪文件与未跟踪列表，确认无 `auth.json`、`.env`、`runtime.json`、`control-settings.json`、私钥或大体积二进制误纳入；
2. 扫描待推送 diff 与 commit 历史（若尚未推送到公共远端且历史曾误入敏感路径/主机，须先清理重写历史再推送）：
   - 盘符与用户路径模式：`[A-Za-z]:\\(?:Workspace|Work|Users\\(?!you\\|player\\))` 或 `/home/(?!ubuntu)`
   - 云主机与常见密钥前缀：云厂商实例域名前缀、`sk-[A-Za-z0-9]{10,}`、`gh[op]_[A-Za-z0-9]{10,}`、`hf_[A-Za-z0-9]{10,}`、`AIza[A-Za-z0-9_-]{10,}`、`BEGIN .* PRIVATE KEY`

---

## 3. 版权、开源协议与第三方引用标注规范（Copyright & Attribution Contract）

### 3.1 仓库自身许可与集中声明文件

- 根目录 [LICENSE](../../LICENSE) 声明本仓库采用 **Apache License, Version 2.0**。
- 根目录 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 为第三方开源组件、引用代码/协议、UI 设计参考、媒体素材及游戏商标声明的集中索引；[README.md](../../README.md) 的「组件与许可」表与 [references.lock.json](../../references.lock.json) / [references.md](../../references.md) 须与之一致。

### 3.2 四类第三方引用的强制标注要求

| 引用类型 | 必须落地的标注位置 | 最低标注内容 |
|---|---|---|
| **1. 移植 / 适配 / 协议兼容实现**（如内化或对接 `LumineResearch/Lumine2` 的动作协议、输入映射、提示词、SASH API） | **源码文件头注释** + `THIRD_PARTY_NOTICES.md` | 上游仓库 URL、固定 commit/版本、原始开源协议（如 `Apache-2.0`）、保留上游要求保留的版权/修改声明 |
| **2. 架构或设计思想参考**（如 OBS Studio 窗口采集降级思路、`AffectUI` / `uiarc` / `apple-design-skill` 交互与视觉规范） | **源码注释或设计文档** + `THIRD_PARTY_NOTICES.md` + `references.md` | 明确注明“参考/受启发自（Inspired by / Referenced from）”、项目名与来源链接，区分“自主实现”与“直接引用” |
| **3. 第三方媒体、图标与示例素材**（如 `preview/game-view.jpg` 取自 `Lumine2/game-view.jpg`） | **所在目录文档或 HTML 注释** + `THIRD_PARTY_NOTICES.md` | 原始来源路径/URL、适用协议、并确认图片中不含个人账号/UID/隐私桌面 |
| **4. 运行时依赖与打包组件**（如 Node.js、Python、Pi SDK、AG-UI、MCP SDK、FFmpeg GPL 构建） | `README.md` + `THIRD_PARTY_NOTICES.md` | 依赖名称、锁定版本、许可证类型；若打包产物含 GPL 组件（如 FFmpeg full build），须明确提示分发合规义务 |

### 3.3 第三方游戏与商标声明边界

- `extensions/*.json` 与文档中引用的游戏名称、进程名及启动器名称（如《蓝色星原：旅谣》《星布谷地》《Samsara Room》、WeGame、HoYoPlay、Steam、Playnite）仅用于本机窗口匹配与互操作配置，版权与商标归各自权利人所有。
- 仓库内严禁提交任何商业游戏的解包素材、客户端二进制、账号凭据或专有资源。

---

## 4. Validation & Error Matrix

| 检查项 | 不合规情形 | 处置要求 |
|---|---|---|
| 代码/UI/测试含本机路径或真实云主机 | 出现本机盘符工作区路径、`C:\Users\<个人名>`、真实云实例域名或未脱敏端口/IP | 替换为 `C:\path\to\...`、`gpu.example.com` 或 RFC 5737 IP；若已进未推送历史，清理历史后再推送 |
| 移植/兼容第三方协议或代码无出处 | 未在文件头或 `THIRD_PARTY_NOTICES.md` 标明上游仓库、版本与协议 | 补齐文件头引用注释并更新 `THIRD_PARTY_NOTICES.md` |
| 引入新依赖或外部素材未登记 | `package.json` / `Cargo.toml` / `requirements.txt` / `preview/` 新增项未同步到许可说明 | 同步更新 `THIRD_PARTY_NOTICES.md` 与 `README.md` |
| 打包/发布产物包含 GPL 或专有权重 | 误将 `*.safetensors` 或本机构建产物提交到 git，或未声明 FFmpeg GPL 分发义务 | 通过 `.gitignore` 排除权重与构建产物，并在 `THIRD_PARTY_NOTICES.md` / `README.md` 保留法律提示 |

---

## 5. Good / Base / Bad Cases

- **Good**：新增 `services/lumine-sdk/action-protocol.ts` 内化 Lumine2 协议时，在文件头写明 `Adapted from LumineResearch/Lumine2 (commit 149cc3e, Apache-2.0)`，同步更新 `THIRD_PARTY_NOTICES.md`，单测使用 `gpu.example.com` 与 `192.0.2.50`。
- **Base**：修改普通内部业务逻辑不涉及新第三方引用时，仅保证新增测试夹具和文档占位符符合脱敏规范。
- **Bad**：在 `SettingsPane.tsx` 写 `placeholder="D:\Dev\LocalWorkspace\Lumine2-model"`、在单测写个人租用实例域名、或直接复制上游代码/截图而不标明出处与许可证。

---

## 6. Wrong vs Correct

- **Wrong**：直接把本地调试用的真实路径、云主机域名和端口写进 `placeholder` 或单元测试，然后直接 `git push`，事后仅在最新 commit 删除（敏感信息仍留在 Git 历史中）；或直接复用上游协议/截图却不留出处与 License。
- **Correct**：编码与写测试时即使用安全占位符（`C:\path\to\...`、`gpu.example.com`、`192.0.2.50`），在文件头和 `THIRD_PARTY_NOTICES.md` 标明所有第三方代码、设计参考与素材来源，推送前扫描工作区与完整 `git log -p` 确认零泄漏。
