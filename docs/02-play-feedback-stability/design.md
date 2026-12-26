# YL 练琴 PRD2 设计文档（v0.2）

> 依据 [PRD2](./PRD2.md) 与 [旧 PRD](../01-m4l-practice-device/PRD.md) 的适用条款。目标环境：macOS Apple Silicon、Ableton Live 12 Suite 12.4.3、随附 Max 9.1.4、ASM49。
>
> **验证状态**：离线模块/VM 集成/构建产物回归已通过，见 [verification.md](./verification.md)。本轮执行环境无法获得 macOS「辅助功能 / 屏幕录制」权限，Live/Max 真机探针和浮窗截图未能执行；因此 `pattrstorage` Blob、`Dict` 跨实例共享、`live.text` 面板、`pclose`/窗口通知与实机性能仍属**待真机验收**，设计与文档不把它写成已通过。

## 1. 结构与职责

仍是单台自包含 MIDI Effect（`dist/YL-Practice.amxd`），主 patcher 内嵌 v8 核心，浮窗子 patcher 内嵌 v8ui。无第三方依赖、无网络、只读 Arrangement 谱面；不改 Live 路由、静音或 clip。

```text
midiin ──┬─> max-core (v8, 5 outlets) ──outlet0────────────> midiout
         │      ├ engine / target-index / score-sync
         │      ├ runtime-guard / transport polling
         │      ├ persistence adapter (YL1.base64url)
         │      ├ outlet1: ylsnap / ylwin / yltracks / yldiag → s ---yl_ui
         │      ├ outlet2: start/stop/interval → metro 5 → bang → core
         │      ├ outlet3: encoded state → pattr → pattrstorage Blob (Live Set)
         │      └ outlet4: ylRoute/ylDemo/ylOpen → live.comment / live.text / pcontrol
         │
         └─ 浮窗 v8ui：ylsnap/ylwin/yltracks/yldiag → paint；cmd uiHello/uiAck/set/applyRoles/... → r ---yl_cmd → core
```

| 文件 | 职责 |
| --- | --- |
| `src/core/max-core.js` | Max v8 胶水：运行资格、传输轮询、读数批次驱动、UI 流控、持久化/角色适配、设备面板输出。 |
| `src/core/runtime-guard.js` | 纯逻辑运行资格租约：active/duplicate/unavailable，可注入共享存储与时钟。 |
| `src/core/score-sync.js` | 增量只读 LOM 同步：自适应分批预算、普通轮询不挡发布、元数据去抖、谱面/轨道清单/身份三份签名、一次性候选扫描与证据冻结。 |
| `src/core/score.js` | Arrangement 片段裁切/循环展开为只读目标（沿用 v0.1）。 |
| `src/core/target-index.js` | 不可变目标索引：起音二分、音高桶、最大结束拍线段树；`queryOverlaps/queryPitchRange/queryDisplay`，支持经过区 `pastBeats` 与循环前后视觉副本；负轮副本也只扫描与窗口相交的循环区。 |
| `src/core/practice-engine.js` | 纯状态机：MIDI 透传/来源仲裁、示范调度、窗口候选判定、逐键反馈/view、自动演奏闸门。 |
| `src/core/judge.js` | 命中/早晚/校准与 occurrence 消费记录；软提前/软补按不命中。 |
| `src/core/scheduler.js` | 示范/伴弹调度：长间隔保护、真实折返、定位/恢复、活跃声部同步、来源计数。 |
| `src/core/policy.js`、`settings-state.js` | 设置归一与持久状态/轨道结构指纹/唯一匹配。 |
| `src/core/view-model.js`、`src/ui/practice-ui.js` | 新版练琴窗纯几何/绘制；不计算 MIDI 或权威判定；按窗口目标数组绘制。 |
| `src/core/lom-gateway.js`、`lom-snapshot.js` | LiveAPI 只读封装与旧快照适配（其它旧回归仍沿用）。 |
| `tools/build.mjs`、`tools/bench.mjs` | 自包含构建；50k 目标离线查询基准。 |

