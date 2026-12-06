# Windows 运行与会话协议

## 范围

适用于 Windows Tauri 工作台、Control、Pi、原生执行端及原生 OBS，包含可选的 WSL2 Lumine 运行管理与录像对时。采集和诊断接口见 [原生 OBS](control/native-obs.md)。

## 签名

- JSONL 请求包含 `op` 和 `id`。响应为 `{type: "result", id, result}` 或 `{type: "result", id, error}`。UTF-8 协议记录写 stdout，诊断写 stderr。
- `model_install` 和 `model_start` 接受 `model_dir`。`model_status` 与 `model_stop` 不需参数。任何已启动工作的结果含 `phase`、`log`、`state`、`exit_code`、`log_tail`。
- `execute` 接受 `session_id`、`instruction`、`max_steps`（默认 12，范围 1–40）、`max_seconds`（默认 8，范围 1–25）、`thinking_mode` 和 `reset`。响应含 `request_id`、`submission_session_id`、`input_sent`、`slices`、`steps_executed`、`thoughts`、`stop_reason` 和可用的 `after_frame`。`replay` 接受 `session_id`，返回 `video`、`poster`、`start`、`duration`、`events`、`decisions`。

## 契约

- Windows 产品包暂存 `runtime/{node,lumine-win,lumine-obs,ffmpeg}.exe`、Control/Pi/MCP Node 服务、预设和可选模型服务端。开发打包脚本使用 Python。Windows OBS、执行端和 Control 主链路由 Rust 与 Node 运行。
- 安装包与便携包读取本次 `tools/package-windows.py` 下的暂存资源。便携包的完整性清单记录资源和安装程序的 SHA-256。
- Windows 暂存排除 Node 依赖中的 JavaScript 和 TypeScript 源映射，避免 NSIS 的路径长度限制。`--skip-build` 复用已编译的 Tauri 程序并从本次暂存资源重新生成安装包。
- `lumine-play-studio.exe --headless` 通过 `LUMINE_STUDIO_DATA` 指定独立数据目录，启动本机 Control 并从 stdout 提供就绪记录。该模式不创建工作台窗口，关闭 stdin 触发收尾。
- Windows 打包阶段把随附 `.sh` 文件转为 LF。WSL 将安装运行环境放在 `${XDG_DATA_HOME:-$HOME/.local/share}/lumine-play-studio/server`。`setsid --fork --wait` 让 Windows 保留实际工作的退出码。停止只发送信号给本工作台启动且仍在运行的进程组。
- 关闭 Pi 的 stdin 后取消活动会话、清理 SDK 监听和会话，再结束该子进程。模型连接可以在会话清理后保留 Node 句柄。
- 成功的动作结果中，`input_sent` 表示系统接受了至少一次输入变化。有界执行继续报告中断前已发切片。语义动作须重新观察并核验结果，失败响应使用 `input_sent: false`，会话审计记录已接受的原语数。
- 每批 30Hz 动作结束后释放本执行端仍持有的按键，再等待下一个画面和模型响应。失焦后仅允许释放本执行端已持有的输入，禁止发送新的动作。
- `HardwareInputDriver` 使用 Win32 `SendInput`，要求目标绑定窗口在当前桌面前台且完整性级别允许输入。OBS 独立选择抓帧后端。Per-Monitor V2 的客户区通过 `GetClientRect` 与 `ClientToScreen` 映射到物理屏幕。语义输入在租约内复核像素对应的客户区坐标。
- 游戏扩展的 `game_context` 可声明 `input_backend` 和 `background_policy`。默认使用 `sendinput` 与 `foreground`。语义动作的同桌面降级使用游戏上下文的重定位和绑定键，录屏后端独立选择。
- 回放事件使用会话单调时间。`start` 是录像首帧时间。选择事件时调用 `Video.seek(max(0, elapsed - start))`，以媒体时长裁剪。
- Control 持久化 `autonomy` 与 `allow_external`。认证调用方通过 `set_external_access({allow_external})` 独立修改外部执行权限。`delegate` 的 `grant_id` 在绑定会话内持续有效，失焦释放输入并挂起，回到通过验证的前台后沿用同一授权。显式收回授权或绑定失效后需要重新授权。
- `model_config` 返回 `api_profiles`、`active_api_profile` 及活动的 `inference_api`。响应使用 `has_api_token` 表示令牌状态。兼容字段 `endpoint` 和 `api_token` 更新活动档案。切换 API 来源时需为新来源配置令牌。Lumine SASH 将当前指令写在系统提示中，每轮用户消息仅传 JPEG。OpenAI 兼容推理使用图文用户消息。
- Control 使用会话单调时间追加 `control-events.jsonl`。模型输入帧的时间单独保存在 `frame_elapsed`，避免推理完成事件回写到时间轴过去的位置。逐步推理明细使用 `decisions.jsonl`。
- 新轨迹标注 `strategic_goal`、`semantic_ui`、`motor_slice` 和 `world_epoch`。保留历史回放字段。持续电机的每一步使用独立的 `request_id` 并携带 `motor_id`。

## 校验与边界

| 条件 | 结果 |
| --- | --- |
| 未启动本应用管理的模型 | `model_status` 返回 `idle`，`model_stop` 返回错误，外部服务继续运行 |
| 安装或启动进程退出 | `state` 反映真实退出结果，可读取日志末尾定位阶段 |
| 请求会话已过期、未授权或游戏失焦 | 拒绝发送该请求的动作 |
| CLI/MCP 缺少外部执行权限或请求对应的会话授权 | HTTP 403 `input_not_authorized`，`input_sent: false` |
| 诊断达到一轮，或有界执行遇到连续空动作、解析失败或达到上限 | 记录实际完成步数并结束。诊断保持零输入。有界执行在第 12 个连续空步骤结束，出现非空思考或有效动作后阈值为 4 |
| 录像尚未编码 | `video` 为 `null`，仍可读取已保留的事件和决策 |

## 代表场景

- 读取安装包游戏库应同时返回两份内置预设。
- 有效接管令在途推理的响应保留实际画面和模型结果，并记录零发送片段。
- 启动未安装的 WSL 模型明确报告缺少应用管理的环境。

## 验证入口

`tools/workbench-e2e.py` 驱动 Windows 界面。`tools/session-e2e.py --infer --takeover` 经 Control RPC 连接实际前台游戏和推理服务，验证 MJPEG、模型、授权撤销和重新启动后的回放。WSL 启停的实际子进程退出结果与 Linux 日志独立核对。
`node --test services/control/control.test.mjs` 验证 Control 门禁、授权恢复与脱敏诊断。`cargo test --manifest-path app/src-tauri/Cargo.toml`、`node --test services/control/sash.test.mjs` 验证生产执行端与推理调度。Python 会话测试保留为旧规则对照。

## 实现示例

- `setsid bash ...` 可提前结束 Windows 进程。使用 `setsid --fork --wait bash ...` 保留工作进程生命周期。
- Windows checkout 可将 `.sh` 转为 CRLF。发布时归一化为 LF，同时保留上游工作区文件。

## Studio 产品 E2E

Studio 产品 E2E 遵循 [验收规范](README.md#studio-e2e-验收)，启动真实工作台并由内部 Agent 推进场景。[验证入口](#验证入口)中的脚本提供各自的界面或 Control 集成证据。`tools/studio-e2e.py` 验证浏览器中的工作台布局和回放。
