# 循环 001 · Windows 产品和第一条实机会话

## 子目标

验证标准 NSH、标准 Pi、Lumine 2 与真实 Windows 游戏窗口能走通同一条控制和回放链路，输出可安装 Windows 包。第二款游戏选择 Steam 版《Samsara Room》。

## 实施

沿用 NSH 的 Windows 原生窗口和打包、Pi 的标准模型注册表与工具、Lumine 官方 WSL2 服务。产品会话进程负责输入授权、焦点校验、实际发送与录像。使用本地 Ollama 视觉模型验证 Pi，模型配置放在独立目录。工作台用 NSH `Video` 播放实机录像。发现不带指针定位时模型返回空动作后，将真实输入状态纳入执行结果，并用玩家先定位鼠标的实机场景验证聊天任务。

## 验证

- [工具版本、模型健康与基线](../evidence/00-baseline/report.md)
- [独立窗口与真实 Pi 回复](../evidence/01-workbench/report.md)
- [扩展导入、四分片及坏分片单独修复](../evidence/02-environment/report.md)
- [Windows 输入、Ctrl+F12 热键与迟到回复撤销](../evidence/03-control/report.md)
- [Samsara Room 中文任务、实际左键和新画面](../evidence/04-agent/report.md)
- [原生窗口录制回放与推理详情](../evidence/05-replay/report.md)
- [安装包、版本及运行证据](../evidence/06-release/report.md)

## 后续验收入口

WeGame 官方游戏启动器返回 `WinError 740`，需要用户完成 Windows 提权并进入《蓝色星原：旅谣》的可操作场景。恢复后通过游戏库附加，测建议零输入、日常、热键接管、交还时新画面、Boss 主动交接和同局回放。WSL 全新模型安装进入官方 GPU 与构建工具检查后需要 Ubuntu `sudo` 交互授权。物理 IME、独立 Windows 用户环境、异常退出释放、跨游戏切换及完整资源预算也待补验。