## 2. 宿主安全层

### 2.1 运行资格（PRD2 §06）

- 设备脚本加载即创建 `PracticeEngine`，MIDI `msg_int` 不检查运行资格，逐字节直通；Parser/Arbiter 仍按来源计数工作。
- `init` 仅在设备左 bang（加载/重新启用）或用户显式重试时执行。用 `live_set` LiveAPI 的运行时对象 ID 作为 Set 作用域键，`RuntimeGuard` 在同一 Max 进程的命名 `Dict('yl_practice_runtime_v1')` 中保存 `owner/hb`。
- 只有 `active` 才创建 gateway/scoreSync、启用 metro、读谱、调度、接收 UI 帧；`duplicate` 只发一次静态面板文字「练琴已在其他设备运行」并保持 MIDI 直通；`unavailable` 显示「练琴暂不可用」，点击主按钮可重试。
- 占用租约 1500 ms，active 设备每 250 ms 在同一次 `bang` 中续租；没有额外 timer。续租发现 owner 被替换时立刻撤销本机 active、释放自动音、停止 timer，不自动夺回。
- `live.thisdevice` 中/右 outlet 经 `select 0 1` 生成 `hostActive 0/1`；`closebang` 生成 `hostClose`；原生面板打开按钮经 `openRequest`。停用/移除释放自己的记录，剩余副本不自动接管；用户点击其主按钮/重新启用/重载时才重新 `claim`。
- 共享存储不可用、Set 身份缺失、写后读回为空/失败都归 `unavailable`；只有读回 owner 明确属于另一台设备才归 `duplicate`，不会在不确定时启动第二套任务。
- **待真机验证**：命名 `Dict` 在 M4L 多设备间的共享范围；`live_set.id` 在新 Set/重开后是否唯一；`closebang`、`live.thisdevice` 中/右 outlet 在停用、删除、Set 关闭时的实际触发顺序；`pattrstorage` Blob 的实际存取。若命名 Dict 被证明不共享，回退方向是显式 Max `dict` 对象 + 独立设备帮助探针，不得用全局变量冒充已验证。

### 2.2 传输轮询（E1 / P02）

- 传输属性分读，费率分开：
  - `is_playing`：停播/播放均最多每 20 ms 一次；force 起始读取时随整套属性读一次。
  - 播放中：`current_song_time` 每 tick（心跳 5 ms）；`tempo` 每 50 ms；`loop`、`loop_start`、`loop_length` 每 50 ms。
  - 停播且窗口租约有效：每 250 ms 读一次拍位/速度/循环用于定位与设置页。
  - 停播且窗口关闭：只做 20 ms 的 `is_playing` 检查；UI 打开或用户显式刷新时 force 一次全量。
- 不读不存在的 Song `loop_end`；右边界永远 `loop_start + loop_length`。
- 任一读取失败立即 `engine.transportLost()`：释放设备自动音、保留现场按住来源（仲裁计数）、丢弃播放位置连续性、停止自动调度；设备停用/失去资格后重新取得资格也要等下一次起播才恢复示范。
- 传输持续失败按 100 ms → 200 → 400 → 800 → 1000 ms 退避（上限 1 s），不是每个心跳重读；恢复成功立即清零退避。传输恢复后首样本只接受当前位置/极小检测窗内的新起音，不补发中断期间内容。
- `metro` 不再由 `loadbang` 启动；核心通过 outlet2 发 `interval 5|20`、`start/stop`。无资格/停用时没有 timer。windows/失焦不使用近似推断：音频调度始终看真实 `is_playing`，视觉帧只由 UI ack 租约控制。

实测（离线假 Live，E1 两轨一片段一音符，停播 10 s，每 5 ms `bang`、窗口关闭）：传输属性读取 **500**（v0.1 为 12,000；目标 ≤1,200），单片段 notes 核对 **5 次**，发布 **0 次**，UI 帧 **0**、索引重建 0。

### 2.3 增量谱面同步（E1 / P07）

