# M4L 练琴设备设计文档

版本 0.1 · 2026-12-23 · 依据 [PRD](./PRD.md) v0.2

> 状态：架构已定。M0 设备与胶水已构建，M1/M2 纯逻辑（手部策略、Arrangement 目标索引、示范调度、判定、视图模型）与 LOM 只读快照/网关已完成并通过 Node 单测；`max-core.js` 已改接 `PracticeEngine`（v0.2），`practice-ui.js` 已写 M1 瀑布/49 键/循环预览/最简控制界面，但**全部尚未在 Live 内运行验证**（桌面控制授权阻塞）；设置持久化（M3）未实现。在 Live 实测前不算里程碑通过。标注「M0 验证」的事项在实测后回填结论；若与本文假设不符，先改设计再写对应功能。

## 1. 范围与已确认决策

目标不变：一台 Max for Live **MIDI Effect**（`.amxd`），装在弹奏轨设备链首位，只读 Live Arrangement 谱面轨，负责练琴窗、示范与反馈；不改任何 clip、不改路由、不自动静音/独奏。

已确认的产品规则（PRD v0.2）：

- **同音重叠方案 B**：示范与现场输入同通道同音高重叠时按来源计数；任一来源释放只减计数，计数归零才向 `midiout` 发 Note Off。该重叠期间现场 Note Off 允许延后，是「现场输入原样转发」的唯一例外。
- 设计默认（随 B 一并确认）：
  - 命中/早晚判定只在 Live 播放中进行；暂停、停止只显示谱面与实按层。
  - 判定候选是 Arrangement 实际回放语义产生的目标出现（含真实循环的每一轮）；循环预览里多画出的未来轮次不参与判定、不发声。
  - 延迟校准正值 = 现场起音听起来比目标**偏晚**；判定用 `偏差 = 实测偏差 − 校准值`。
  - P0 示范音固定发 **MIDI 通道 1**（0 基序号 0）；现场输入通道原样。
  - 播放恢复或定位到正好等于某起音位置时，该起音触发；已进行中的长音不补触发；Live loop 区间保持 `[左, 右)`。
  - 每个目标出现最多命中一次；已命中的长音保持持续光效直到松键或该目标结束。

## 2. 总体架构

```text
                       ┌──────────────────── 主 patcher（设备本体） ────────────────────┐
midiin（原始字节流） ──>│ v8 practice-core                                                  │
                       │   ├─ MidiStreamParser     字节流 → 完整 MIDI 消息 → 逐字节输出     │─> midiout
                       │   ├─ MidiArbiter          现场/示范来源计数、Note Off 仲裁、panic │
                       │   ├─ TransportTracker     轮询 LOM 拍位/BPM/播放/循环              │
                       │   ├─ ScoreIndex (M1+)     谱面快照 → 只读目标索引                  │
                       │   ├─ DemoScheduler (M1+)  目标起止、策略切换、循环折返、定位释放   │
                       │   └─ Judge (M2+)          命中/早晚/校准/持续光效                  │
                       └───────────────┬───────────────────────────────▲──────────────────┘
                                       │ outlet1: ylsnap <json>        │ inlet (后续): 窗口命令
                                  [s ---yl_ui]                    [r ---yl_cmd]
                                       │                               │
                       ┌───────────────▼──── 浮动子 patcher「练琴窗」────┴──────────────────┐
                       │ [r ---yl_ui] → v8ui（自绘：瀑布、49 键、状态、设置、诊断）→ [s ---yl_cmd] │
                       │ [thispatcher] ← window flags float, grow; window size …; window exec      │
                       └───────────────────────────────────────────────────────────────────────┘
设备面板（主 patcher presentation）：紧凑；常用开关 + 「打开练琴窗」按钮 → [pcontrol] → 子 patcher
```

