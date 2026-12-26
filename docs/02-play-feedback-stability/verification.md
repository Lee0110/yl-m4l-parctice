# YL 练琴 PRD2 验证记录（v0.2）

> 记录原则：只把实际执行过的检查写成事实；离线假环境、静态产物检查与 Live/ASM49 真机结果分开。**本轮没有完成任何 Live 12 真机验收**，不能将下面 231 项离线测试当作 P01–P08、V01–V10 或旧 T01–T13 的通过记录。

## 1. 环境与阻塞

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-24（工作区文件日期） |
| 机器 | macOS 27.2.1, arm64；Node.js v24.22.3 / npm 11.19.1 |
| Live / Max | `/Applications/Ableton Live 12 Suite.app` 已安装；随附 Max 9.1.4（历史记录 Live 12.4.3，本轮未在 UI 内重新核对版本号） |
| 硬件 | 本轮无 ASM49 实体输入、无真实声卡/音频接口监听、无真实钢琴音源录音 |
| 桌面权限 | `cua.getCapabilities()` 返回 `accessibility:false, screenRecording:false, systemInput:false`；`cua.getApp/launch` 能请求启动 Live 进程，但 `getAccessibilityTree` 报 `PERMISSION_DENIED: Accessibility permission is required`，`getScreenshot` 报 `PERMISSION_DENIED: Screen Recording permission is required` |
| Live 痕迹 | 仅为探针通过 Computer Use 启动过 Live；未获得窗口内容、未发送任何鼠标/键盘操作、未修改或保存任何 Live Set。探针结束时检查无残留 `Live` 主进程 |

因此本轮真机能力（重复设备共享、`live_set.id` 跨 Set 生命周期、窗口/前后台通知、`pattrstorage` Blob、主题与原生面板、`mgraphics` 真实字体/渐变/折线、真实帧时间、ASM49 音频）全部为**未验证**。静态/文档假设与回退见 [design.md](./design.md)。

## 2. 产物与构建

`npm test`（`tools/verify.mjs`：先运行 `tools/build.mjs` 再运行全部 `test/*.test.js`）在本轮最终通过：**231 tests / 231 pass / 0 fail**，exit 0。

| 产物 | 大小/状态 | 备注 |
| --- | --- | --- |
| `dist/YL-Practice.amxd` | 373,561 bytes | 自包含 `ampf(mmmm)+meta+ptch`；SHA-256 `8b5f0cf704d22543879826ef8f60a0725a61e43b7625ccb2ea7e1a0a5e198ec1` |
| `build/YL-Practice.maxpat` | 373,528 bytes | v8 5 outlets/1 inlet + v8ui；SHA-256 `e18c491469995ffb04b55195f4cb2575e12b6ab2ed7a925650a5e1b812df21cd` |
| `build/core.bundle.js` | 238,986 bytes | 无 `require(`、无外部 JS；SHA-256 `529136e39264d63585204272b07bb17221284ba74289e22b47108cabc4a41b97` |
| `build/ui.bundle.js` | 105,123 bytes | view-model + 新版 v8ui；SHA-256 `18863207bad3e838be0623e39307719beb7dbf75b17d4b9f2c577343f1534f40` |
| `build/manifest.json` | 2,133 bytes | 17 个输入/4 个输出哈希一致；SHA-256 `95dbfb093fc90d1e87e69bb68af85cdf6db49d5f63476dd3456f65701316ffce` |

构建/静态检查（`node --test test/artifact.test.js`，6/6）：

- `.amxd` 容器合法，MIDI Effect 类型 `mmmm`；所有 patcher 子框 id 唯一、patchline 端点存在。
- 核心 `v8 5 1 @embed 1`；metro `metro 5` 只有来自 core outlet2 的输入（不再由 `loadbang` 启动）。
- `pattr yl_state`、`prepend ylState`、`pattrstorage yl_store` 接线存在；Blob 参数静态元数据含 `parameter_enable:1`、`parameter_type:3`、`parameter_initial_enable:1`。
- `route ylRoute ylDemo ylOpen` 的 outlet0/1/2 分别接 `live.comment`、示范 `live.text`、`pcontrol`；设备面板为 3 个原生 `live.text`（打开练琴窗/示范/急停），无旧 M0 提示。
- `live.thisdevice` 左→`init`，中→`select 0 1`→`hostActive 0/1`；`closebang`→`hostClose`；窗口 patcher 有显式 `inlet`、`uiHello` loadbang 消息与 `window size 80 70 1200 850`。
- UI/core bundle 不含第三方依赖声明、Node.js 模块或自动生成的外部代码要求；嵌入包逐行无行尾空白，构建删除 Node-only 依赖块时整行（含缩进/换行）处理，源码 `git diff --check` 通过。

