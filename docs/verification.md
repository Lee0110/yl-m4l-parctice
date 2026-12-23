# YL 练琴 验证记录

> 记录原则：只写实际执行过的检查与实测数据；自动化/静态检查与 Live 真机结果分开；未执行项明确写「待执行」，不把未验证写成已通过。真机手感、延迟须 ASM49 + 实际音源 + 实际缓冲区手测，虚拟输入不能代替。
>
> 本记录在 2026-12-23 评审 [2026-12-23-01](../review/2026-12-23-01.md)（ENG-03）后校准：历史批次保留并纠正混写，新增离线修复批次与 Live 实际进度，不把 Node/VM 结果写成真机结果。

## 1. 环境

| 项 | 值 | 获取方式 |
| --- | --- | --- |
| 日期 | 2026-12-23 | 会话日期 |
| 系统 | macOS 27.2.1（Build 26B131），arm64 | `sw_vers` / `uname -m` |
| Live | Ableton Live 12 Suite **12.4.3**（2026-07-07_e3d8be4d07） | `Info.plist`；已打开的 Live 主窗口标题 `Untitled` |
| Max for Live | Live 随附 Max **9.1.4**（6cc4519e5c9） | 随附 `Max.app/Contents/Info.plist` |
| 工具 | Node.js v24.22.3、Python 3.9（Xcode） | `node -v` 等 |
| 测试素材 | 旧仓库 `yl-ai-daw/docs/DAW练琴轨_开发交接包/fixtures/` 可只读访问 | 本地核对 |
| Live 当前工程（观察） | `Untitled`，4 轨：`1 MIDI`、`2 MIDI`、`3 Audio`、`4 Audio`；120 BPM；状态栏 44.1 kHz；无音源/片段（仅截图观察，未修改） | Computer Use 截图 |
| 真机 ASM49 / 钢琴音源 / 音频接口 / 缓冲区 | 尚未确认与手测 | — |

素材只读核对（SMF 解析，未改动原文件）：

| 文件 | 核对结果 |
| --- | --- |
| `02-4536251-hands.mid` | 格式 1，division 480；轨 `LH` 8 个起音、音高 40–50；轨 `RH` 24 个起音、音高 59–72；与 T02 的 LH 8 + RH 24 = 32 一致 |
| `03-4536251-backing.mid` | `Bass` 16 个起音、`Drums` 96 个起音（普通伴奏轨） |
| `05-boundary.mid` | 格式 0，7 个起音，音高 35–85（含 C2=36 以下与 C6=84 以上的越界音，可用于越界提示） |
| `01-4536251-full.mid` | LH 8 / RH 24 / Bass 16 / Drums 96，与 hands 一致 |

## 2. 历史批次（保留）

| 批次 | 版本/提交 | `.amxd` 大小 | 自动化结果 | 边界说明 |
| --- | --- | --- | --- | --- |
| 初次 M0 骨架 | 2026-12-23（首次提交前） | 36,285 字节 | 该批次测试数未单独留存 | 仅离线逻辑/VM/容器静态检查；未 Live 加载。旧记录把此批次大小与后一批次测试数混写，校准为「未单独留存」 |
| 评审基线 | `e4e5eaf`（评审 2026-12-23-01 时工作区） | 120,647 字节 | 83 / 83 Node 测试 | 仅离线逻辑/假 LiveAPI/假 mgraphics；评审发现 CR-01～CR-11 等 |
| 评审修复批次（离线） | `1c896e8` | 136,011 字节 | 108 / 108 Node 测试 | `npm test` 先重建再测；未 Live 加载 |
| Live 修复批次（当前） | `8b24b2b` + `bad5d6d`（基于 `1c896e8`） | 136,564 字节 | 110 / 110 Node 测试 | `npm test` 通过；`bad5d6d` 构建已加载并开窗；完整演奏日志取自其前一提交 `8b24b2b` 构建（136,362 字节），`bad5d6d` 仅改停播间隔统计口径与对应测试。仍非真机音频通过 |

## 3. 当前自动化与静态检查（`bad5d6d`）