- **单一逻辑源**：计时、LOM、谱面索引、示范调度、MIDI 仲裁、判定全部在主 patcher 的 `v8` 核心；浮窗只是显示与输入层，可随时关闭/重开，不持有权威状态。
- **嵌入源码**：核心用 `v8 @embed 1`、界面用 `v8ui` 的 `textfile` 嵌入，最终 `.amxd` 自包含，不依赖外部 `.js` 文件、Node for Max、第三方 external 或网络。`v8/v8ui` 随 Live 12 Suite 附带的 Max 9.1.4 提供（M0 验证在 M4L 运行时可用）。
- **实例内命名**：所有 `s`/`r` 用 `---` 前缀（如 `---yl_ui`），由 Max 自动加设备实例唯一前缀，不占用全局裸名。
- **不触碰 Live 的写接口**：核心只读 LOM 的 getter/observer 与自己的设备参数；不调用任何 LOM setter、不访问 clip 写入方法。

### 2.1 文件与工程结构

```text
docs/
  PRD.md            产品需求（v0.2）
  design.md         本文件
  verification.md   M0 起逐里程碑的实测记录（环境、步骤、数据、未验证项）
  README.md         安装/搭建/校准/已知限制（M3 定稿，随里程碑补）
src/
  core/engine.js    纯逻辑：MIDI 字节流解析、来源计数仲裁、后续索引/调度/判定（无 Max 依赖，可 Node 单测）
  core/policy.js    手部策略/伴弹/默认设置的纯函数（PRD 5.5.2 表）
  core/score.js     Arrangement clip 裁切/循环展开 → 只读目标索引
  core/scheduler.js 示范/伴弹调度（播放/暂停/定位/循环折返/策略切换/谱面同步）
  core/judge.js     命中/早晚/校准判定（每目标最多命中一次）
  core/practice-engine.js 内存状态机：把以上纯模块 + 仲裁器编排为设备逻辑
  core/view-model.js 练琴窗纯视图模型：49 键几何、瀑布音块、循环预览、越界提示
  core/lom-snapshot.js 只读 LOM 网关接口 → Arrangement 快照（纯逻辑，可假网关单测）
  core/lom-gateway.js  LiveAPI 网关实现（get/getstring/getcount/get_notes_extended 只读）
  core/max-core.js  Max 胶水：v8 消息入口、LiveAPI 读取、节拍轮询、UI 快照输出
  ui/practice-ui.js v8ui 绘制与鼠标交互（浮窗）
tools/
  build.mjs         零依赖构建：拼接源码 → 生成 build/YL-Practice.maxpat → 打包 dist/YL-Practice.amxd
test/
  engine.test.mjs   纯逻辑单测（node --test）
dist/
  YL-Practice.amxd  交付物（生成物）
```

- 文本源码是可维护的唯一来源，`.amxd` 由 `node tools/build.mjs` 重建；`build/*.maxpat` 可被 Max 9 打开检查。
- 设备显示名 **YL 练琴**，文件名 `YL-Practice.amxd`（ASCII 路径，避免浏览器/构建对中文路径的差异）。

## 3. 关键设计

### 3.1 MIDI 字节流与转发

- M4L 的 `midiin` 输出**单个原始字节**（无消息边界），所以核心必须做完整流重组，才能按消息做 Note Off 仲裁：
  - 通道消息 0x8n/0x9n/0xAn/0xBn/0xEn（2 数据字节）、0xCn/0xDn（1 数据字节）；
  - 运行状态（Running Status）、System Common 0xF0–0xF7、SysEx、单字节 Real-time 0xF8–0xFF（可插在其它消息中且不破坏解析状态）；
  - 未知/孤立字节按原样透传并计数，不吞数据、不崩溃。
- 核心逐字节写 `outlet(0, byte)` → `midiout`；消息完成后立即转发，不额外合批。非 Noted Off 或无需仲裁的消息不等待。演示音符通过同一 `midiout` 注入，保证与现场输入共享音源与通道语义。
- **M0 验证**：`midiin → v8 → midiout` 逐字节转发的实际听感/事件完整性、与直连模板相比的额外延迟。若字节转发存在兼容问题，回退为 `midiout` 列表消息并记录。

### 3.2 来源计数（方案 B）实现模型

对每个 `(channel, pitch)` 维护 `{liveHeld: boolean, demo: 非负整数}`（评审 CR-08 后纯现场不再按重复按键计数）：