- `ScoreSync` 每次 sync 重读轨道/片段元数据（轨名、`has_midi_input`、clip 九个时间/开关属性、对象 ID）；已提交片段元数据变化做 300 ms 去抖：连续拖动期间继续用旧谱面，稳定满 300 ms 后才提交并立即重读该片段 notes。新建片段、新参与轨立即读；只改片段索引/路径不重读 notes。
- notes 内容没有可靠通知，按轮询核对：播放中视窗/活动 clip 约 300 ms，其它活动 clip 约 1900 ms，停播一律 1900 ms；窗口关闭停播时由核心约 1950 ms 驱动一次（保证 ≤2 s）。可核查字段：note id、pitch、start_time、duration、velocity、mute、probability、velocity_deviation、release_velocity、增删/撤销。每轮 notes 预算默认自适应，按参与片段数和调用节奏计算并限制在 2–24；`maxNotesReadsPerRound` 仅保留显式覆盖/测试能力，核心不再固定传 2。
- 发布门只等“仍待强制读取（new/edited/失败重试）的片段清空且无未解决读取错误”；普通到期片段留到后续轮次，不阻塞其他已变化内容发布。读不完或失败时 `complete=false`，保留上一有效版本，不发布半成品。
- 仅活动角色轨进入 engine 谱面索引；轨道清单、身份指纹输入、完整快照分别用 tracks/identity/state 签名判断变化。`changed` 只在谱面语义（活动目标音符的 pitch/start/duration/velocity/mute 等，不含概率/轨名/note_id）变化时增版本；无关改名、候选轨编辑只刷新轨道列表或身份。`engine.setPublishedIndex` 从完整 snapshot 唯一一次构造目标数组与显示索引，ScoreSync 不再构造无人使用的 index；`DemoScheduler` 验证已有序后直接复用该数组。
- 持久身份恢复与未决确认：候选扫描成功一轮后自动清空一次性候选键；已读候选 clips/notes 作为冻结证据保留供 `reconcile`，不再读/轮询，也不会因自动清键误把 ambiguous 降为 missing。核心仅在身份变化、轨道清单变化、打开设置或显式刷新时请求下一次有界核对，不在每次完整发布后重新加键。真正失活的角色或不再可用的轨仍清空缓存。
- 读失败保留最后有效 version/snapshot；核心在首个错误时显示「同步暂停 · 重试」，持续 ≥1 s 暂停自动演奏并释放自动音；恢复后等整个批次完整才一次发布（`version++`），旧匹配失效，活动声部按 target id 同步释放/更新。读取失败约 300 ms 重试，未完成批次约 100 ms 继续。
- 新音频 edits 的离线代理（最新专项测试计时见验证记录）：同数量改音高在 120 BPM 播放中通常数百毫秒发布新版本；静音/增删同理按轮询上限 ≤2 s（另加心跳粒度）。拖动元数据变化要再加 300 ms 稳定等待。

### 2.4 长间隔、定位与折返（E2 / §07.3）

- 默认保护阈值 `gapMs=100`。播放中相邻调度样本墙钟间隔 >100 ms 即 `jumpKind='gap'`：先释放所有设备自动声部；`lowerBound=upperBound=当前拍位`，不枚举中断期间的起音。E2 的 32 个过期短音全部跳过，只在 10.25 拍起音一次未来目标。
- 停顿/暂停恢复：若从停播位置向前且间隔 ≤阈值，按原位恢复，允许极小检测余量（≤50% 保护窗，且 cap 0.25 拍）以覆盖 20 ms `is_playing` 轮询延迟；停在 8 后从 0 起播时，回溯最多该检测余量，让首音 0 仍触发一次；跳到长音中段不会补发。
- 真实 Arrangement loop 折返（左闭右开 `[start,end)`）继续先释放上一轮、再触发新轮 `[start, beat]` 内尚未结束的起音；短间隔折返桥接在 `wrapTolerance` 内；超过 100 ms 或 delta 超预期则按 gap/定位处理，不把多轮循环补发。
- 判定 occurrence 键包含循环周期：`targetId@绝对周期`（`loopCycle + r`）；提前命中下一轮首音利用绝对轮次键在折返后仍视为已消费；真实新轮才会得到新键。定位/手部/谱面/循环范围变化清理旧匹配和提示，不清现场键。