> 这些只证明 patcher 静态结构与接线自洽，**不证明 Live/Max 能正确解析新对象属性或实际提供上述回调**。`pattrstorage`/`live.text`/5-outlet v8 的加载尤其需要在真机控制台确认。

## 3. 离线测试分布

| 测试文件 | 数量 | 覆盖重点 |
| --- | ---: | --- |
| `test/engine.test.js` | 13 | MIDI 流解析、逐字节透传、来源计数（保留旧版） |
| `test/lom.test.js` | 10 | 只读 LOM 网关/旧快照严格错误、空/缺失/非数值元数据抛错（保留） |
| `test/score.test.js` | 10 | Arrangement 裁切/循环/角色/目标身份（保留） |
| `test/policy.test.js` | 9 | 设置默认/归一、displayMode、hit≤earlyLate、校准/预览约束 |
| `test/settings-state.test.js` | 19 | base64url 编码往返、SHA-256/指纹、唯一绑定、歧义/缺失、角色整组应用、指纹刷新 |
| `test/target-index.test.js` | 15 | 二分/最大结束拍树、overlap/pitch/display、循环副本、随机对拍、负轮副本树剪枝/扫描计数/20k 目标不线性增长 |
| `test/score-sync.test.js` | 28 | 自适应 2–24 预算、普通到期不挡发布、20+ 片段完整发布、四类签名隔离、300 ms 元数据去抖、失败保留、候选一次性扫描与冻结证据/刷新 |
| `test/runtime-guard.test.js` | 6 | active/duplicate/unavailable、租约、原设备无清理退出、显式重试、只清自己的占用、空读回不误判 duplicate |
| `test/judge.test.js` | 8 | 命中/早晚/校准/阈值、软晚提示、同目标消费 |
| `test/scheduler.test.js` | 15 | 基本起止/循环/定位/角色/来源计数（旧语义隔离 gap）+ 新增长间隔/阈值/旧音安全释放 |
| `test/practice-engine.test.js` | 8 | 旧版适用行为的引擎回归（目标/手部/来源/panic/状态；旧稀疏测试隔离 gap） |
| `test/prd2-engine.test.js` | 7 | E3 三键同帧、±40/±41/±150/±151/−400/−401、反馈关、持续重合/下一同音、循环提前命中消费、自动演奏武装、换手清提示、500 ms/1 s 长音补按 |
| `test/review-regressions.test.js` | 11 | 旧 CR-04/05/07/08/11（变体全保留） |
| `test/prd2-core.test.js` | 10 | E1/P02、E2、E3 核心、保存/恢复、歧义/缺失身份、重复设备、UI 租约/无帧、松手尾帧、经过区/循环视觉副本、改谱轮询代理 |
| `test/max-core.test.js` | 4 | 直通/总线/解析/来源计数/panic 基础 |
| `test/max-core-integration.test.js` | 2 | 配谱→示范→现场命中→UI window/snap；移除角色释放活动声部 |
| `test/review-max-core.test.js` | 5 | loop_length 语义、LiveAPI 缺失与恢复、传输失败同音保护、读谱失败持续 1s 挂起/恢复、轨计数失败恢复 |
| `test/practice-ui.test.js` | 21 | 三档布局/热区/开关/设置页/音名/越界/逐键符号/余光/反馈关闭/无谱/待确认/错误/缓存/容错、三连音容差、白框不与黑键相交、重开/长间隔清旧余光 |
| `test/view-model.test.js` | 14 | 49 键几何/80% 判定线/经过区/标签层级/循环/越界/插值/渐隐/缓存、三连音 sustain/trail 容差隔离 |
| `test/ui-core-integration.test.js` | 1 | 真实核心 bundle 与 UI 源码两 VM 通过 `ylsnap/ylwin/yltracks` 和 `cmd` 联动的假绘制链路 |
| `test/prd2-review-core.test.js` | 9 | 状态去重、异步恢复宽限/晚到重应用、传输退避与恢复、重新武装自动声部、CC 不脏 UI、循环前长音 carry、候选不持续轮询/设置一次核对、24 片段恢复/播放中改谱、发布单索引/调度器复用 |
| `test/artifact.test.js` | 6 | 上述容器/结构/接线/自包含/哈希清单 |