- 现场 Note On（力度 > 0）：`liveHeld = true`，原样转发全部字节（即使 demo 已在响，仍重触发 Note On）。
- 现场 Note Off（0x8n 或力度 0 的 Note On）：**只要 `demo === 0`（无示范重叠）就立即原样转发该条释放消息及其原始力度**，并置 `liveHeld = false`；纯现场同音重复按下/松开也不吞消息。仅当 `demo > 0` 时才暂缓该现场释放（不发送）。
- 示范 Note On（设备调度触发）：`demo++`，设备经 `outlet(0)` 发 `0x90|ch, pitch, vel`。同一 `(ch,pitch)` 的多个示范来源都计增，互不截断；不承诺独立音色/力度。
- 示范 Note Off：`demo = max(0, demo−1)`；仅当 `!liveHeld && demo === 0` 才发 `0x80|ch, pitch, 0`，否则不发。
- 两侧都无按住来源后删除表项。panic：先同时关闭示范与伴弹开关（`demoOn = false`, `accompanyOn = false`，直到用户主动重开），再对每个 `demo > 0` 的键发 `0x80|ch,pitch,0`，清空所有计数与活动表、实按层；现场后续新输入恢复前保持静默自动演奏，已按住的键不再被设备视为来源。
- **实物按层**另记实际收到的现场按键（按下即亮、松开即灭，不含示范/伴奏/踏板）：与 `liveHeld` 同源，但显示层不因示范释放被抑制。
- 通道默认：示范音通道 1；现场按原通道。

### 3.3 时间、轮询与调度

- 时间坐标只用 Live Arrangement 拍位（`live_set.current_song_time`，四分音符拍）。LOM 读取全部经 v8 内 `LiveAPI` 同步 getter，由 Max 调度器的 `[metro 5]` 节拍触发（M0 实测刷新粒度后决定是否调整周期，优先保证 MIDI 处理不被重活阻塞）。
- 每次轮询读 Song 的 `current_song_time`、`tempo`、`is_playing`、`loop`、`loop_start`、**`loop_length`**（Song 没有 `loop_end`；右边界 = `loop_start + loop_length`）；`loop_end` 仅属于 Clip 属性。只在轮询线程读取缓存，MIDI 回调不直接查询 LOM。
- **显示/判定位置**：M0 直接显示 LOM 最近值；M1 起可在两次 LOM 更新间用单调时钟本地外推做平滑，但每次 LOM 更新必须归位到真实拍位，不累计漂移；BPM 变化只影响毫秒↔拍换算，不改变拍位坐标。
- **示范调度**（评审 CR-04/CR-05 修订）：
  - 每个目标有 `onsetBeat`、`endBeat`、`pitch`、`velocity`、`role`、来源身份。
  - 停止后起播：正常原位恢复含恰好等于暂停位置的起音；若停止期间被换位置起播，以实际起播位置窗口为准，不补跨越长音；向上次停在 8 后直接 0 起播仍触发首音。
  - Live loop `[loop_start, loop_start+loop_length)`：仅当播放中拍位向后且新拍位位于循环左边界容差内、且来自接近循环右边界的位置时判定为真实折返；折返先释放上一轮全部活动示范音，再只处理 `[loop_start, 当前拍位]` 内的有效起音（不包含循环右边界，3.995 不误触发）。循环首音在连续采样/重复同拍下只触发一次。其它后退/前跳为手动定位：释放全部活动音，只接受当前样本拍位及之后的起音，不追补已越过起音。现场长按保护由 3.2 仲裁保证。
  - 不依赖窗口帧；窗口关闭时调度照常运行。
- MIDI 判定时刻用单调墙面时钟（`performance.now()`/`Date.now()`，M0 确认精度）；偏差 = 现场起音到达时的歌曲拍位换算 ms − 目标起音拍位换算 ms。阈值按当前 BPM 从 ms 换算，校准值随即时设置生效。判定候选必须与调度/显示使用同一 Arrangement loop 有效边界：循环启用且播放头在循环内时只考虑 `[loop_start, loop_start+loop_length)` 内的起音（右边界开区间，循环外/右边界目标不命中）；下一轮折返重置命中状态后可再次命中；纯视觉预览副本不进入判定。