### 2.5 关窗、停播、后台与返回（§07.1）

- UI 传输为**拉租约**：v8ui 在首次 `paint`、或停绘 >250 ms 后下次 `paint` 发 `uiHello`；核心在计时器里只发一帧最新状态（`ylsnap`，先发匹配 `ylwin`），UI 真正 `paint` 完成后带 `seq` 发 `uiAck`；核心收到 ack 后才发下一帧。
- `hello` 给一次性宽限，但发帧后租约收紧为约 280 ms；无 ack 时不排队、不新发；旧 pending 仅保留一份，重开时清掉并拉取最新。
- 关窗/停播无 `hello`/ack 时不推帧、不发谱；播放中且窗口关闭时调度继续（示范/伴弹不受影响）；停播时若 UI 已 ack，松手余光/淡出由核心额外推进最多 1.1 s 的少量状态帧，然后停止。
- Live 在后台：音频调度只看真实 `is_playing`，不会因失焦急停；若 OS 停止 paint 则 ack 租约自然过期，无 UI 队列增长；若仍能 paint 则继续（无法可靠判断时使用有限队列 + 过期丢弃的合规回退）。重开/返回前先强制取一次传输，再做一次元数据同步；不强制重读 notes，音符仍按轮询节奏，首帧使用当前拍位/实按/窗口。
- 核心不调用 panic/急停于前后台切换。

## 3. 演奏反馈与判定（§05）

### 3.1 三个独立事实

- **实按**：`MidiArbiter.liveHeld` 以 `(channel,pitch)` 管理，展示层按 pitch 去重；Note Off 或 vel0 Note On 熄灭；踏板 CC 不延长亮键。示范/伴弹只增加 `demo` 来源，不进入实按。示范晚于现场同音触发时 Arbiter 不截断现场，现场先松则保留延后至最后来源释放。
- **起音与节奏**：每次现场攻击以 `atMs` 输入；`PracticeEngine` 用当时宿主拍位估计（`transport.beat + elapsed*bpm/60000`，只用于判定，不用绘制时间）在 `visibleIndex` 的窗口候选上判定。每键只保留一个最新 `onset` 事件，带 `seq,pitch,kind,accent,t,targetId,occurrenceKey`。无匹配/过期会移除该键旧事件；UI 以快照 onsets 列表为权威，缺键即清、seq 变化即覆盖。事件在核心有界保留 960 ms，UI 620 ms 清晰 + 320 ms 淡出，菱形/折线短闪与 340 ms 扩散由 UI 墙钟驱动。
- **持续重合**：核心每次快照用 `visibleIndex.queryOverlaps` 和当前 live pitch 集合、宿主拍位、循环边界计算 `sustains[{key,targetId,pitch,role,onsetBeat,endBeat}]`，循环前已由示范按住的长音由 `scheduler.getActiveVoices` 作为窗口 carry 纳入；松手或目标结束任一先到即从列表消失。core 将 occurrence/sustain 拍位统一取 5 位；UI 对 sustain/trail 的 base id 与 onset/end 用 1e-4 容差匹配当前块，避免三连音等位置丢白边/扫光/余光，同时不串下一同音。松手后只对旧记录做 520 ms 余光；发 `uiHello`、停绘超过 250 ms 或相邻快照墙钟/采样时间差超过 400 ms 时先清旧 sustain/trails/onsets，防止重开闪假余光。停播时仍按当前离线拍位显示持续重合；播放暂停不阻断此静态重合。

### 3.2 判定表实现

`adjusted = (liveBeat − onsetBeat) × 60000/BPM − calibrationMs`；`hitMs` 归一 ≤ `earlyLateMs`；`earlyMax=max(400, earlyLate)`。