所有数字均为 Node 24 假 Live/Max 环境/假 mgraphics/假时钟的结果；`prd2-core`、`review-max-core` 通过 `test/helpers/max-env.js` 的假 `LiveAPI`/`Dict`/gateway；`test/ui-core-integration` 仍不调用真实 mgraphics。

## 4. 离线行为证据

### 4.1 E1 / P02（停播负载）

测试：`test/prd2-core.test.js`「P02/E1：停播且窗口关闭…」；两轨（弹奏轨 + 一段 LH clip 含两目标），初始化、配角色并预热，停播，清 UI 租约，随后每 5 ms 调 `bang` 共 10,000 ms。结果：

| 指标 | v0.1 基线（PRD2 §1 E1 记录） | 新版实测（离线） |
| --- | ---: | ---: |
| 传输属性读取/10 s | 12,000 次 | **500** 次（`is_playing` 50/s；≤1,200 目标） |
| 单片段音符核对/10 s | 50 次 | **5** 次（≤5 目标；1950 ms 轮询间隔） |
| 设置/重建谱面索引 | 50 次 | **0 次重建 / 0 次版本发布** |
| 谱面/窗口传输 | 50 条 `ylchart`、500 条 `ylsnap` | **0 条 `ylwin`、0 条 `ylsnap`**（无 hello/ack 租约） |
| `scheduler.demoOn` 输出 | 基线该行未列 | 0 |
| LOM 循环读取 | — | 不读 `loop_end`；用 `loop_start + loop_length` 算右界 |

说明：v0.1 列是 PRD2 的离线基线记录，不是本轮重跑旧构建；新版列来自当前专用回归及最终构建的独立计数复测（预热后 10,000 ms）。500 次读取含停播 `is_playing` 20 ms 节流，不含初始 force 读取；此轮传输持续失败退避另有回归，不改变正常停播节流路径。`ScoreSync` 单测单独断言单片段 10 s 5 次 notes 核对。不是 CPU/帧时间结论。

### 4.2 E2 / 长间隔

- 历史基线：PRD §2.2 E2 使用 `build/core.bundle.js` 复现 v0.1 调度器把 5 s 墙钟间隔当正常前进，32 个过期 Note On + Note Off（192 字节）；本轮另用当前 v0.1 算法在假环境中复现路径，得到 32 个过期 Note On（同音高变体的 Note Off 被来源仲裁合并，不主张字节数一致）。
- 新版：`test/scheduler.test.js`「PRD2 §7.3 / E2」取 32 个 0.25 拍起音的短音 + 一个 10.25 拍未来音；停播→起播正常 30 ms，清字节后墙钟 +5,000 ms、宿主跳至 10.0 拍。结果 `jumpKind='gap'`、过期 Note On **0**、旧活动音安全释放、未来音只出现一次。`test/prd2-core.test.js` E2 在完整胶水层（transport/scheduler/core）重复，断言 `demoOn=0` 过期起音、之后只有未来音 72 触发（`onsets [72]`）。同一测试还验证 100 ms 边界内正常短音仍处理、101 ms 后 `gap`、同音按住现场来源不被自动释放。
- 该保护阈值 100 ms 是按 PRD 初始值实现，**尚未用真机抖动校正**。`resumeSlackBeats`（≤0.25 拍）只覆盖起播 20 ms 查 `is_playing` 的检测延迟，不能作为量化验收。

### 4.3 E3 与 §05 边界

