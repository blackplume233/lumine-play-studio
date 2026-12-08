# 原生 OBS 与诊断快照

## 1. 范围

Control 管理会话和原生进程生命周期。`lumine-obs` 只负责捕获、实时图像与归档。`lumine-win` 管理物理窗口、输入租约和语义事务。Node 读取 OBS 中的帧并运行 Pi、SASH、预设与会话回放。Windows 产品包使用 Node、两个原生 EXE 和 FFmpeg。Python 工具用于打包及旧版行为回归。
- `src/bin/` 只存放可执行入口。OBS 的支持模块位于 `src/obs/`，因为 Tauri 2.13 会把 `src/bin/` 下的目录也视为要打包的可执行文件。

## 2. 接口

- Control 创建会话目录并启动 `lumine-obs.exe`。首行 stdin 传入 `{hwnd,pid,started,origin_unix_ms,session_id,directory,ffmpeg,token}`。`started` 是目标进程创建时间的 Unix 秒数。OBS 输出 `{port}`，Control 关闭 stdin 请求收尾。
- `lumine-obs --list-targets` 输出 `{displays,windows}`。显示器项含 `index`、`device_name`、`hmonitor` 和物理桌面 `bounds`。窗口项含 `hwnd`、`pid`、`started`、`title`。
- stdin 首行也接受 `target: {kind: "window", hwnd, pid, started}` 或 `target: {kind: "display", index?, device_name?, region?}`。显示器使用一个选择器。`region` 为所选屏内的虚拟桌面物理坐标 `[left, top, right, bottom]`，省略时抓全屏。通过结束当前采集再建立新会话切换目标。
- `target_fps` 是 1–60 的整数，默认 30。`max_width`、`max_height` 是 1–4096 的整数，默认 1280 和 720。输出保持宽高比，小于上限时保留原尺寸。
- `GET http://127.0.0.1:<port>/stream?token=…` 返回 `multipart/x-mixed-replace` JPEG。工作台直接消费稳定的流地址。
- `GET /latest.jpg?token=…` 返回当前 JPEG。`evidence=1` 选择已有有效落盘引用的内存 JPEG。`X-Lumine-Frame` 含 `frame_id`、`elapsed`、`width`、`height`、`client_bbox`、`captured_at`，取证帧附带 `file`。
- `GET /latest.jpg?token=…&evidence=1&cursor=1` 在同一取证帧的临时 BGRA 副本上绘制鼠标标记。使用该帧的物理 `client_bbox` 将当前桌面指针投影到帧坐标，指针位于客户区时在 `X-Lumine-Frame` 附 `cursor_frame:[x,y]`。流、取证归档和录像使用干净图像。
- 加上 `grid=1` 会在临时快照上绘制 0.1 归一化网格。遇到点按偏移时，用同一 `frame_id` 对比普通和标注 JPEG，并检查光标在客户区内时是否返回 `cursor_frame`。归档中的普通 JPEG 不反映模型实际收到的标注。
- `GET /status?token=…` 返回 `session_id`、`target`、`target_fps`、`capture_backend`、`fps`、`preview_fps`、`unique_frames`、`frame_hash_changed`、`frozen_ms`、`frame_age_ms`、完整性级别、归档计数或错误及最近取证帧元数据。显示器目标返回设备、物理边界、有效采集区域信息，目标进程完整性级别为空。
- `POST /rpc` 的 `{ "operation": "diag_snapshot", "args": {} }`、MCP `diag_snapshot` 和 `lumine-cli diag --lock <runtime.json> --json` 共用只读契约。返回 `target`、`integrity`、`obs`、`planner`、`motor`、`input_lease`、`world_epoch`、`session_error` 与 `logs`。
- Control `observe_game({ session_id? })` 返回带预览 JPEG、`file`、`frame_id`、`captured_at` 与 `frame_age_ms` 的同会话取证帧。`frame_age_ms` 为响应时距 `captured_at` 的毫秒数。

## 3. 契约

