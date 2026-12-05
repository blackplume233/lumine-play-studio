# Windows 运行与会话协议

## 范围

适用于 NSH 产品包的两个本地服务、WSL2 Lumine 运行管理、键鼠决策及录像定位。实现位于 `app/workbench.tsx`、`services/planner/main.mjs`、`services/session/` 和 `tools/package-windows.py`。

## 签名

- JSONL 请求包含 `op` 和 `id`。响应为 `{type: "result", id, result}` 或 `{type: "result", id, error}`。UTF-8 协议记录写 stdout，诊断写 stderr。
- `model_install` 和 `model_start` 接受 `model_dir`。`model_status` 与 `model_stop` 不需参数。任何已启动工作的结果含 `phase`、`log`、`state`、`exit_code`、`log_tail`。
- `execute` 接受 `session_id` 和 `instruction`。决策响应含 `request_id`、`submission_session_id`、`input_sent`、`slices`。`replay` 接受 `session_id`，返回 `video`、`poster`、`start`、`duration`、`events`、`decisions`。

## 契约

- 标准 NSH 安装脚本打包完整产物目录。嵌入式 Python 的 `_pth` 包含 `../services/session`。Windows 启动时清除开发根目录环境变量，确认可加载两份内置扩展。
- Windows 打包阶段把随附 `.sh` 文件转为 LF。WSL 将安装运行环境放在 `${XDG_DATA_HOME:-$HOME/.local/share}/lumine-play-studio/server`。`setsid --fork --wait` 让 Windows 保留实际工作的退出码。停止只发送信号给本工作台启动且仍在运行的进程组。
- 关闭 Pi 的 stdin 后取消活动会话、清理 SDK 监听和会话，再结束该子进程。模型连接可以在会话清理后保留 Node 句柄。
- `input_sent` 表示系统接受了至少一次输入变化。连续空动作保持 `false`。重新观察新画面后才能判断游戏进展。
- 回放事件使用会话单调时间。`start` 是录像首帧时间。选择事件时调用 `Video.seek(max(0, elapsed - start))`，以媒体时长裁剪。

## 校验与边界

| 条件 | 结果 |
| --- | --- |
| 未启动本应用管理的模型 | `model_status` 返回 `idle`，`model_stop` 返回错误，外部服务继续运行 |
| 安装或启动进程退出 | `state` 反映真实退出结果，可读取日志末尾定位阶段 |
| 请求会话已过期、未授权或游戏失焦 | 拒绝发送该请求的动作 |
| 录像尚未编码 | `video` 为 `null`，仍可读取已保留的事件和决策 |

## 代表场景

- 读取安装包游戏库应同时返回两份内置预设。
- 有效接管令在途推理的响应保留实际画面和模型结果，并记录零发送片段。
- 启动未安装的 WSL 模型明确报告缺少应用管理的环境。

## 验证入口

`tools/workbench-e2e.py` 驱动真实 Windows 包。`tools/session-e2e.py --infer --takeover` 使用真实前台游戏和推理服务，验证日志、授权撤销和重启回放。验收 WSL 启停时核对实际子进程退出结果和 Linux 日志。

## 实现示例

- `setsid bash ...` 可提前结束 Windows 进程。使用 `setsid --fork --wait bash ...` 保留工作进程生命周期。
- Windows checkout 可将 `.sh` 转为 CRLF。发布时归一化为 LF，同时保留上游工作区文件。