### 3.4 谱面读取与角色（M1+）

- 通过 `LiveAPI` 从 `live_set` 遍历 tracks；只读 `arrangement_clips`（不读 Session clip slots）。每条 clip 取 `start_time`、`end_time`、`start_marker`、`end_marker`、`looping`、`loop_start`、`loop_end`、`muted`、notes 等（以 M0/M1 在 12.4.3 实测可用的属性为准）。
- 性能范围（PERF-01）：只为角色是 left/right/unsplit 的活动轨道枚举 clips；静音片段与非 MIDI 片段不调用 `get_notes_extended`；不参与/未注册轨道不读取 clips/音符。
- 错误与恢复（CR-09）：`get_notes_extended` 抛错/非法结果必须抛错并记录 `{path, scope, trackKey, clipKey, error}`，合法 `{"notes":[]}` 才算空谱。快照区分成功、合法空谱、部分失败、整体失败；短暂失败提示并保留上次有效索引/显示；失败持续超过宽限（1,000 ms）释放示范并暂停自动演奏（保留现场输入），恢复后应用新快照并恢复自动演奏；合法清空可正常同步为空。
- 有效目标 = clip 时间线位置 + 标记/裁切 + 片段 Loop 展开 + 片段/音符静音过滤 + 起止拍；不含移调/量化/概率随机。结果存为按起音排序的只读数组，不写回任何 clip。
- 角色映射：会话内只按唯一对象 ID（`track.key` = LiveAPI id）绑定，禁止名称/索引回退或跨键空间碰撞（CR-06）；重排/重名仍按 ID 跟随，身份丢失时不静默换轨。跨 Set 恢复用持久化记录与当前对象 ID 分开处理（M3，待实现）；无法可靠对应时显示「待确认 / 缺失」，弹奏轨自身不允许被指定为谱面轨。
- 谱面同步：轮询/观察触发脏标记后重建索引；结果带 generation 号，UI 与调度只读最新 generation；活动示范与索引不一致时按旧/新目标边界释放，避免幽灵音（M1 实测同步延迟）。
- 手部策略、伴弹、未分手提示按 PRD 5.5.2 的表实现为纯函数，M2 单测穷举组合。

### 3.5 判定与反馈（M2）

- 纯函数：输入现场起音（pitch、到达拍位/ms）、当前模式允许的目标出现列表、阈值与校准，输出 `hit / early / late / none` 与目标 id；同一目标最多命中一次；最近同音高目标按绝对时间差最小；命中长音保持状态直至松键或目标结束；不判漏弹、不评分。
- 反馈可整体关闭；关闭后实按层、谱面、示范仍工作。

### 3.6 界面（v8ui 自绘）

- 设备面板：紧凑，只放标题、常用开关（示范/手部模式/反馈，M1 起）与「打开练琴窗」按钮（M0 先放占位最小按钮，M3 按 `live.*` 规范完善外观与主题）。
- 练琴窗：`[pcontrol]` 打开子 patcher 的独立窗口，子 patcher 内 `[thispatcher]` 设置 `window flags float, grow` 与初始大小（约 1120×780）；窗口可缩放；关闭窗口不销毁核心状态，重开沿用。
- v8ui `paint()` 根据当前 `mgraphics.size` 自适应布局；颜色采用可读的深/浅底与角色色（左蓝、右橙、未分灰 + `L`/`R`/无标识），M1 起按 Live 主题做适配。
- 窗口只通过带选择器的消息与核心通信：`ylchart <json>` 仅在可见目标/手部策略变化时发送完整目标清单；逐帧 `ylsnap <json>` 只带状态/计数/设置/track 元数据与 `chartGen`（PERF-03）；界面缺图（代次不一致）时按代次一次性请求 `cmd chart`。无阻塞式对话框；状态文案不阻塞操作。
- 多轨角色列表分页（CR-10）：按可用宽度分页并在页内截断长轨道名，提供上一页/下一页与页码；所有非弹奏轨在各页可点击，弹奏轨始终禁用角色按钮。

### 3.7 设置与持久化（M3 定稿，M0/M1 先内存默认值）