| 编号 | 检查 | 结果 | 证据 |
| --- | --- | --- | --- |
| A01 | `npm test`（`tools/verify.mjs` 先重建） | 通过 | 生成 `build/core.bundle.js`、`build/ui.bundle.js`、`build/YL-Practice.maxpat`（126,545 字符）、`dist/YL-Practice.amxd` 136,564 字节与 `build/manifest.json` |
| A02 | `node --test test/*.test.js` | **110 / 110 通过** | 纯逻辑、LOM 网关/快照、假 Live Set 的 max-core VM 集成、假 mgraphics UI 点击/重绘、产物/清单结构；全部离线 |
| A03 | 产物结构/哈希清单 | 通过 | `.amxd` 为 `ampf(mmmm)` + `meta` + `ptch`；patchline 端点存在；窗子 patcher 显式含 `inlet`；`window size 80 70 1200 850`（left/top/right/bottom）；`build/manifest.json` 与当前输入/输出一致 |
| A04 | 过期产物识别 | 通过（前述 `/tmp` 副本） | 改 `src/core/policy.js` 后只跑 artifact 测试按预期失败，再 `node tools/verify.mjs` 自动重建全过；当前 110 条亦经此入口 |
| A05 | 评审回归 | 通过（离线） | `test/review-regressions.test.js` 11 条、`test/review-max-core.test.js` 8 条、`test/lom.test.js`、`test/practice-ui.test.js`、`test/artifact.test.js` |
| A06 | PERF-01 调用量对比 | 通过（离线模拟） | 5 轨/5 片段夹具：基线 `get_notes_extended` 5 次、枚举 clips 的轨 5 条 → 修复后 2 次、3 条（仅活动角色的未静音 MIDI 片段） |
| A07 | PERF-02 调度热路径对比 | 通过（离线模拟） | 5,000 目标 × 1,000 tick：888.4 ms → 4.2 ms（约 210×），触发数 1,999、输出字节 11,991 均一致；非 Live CPU |
| A08 | PERF-03 消息大小/解析对比 | 通过（离线模拟） | 旧逐帧 `ylsnap` 130,107 B → 新逐帧 827 B（−99.4%）；`ylchart` 129,314 B 仅变化时发；解析 0.689 → 0.0025 ms/次（Node 平均） |
| A09 | ENG-04 版本记录 | 已完成 | 基线 `e4e5eaf` → 修复 `1c896e8` → Live 窗口/标题修复 `8b24b2b` → 诊断间隔修复 `bad5d6d`；评审表逐项映射 |
| A10 | UI 模拟 | 通过（非渲染） | 空/错误/播放/循环/越界重绘不抛错；按钮命令；16 轨+长名分页 760×520 可访问全部非弹奏轨；`ylchart` 请求一次；标题元信息与循环/状态 chip 不重叠回归 |
| A11 | CR-07/CR-08 回归补充 | 通过（离线） | panic 后新起音/循环折返静默、重开只从新起音恢复、现场新输入原样转发；纯现场重复按/松逐条原样释放 |
| A12 | M0 diag 间隔基准回归 | 通过（离线） | 停播 239,000 ms 后起播，`songAvg/songMax` 不混入停播时长（<100 ms 断言） |

说明：A01–A12 均为离线。实际 Live 观察见 §4；没有把模拟结果写成真机通过。

## 4. Live 实测进度（2026-12-23，Live 12 Suite 12.4.3）

### 4.1 加载、窗口与界面（已实际执行）