| adjusted d | 结果 | 消耗 | accent/说明 |
| --- | --- | --- | --- |
| −hit ≤ d ≤ +hit | hit | 是（按 occurrenceKey） | 薄荷菱形 + 扩散，accent=1 |
| hit < \|d\| ≤ earlyLate | early/late | 否 | 普通短闪 + 折角，accent=1 |
| −max(400, earlyLate) ≤ d < −earlyLate | early | 否 | 只有向上双折角，accent=0 |
| d > earlyLate 且当前同音高目标仍在 [onset,end) | late | 否 | 长音补按不限起音后 400 ms：另按当前拍位查仍在发声的同音目标，再给向下折角，accent=0（overlapLate） |
| 其余/无匹配 | none | 否 | 无起音奖励；不判错、不阻止声音 |

同音高最近起音匹配：按校准后绝对偏差最小；同距优先较早起音，再稳定目标 `_order`，再候选顺序。命中记录由 `Judge.hitIds` 按 occurrenceKey 保存；折返不重置（绝对轮次键区分），定位/换手/换谱/循环范围变化/长间隔重同步重置。校准正负号不变（正值=听起来偏晚，判定减校准）。反馈关闭立即清空并递增 `feedbackEpoch`，实按仍画、谱面/示范/仲裁不变。

## 4. 界面（v8ui）

- 默认 1120×780；顶栏 48 px；演奏区全宽。键盘高度 `clamp(round(内容高*14%),68,112)`，判定线/经过区按瀑布下方 80%/20% 划分；49 键 C2–C6（MIDI 36–84），29 白 + 20 黑，黑键中心与白键分界对齐。三档尺寸回归 760×520、1120×780、1400×900。
- 顶栏顺序：弹奏轨短名 → 双手/左手/右手三选一高亮 → 示范 → 伴弹（双手禁用；窄窗缩「伴弹」并移走预览入口）→ 宽窗预览拍数 → 设置 → 急停。热区 ≥28×28 且互不重叠，急停不截断。
- 演奏区绘制顺序：底色/经过区 → 网格/小节线（左侧小节号；默认 4/4，UI 支持 `beatsPerBar`）→ 循环虚线/折返标记（后续轮降低明度，密集不重复铺字）→ 音块（蓝 L/橙 R/灰无字；低高度实色；相邻同音 2 px 间隙；经过区加深并压暗、过去部分不标签）→ 判定线（薄荷 2 px）→ 键盘（白填/白描边→白键目标框→黑填/黑描边→黑键目标框→C 标；白键框避让相邻黑键，实按薄荷填充，目标角色色描边，左右手同键双色分侧）→ 越界端提示 → 光束/余光/起音符号 → 标签最后。音名模式仍保留角色色及左右刻线。
- 反馈颜色/形状按 PRD2 §04/05：命中 #46FFCA 菱形 + 340 ms 扩散，偏早 #66DEFF 上折角，偏晚 #FFBA67 下折角，带深色衬底；线下经过音/过去块不带标签、不点目标键框。渐变有 `pattern_*` 特性检测与 4–8 段实色条带回退；`line_to` 有检测与矩形回退。所有 `mgraphics` 调用沿用 v0.1 已用过的核心方法或 optional 检测。
- 设置原位覆盖演奏区（顶栏和急停/手部/示范仍可点），关闭恢复同一布局。轨道仅列 `yltracks` 给出的 MIDI 轨（弹奏轨禁选，缺失/待确认字段来自核心身份层）；四选一草稿，完成一次 `applyRoles` 整组提交，取消丢弃。显示模式、预览 4/8/16、反馈、校准（±10 步进，±200）、命中（±5，≤早晚且≤200）、早晚（±10，[命中,400]）、折叠诊断（仅展开时 `diag 1`，收起/关闭 `diag 0`），`hiddenUnsplit` 与 `pendingCount` 只在设置内出现。
- 常态无说明文字/状态横幅/目标计数/诊断；无谱中央「选择谱面轨」，配置但无目标「谱面为空」+「选轨」，单手缺谱对称提示；错误只在相关位置短消息+动作；重复设备只显示设备面板消息，不打开窗；不弹系统框。
- 缓存：键盘/布局/热区/文本测量按尺寸与影响控件的字段失效；拍位和音块滚动不重建热区；文本测量表有上限。每帧只读取当前窗口目标列表（840 个含经过区/循环副本以内），不构造全曲对象。
- 尚无：禁用按钮悬停原因（v8ui hover 未验证）、自适应降帧/关闭光点的分级降级、真实像素/字体与 60 fps 实测（见限制）。

