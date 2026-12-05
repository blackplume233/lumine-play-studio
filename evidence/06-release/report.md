# 阶段 6 · Windows 本地安装包

使用 NSH 0.8.0 生成 Windows 原生构建，经 `tools/package-windows.py --iscc` 组装服务与运行时，通过 Inno Setup 6.7.0 生成安装程序。在本机新安装目录运行安装程序后，嵌入式服务可加载两款扩展。随后从安装目录打开真实产品窗口，验证游戏库、Lumine 健康检查、《Samsara Room》聊天任务录像加载，以及返回实时视图。安装和证据使用独立目录，Windows 用户仍使用本机现有账户。

| 本地产物 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LuminePlayStudio-0.1.0-rc4-setup.exe` | 134391892 | `3f9d6638e03692842fa3435eadfa89c82cf5e2cbf1cb9c02765e5884e71746e7` |
| `LuminePlayStudio-0.1.0-rc4.zip` | 214814008 | `fb72dcb5ec8a641e5e10cf16815949bf1edd741ff4fa43128e55f53fdb40e2b7` |

产物位于仓库 `.local/`。包内 `manifest.sha256.json` 包含 20,776 个文件条目，覆盖独立 Python、Node、FFmpeg、两份预设和固定的模型校验清单。中文运行与排障说明见 [README](../../README.md)。

RC4 安装在同一账户的另一个新目录，核验 11 个关键文件哈希、两款游戏预设、WSL 脚本 LF 换行、模型任务状态与 Pi 进程 stdin 关闭后退出。安装版的完整聊天到游戏链路在 RC3 实测，RC4 对该流程涉及的服务增加了退出清理。 [安装版会话证据](../04-agent/samsara-installed-chat/result.json)

RC4 安装后的真窗口显示模型运行状态，重启后加载安装版《Samsara Room》的同一局录像，再回到实时模式。包内 FFmpeg 可独立解码该录像，决策所引用的实际输入帧也存在。

续测从空的应用配置、空 Pi 配置和仅含 Windows 系统目录的 `PATH` 启动 RC4。真窗口显示两款预设，附加《Samsara Room》，完成无键鼠输入的实际首帧推理、包内 FFmpeg 解码及原生回放。推理耗时 9.368 秒。其间 30 个 RTX 5080 采样的显存峰值为 15,738 MiB，GPU 利用率峰值为 99%。该会话捕获 50 帧，帧间隔 p50 为 208.6 ms，p95 为 227.7 ms。测试仍使用当前 Windows 用户及已有的 WSL2 推理服务。 [续测原始数据](rc4-isolated/result.json)

《Samsara Room》聊天任务录制约 157.63 秒，记录 756 帧，实际 4.79 FPS。帧间隔 p50 为 210.8 ms、p95 为 218.3 ms，没有超过 250 ms 的采样间隔。会话目录约 79.85 MB，平均 30.39 MB/min，编码 MP4 为 1,581,555 字节。记录了六条已提交的实机推理响应，用时中位数 10.249 秒，范围 9.616–15.876 秒。完整共存预算与独立 Windows 用户环境仍待验收。

《蓝色星原：旅谣》在 WeGame 库中可见。当前控制进程能够读到 WeGame 真窗口，但 Windows 拒绝发送鼠标输入，WeGame UI Automation 没有公开可点击的启动节点。没有运行中的 `AzurPromilia.exe` 可附加。待从 WeGame 进入可操作场景后恢复日常、接管、Boss 交接和回放联合验收。

直接从正确的游戏安装目录调用官方 `WeGameLauncher/launcher.exe` 返回 `WinError 740`，要求 Windows 提权。当前执行进程没有提权，Windows 坐标点击也被拒绝。恢复入口是用户按正常 WeGame 流程启动、处理所需提权并进入可操作游戏画面。

续测在 RC4 游戏库选择 `AzurPromilia.exe` 后点击“启动”。Windows 创建了实际游戏进程，但随后 35 秒内工作台的“查找窗口”仍没有返回附加目标。独立检查确认该进程没有可见窗口，Unity `Player.log` 也没有本次启动的记录。该路径验证了启动请求能创建进程，仍需经 WeGame 进入实机场景。 [启动记录](rc4-azur-launch/result.json)

通过 Windows Shell 的标准 `open` 操作打开 WeGame 随游戏安装的官方启动器后，观察到 Windows `consent.exe`。启动请求在观察期间等待交互完成，产品未取得可附加的游戏窗口。

收到游戏已就绪的确认后，当前 Windows 控制台的 RC4 `windows` 请求仍返回空列表，同时没有检测到 `AzurPromilia.exe`。继续观察 25 秒也未出现游戏窗口。需在当前控制台打开游戏，或确认游戏运行在哪个 Windows 会话。
