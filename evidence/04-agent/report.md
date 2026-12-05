# 阶段 4 · 实机任务与 Pi 规划

《Samsara Room》通过 `steam-pc` 1.0.0 预设附加。玩家先把指针放在右侧导航箭头上并授权。Pi 使用本机 Ollama `gemma4:latest`，从中文任务调用 `observe_game`、`execute_subgoal`、`observe_game`。Lumine 实际生成左键和释放，执行调用用时 10.115 秒。录制画面从窗户墙切换到落地钟墙，三个 RGB 通道平均绝对差分别为 41.14、39.02 和 43.77。Pi 根据第二次观察确认变化。 [对话与工具结果](samsara-chat/result.json) · [执行前](samsara-chat/before.jpg) · [执行后](samsara-chat/after-1.jpg)

第一次无预置指针的试验只得到空动作且画面未变，Pi 当时错误地报告完成。执行结果现在包含 `input_sent`，Pi 对空动作收到明确的未执行反馈，并被要求用新画面确认。 [首次试验记录](samsara-navigation/result.json)

在 RC3 安装后的 Windows 真窗口中，用 UI Automation 输入中文聊天，通过游戏库附加 Steam 游戏并授权。试验在点“发送”之后切到游戏，由玩家将鼠标移至右侧导航箭头。Lumine 在 11.284 秒内返回四个连续左键按下片段并释放。实际画面从落地钟墙切换到抽屉柜墙。Pi 回复确认视角变化，随后在工作台加载同一局录像。 [安装版会话](samsara-installed-chat/result.json) · [执行前](samsara-installed-chat/before.png) · [执行后](samsara-installed-chat/after.png)

已验证的是有玩家协助定位鼠标的一次视角切换，走实际 Pi 服务和 Windows 执行端。《蓝色星原：旅谣》日常、Boss 交接和同一产品会话跨游戏切换仍待验收。