- 新引擎：`test/prd2-engine.test.js` E3 在同一到达拍位、同一帧内按下并松开 MIDI 60/64/67；`getFeedbackView` 返回 3 个独立 onset（pitch 60/64/67，`kind='hit'`、accent=1、seq 不同），实按列表空，hits=3；随后同键再按已消费目标不重复命中且该键旧符号被清。核心层 `test/prd2-core.test.js` E3 通过原始 MIDI 字节走 `msg_int` 并按 16 ms 帧消费，UI 快照 `livePitches=[]`、3 个 onsets、hits=3。
- 边界：`test/prd2-engine.test.js`、`test/judge.test.js` 检查 ±40 命中、±41 为早/晚 accent、±150 accent、−400 软早（无闪光）、−401 none、+151 长音仍在持续时只给软晚、短音已结束则 none；软早/软晚不消耗目标；命中去重；校准 +30 把 +60 ms 实测变 hit，校准 +220 进软早；阈值随 BPM/设置变化；反馈关清空且实按不变。评审追加：120 BPM 长音在起音后 500 ms、1 s 再按仍为 `late/overlapLate` 且不消耗，长音结束后再按为 none。
- UI：`test/practice-ui.test.js`/`view-model.test.js` 模拟三键各自符号/同键覆盖、340/620+320/520 ms 时间窗、feedbackEpoch/feedbackOff 清空、余光不串下一同音、经过区/循环副本/双色框；评审追加三连音（occurrence 5 位 vs sustain 未取整）下白边/扫光/520 ms 余光同键命中、差超过 1e-4 不串；白键框白填后即画且不与任意黑键矩形正面积相交；重开 hello/相邻快照时间断层清旧 sustain/trail，连续帧余光保留。均为模拟 mgraphics，**不是实际像素或视频**。

### 4.4 P07 / 改谱轮询（离线代理）

- `ScoreSync` 单测（28 项）：元数据修改只重读对应 clip，连续拖动做 300 ms 去抖；同数量改音高、静音/取消静音、撤销通过 notes 轮询核对；合法空谱发布；读取失败保留旧版本，批次读失败不发布半成品；恢复后一次发布完整版本。轮询设计：活动/可见片段 300 ms，其它 1900 ms，停播 1900 ms；预算默认自适应 2–24（按参与片段数和调用节奏）。发布门仅等强制待读和错误，普通到期片段不挡发布。`changed/version` 只由谱面 score 语义驱动；tracks/identity/state 变化用各自标志，候选轨编辑、改名、改 probability 等不升版本不清判定。候选扫描/冻结证据、自动清键不额外发布、显式重新请求强制重读均有专属回归。
- 核心假播放代理（`prd2-core.test.js`，最终构建独立复测）：同数量改音高后到版本变化 **350 ms**（120 BPM、5 ms tick、UI 帧无关），目标从 [60,64] 变 [62,64]；再改静音 **360 ms** 内版本更新且目标移除。元数据 `end_time/end_marker` 变化在该场景 **530 ms** 生效（去抖 + 下一轮重读）。停播窗口关闭 `ScoreSync` 节拍约 1950 ms，满足 ≤2 s 设计上限（真实 LOM 耗时未知）。
- **未测**：真实 `get_notes_extended` 每次耗时、最长 LOM 调用、真实撤销/重做消息、真实 Live 在播放中编辑的阻塞；不能当作 P07 通过。

### 4.5 性能合成基准（`tools/bench.mjs`，结果在 `offline-bench.json`）

环境：Node 24.22.3；合成 50,000 个目标，每拍 40 个短音（0.02 拍），16 拍预览 + 5 拍经过区；`TargetIndex` 构造一次。最终 `offline-bench.json`：索引构造 **22.64 ms**，堆增量 **17.38 MB**；`queryDisplay(500.5,16,non-loop,{pastBeats:5})` 返回 **840** 个出现，100 次平均 **0.0819 ms/次**，100 次累计访问 **85,600 个树节点 / 84,000 个叶检查目标**（每次约 856 节点/840 目标，不是 50,000 全扫）；4 拍循环 + 16 拍预览 + 5 拍经过区 50 次平均 **0.1356 ms/次**，返回 840 个出现（含副本），累计 **25,000 叶检查目标 / 18,500 树节点**；`queryPitchRange`（1 个候选）约 **0.0006 ms/次**；`Judge.evaluate`（1 个候选，10,000 次平均）约 **0.00037 ms/次**。数值是单次 Node 基准运行，随机器负载有正常波动；循环场景的扫描数包含修复后计入的负轮/副本叶检查，不能把旧版未计入的较小扫描数当性能提升。这些是离线 Node 合成值，**不是 Live CPU、GPU、v8ui 帧时间或 P04/P08 数据**；真实 UI 每帧仍要绘制数百音块并受字体/渐变/截图等影响。

### 4.6 代码评审修复回归（本轮）

下表是评审清单逐项核实后的离线证据；真机未知项不被这些测试替代。

