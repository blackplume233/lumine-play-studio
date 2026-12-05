# 阶段 1 · Windows 原生工作台

通过 `tools/workbench-e2e.py` 启动有独立 Python 和 Node 运行时的 NSH 0.8.0 Windows 包并操作真实窗口。游戏库与设置可以切换，决策时间轴收起后可再展开。设置页返回 Lumine 健康状态，聊天提交后收到真实 Pi 回复。

`replay.png` 和 `decision.png` 记录原生录像已加载以及点选真实推理记录后的详情。`library.png` 和 `pi.png` 分别记录游戏库和实际聊天。截图留在 [同一推理证据目录](../03-control/samsara-inference/)。

新安装目录的实际 Windows 工作台通过游戏库附加了《Samsara Room》，右侧实时画面显示落地钟场景。 [实时预览截图](installed-live.png)

通过 Windows UI Automation 的 Value 接口在真窗口输入中文聊天，切换游戏库并返回后草稿保持原文，提交后收到 Pi 的“验收通过”回复。物理键盘 IME 组合输入、拖动分栏和高 DPI 下的所有控件路径仍待核验。

使用真实本机 Gemma 4 产生 `observe_game` 工具调用，在工具响应返回前取消。迟到工具响应被忽略，下一条独立聊天成功回复 `READY`。

连接真实本地模型注册表并建立 Pi 会话后，给 Node 测试进程保留一个额外的定时器句柄。关闭 stdin 后，Pi 子进程仍在六秒内以状态 0 退出。该检查覆盖回收进程时仍有后台资源的情况。