- 原生执行端和 OBS 优先使用 `LUMINE_WIN_BIN`、`LUMINE_OBS_BIN` 指定的可执行文件，其次使用打包目录里的程序。在开发目录中，按各程序的构建产物修改时间选择 `target/debug` 或 `target/release`，同时间优先选 `release`。重新启动 Control 后加载更新的选择逻辑。
- OBS 绑定回环。每次进程启动使用独立的只读令牌。诊断快照中的 `obs.stream_url` 包含该令牌。Control 事件、日志和规划上下文只传各自所需的状态字段。采集图像保存在 OBS 进程内，Control 轮询元数据，React 从 MJPEG 解码显示。
- OBS 使用物理客户区，以 HWND、PID、进程启动时间锁定目标。通过 `TokenIntegrityLevel` 的 RID 比较 OBS 和目标进程。目标 RID 更高时优先使用 DXGI Desktop Duplication，必要时使用 BitBlt。桌面捕获要求游戏在前台、客户区可见且落在同一显示器。返回 `target_integrity`、`self_integrity`、`uipi_elevated` 和实际采集后端。
- 同等完整性级别下，优先使用 WGC 目标窗口捕获。WGC 成功但暂未返回对象时，`windows` 可能以 `Err(Error::empty())` 表示空队列，其 `HRESULT` 为 `S_OK`。保留已读取的帧和采集会话，实际采集故障仍进入回退策略。
- WGC 帧通知与高分辨率定时器驱动采集，显示器使用 DXGI Desktop Duplication。D3D11 在回读前裁剪并缩放，staging ring 通过非阻塞 Map 取最新完成结果。采集线程发布原始画面，独立 JPEG 线程提供活跃流、快照和取证。慢客户端可以跳过已过时的预览帧。
- DXGI 在 GPU 拷贝提交后立即释放取得的 surface。每个采集节拍最多等待约 8 ms 接收真实桌面更新，鼠标位置通知不会消耗整个节拍。WGC 可用下一个 `FrameArrived` 补一次错过的节拍。
- `fps` 统计最近一秒内完成的源帧。`preview_fps` 统计最近一秒内发布的预览 JPEG，实际客户端吞吐可由 MJPEG 帧间隔测量。`frame_age_ms` 使用底层最近一个源时间戳。`unique_frames`、`frame_hash_changed`、`frozen_ms` 使用像素采样判定内容变化。静态画面可继续读取取证，重新核验静态内容不会增加源帧计数。
- OBS 按约 5 Hz 为回放归档 JPEG，使用有界队列隔离取帧和写盘。原生进程调用 FFmpeg 生成 H.264 / `yuv420p` MP4。历史 `/media` 继续读取 `frames/`、`segments/` 和 `recording.mp4`。统一 `elapsed` 所属会话时间轴，录像分段索引保留开始、结束和帧编号。Control 优先使用最近生成的完整录像。
- **工作区实现，尚未随归档发布**：桌面「设置 → 录像与存储」可设置新会话的 MP4 上限，默认 5 分钟，0 关闭，配置范围为 0–15 分钟。启动 OBS 的 `video_limit_seconds` 在原生端限制到最多 900 秒。超过上限后仍采集实时画面和 JPEG 取证；这不是总磁盘配额，也不会清理历史会话。目录设置在重启桌面应用后生效，旧会话留在原目录。运行中的旧构建不因修改源码而获得上限。
- 归档有时会重复使用仍有效的静态图像。此时 `elapsed` 按归档取样时间推进，`captured_at` 保留对画面的上次核验时间。
- 显式观察可等待仍在产出预览的归档短暂追上，等待预算为 2 秒。仅返回当前会话中已落盘且帧龄不超过 2 秒的证据。SASH 保持自身观测预算与取消行为。
- Pi 上下文的 `sampled_at` 与 `preview.captured_at` 分别给状态采样和画面排序。同一 `world_epoch` 的 `preview: null` 表示画面失效，后续同会话的新时间戳可恢复预览。最新画面超龄或缺失时，向视觉模型说明当前不可用，并移除自动附加的旧图。
- `diag_snapshot` 使用 `runtime.json` 的外部访问令牌跨同一 Windows 主机的桌面连接。返回最近 20 条脱敏日志。绑定执行端响应超时会填 `session_error`，同时保留 OBS / Planner 状态。
- Planner 错误仅做凭据脱敏，保留 provider 给出的 HTTP 状态、文字及错误码。`assistant_turn`、`RUN_ERROR` 和 `state.agent.error` 使用同一份诊断正文。

## 4. 校验与错误

| 条件 | 结果 |
| --- | --- |
| OBS 请求缺少有效会话令牌 | 拒绝读取内容 |
| 暂无可用帧或显示器区域失去可见性 | 帧服务报告不可用，状态记录失败原因和产帧情况 |
| 同时指定新旧窗口身份、显示器选择器缺失或冲突、区域越界 | 拒绝配置或在启动状态给出对应错误，关闭 stdin 可正常收尾 |
| 选定显示器断开或输出布局变动 | 使旧采集帧失效，按所选设备名重新连接，区域继续接受物理边界验证 |
| 当前会话缺少新鲜取证帧 | `observe_game` 返回 HTTP 503、`observation_unavailable` 与可用的采集原因，`input_sent: false` |
| 观察请求引用过期会话 | HTTP 409、`stale_session` |
| OBS 进程退出或持续无法响应 | Control 记录状态并监督重启，重新发布当前会话的新实时地址 |
| 目标完整性级别高于执行端 | 保持只读观察，拒绝申请或发送该目标的输入，状态显示 UIPI 原因 |
| 录像编码失败 | 保留已写入 JPEG、帧索引和成功的分段，诊断给出归档错误 |
| `ui_type_text.text` 含 C0、C1 或孤立 UTF-16 代理项 | JS 验证拒绝，原生 JSON/文本入口再次验证，零输入 |

## 5. 代表场景

- 动态前台窗口的最近帧有持续变化，浏览器 MJPEG 与 CLI 状态对应同一会话。回放点选可通过 `/media` 打开该会话的取证帧。
- 窗口在后台仍渲染时验证 WGC 取证；同一会话转入最小化后返回可诊断错误，恢复后读取新帧。
- 普通权限 Studio 绑定管理员权限窗口时，诊断显示完整性级别差异；窗口可见时使用桌面后端，输入保持禁用。
- 授权切换、前台丢失或重新绑定使旧租约无法应用迟到的推理结果。