1. Computer Use 获准操作 Live。通过浏览器 Places `Add Folder...` 选中项目 `dist`；为定位文件夹误把 `/Users/lee0110/Developer` 加为 `Developer`，并把项目 `dist` 加入 Places（均留在浏览器 Places，待清理）。原生文件夹对话框、AX 查询与截图在解锁期间正常。
2. 从浏览器双击 `dist/YL-Practice.amxd` 加载到 `1 MIDI` 轨（Track 1）。首次构建（136,011 B）Max 控制台红字 `patchcord inlet out of range: deleting patchcord`，`pcontrol → p 练琴窗` 被删、按钮无法开窗；**修 `8b24b2b`：子 patcher 增加显式 `[inlet]` + 回归测试**，重新加载后红字消失，仍有一条黄字 `device project: device patcher has no name!`（非阻断警告）。
3. 控制台出现 `[YL] core ready (v8 + LiveAPI, engine v0.3)`，证明 v8、`live.thisdevice → init`、`LiveAPI`、`[metro 5]` 与双 outlet 在真实 M4L 生效（V-M0-01 主路径通过；warn 见限制）。
4. 设备面板圆点按钮经 `pcontrol` 成功打开 `练琴窗`。第一版 `window size 80 70 1120 780` 按 Max 的 left/top/right/bottom 解释得到 1040×729（内容 1040×710），右侧按钮被裁切；**修 `8b24b2b`：`window size 80 70 1200 850`**，实际窗口 1120×799（内容 1120×780），布局完整。真实 v8ui 中文（PingFang）可读、49 键 C2–C6、角色行/按钮/诊断浮层可见。
5. 真实 UI 截图发现标题栏 `预览/目标` 元信息与 `循环/播放` chip 重叠；**修 `8b24b2b`**：在放置第二个 chip 后扣减宽度与间距，并补 mock 绘制坐标回归；新构建开窗截图确认三段互不覆盖。
6. 交互验证（真实鼠标坐标点击）：
   - 在 UI 点 `2-MIDI` 角色按钮，按钮变为 `2-MIDI: 左手谱`，状态条先显示「已配置谱面轨，但 Arrangement 里没有可用的 MIDI 目标」，随后读到我创建的 clip 后顶部 `目标 3/3`。
   - 在 `2 MIDI` Arrangement 轨道创建 1 小节 MIDI clip，并在 MIDI Note Editor 添加 3 个 C4 音符（Live 表示为 MIDI pitch 72）。轨道角色配置后快照读取到 3 个目标；UI 顶部 `目标 3/3`，暂停在起点附近时因目标在预览窗外不显示（正确）；播放到拍位约 7.655 时真实 UI 显示 `播放中`、节拍 7.655、C5 行三块蓝色目标下落及目标键描边。
   - 真实 UI 启用 `示范 开`；播放到目标后 Max 诊断累计：beat=8.955 时 `demo(on/off)=1/1 activeDemo=0`，beat=12.995 起 `demo(on/off)=3/3 activeDemo=0`；停止后 `activeDemo=0`，`events(on/off/cc/other)=0/0/0/0`。即 3 个示范起音/释放均已触发（实际声音见限制：Track 1 尚未加乐器/音频输出）。
7. 真实单实例性能观察（`8b24b2b`，4 轨、1 谱面轨、1 clip/3 音符、1 活动示范目标）：
   - `[metro 5]`：tickAvg ≈ **4.95–5.12 ms**，tickMax 常见 **22–32 ms**（`bad5d6d` 前垂测为单实例 idle 17–28 ms）；轮询节奏接近 5 ms。
   - `current_song_time` 在播放时更新约 **109–123 次 / 2 s**（≈55–61 Hz 量化），songAvg ≈ **16.3–18.5 ms**，songMax **36–52 ms**（相对拍位 LOM 的更新粒度）。
   - 单实例 LOM 快照耗时：idle/3 目标时 `snapshotMs ≈ 17–23 ms/次`；UI 诊断页显示 `LOM 快照 9–17 ms/次`（随缓存/负载浮动）。200 ms 刷新一次占主线程约 5–10%。**尚不足以宣称 CPU 性能达标，需同工程前后对比。**
   - 真机缺陷：长时间停播后起播首帧 `songAvg=7753.8 / songMax=239898`（把停播墙钟当 LOM 更新间隔）；**修 `bad5d6d`**：停播时重置节拍变化基准并补测试。最终构建 136,564 B 已重新加载并打开 UI（顶部 chip/画面正常）；修复后的长播放日志未再次采集，不能把前次日志当最终版本完整回归。
8. 测试事故与恢复（已向用户确认）：操作中曾把两台/重复设备留在 Track 1/2，Max 日志出现两套交替核心（同一时刻一份 targets=3、一份 targets=0 并报 liveNoteOff=3），Live 随后超过 1 分钟无响应（AX/截图超时）。用户批准强制退出；重启后选择不恢复崩溃 Set，新建干净 `Untitled`（2 MIDI + 2 Audio），只装一次设备并重新创建 3 音符 clip 后系统稳定。当前 Live 进程运行于新 `Untitled`，Track 1 装有最终构建，Track 2 有测试 clip；**该 Set 未保存**，关闭 Live 会丢弃这些测试数据；Places 的 `Developer`/`dist` 仍保留。