- 首次加载默认：双手、示范关、伴弹关、预览 8 拍、低键 36、反馈开、命中 ±40 ms、早晚 ±150 ms、校准 0 ms。加载不自动发声、不自动示范。
- 主开关优先用 Live 原生 `live.*` 参数（长名/短名/中文说明齐全），随 Set 保存与召回，用户直接操作不产生异常 Undo。窗口内自绘设置通过同步层驱动；对仅内部更新的 `live.*` 参数按 M4L 指南处理可见性，避免自动化/Undo 污染（M3 实测）。
- 结构化数据（角色映射、轨道身份）使用注册到 Live 参数系统的隐藏存储（`pattr` Stored Only 或等价已验证方案），只在用户操作时更新；M3 实测保存/重开/另存/克隆/撤销表现。任何持久化方案若不能满足 T10，先改设计。
- 不持久化：当前亮键、当前示范活动音、播放瞬间状态、诊断日志、最近事件计数（诊断页仅内存）。重开 Set 若保存时示范为关，仍为关；不因旧状态自动发声。

### 3.8 诊断

- 浮窗诊断页（M0 起可见，默认收起）：显示 Live 拍位、BPM、播放状态、循环区间、最近现场起音偏差、阈值/校准、事件计数、轮询 tick 频率与 LOM 更新统计、实按音名等。
- M0 为便于采集数据，核心在 Max 控制台每约 2 秒打印一行 `[YL] M0 diag …`（非错误信息，最终 M3 移除或改为静默）；所有诊断不落盘、不联网。

## 4. 构建与运行

- 构建：`node tools/build.mjs`（零第三方依赖）。产物（含新鲜度清单 `build/manifest.json`，绑定输入与输出哈希）：
  - `dist/YL-Practice.amxd`：Live 拖入设备链即可加载，自包含。
  - `build/YL-Practice.maxpat` / `build/core.bundle.js` / `build/ui.bundle.js`：可读源码、调试用。
- `.amxd` 格式：`ampf`(4 字节 "mmmm" 类型，MIDI Effect) + `meta`(4 字节) + `ptch`(UTF-8 patcher JSON + NUL)，小端长度字段。M0 先验证 Live 12.4.3 能加载与保存后回写状态。
- 测试：统一入口 `npm test`（`node tools/verify.mjs`：先重建并写清单，再跑 `test/*.test.js`）；直接 `node --test` 时产物测试会校清单哈希并提示过期。验收 T01–T13 的 Live 操作与真机项记录在 `docs/01-m4l-practice-device/verification.md`。虚拟输入只覆盖事件路径，手感/延迟以 ASM49 + 实际音源 + 实际缓冲区手测为准。

## 5. M0 范围与验证项

M0 交付：工程骨架 + 构建脚本；可加载 `.amxd`；`midiin → v8 → midiout` 字节直通；浮动练琴窗骨架（可缩放、显示持续诊断）；LOM 读拍位、BPM、播放状态、循环区间；诊断输出与一次刷新粒度/基线延迟记录。

M0 必须实测并回填「结论」的假设：

1. Live 12.4.3 + 随附 Max 9.1.4 能加载本构建脚本生成的 `.amxd`，Max 控制台无错误；`v8`/`v8ui` 在 M4L 运行时可用且 `LiveAPI` 可读取 `live_set`。
2. `midiin` 原始字节经 v8 逐字节重新输出到 `midiout` 的完整性（Note On/Off、CC、弯音、触后、SysEx、运行状态）与相对直连模板的额外延迟。
3. `[metro 5]` 轮询 `current_song_time` 的实际回调节奏、拍位变化的最小步进与抖动；据此确定 M1 的调度周期与插值策略。
4. `[pcontrol]` + 子 patcher `thispatcher` 的浮窗可正常打开/关闭/重开/缩放，关闭窗口不停止核心轮询与 MIDI 转发；中文文案可渲染。
5. LOM 读取 Arrangement clips 的属性可用性与循环/静音语义（M0 做最小读取自检，细节在 M1 用测试素材复核）。

以上未验证前，不进入 M1 的正式功能开发；M0 结果写入 `docs/01-m4l-practice-device/verification.md`。