| 评审主题 | 处理与可复跑证据 |
| --- | --- |
| 多片段永远未完成、固定预算 2 | `score-sync.test.js` 发布门/自适应预算/30 片段三轮测试；`prd2-review-core.test.js` 24 片段配谱、保存身份恢复、播放中改谱可发布；普通到期不再挡版本 |
| 状态写去重、身份/列表/谱面签名、候选轨/改名不升版本 | core 同设置/重写不增加 pattr；score-sync 签名隔离/probability 不影响版本；`version/changed` 仅 score 变 |
| 元数据静默失败/未知值 | 网关 throw；核心 CR09 与 `score-sync` 失败保留、重试完整后发布；`lom.test.js` 空/缺失/非数值 |
| 长音过晚补按/三连音持续重合 | engine 500 ms/1 s `overlapLate` 回归；VM/UI round 5 位与 1e-4 容差白边/扫光/余光且不串同音 |
| 每次发布多余索引/调度器重排 | ScoreSync 无 `index`/`buildArrangementTargets`；core 从 snapshot 一次建 engine 索引，调度器复用已有序数组；`prd2-review-core` 仅一次构建回归 |
| 传输失败重读风暴/退避 | core 500 次 E1；`prd2-review-core` 1 s 故障读取 <80（按5 ms tick约300为对照）、退避增长至≈1 s、恢复清零及 resync；传输失联后不再强制每 tick 六属性 |
| 设备重新启用自动武装 | `deferAutoUntilNextStart`：停用再启用保持静音穿过未来目标；观察到停播后再次起播才恢复；旧配置测试保留 |
| 白框压黑键/重开假余光 | UI 绘制顺序与黑键矩形零正面积相交；hello/长间隔清旧 sustain/trail；保留刚命中打开窗口的最近反馈 |
| 拖动去抖/恢复后候选不轮询/打开设置或显式刷新一次 | score-sync 300 ms 去抖；core 冻结证据下恢复 ambiguous 稳定、5 s 静默零 notes、开设置才重读、再等 3 s 零增长 |
| 真实 action 名集成测试 | `ui-core-integration` 使用 `settingsToggle` 打开设置，断言核心下发轨道列表、左手角色、播放轨禁选，再 `cancelSettings` 关闭且配置不变 |
| 循环前长音 carry/负轮查询 | `prd2-review-core` 活动长音作为 carry 只保留本轮尾音、不展开未来副本；`target-index` 负轮走二分+最大结束拍树剪枝，20k目标扫描数不随循环区线性增长且与旧语义 brute-force 对拍 |
| MIDI、状态与构建杂项 | 只有完整现场 Note On/Off 脏 UI（CC/弯音停播0帧）；`getStatus` 用 `counts.byRole`；runtime 读回空判 unavailable；首配后 1 s 内无状态不写默认；移除 force/死变量；build 去尾白，artifact 检查通过 |
| 仍为真机未知 | `Dict('yl_practice_runtime_v1')` 是否跨设备共享、`live_set.id` 生命周期、`pattrstorage` init 与恢复顺序/实际持久化、目标框真实像素顺序；本轮未取得桌面权限，不能声称真机修复完成 |

## 5. PRD2 验收项对照