## 6. 验证入口

- `cargo test --manifest-path app/src-tauri/Cargo.toml` 覆盖原生输入租约、物理坐标、文本校验、OBS 取证来源与画面区域比较。
- OBS Cursor 单测验证缩放投影、客户区外的指针、边缘裁剪和原始像素的隔离。Node OBS 测试验证仅在请求标记时携带 `cursor=1` 并读取帧坐标。
- `python app/src-tauri/src/obs/windows-capture-smoke.py --baseline <旧版EXE> --obs <新版EXE>` 使用真实动态窗口验证两个捕获目标、token、MJPEG、JPEG 取证、5 Hz 归档和 MP4 解码。输出对照采样和延迟分位。
- 实测脚本要求源 FPS 和预览 FPS 中位数达到配置值，MJPEG 逐秒中位数和全段均值距配置值不超过 1 FPS，三项吞吐的 P05 至少为目标的 80%。源帧龄 P95 在两个目标帧周期加 10 ms 内。
- `node --test services/control/control.test.mjs` 覆盖只读诊断、真实 Planner 错误透传、调用来源、授权和时间轴。
- `node --test services/control/obs-bridge.test.mjs services/planner/latest-context.test.mjs` 覆盖等待归档、取消、过期取证和同代次丢帧恢复。
- `node --test services/control/sash.test.mjs` 覆盖过期帧、输入代次和诊断零输入。
- `npm --prefix services/mcp test` 验证 CLI、MCP 注册和无跨 provider 不兼容正则的文本 Schema。
- `tools/session-e2e.py` 用 Control RPC 附加实际游戏窗口，检查 MJPEG、观察、授权拒绝、结束会话和重启回放。额外的模型推理与热键场景由参数开启。

## 7. 实现边界

- 错误：从实时视口不断更换 JPEG 的 `/media` 地址，或使用 `PrintWindow` 的陈旧像素作为更高 RID 目标的实时画面。
- 正确：保留当前会话稳定的 OBS 流地址，用采集后端、帧变化与错误一起解释画面状态。快照来自内存，历史文件从 `/media` 读取。
- 取证与预览有各自的就绪状态。保留 WGC 的正常空队列状态，按捕获状态和帧时间判断可用性，避免重复重建采集会话或把上次画面继续标为最新。
- 显示器显式目标按本次枚举索引解析为设备名。捕获设备丢失时据该名称重新定位。显示器模式的采集区域不具备窗口输入租约。
- 错误：由 Node 在模型响应后直接发送键鼠，或让 OBS HTTP 请求阻塞释放输入。
- 正确：每一片通过 `lumine-win` 再验证窗口、租约、代次和前台。原生看门狗在网络和写盘之外释放键鼠。

## 8. 实机取证的录像预算与清理

此节是验收操作约束，不表示产品已实现自动保留策略或磁盘配额。历史占用与本轮归档边界见[小脑迭代档案](../../../docs/subbrain-iterations.md)。

- **开始前**：记录实际 Control/OBS 构建、锁文件、会话目录、剩余磁盘、墙钟截止与录像预算。只需图像和决策时，在已支持该设置的构建上关闭 MP4；需要视频时设有限时长，并核对新会话实际加载的配置。未经运行验证的工作区设置不能作为旧进程的存储保证。
- **运行中**：分别统计 `segments/`、`recording*.mp4`、`frames/` 和日志大小。MP4 上限不会阻止 JPEG 持续归档，多次重新绑定也会重复使用每会话预算。若剩余空间不足以容纳本轮预算和收尾，应停止本轮验收并收尾，不继续无界捕获。
- **结束时**：先停止本轮输入，再通过会话结束/拥有者的正常关闭路径关闭 OBS stdin。`runtime.rs` 随 EOF 标记结束并 join 采集、HTTP、JPEG 与归档线程；归档线程完成 FFmpeg 输出。检查本轮 OBS/FFmpeg 已退出、会话文件不再增长及归档错误。只调用 `stop_motor`、撤销输入权或关闭预览，不证明采集已经停止。
- **保存证据**：保留起止帧、首个偏差前后帧、实际动作回执、请求/会话/帧编号和必要短视频。全文结论和失败边界写入版本化报告；原始视频、账号画面、凭据和完整日志留本地。不要为了落档重复复制整段录像。
- **清理边界**：确认本轮会话已停止，关键证据已经提取，且没有活动写入或回放引用后，才清理本轮临时采集。不得只按大小或进程名删除/终止用户会话和其他执行者的证据；未确认归属时记录占用和所有者。当前 `archive.rs` 的收尾会清理 `.obs.ffconcat`、`.obs.mp4.part`，不会自动删除历史 `frames/`、`segments/` 或其他会话。
- **验收断言**：停止输入后仍有采集时不得报告清理完成；MP4 达限后仍新增 JPEG 时不得报告磁盘增长已停止；清理报告列出实际保留和移除范围、剩余占用及尚未退出的本轮进程。