## 5. 设置、身份与持久化（§03.3 / §05.2 / §06）

- 持久状态只含版本、设置（handMode、demoOn、accompanyOn、previewBeats、lowKey、displayMode、feedbackOn、hitMs、earlyLateMs、calibrationMs；诊断不持久化）和角色记录 `{id, fingerprint, role}`。不持久化实按、活动音、位置、日志、诊断、最近事件计数。
- 编码：`base64url(UTF-8(JSON))` 无空格/无 `=`，对外统一 `YL1.` 前缀（输入兼收裸载荷），纯 JS 实现（SHA-256、UTF-8、base64url 均在 v8 可用）；经 `pattr yl_state` 符号写入，`pattrstorage yl_store` 以 `parameter_enable:1`、`parameter_type:3`（Blob）、`parameter_initial_enable:1` 的隐藏 Stored Only 参数随 Live Set 保存/恢复。`pattr` 输出经 `prepend ylState` 回到核心。
- 身份：`fingerprintTrack` 仅用 MIDI clips 元数据 + 规范化 note 内容（音高/位置/时值/力度/静音/概率/ velocity deviation/release velocity；不含名称、轨序、对象/片段/音符运行时 ID）。空轨/无音符/非 MIDI 指纹为空，永不自动匹配。唯一候选、非弹奏、无记录争用才自动绑定；同名、同指纹多候选、缺失、唯一候选是弹奏轨或冲突都转 `pending/missing`，暂停该轨参与，不按名称/轨序猜。
- 恢复顺序：`meta`（只枚举 MIDI 轨元数据）→ `notes`（对持久记录候选轨一次性候选扫描，读 clips/notes 算指纹）→ 绑定唯一角色 → `active`（只读当前活动角色轨，之后按普通轮询/编辑同步刷新绑定指纹）。候选/已绑定记录均不写运行时 track key。未决候选不持续轮询；冻结证据让待确认视图稳定，直到用户整组选择、轨道清单变化、打开设置或显式刷新才再核对一次。
- Blob 异步竞态：`init` 先到时不立即回写默认状态，等待存储状态最多 1000 ms（用户主动操作可立即写）；收到不同存储状态可在未用户触碰时重新应用；一旦本会话用户修改设置/角色，晚到 Blob 不得覆盖。`persistNow` 用完整 `YL1.` 前缀比较，内容不变不写 pattr。真实 `pattrstorage` 顺序仍待真机确认。
- 设置/角色整组应用仅在用户操作时 persist；内部指纹刷新只更新设备私有 Stored Only Blob，不调用 Live LOM setter，不写 clip，不产生自动化。若 Blob 在当前 Live/Max 版本不能自动持久化，回退到经真机验证的 `pattr`/参数方案前不得宣称 T10 通过。
- 自动演奏武装：以 `source='restore'` 应用保存设置时，如果 demoOn 或有效伴弹偏好存在，`autoGate='waitStart'`。加载/打开时已播放的 Set 不会发旧音，也不因同一次播放的后续 tick 放行；只有观察到停播后下一次起播，或用户在当前会话显式打开自动开关，才开放自动声部。UI 以 `demoOn` 显示开关按下态，`demoArmed` 保留给状态/测试。

## 6. 构建、测试与验证入口