| 编号 | 离线已覆盖 | 真机/硬件结论 |
| --- | --- | --- |
| V01 完整练习流程 | 核心角色→示范→现场→UI 帧/按钮、E3 逐键、左手/伴弹策略单测/旧策略测试；UI 模拟操作 | **未执行**（无播放/录屏/实琴） |
| V02 三档尺寸/主题/重名长名/音名/预览 | UI/VM 模拟 760×520、1120×780、1400×900，热区/越界/设置/轨道列表；原生主题只按属性构建 | **未执行真实截图**；主题/字体未验 |
| V03 落线/按住/松开/520 ms/下一同音 | 视图模型与 UI 模拟经过区/长音/余光；引擎 sustain/vanish 测试 | **未执行逐帧录像** |
| V04 E3/边界/校准/关反馈 | `prd2-engine`、`judge`、UI 模拟；核心 E3 | **未执行实琴** |
| V05 重复设备 | `RuntimeGuard` 纯逻辑 5 项 + 核心双实例共享假 Dict 集成：无第二 gateway/scoreSync/timer，副本 MIDI 直通，原设备停用后手动重试接管，不同 Set ID 不阻塞 | **未验证真实 Max `Dict`/设备停用/复制/卸载回调** |
| V06 前后台/长时间 | 仅 UI ack 租约/停推/重开 hello/首帧强制传输与同步的假时钟测试 | **未执行切应用/30 分钟/低帧率** |
| V07 E2/失联/多轮循环/长音中段/重复同拍 | 调度器 gap/恢复/折返、核心 E2、引擎绝对轮次键/提前命中消费、传输失联 | **未执行 Live 重放** |
| V08 M/H 负载/缩放/30 分钟 | TargetIndex 50k 查询基准、窗口查询/缓存单测、ScoreSync 预算单测 | **未执行 P02/P04/P08 真机；无内存趋势/CPU** |
| V09 改谱/撤销/失败/重开 | ScoreSync 28 项、身份/持久编码 19 项、核心恢复/故障、经过区窗口、冻结候选证据与整组应用 | **未执行真实 LOM 编辑/保存重开** |
| V10 ASM49/音源/循环 20 轮/急停 | MIDI 原始字节/来源计数/panic 纯逻辑与假环境 | **未执行实琴、音频延迟、踏板/旁通/移除** |

P01–P08：P02 只有离线逻辑计数（未折算为真机 CPU）；P03 只有假共享/假 Dict；P07 只有假时钟延迟。P01、P04、P05（切回 Live 控件的可见响应/首帧 P95）、P06（ASM49 音频延迟与拍点偏差）、P08（CPU/内存）**未测**；不得从本记录推导发布通过。

## 6. M0 真机能力项状态与下一步

| M0 待验证能力 | 本轮状态 | 回退/下一步 |
| --- | --- | --- |
| 随附 Max/Live 加载新 `.amxd` 无红字 | **未执行**（权限阻塞） | 在可丢弃测试 Set 加载；检查 Max 控制台/设备面板；记录红字 |
| 命名 `Dict` 跨设备运行资格、Set 作用域、原设备退出/副本不接管 | 仅纯逻辑/假 Dict 通过；**真机未知** | 用最小两设备原型：同时载入、移除原设备、重开 Set；若命名 Dict 不共享，改为显式 Max `dict`/其它共享原语后再实现；失败必须回退 unavailable 直通 |
| 窗口关闭/重开、停用、删除、Set 关闭的真实通知与回调顺序 | 静态接线 `closebang`/`hostActive`/hello；**真机未知** | 检查 `live.thisdevice` 中 outlet/`closebang` 是否发出；缺失时依赖租约，不能声称自动释放已验证 |
| `pattrstorage` Blob / `pattr` 符号自动存回 Set | 编码/身份/静态属性已测；**真机未知** | 在 Set 设角色/设置→保存重开/另存/副本→检查恢复与 Undo；失败先修持久化后再宣称 T10/P07 类恢复 |
| 主题、原生面板 `live.text`、`live.comment` 动态文字、窗口大小 | 静态对象存在；**真实外观未验** | 深浅色截图；修正属性/布局；确认主按钮整块可点 |
| v8ui 真实 `mgraphics` 字体/渐变回退/折线/鼠标热区/中文 | Node 模拟（UI/VM 共 35 项、另有引擎/核心/集成反馈回归）；**真实像素未验** | 三档尺寸录屏/截图；若 `pattern_*`/`line_to` 异常应看到回退条带/矩形，否则按控制台修正 |
| 音频/ASM49/88 键实际手感与性能预算 | **未开始** | 按 PRD2 §8.1 A/B/C/D 对照、保存样本与视频；P01/P04–P08 需要用户实琴配合 |

本轮没有修改 Live 用户 Set、音频/MIDI 路由或安装额外软件。后续只要权限允许，按上表先做 M0 真机探针，再执行 V01–V10 与量化预算；在此之前 [README](./README.md) 与设计文档均保持「真机未验证」状态。

## 7. 复现

```bash
npm test                 # 231 pass, exit 0；重建产物
node tools/bench.mjs     # 重新生成 offline-bench.json 同结构数据
git status --short       # 核对未提交用户文档迁移/构建脚本改动保留
```

当前未提交迁移/构建脚本路径修正（`docs/01...`、`tools/build.mjs` 中的旧验证路径）属于用户已有工作，已保留并在其上继续；旧的 `docs/01` 需求/设计/验证未被本轮改写。
