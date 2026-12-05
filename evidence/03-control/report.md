# 阶段 3 · Windows 控制与录像

- 以《Samsara Room》Steam 实机窗口验证采集、拒绝未授权执行、拒绝旧会话观察、FFmpeg 解码和重启读取录像。 [采集记录](samsara-capture/result.json)
- 真实游戏帧经 Lumine 推理，诊断路径不发送动作。 [推理记录](samsara-inference/result.json)
- 在模型请求已写入决策日志后按 Ctrl+F12。Windows 主动报告接管与释放，迟到回复未发送任何动作片段。此次验证覆盖在途取消，没有制造已按住的键。 [接管记录](samsara-takeover/result.json)
- 独立实机动作试验中，先人工把鼠标放在右侧导航箭头，再由 Lumine 在第二次推理返回三个连续的左键按下片段，执行端释放左键，画面从电话墙变为窗户墙。模型执行用时 13.286 秒。 [实际结果](../04-agent/samsara-assisted-click/after-1.jpg)
- 在另一次真实推理已发送、回复未返回时切到工作台。失焦事件记录释放成功。决策耗时 15.876 秒且发送片段为空。重新授权后观察到不同的实际帧文件 `frames/00000079.jpg`。 [失焦与重新授权记录](samsara-focus-loss/result.json)

仍需补齐动作发送过程中失焦、子进程硬终止时仍按住键鼠、服务断连，以及人工改变场景后继续当前目标的联合验收。