### 4.2 M0/M1 验收状态

| 编号/项 | 状态 | 实际结果 / 缺口 |
| --- | --- | --- |
| V-M0-01 加载/控制台/v8|v8ui|LiveAPI | **部分通过** | `.amxd` 可加载；核心 ready、UI 可开、真实 LOM 读到 3 目标；Max 控制台遗留黄字 patcher no name（非阻断），未见红字/运行错误 |
| V-M0-02 `midiin→v8→midiout` 真机直通/延迟 | **未通过（未执行）** | 未接 ASM49/未弹实际 MIDI 输入；不以 clip 示范路径代替直通测试；无真实音频输出/延迟数据 |
| V-M0-03 轮询粒度与抖动 | **部分通过（已采基线）** | 单实例数据见 §4.1-7；未测循环开启/高负载；无真机 CPU 对照；`bad5d6d` 后未重采完整长播放 |
| V-M0-04 浮窗打开/关闭/重开/缩放/中文 | **部分通过** | 开、关、重开均成功；关闭后核心继续（后续日志累计至更高拍位）；1120×780 中文与 49 键可见；未做手动拖拽缩放/重启后参数 |
| V-M0-05 LOM clip/notes/Loop/静音 | **部分通过** | 真实 Arrangement clip 3 个音符 pitch72 被读取为 3 目标；目标块随播放头显示；未验证 Clip Loop/静音/片段裁切/读取失败重试 |
| LIVE-02 T02–T09/T12/20 轮循环/CPU | **未执行** | 未加乐器、无 ASM49、无实际听感与命中判定日志；尚无 20 轮循环/定位/改谱/CPU 实测 |
| 评审 LIVE-01 / LIVE-02 复选框 | **保持未勾选** | 按 [review/AGENTS.md](../review/AGENTS.md) 第 3 条，部分验证/离线模拟不勾选；未改名 `-done` |

## 5. 仍待完成与限制

- **实际声音未验证**：Track 1 的 `MIDI To` 为 `No Output`，未加载钢琴音源/音频接口；示范 Note On/Off 仅从引擎计数、虚拟输出、UI 与日志确认，没有听感、ASM49 或真实延迟/CPU 数据。M1/M2 命中判定需真实现场输入（或明确的 MIDI 注入）才能验收。
- **性能**：单实例 200 ms 全量 LOM 快照 17–23 ms 与 tick 最长 20–32 ms 看起来可用但仍偏重；`bad5d6d` 只修诊断统计，不冒充 PERF-01～03 完成。后续可在同一 Live 工程做优化前后对照（减少 LiveAPI 构造/缓存命中、按观察脏标记刷新、降频或分层）。
- **功能范围**：M0/M1 代码骨架+最简界面可运行；M2 完整命中反馈/评分/伴弹/主题、M3 `live.*` 持久化/跨 Set 轨道身份恢复/待确认提示均未实现或未验收。
- **残留**：Live 当前 `Untitled` 含测试 clip/设备未保存；浏览器 Places 留 `Developer` 与 `dist`；测试日志/截图保存在 `/tmp/yl_*`（临时）。下次测试需保持只装一台设备，避免重复核心导致重载/卡顿。
- 评审 CR-01～CR-11 均有离线回归；这次 Live 只补充了部分真机路径证据，不满足全部勾选条件，评审文档未改名。

## 6. 下一步（继续同一目标）

1. 保持单一设备：Track 1 放 YL-Practice（最终构建已装），Track 2 为左手谱 clip；重新在 UI 点 `2-MIDI: 左手谱`、`示范 开`，播放验证 `bad5d6d` 日志首帧间隔正常、循环开启/关闭、暂停/定位、panic 真机按钮与 UI 状态。
2. 在 Track 1 的设备后加入可用内置钢琴音源并接到 Main，接 ASM49 或明确用键盘 MIDI 输入，补 V-M0-02 直通延迟、LIVE-02；再把测试素材导入多轨工程验证角色与分页。
3. 按需清理 `Developer`/`dist` Places；保存/关闭测试 Set 前确认不需要其中临时 clip。
4. 继续 PRD 的 M2/M3 功能，再补评测/验收；在此之前不把目标标为 complete。
