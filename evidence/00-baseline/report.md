# 阶段 0 · 本机基线

- 构建版本为 NSH 0.8.0（`9a8afff`）、Rust 1.99.1、Node.js 22.17.1、Python 3.13.5、Pi SDK 0.74.0 和官方 Lumine 2 `149cc3e`。
- `nsh package app --target windows` 和 `tools/package-windows.py` 生成的独立包从仓库外的工作目录启动。`tools/workbench-e2e.py` 验证游戏库、折叠、健康检查、真实 Pi 回复、原生录像加载与决策详情。窗口截图和实际会话在 [Samsara Room 推理证据](../03-control/samsara-inference/)。
- Pi 通过独立的 `PI_CODING_AGENT_DIR` 和标准 Ollama provider 配置连接本机 `gemma4:latest`，调用 `observe_game` 获取实际附加窗口的截图，识别出老式转盘电话和播放按钮。整个观察试验期间没有调用执行工具。
- Lumine 的 `/health` 实测返回 `ok`。实际《Samsara Room》截图经过 Lumine 推理，返回六个可解析动作片段且诊断模式无输入发送。单次记录用时 9.616 秒。四个权重分片按固定版本清单校验通过。
- 选用 Steam 版《Samsara Room》作为第二款游戏。已验证附加、录制和接管，也在安装后的真实工作台通过中文聊天切换一次房间视角。玩家预先定位鼠标，Pi 在发送动作后用新画面确认。 [实机任务报告](../04-agent/report.md)
- RTX 5080 总显存 16,303 MiB。验证期间观察到显存用量 15,637–15,742 MiB，系统总内存 63.8 GiB，单次测量可用 11.2 GiB。Pi 取消已进入执行的观察工具后，下一轮成功回复。物理键盘 IME 组合输入、推理尾延迟、游戏帧时间和完整资源预算仍待测定。