- `tools/build.mjs`：将新的 core 模块按依赖顺序拼接进 v8；view-model 只进 UI bundle；生成 `build/core.bundle.js`、`build/ui.bundle.js`、`build/YL-Practice.maxpat`、`dist/YL-Practice.amxd`、`build/manifest.json`（哈希覆盖输入/输出）。
- Patcher 核心 `v8 5 1 @embed 1`：outlet0→`midiout`；outlet1→`s ---yl_ui`；outlet2→`metro 5`（不自动启动）；outlet3→`pattr`→`pattrstorage` Blob；outlet4→`route ylRoute ylDemo ylOpen`→`live.comment` 状态标签/`live.text` 示范开关/`pcontrol`。`live.text` 打开按钮发 `openRequest`，示范发 `devDemo $1`，急停发 `cmd panic`；`r ---yl_cmd` 回核心。窗口子 patcher 的 `loadbang` 直接发裸 `uiHello`，核心提供同名 handler 唤醒租约并清理空闲帧，不是未处理的 `cmd` 消息。`live.thisdevice` 左→`init`，中→`hostActive 0/1`；`closebang`→`hostClose`。窗口子 patcher 保留显式 `inlet`（v0.1 实测修复），新 `loadbang` 同时发 `uiHello` 与旧窗设置。
- 测试：`npm test` = 构建后 `node --test test/*.test.js`；`npm run bench` 为 50k 合成的离线窗口查询基准（不是 Live CPU）。新增 `prd2-core`/`prd2-engine`/`prd2-review-core`/`ui-core-integration`/`runtime-guard`/`target-index`/`score-sync`/`settings-state`，并迁移旧核心/UI 回归；帮助文件在 `test/helpers/`，不参与打包。构建剥离 Node-only 依赖块时连同整行缩进/换行一起删除，产物逐文件检查无行尾空白，保证 `git diff --check` 有效。

## 7. 已知限制与未验证项

1. **真机未执行**：本轮环境缺「辅助功能/屏幕录制」权限，无法启动并操作 Live；所以 PRD2 §09 的 V01–V10、P01–P08 的实机部分、ASM49 音频延迟、真实主题/字体/像素、`pattrstorage` Blob、`Dict` 跨设备共享、窗口/停用回调顺序、`live.text` 面板均未实测。不能把 231 项离线测试当成这些项的通过证据。
2. **声学/量化预算**：离线无硬件参考，P01/P04–P06/P08 未形成实测结论；设计中的 5 ms/20 ms/50 ms 轮询和 13 ms 发送目标是可检查的实现参数，不是验收结论。`P07` 的 350 ms 是假 Live 时钟下的逻辑延迟。
3. **高密度/降级**：TargetIndex 50k 查询为 O(log n + k) 离线代理（840 个可见出现、查询约 0.08 ms/次），但 v8ui 每帧绘制 840 块的真实帧时间未知；没有实现自动降帧/关光的完整分级，P1 装饰性光点/更多主题未做，默认已关闭持续装饰性粒子（只有必需的命中扩散/持续扫光）。
4. **身份边界**：跨 Set 可靠身份依赖内容指纹；空轨、内容完全相同的多轨、只被用户清空的轨会保持 pending/missing 或需要重新指定（按 PRD 不猜测）。新建空轨指定的角色不持久化身份，录/放入音符后下次完整同步才补记。角色记录若因重命名/重排/编辑后仍无法唯一匹配，用户需在设置页确认。持久化实际行为待真机。
5. **运行资格**：`Dict` 共享与 Set id 唯一性未在真实 Max 验证；`closebang` 若在 Live 不触发，租约过期是回退（剩余重复设备仍不自动接管）。若共享不可用会保持 unavailable，而不是冒险多实例运行。
6. **UI 细节**：禁用悬停原因未做；长名称全名详情最多 3 行；窗口最小尺寸依赖 Max 窗口限制，小于约 640×420 未验收；小节线默认 4/4，复杂拍号变化未做。
7. **pattrstorage**：对象属性按随附 Max 帮助的 Blob 参数示例构建，`pattrstorage` 自动发现同 patcher 的 `pattr`。静态测试只验证结构/接线与编码往返，不证明 Live 真的把 Blob 回填；首次真机加载应查看设置/角色恢复与 Max 控制台。
8. **旧素材/实机训练**：没有执行真实钢琴音源、8 小节 20 轮循环、30 分钟内存/CPU 记忆趋势；README 明确未验证项。
