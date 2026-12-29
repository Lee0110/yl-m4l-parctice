# YL 练琴 v0.3 角色切换验收（P0-04）

**当前构建通过 287 / 287 项离线测试**，其中 v0.3 专项 41 项。使用 Node v24.22.3 在本地重建并验证 [YL-Practice.amxd](../../dist/YL-Practice.amxd)，大小 437,348 字节，SHA-256 为 `20ceaff7670a03da915b3fc6e1f236535ea66a5d9d820a63dca35431c13e1547`。未启动 Live 或修改 Set。Live 12、随附 Max、ASM49、真实音源和长时运行仍待实测。

## 角色切换 MIDI 回放

旧版在新轨尚未读完时暂停所有自动音，导致未变轨的长音提前结束。当前版本按轨道释放被撤销或改配的自动音。读取期间，未变轨继续使用上一份完整目标。新轨按读取完成时的宿主拍位加入。详见 [设计说明](./design.md) 和 [自动回归](../../test/v03-performance.test.js)。

在 120 BPM、5 ms 心跳下，左手已播放，第 0.8 拍加入右手。单个片段和两个片段均核对了离线宿主收到的 MIDI 字节。每片段读取 7 ms，双片段时超过 6 ms 单轮预算。

| 轨道 | 起音拍 | 释放拍 | 观察结果 |
| --- | ---: | ---: | --- |
| 左手 48 | 0.25 | 2.25 | 0.8 拍无提前释放，也没有重新起音 |
| 左手 52 | 0.90 | 1.10 | 新轨分批读取期间仍然起音 |
| 右手 64 | 1.30 | 1.50 | 新轨就绪后按拍加入 |

另外让假宿主在读取右手时继续推进拍位。修复前，第 0.81 拍左手 52 和右手 71 同时被补发。修复后，7 ms 立即发布与 26 ms 延迟发布均仅保留左手 52，右手 71 跳过，后续 64 正常。单手伴弹、连续改配、撤销、带挂起发布的切换和现场同音松键均通过。持续读取失败满 1 秒的保护仍有效。

## 当前构建的离线性能

[本次原始数据](./measurements/role-switch-v0.3.json) 记录了核心与 UI 的 SHA-256。运行 `npm test` 重建设备后，用 `npm run bench:v03 -- --label candidate --out /tmp/yl-role-switch.json` 复测。

- 50,000 音符改谱三次最大心跳耗时分别为 55.974、45.812、66.240 ms，调度中断 0 次。稳态心跳中位 5 ms，最大 26.945 ms。16 项临近起音编辑与交叉静音均通过。
- 停播关窗 10 秒内，传输读取 500 次、音符核对 5 次、发布 0 次、UI 帧 0。单片段读取 7–60 ms 的已测场景在 1852–1995 ms 内生效。
- **轮询边界更正**。把 `runSingleClipDynamic` 的初始 `tickNo` 从 0 到 7 逐一复测，播放中每 8 个心跳一次 6 ms，其余为 5 ms。读取 60 ms 时为 1910–1911 ms，读取 150 ms 时初始值 6 对应 2001 ms，其余为 2000 ms。因此 150 ms 不能作为保证 2 秒内生效的上限。

---

# 上一构建验收记录（设备 68d43d32，三轮复验）

> 以下各节保留上一构建的测试计数、基准及当时的环境。角色切换全局暂停行为和单片段轮询边界已由上方 P0-04 记录更新。

> 记录原则：只把实际执行过的检查写成事实。**离线假 Live/Max、Node VM/bundle 与合成慢画布结果和 Live/ASM49 真机结果分开**；本轮没有完成任何 Live 12、随附 Max、ASM49 或真实钢琴音源的真机验收，不能把 278 项离线测试或下面的毫秒数当作 P01–P08、V01–V10、T01–T13 的真机通过记录。
>
> 对照版本：v0.2.0 基线 commit `6bbda73`（另见交接文档 [README.md](./README.md)）；实现说明见 [design.md](./design.md)。本报告记录项目负责人两轮复验指出的 P0-01、P0-02、P1-01、P1-02、P1-03、P0-03、P1-04，以及第三轮对 P1-04 单片段动态负载的收尾和独立审查发现的角色切换旧 MIDI 回归。

## 1. 环境、对象与阻塞

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-28（工作区时钟） |
| 机器 | Apple M1 Pro，macOS 27.2.1（Darwin 27.2.0），arm64 |
| Node / npm | v24.22.3 / 11.19.1 |
| 目标宿主 | `/Applications/Ableton Live 12 Suite.app` 已安装；随附 Max 9.1.4（仅核对安装目录，未启动 Live/Max 加载设备） |
| 硬件 | 本轮无 ASM49 实体输入、无真实音频接口监听、无真实钢琴音源录音 |
| 桌面权限（`cua.getCapabilities()`） | `accessibility: true`、`screenRecording: true`、`appLevelAccessibility: true`、**`systemInput: false`**、`keyboard: ['app']`、`sessionLocked: false` |
| 真机未执行原因 | 无 `systemInput`，无法做跨窗口拖放设备/轨道与真实演奏；无 ASM49/声卡/音源；未启动 Live，未修改/保存任何 Live Set 或用户库 |

因此以下项目仍为**未验证**：新 `.amxd` 在 Live 12 Suite 的加载/控制台红字、真实 `v8ui`/`mgraphics` 字体/渐变/像素/鼠标热区、真实 `mgraphics` 绘制耗时与呈现帧间隔、`pattrstorage` Blob 存取时机、命名 `Dict` 跨设备运行资格、`live.text` 面板、窗口/停用/关闭回调、真实 LOM 单次读取耗时、后台/前台切换、ASM49 与音源延迟、实琴手感与 30 分钟资源趋势。相关设计与回退见 [design.md](./design.md) 与 v0.2 [design.md](../02-play-feedback-stability/design.md)。

## 2. 产物、构建与版本

`npm test`（`tools/verify.mjs`：先 `tools/build.mjs` 再 `node --test test/*.test.js`）最终结果：**278 tests / 278 pass / 0 fail**（v0.3 专项 33 项），exit 0。`git diff --check` 无输出。

| 产物 | 大小 | SHA-256 |
| --- | ---: | --- |
| `dist/YL-Practice.amxd` | 432,420 bytes | `68d43d32c714fbc9328739d2e97af52a43d91fd2088806b169475b0e4fc9adad` |
| `build/YL-Practice.maxpat` | 432,387 bytes | `bfd45df81fccfc60d18157886bb6629a4a5cf5d994f7f99464e979d8bda9cd7e` |
| `build/core.bundle.js` | 281,387 bytes | `5cad2b8f4157db39254d7c45df084cbffddf841a0116401b040d59338f960acb` |
| `build/ui.bundle.js` | 119,879 bytes | `8ea52435816af05c93f64151ca3fd2218c114b9392b0cb73c27b81f63135e4b5` |
| `build/manifest.json` | 2,133 bytes（21 输入 / 4 输出） | `c4e091a4f41bd1b2b2a97a90259d91516c22b26e0804b89382f994a67bbc17a8` |

- `package.json` 版本号 `0.3.0`；设备仍是单个自包含 MIDI Effect `.amxd`，零第三方依赖，无新增 patcher 对象或运行依赖。
- 基准 JSON 哈希与上表一致：
  - 基线：[measurements/baseline-v0.2.json](./measurements/baseline-v0.2.json)：`core` `615ff3a9…`、`ui` `a76d4e32…`（与 `git show 6bbda73:build/...` 一致）。
  - 候选：[measurements/candidate-v0.3.json](./measurements/candidate-v0.3.json)：`core` `5cad2b8f…`、`ui` `8ea52435…`，与最终构建一致。
  - 本轮修复前 v0.3-r2（上一轮验收版本）：[measurements/pre-fix-v0.3-r2.json](./measurements/pre-fix-v0.3-r2.json)：`core` `e1f1e0b4…`、`ui` `8ea52435…`。对应 bundle 快照已归档为 [baseline/core-v0.3-r2.bundle.js](./baseline/core-v0.3-r2.bundle.js) 与 [baseline/ui-v0.3-r2.bundle.js](./baseline/ui-v0.3-r2.bundle.js)。
- v0.2 基线可复跑材料继续保存在 [baseline/](./baseline/)：`core.bundle.js`、`ui.bundle.js`、`manifest.json`、`package.json`、`src-v0.2/` 源码快照。

## 3. 离线测试分布（278 项）

| 测试文件 | 数量 | 本轮关注点 |
| --- | ---: | --- |
| `test/v03-performance.test.js` | 33 | 未改谱快路径、改谱与三类签名、预算、P0-01 公平、P0-02 分拍/延迟指纹/关闭落定/持续轮询优先刷新、P0-03 延迟发布切换与 24/25/26/30 ms 边界 MIDI、P1-04 8 片段 7/26ms、3 片段播放、uiHello/refresh/openRequest/retry、播放→停播、片段元数据 ≤2000ms、单片段动态 7/26/60ms 与 5/6ms 心跳抖动、角色撤销/切换/相位等待/多片段新轨回归、P1-02 固定与瞬时恢复、P1-03 二级保留信息 |
| `test/score.test.js` | 13 | 谱面展开；片段目标缓存；按音符增量目标重建、150 步随机编辑/静音/删除/重排对拍；对象型 note_id 原地改值重建 |
| `test/ui-core-integration.test.js` | 3 | 真实核心/UI 源码双 VM 消息与绘制联动 |
| `test/practice-ui.test.js` | 25 | 布局、热区、开关、设置、逐键符号/余光、缓存、重开、容错（v0.2 回归） |
| `test/view-model.test.js` | 15 | 49 键几何、经过区、标签、循环、插值、反馈计时、键盘/网格缓存 |
| `test/score-sync.test.js` | 28 | 自适应预算、发布门、三类签名、去抖、失败保留、候选证据、签名拆分 |
| `test/target-index.test.js` | 15 | 有序/乱序查询、循环展开、随机对拍与性能行为 |
| `test/max-core.test.js` / `test/max-core-integration.test.js` | 7 / 2 | 直通、总线、来源计数、panic、配谱→示范→现场→UI |
| `test/prd2-core.test.js` / `prd2-engine.test.js` / `prd2-review-core.test.js` | 10 / 7 / 9 | E1–E3、边界、状态去重、失败退避、循环/候选/身份 |
| `test/practice-engine.test.js` / `judge.test.js` / `scheduler.test.js` | 9 / 8 / 15 | 示范/判定/调度与长间隔（`gapMs=100` 未改） |
| `test/engine.test.js` / `lom.test.js` / `runtime-guard.test.js` / `settings-state.test.js` | 13 / 10 / 6 / 19 | MIDI 解析/仲裁、只读网关、运行资格、身份与持久编码 |
| `test/policy.test.js` / `test/review-regressions.test.js` / `review-max-core.test.js` / `artifact.test.js` | 9 / 11 / 5 / 6 | 设置归一、历史评审回归、loop_length、产物结构与清单 |

全部数字与断言均为 Node 24 假环境结果；测试不写文件、不访问网络、不启动 Live。

## 4. 七项复验问题：复现、根因、修复与数据

### 4.1 P0-03 延迟发布期间旧目标弹出旧 MIDI

**复现（修复前 v0.3-r2，归档 core `e1f1e0b4…`）**：

- 120 BPM、示范开、原 MIDI 60 在第 0.8 拍起音；0.78 拍编辑、0.79 拍开始同步，读取耗时 24/25/26/30 ms。修复前 24 ms（立即发布）输出正确新目标；25/26/30 ms 有 12/16 个用例错误：改音高仍发 **Note On 60**、静音/删除仍发 **Note On 60**、起音后移则 **60@0.8 + 60@0.9**。
- 负责人给出的另一时序（0.82 拍起音、50 ms 静音、380 ms 开始同步、406 ms 取得完整新谱面）：410 ms 仍发 `0x90 60 90`（Note On 60），415 ms 才发 `0x80 60 00`（Note Off 60）。本轮用归档 core 复现完全相同：410ms `on:60`、415ms `off:60`。

**根因**：`publishScoreNow` 在同步耗时达到 25 ms 时把完整结果放入 `pendingScoreResult`，本拍只完成读取/快照；下一拍 `bang()` 仍先调用 `engine.tick`，此时 `engine.index.targets` 还是旧谱面，调度器便按旧目标触发，随后才 `flushPendingScoreResult` 建新索引。旧目标与新版本之间没有调度屏障。

**修复**：

- `PracticeEngine` 拆出 `applyPublishedTargets()`（只构造并替换调度目标 `index.targets`/快照/版本，置 `_indexRebuildPending`）与 `finishPublishedIndexes()`（建判定/窗口 `TargetIndex` 并清标志）；`setPublishedIndex()` 保留原 API，内部组合两者。
- `bang()` 在 `hadPending` 时、调用 `engine.tick` **之前**执行 `preApplyPendingScoreTargets()`，仅对 `complete && changed && snapshot` 的挂起结果切换调度目标；`engine.tick` 用新目标调度；tick 后再 `flushPendingScoreResult` → `handleScoreResult` → `applyEnginePublication` 完成判定/窗口索引与 `scoreStats.published` 记账。`finishPublishedIndexes` 识别同版本，避免重复建目标/索引。
- `revoked`、关闭/停用、再次同步等原有落定路径保持；`preApply` 失败则回退原完整发布。`engine.tick` 仍使用本拍实际采样时间，`finishTick` 计入包含 `preApply` 的完整 tick 时长；没有暂停示范、没有降低 25 ms 阈值或改 `gapMs=100`。
- 为保留编辑性能，`src/core/score.js` 增加按音符的目标增量重建：等长 notes、同 clip 元数据/角色时未变音符复用原目标对象，只重建变化音符；长度/元数据变化退回全量展开；对象/函数型字段一律视为需重建。它把下一拍目标切换 `preApplyTargets` 从约 15–20 ms 降到约 4–8 ms。

**修复后验证（最终构建，离线）**：

| 场景 | 修复前 v0.3-r2 | 本轮候选 |
| --- | --- | --- |
| 改音高（60→67），读取 24 / 25 / 26 / 30 ms | 24ms → 67@0.8（正确）；25/26/30ms → **60@0.8**（错误，67 未发） | 全部 → **67@0.8**，时值结束释放 67；实际 MIDI 字节中无 60 |
| 原音符静音 / 删除，24–30 ms | 24ms → 无 Note On；25/26/30ms → **60@0.8** | 全部 → 无 Note On、无残留字节 |
| 起音 0.8→0.9，24–30 ms | 24ms → 60@0.9；25/26/30ms → **60@0.8 + 60@0.9** | 全部 → 仅 **60@0.9** |
| 0.82 拍起音、50ms 静音、380ms 同步、26ms 读取、406ms 得到新快照 | 410ms **on:60**；415ms **off:60** | 380ms 结果 `deferred=true`；410ms、415ms 均无 MIDI 字节 |
| `tools/bench-v03.mjs` `upcomingEdit` 16 边界用例 + `crossingOnsetMute` | 12/16 错误；crossing 错误 | 16/16 正确；crossing 正确 |

- 字节解析自核心真实 `env.out[0]` outlet 流（不是断言内部 `index.targets`）；对音高场景同时断言 Note Off。
- 回归：`test/v03-performance.test.js` 两条 P0-03 用例（四种编辑 × 24/25/26/30ms 边界；0.82 拍交叉场景）。最终基准见 §5.6。
- 真实时钟改谱性能未被破坏：最终候选 `editPath` 三次最大 `bang` **39.3 / 39.3 / 39.6 ms**、调度 gap **0/0/0**、身份指纹独立拍 37.5–39.0 ms；修复前 v0.3-r2 为 47.5 / 48.9 / 40.4 ms、gap 0/0/0（§5.5）。
- 限制：`upcomingEdit` 使用受控假时钟（读取耗时由假网关推进），字节是真实核心输出，但不是 Live 音频延迟；删除/插入等长度变化走完整展开，目标构建仍约 15–20 ms。真机仍需按 P08 记录最慢单拍/GC/调度保护。

### 4.2 P1-04 轮询最坏延迟与单片段动态负载（含角色同步回归）

**复现（负责人口径及本轮复现）**：

- 停播关窗、两轨共 8 片段、每次读取 7 ms；目标片段刚读取完成 1 ms 后修改：修复前 v0.3-r2 **2156 ms**（负责人独立复测 2099 ms）。
- 播放中、两轨共 3 片段（两活跃 + 一远端）、每次读取 7 ms：修复前 **2002 ms**（负责人 2049 ms）。
- 既有三处 `≤2050` 断言已全部改回严格 `≤2000`。
- 独立审查随后给出正常操作补充：编辑后 +500 ms 发 `uiHello`/`refresh`/`openRequest`/`retry` → 旧实现 2067/2467/2487 ms；播放中编辑再停播 → 2140/3760 ms；停播无窗改片段元数据（裁切/静音/循环）→ 约 3920–3927 ms。

**根因**：

1. 旧实现用“上次任意同步时间/主同步间隔”作粗锚点；显式命令、窗租约早期空扫、播放中空扫都会移动普通核对锚点，把真正到期推后。
2. 6 ms 预算小于 7 ms 单次读取，每轮补读一个；普通到期未读完时停播仍按 20 ms 心跳；播放中主同步 180 ms 相位、停播 50 ms 余量叠加在周期外。
3. 片段元数据要等首次观察后再等 300 ms 去抖；`pendingMeta` 片段被排除出 `nextDueAt` 且无后续唤醒，停播单片段首次观察已约 1950 ms，再等一轮累计约 3.9 s。

第三轮验收只剩单片段动态负载：一个远端片段刚完成读取 1 ms 后改音高，播放中固定 5 ms 心跳/读 7 ms 为 1979 ms、每 8 次心跳一次 6 ms 为 2029 ms、前一次读 7 ms 而修改后读 26/60 ms 为 2002/2032 ms；停播关窗修改后读 60 ms 为 2012 ms。独立审查随后又发现 `applyRoles` 延迟改造引入两类角色路径旧 MIDI 回归：撤销角色后旧目标仍发声，以及角色切到需读取的多片段新轨、同步 incomplete 时旧 targets 仍发声。

**修复**：

- **到期时刻驱动**：`ScoreSync._pendingState` 回报 `nextDueAt`（eligible、非强制、非 pendingMeta 片段的最小 `lastSuccessMs + interval`；pendingMeta 用 `pendingMetaSinceMs + metaDebounceMs`）。`callStats.nextDueAt` 随结果返回，核心记录 `scoreNextDueAt`；停播无窗时按 `now >= scoreNextDueAt + 35 ms` 唤醒，不再依赖粗锚点。播放中在 `now >= scoreNextDueAt` 时立即发布（不等 180 ms 检查），仍以 180 ms 检查覆盖活跃窗口；停播有 UI 租约时每 400 ms 刷新。
- **锚点分离**：`lastScoreBatchAt`（任意同步）与 `lastNormalPollAt`（普通核对）分开。`uiHello`、`refresh`、`openRequest`/`retryRuntime` 与候选扫描调用 `publishScoreNow(now, true)` 保留普通锚点；窗租约/播放中的空扫只更新时间戳，不移动普通核对锚点；无 `nextDueAt` 才回落粗锚点。
- **自适应间隔与补读**：单片段停播普通轮询 1900 ms（E1 音符合计 5 次不变）、播放中上限 1850 ms，多片段 1600 ms；停播正常到期额外留 35 ms 唤醒。`scoreDrainFast` 或待补读/待发布时 `syncTimer()` 临时用 5 ms；停播无窗在最早到期前 30 ms 也临时改用 5 ms（其余空闲仍 20 ms），完成恢复。`bang()` 末尾立即 `syncTimer()`。不提高 6 ms 预算、不改 `activePollMs=300`、不放宽 `gapMs=100`。
- **元数据动态去抖**：播放/UI 租约活跃保留 300 ms（扫描密，合并拖动中间态）；停播无窗时轮询间隔已 1.6–1.9 s，首次观察已足够稳定，置 `metaDebounceMs=0` 同轮提交；`ScoreSync` 默认构造仍为 300，重新进入播放/开窗同步恢复。
- P0-01 的绝对未读时长公平排序、普通到期下一拍续读、强制优先与发布门全部保留。
- **角色命令路径安全**：`applyRolesJson` 改角色前先落定上一轮挂起结果；播放中、UI 租约活跃或刚有挂起结果时立即同步新角色。只有停播无窗且无挂起结果的首次整轨同步才延后 35 ms（给单片段周期/E1 留相位）。若相位等待期间开始播放或打开窗口，`bang()` 在 `engine.tick` 前取消等待并按新角色同步；若结果仍为 pending，则先 `preApplyPendingScoreTargets()` 再 tick。新角色同步 incomplete/失败且没有新版本时，先 `engine.suspendAutomation('role_switch')` 停止旧 targets 的自动输出，待完整新快照发布时由 `handleScoreResult` 恢复。

**修复后验证（最终构建，离线；读取耗时由假时钟推进）**：

| 场景 | 修复前 v0.3-r2 | 本轮候选 | 验收 |
| --- | ---: | ---: | --- |
| 停播关窗、2 轨 8 片段、每读 7 ms（批尾片段 523 刚读完 1ms 后编辑） | 2156 ms | **1636 ms** | 严格 ≤2000；8 片段全部复读 |
| 同上、每读 26 ms | 2308 ms | **1643 ms** | 严格 ≤2000 |
| 播放中、2 轨 3 片段（2 活跃 + 远端），7 ms 读 | 2002 ms | **1599 ms** | 严格 ≤2000；活跃仍轮询 |
| 单片段 +500ms `uiHello`/`refresh`/`openRequest`/`retry`（100/500ms 均测；有无 UI ack） | 2067–2487 ms | 本机脚本 **1937 ms**；独立审查 1840–1960 ms | 严格 ≤2000 回归通过 |
| 播放中编辑后停播：活跃片段（stop@100/250/350ms） | 2140 ms（250/350ms） | **1937 ms**（100ms 时 1937；350ms 时已在播放中检出 362ms） | 回归通过；独立审查 stop@100–1000ms 全 ≤2000 |
| 播放中编辑后停播：远端普通片段（stop@1400/1500/1550ms） | 3760 ms | **1637 / 1637 / 1602 ms**（停播发生在到期前） | 回归通过；独立审查 stop@100–1890ms 全 ≤2000 |
| 停播无窗改 `end_marker` / `muted` / `looping` | 约 3920–3927 ms | **1937 / 1930 / 1937 ms** | 回归严格 ≤2000；独立审查 7–60ms 读均 ≤2000 |
| 单片段 E1 停播 10 s | 500 传输读取 / 5 音符核对 | **500 / 5**，发布 0、UI 帧 0 | 空闲负载不回退 |
| `tools/bench-v03.mjs` `pollingWorst` | stopped8 2156 / read26 2308 / playing3 2002 | **stopped8 1636 / read26 1643 / playing3 1599**，`bothWithin2000=true` | 可复跑 |

- 回归：P1-04 在 8 片段 7/26ms + 强制同时到期补读 20→5→20ms、播放 3 片段、uiHello/refresh/openRequest/retry 8 变体、片段元数据 3 变体、播放→停播 6 变体外，新增单片段动态负载（播放心跳 5/每 8 次一次 6ms × 读取 7/26/60ms、停播读 60ms 的 timer/固定 5ms 驱动），以及 2 条角色撤销/相位回归和 1 条“角色切到多片段新轨 incomplete”回归。原有三处 `≤2000` 断言严格化；E1（`test/prd2-core.test.js`）仍 500/5。
- 正常到期由 `nextDueAt` 错峰唤醒，8 片段自然到期通常不需要 5 ms 补读；显式 `refresh` 强制 8 片段同时到期时，回归验证补读临时心跳 5 ms 并恢复 20 ms，且仍 ≤2000 ms。
- 限制（容量边界）：上述覆盖 8 片段、单次读 7–60 ms、两活跃播放片段与单片段 E1。若参与片段更多或真实 LOM 单次读取更慢（超过补读吞吐），总时间仍可能超过 2 s；停播无窗 `metaDebounceMs=0` 会让持续拖动片段的每次轮询都可能提交一个中间态（此时无声无画面，播放/开窗保留 300 ms 合并）。真机需按 P07/P08 记录最慢 LOM 调用与最慢单拍；不宣称任意 N 片段硬上界。

**第三轮单片段动态数据（最终构建）**：

| 场景（单远端片段，刚读完 1ms 后改音高） | 负责人复现/修复前 v0.3-r2 | 最终候选 |
| --- | ---: | ---: |
| 播放中固定 5ms 心跳，每次读取 7ms | 1982ms / 1979ms | **1852ms** |
| 播放中每 8 次心跳一次 6ms，其余 5ms，读取 7ms | 2016ms / 2029ms | **1852ms** |
| 播放中固定 5ms 心跳，修改后读 26ms | 2006ms / 2002ms | **1876ms** |
| 播放中固定 5ms 心跳，修改后读 60ms | 2040ms / 2032ms | **1910ms** |
| 停播关窗，修改后读 60ms（`ctx.timerMs` / 固定 5ms 驱动） | 2040ms / 2012ms | **1995ms / 1995ms** |

- 单片段动态边界（Node 假时钟）：播放中固定 5ms 或每 8 次一次 6ms 心跳、修改后单次读取 ≤150ms 时生效 ≤2000ms（读 150ms 实测 2000ms）；停播关窗单次读取 ≤65ms 时 ≤2000ms（读 65ms 实测 2000ms，读 70ms 为 2005ms）。停播边界受 E1 10s 五次核对约束，不宣称读取 >65ms 仍满足 2s。

**角色路径回归（最终构建）**：

- 播放 0.799 拍撤销 `left`：0.8 拍实际 MIDI 无旧 `on:60`，`engine.index.targets=0`。
- 播放 0.78 拍改 60→67、0.79 拍读 26ms 进入 pending 后撤销角色：落定旧挂起结果并立即按新角色同步；实际 MIDI 无 `on:67`/`on:60`。
- 停播无窗 0.799 拍改角色，35ms 相位内开始播放：在播放首拍前按新角色同步，无旧 `on:60`。
- LH 1 音符旧 `left`、RH 2 片段各读 7ms（预算 6ms）；播放 0.85 拍切 LH `none` / RH `left`：同步 incomplete 时 `autoSuspended=true` 且旧 targets 仍在，但实际 MIDI 无 `on:60`/`off:60`；完整快照发布后恢复，只有新角色 `on:64@1.1`/`off:64@1.3`，最终 targets 为 `64:left`。
- 取舍说明：角色重配加载 incomplete 期间会暂停所有自动音（包括角色未变、正在持续的音），完整新快照发布后不补发该长音；这是为保证旧角色绝不发声的保守处理，区别于“只释放被排除角色自动音”的常规语义。该状态复用 `snapshot_suspended` 诊断显示并计入 `stats.suspended`，不是同步读取失败。

### 4.3 P0-01 谱面轮询饥饿（上一轮已闭环，本轮回归）

- 根因：6 ms 预算小于 7 ms 单次读取，每轮只读一个片段；强制/活跃优先使远端普通片段被永久压住，普通到期读完后未安排下一拍。
- 修复：非强制任务按**绝对未读时长**（`lastSuccessMs` 最旧优先）排序；`stats.pollsPending>0` 时下一拍补读。保留 6 ms 预算与强制优先，不发布半成品。
- 最终复测（`repro_p001`，7 ms/次读取）：停播 2 片段第二个修改 **1634 ms** 生效；播放 2 活跃 + 1 远端远端修改 **1470 ms** 生效；60 个 300 ms 活跃 + 1 远端的饱和用例仍通过，6 s 内至少核对 2 次。

### 4.4 P0-02 真实改谱路径阻塞调度（上一轮修复 + 本轮目标缓存）

**修复链（保留上一轮）**：单趟增量签名、规范化内联缓存、身份 SHA-256 局部化/按 `_fpKey` 缓存、目标片段缓存、`TargetIndex` 有序快路径、`_refreshDerived` 双手复用索引、改谱发布/指纹刷新分拍。

**本轮新增**：`buildArrangementTargets` 的按音符增量目标重建（等长 notes 且片段元数据/角色不变），把单音编辑下片段目标重建从约 15–20 ms 降到约 4–8 ms；解决 P0-03 下一拍先切换调度目标后，真实 `editPath` 中“读取长拍 + 目标构建”叠加到 100 ms 边缘的问题。新增 `test/score.test.js` 150 步随机编辑/静音/删除/重排与全量逐字段对拍；另独立随机脚本 3,000 步（含空音符、别名、重复 note_id、循环、无效值、长度变化）0 差异，修复对象型 note_id 原地改值的 P2 后独立审查 4,000 步对拍 0 差异。

**最终基准（§5.5/§5.6 同一最终构建）**：

| 指标 | v0.2 基线 | 本轮候选 |
| --- | ---: | ---: |
| 25k+25k 单音编辑 `_readClipNotes`（Node 模块级，`detected=true`） | 109.78 ms | **14.60 ms** |
| 同上（bundle VM） | 554.28 ms | **26.69 ms** |
| `editPath` 三次最大 `bang`（真实时钟） | 1026.3 / 1026.5 / 1039.3 ms | **39.3 / 39.3 / 39.6 ms** |
| `editPath` 三次调度 gap 增量 | 3 | **0** |
| `editPath` 编辑检测延迟（含等轮询） | 同最大 bang | 250.4 / 320.7 / 112.6 ms |
| 下一空闲拍身份指纹刷新 | 基线即时包含在编辑拍 | **37.5 / 38.5 / 39.0 ms**（独立拍） |

- 改谱后引擎新目标/快照的 MIDI 输出、`upcomingEdit` 16 边界用例与 P0-03 交叉场景全部正确；编辑拍与身份刷新拍不叠加；关闭/停用/`revoked` 前先落定完整发布与指纹刷新；持续轮询待办时指纹刷新优先占一拍。
- 语义与缓存验证：签名/规范化/指纹随机对拍 0 差异（上一轮 6,000/30,000/3,000 组），`TargetIndex` 乱序/重复/非法输入对拍 0 差异；本轮目标缓存分段/音符级随机对拍 0 差异，对象型 `note_id` 原地改变会重建该音符（P2 独立审查已确认闭环）。
- 限制：Node VM 的绝对耗时受假宿主 JSON 序列化/解析与 GC 影响，`editPath` 隔离运行可见约 39–85 ms 范围（最终冻结运行最大 39.6 ms）；单次真实 LOM 读取超过 100 ms 时仍无法靠本地优化避免 gap。音符级增量只覆盖等长 notes，长度变化回退全量展开；`_snapshotImmutable` 快照契约要求变化时换新 notes 数组。

### 4.5 P1-01 性能基准测量问题（上一轮修复 + 本轮扩展）

**上一轮修复**：心跳 `ctx.Date.now` 在单次 `bang` 内真实前进；完整同步传入 `budgetMs:6`；UI 回放逐帧推进 16 ms 并把 paint 耗时计入时钟、固定帧 `playing=1`；新增真实改谱 `editPath`。基线与候选同脚本、同数据、同机冻结重跑，哈希见 §2。

**本轮扩展**：`tools/bench-v03.mjs` 新增：

- `upcomingEdit`（P0-03）：固定 120 BPM/示范/0.8 拍起音，0.79 拍同步，读取 24/25/26/30 ms × 改音高/静音/删除/改起音 16 用例，以及 0.82 拍交叉场景；记录核心实际 MIDI 字节解析出的 Note On/Off、拍位、`deferred`、版本变化与 `allCasesCorrect`。受控假时钟（仅读取耗时/心跳由模拟推进），字节是真核心 outlet 输出，不是 Live 音频延迟。
- `pollingWorst`（P1-04）：按停播 20/补读 5 ms、播放 5 ms 的 metro 模拟，复跑停播 8 片段 7/26 ms 读与播放 3 片段的“目标刚读完 1 ms 后编辑”，并增加 6 个单片段动态场景（播放 5ms 固定/每 8 次一次 6ms × 读 7/26/60ms；停播读 60ms 的 timer/固定 5ms 驱动），记录严格 ≤2000 判定、定时器切换、片段复读和活跃片段继续轮询。自然到期由 nextDueAt 驱动时 `saw5msDrainHeartbeat=true/false` 均表示按到期补读；强制同时到期补读由回归覆盖。

基线（v0.2）、候选与修复前 v0.3-r2 的原始 JSON 均保留 `environment.coreSha256/uiSha256` 与完整样本；三个文件已用最终脚本重跑（v0.2 全部节；v0.3-r2 仅 `edit`、`upcoming`、`polling` 三节）。

### 4.6 P1-02 自适应画质振荡（上一轮修复，本轮回归）

- 上一轮已改为名义档位倍率（0/1 约 1.75，1/2 约 1.5）+ 120 帧失败试探保护 + 恢复后二次尖峰按原始慢帧计数区分 + 600 快帧重估 + 扣本档 paint 的送帧节奏判断；本轮 UI 代码未改动，相关 5 条 UI 用例继续通过：固定 0.007 ms 负载 420 帧仅一次 0→1 并稳定；0.006 ms 稳态 + 4/6 帧 0.03 ms 瞬时卡顿恢复 0 级；保护窗内再遇 1/2 帧新尖峰仍恢复；停播 200 ms/外部慢帧不振荡；窗口重开清档。
- 真机标定限制：若真实 mgraphics 档位耗时比高于名义倍率（0/1 >1.75 或 1/2 >1.5），600 快帧重估可能在稳定慢负载上产生约 10–13 s 周期恢复试探；当前合成夹具约 1.75 不触发，需真机按 P04/V08 实测后标定（见 design.md §4.2）。

### 4.7 P1-03 二级降级保留练琴信息（上一轮修复，本轮回归）

- 二级保留左右手刻线、目标琴键角色内框、音块标签（L/R 或音名）、小节号、循环文字、键位、时值、经过区、判定线、实按填充与三种计时符号；去掉装饰性渐变/泛光/暗带/阴影/闪点/扩散环，衬底改方形，循环线单实线。
- 最终 UI 回放（H 16 拍 1120×780，合成慢画布 8 µs）：正常 1,943.3 次 fill+stroke/帧、2.99/3.78/4.32 ms；二级 1,882.0 次/帧、18.53/19.21/19.35 ms（中位/P95/最大），保留信息断言全部通过；H 16 拍正常帧中位约 3.0 ms，较基线约 6.4 ms 下降。二级调用数不再近似减半是有意保留练琴信息的代价。

## 5. 同条件性能对照（固定方法，最终构建）

工具：[`tools/bench-v03.mjs`](../../tools/bench-v03.mjs)（`npm run bench:v03`）。原始样本与完整最大值见 [baseline-v0.2.json](./measurements/baseline-v0.2.json)、[candidate-v0.3.json](./measurements/candidate-v0.3.json)、[pre-fix-v0.3-r2.json](./measurements/pre-fix-v0.3-r2.json)。下表单位 ms，“中位 / P95 / 最大”。

### 5.1 `ScoreSync._readClipNotes`（Node 模块级）

条件：两片段 16/2,500/25,000 音符，预热 5 轮、测量 25 轮，`changed=0`；`reuse` 复用数组，`fresh` 新建同内容对象，`jsonParse` 每轮解析新对象；无额外读取延迟。

| 场景 | v0.2 基线 | v0.3 候选 |
| --- | ---: | ---: |
| 16+16 reuse / fresh / jsonParse | 0.09/0.13/0.18 · 0.07/0.08/0.08 · 0.07/0.09/0.09 | 0.01/0.02/0.02 · 0.01/0.02/2.01 · 0.02/0.02/0.03 |
| 2,500+2,500 reuse / fresh / jsonParse | 9.81/10.77/11.40 · 10.03/11.24/11.58 · 11.06/12.12/15.93 | 0.03/0.36/0.40 · 0.12/0.14/0.27 · 1.11/1.16/1.16 |
| 25,000+25,000 reuse / fresh / jsonParse | 107.09/113.95/114.61 · 108.35/110.77/116.25 · 118.09/124.25/129.72 | 0.33/0.35/0.36 · 1.02/1.60/7.29 · 11.28/14.10/14.34 |
| 25,000+25,000 单音编辑 `editDetection` | 109.78 ms，`detected=true` | **14.60 ms，`detected=true`** |

### 5.2 bundle VM 口径

| 场景（25 轮） | v0.2 基线 | v0.3 候选 |
| --- | ---: | ---: |
| 16+16 reuse / fresh / jsonParse | 0.34/0.39/0.40 · 0.31/0.39/0.55 · 0.33/0.38/0.59 | 0.01/0.02/0.02 · 0.01/0.02/0.02 · 0.02/0.02/0.02 |
| 2,500+2,500 reuse / fresh / jsonParse | 48.24/50.62/51.59 · 48.17/48.84/49.07 · 48.94/49.45/51.14 | 0.52/0.59/0.83 · 0.54/0.70/0.99 · 1.58/1.73/2.41 |
| 25,000+25,000 reuse / fresh / jsonParse | 485.94/498.71/498.98 · 486.32/493.06/493.30 · 554.22/588.80/734.62 | 5.21/5.66/5.79 · 5.59/7.18/10.04 · 16.08/16.80/17.11 |
| 25,000+25,000 单音编辑 `editDetection` | 554.28 ms | **26.69 ms** |

### 5.3 完整 `ScoreSync.sync`（180 ms 节奏播放，24 轮稳态，传入预算 6 ms）

| 场景 | v0.2 中位/P95/最大 | v0.3 中位/P95/最大 | 候选每 24 轮 |
| --- | ---: | ---: | --- |
| M：2×25k + 14 非参与轨，`fresh` | 244.44/525.52/538.00 | **2.83/8.84/18.44** | notes 24、meta 1,824、publishes 0、budgetExhausted 0、末尾 pending 0 |
| M：同上，`jsonParse` | 248.06/505.11/519.34 | **8.12/8.97/9.78** | notes 23、meta 1,824、publishes 0、budgetExhausted 1、末尾 pending 0 |
| 小片段：2 轨×100 片段×10 音符，`fresh` | 2.58/3.46/3.47 | **1.05/1.16/1.23** | notes 312、meta 49,344、publishes 0、末尾 pending 5 |
| 小片段：同上，`jsonParse` | 2.66/3.53/3.53 | **1.13/1.25/1.34** | notes 312、meta 49,344、publishes 0、末尾 pending 5 |

小片段 24 轮末尾 `pollsPending=5` 是固定窗口内预算尚未排空；真实核心按 P0-01/P1-04 的下一拍续读收敛。

### 5.4 心跳与调度（真实时钟 5 ms 节拍，M 50k 目标，示范开）

方法：假 LiveAPI 缓存 `get_notes_extended` JSON 字符串；真实 `Date.now`；总长 6 s，前 2 s 预热、稳态 4 s；`Date.now` 在单次 bang 中推进；gap 只统计稳态增量。

| 指标 | v0.2 基线 | v0.3 候选 |
| --- | ---: | ---: |
| 稳态 bang 间隔 中位 / P95 / P99 / 最大 | 546.08 / 572.83 / 572.83 / 572.83 | **4.99 / 6.32 / 11.65 / 17.79** |
| 稳态样本数 | 7 | 761 |
| 间隔 >50 ms / >100 ms | 7 / 7 | **0 / 0** |
| 稳态调度 gap 次数 | 7 | **0** |
| 稳态同步调用 / 最大同步耗时 | 12 / 572.75 ms | 60 / 17.72 ms |
| 全段调度 gap（含预热） | 10 | **0** |
| 示范 Note On 数 | 4 | **98** |

### 5.5 真实改谱心跳（`editPath`，三次单音编辑，25k+25k，真实时钟）

| 指标 | v0.2 基线（三次） | 本轮候选（三次） |
| --- | ---: | ---: |
| 最大 bang 时长 | 1026.3 / 1026.5 / 1039.3 ms | **39.3 / 39.3 / 39.6 ms** |
| 编辑检测延迟（含等轮询） | 1026.3 / 1026.5 / 1039.3 ms | 250.4 / 320.7 / 112.6 ms |
| 编辑拍同步耗时 | 1026.2 / 1026.4 / 1039.2 ms | 39.2 / 39.2 / 39.5 ms |
| 身份指纹刷新 | 即时包含在编辑拍 | 独立拍 **37.5 / 38.5 / 39.0 ms** |
| 每 trial 调度 gap 增量 | 1 / 1 / 1（总 3） | **0 / 0 / 0** |
| 修复前 v0.3-r2 对照 | — | max bang 47.5 / 48.9 / 40.4 ms，gap 0/0/0 |

- 目标增量重建后，P0-03 下一拍前置 `preApplyTargets` 在分段计时中约 4–8 ms（上一版约 15–20 ms）；`TargetIndex` 重建约 10–13 ms，下一拍总耗时约 20–30 ms。
- 最终候选 `editPath` 三次编辑均检测到并应用；`upcomingEdit` 同时验证了实际 MIDI 输出（§5.6）。
- 波动说明：同一构建隔离重复运行曾见 maxBang 约 39–85 ms 范围；Node 假宿主的 GC/JSON 解析与硬件噪声会影响绝对毫秒；真机需按 P08 记录最慢单拍、预算实际能否降低 Max 线程阻塞，以及 GC 是否会造成 >100 ms 间歇。

### 5.6 临近演奏音符编辑（`upcomingEdit`，假时钟、实际 MIDI 输出）

场景：120 BPM、示范开、原 MIDI 60 在 0.8 拍起音、0.78 拍编辑、0.79 拍开始同步；读取耗时由假网关推进；字节解析自核心真实 outlet 流。

| 编辑（读取 24/25/26/30 ms） | 修复前 v0.3-r2 实际 Note On | 本轮候选实际 Note On |
| --- | --- | --- |
| 改音高 60→67 | 24ms：67@0.8；**25/26/30ms：60@0.8** | 24/25/26/30ms：**67@0.8**（随后 Note Off 67，全程无 60） |
| 静音 | 24ms：无；**25/26/30ms：60@0.8** | 24/25/26/30ms：**无** |
| 删除 | 24ms：无；**25/26/30ms：60@0.8** | 24/25/26/30ms：**无** |
| 起音 0.8→0.9 | 24ms：60@0.9；**25/26/30ms：60@0.8 + 60@0.9** | 24/25/26/30ms：**仅 60@0.9** |
| 0.82 起音、50ms 静音、380ms 同步、26ms 读取 | 380ms `deferred=true`；410ms **on:60**；415ms **off:60** | 380ms `deferred=true`、406ms 已有新快照；410/415ms **均无 MIDI 字节** |
| v0.2 基线对照 | — | 16/16 与交叉场景“正确”，但来自长时间同步阻塞（`editPath` ~1.03–1.04 s）而非及时切换 |

- 修复前 24ms 立即发布路径也正确，25ms 起进入延迟发布后 12/16 用例错误；候选 16/16 + 交叉场景全部正确。`tools/bench-v03.mjs` 输出 `allCasesCorrect=true`、`crossingOnsetMute.correct=true`。
- 回归：`test/v03-performance.test.js` 两条 P0-03 用例复用同样的假时钟假设；读取耗时边界为 24ms（不延迟）与 25/26/30ms（延迟）。

### 5.7 最坏轮询（`pollingWorst`，假时钟 metro 模拟）

| 场景（目标刚读完 1 ms 后编辑） | v0.2 基线 | 修复前 v0.3-r2 | 本轮候选 |
| --- | ---: | ---: | ---: |
| 停播关窗 2 轨 8 片段，每读 7 ms（20/5 ms 补读模拟） | 1956 ms | 2156 ms | **1636 ms** |
| 停播关窗 2 轨 8 片段，每读 26 ms | 1968 ms | 2308 ms | **1643 ms** |
| 播放中 2 轨 3 片段（2 活跃 + 远端），每读 7 ms | 2186 ms | 2002 ms | **1599 ms** |
| 候选 8 片段全部复读 / 活跃片段继续轮询 | — | — | 是 / 是（`bothWithin2000=true`） |
| 严格 ≤2000 | 停播通过（7ms）/播放不通过 | 均不通过 | **全部通过** |

负责人独立复测为 2099/2049 ms（停播 8 片段/播放 3 片段），本轮修复前复现 2156/2002 ms（最终基准 26ms 读为 2308 ms），同一根因与量级。三处旧 `≤2050` 断言已全部改为 `≤2000`。候选本表自然到期 `saw5msDrainHeartbeat=true` 且 `restored20msIdleHeartbeat=true`（到期前 30 ms 快窗与补读）；同时到期的 8 片段补读由 `v03` 回归另外验证 20→5→20 ms 与 ≤2000 ms。

单片段动态负载（同一 `pollingWorst.singleClipDynamic`，目标刚读完 1 ms 后改音高）：

| 场景 | v0.2 基线 | 修复前 v0.3-r2 | 最终候选 |
| --- | ---: | ---: | ---: |
| 播放中固定 5ms 心跳，读 7ms | 1982 ms | 1982 ms | **1852 ms** |
| 播放中每 8 次心跳一次 6ms，读 7ms | 2016 ms | 2016 ms | **1852 ms** |
| 播放中固定 5ms 心跳，读 26ms | 2001 ms | 2006 ms | **1876 ms** |
| 播放中固定 5ms 心跳，读 60ms | 2035 ms | 2040 ms | **1910 ms** |
| 停播关窗，timer 驱动，读 60ms | 2020 ms | 2040 ms | **1995 ms** |
| 停播关窗，固定 5ms 驱动，读 60ms | 2005 ms | 2010 ms | **1995 ms** |
| 严格 ≤2000（6 场景） | 1/6 | 1/6 | **6/6** |

### 5.8 UI 绘制回放（假 mgraphics，每帧推进 16 ms，固定帧 `playing=1`）

方法：`TargetIndex` 预生成 75 帧固定窗口（M 8 拍、H 16 拍），基线与候选的 `ui.bundle.js` 收到完全相同 `ylwin/ylsnap`；每帧事件前推进 16 ms，paint 期间真实耗时继续推进；预热 15 帧、测量 60 帧；合成慢画布每 fill/stroke 8 µs、show_text 16 µs。块数按“基线 / 候选”列出。

| 场景 | 块数 | v0.2 中位/P95/最大 | v0.3 中位/P95/最大 | fill+stroke/帧 | 最高降级 |
| --- | ---: | ---: | ---: | ---: | ---: |
| M 8 拍 760×520 | 74/76 | 0.83/0.91/1.08 | 0.66/0.83/1.04 | 861.8 → 861.5 | 0→0 |
| M 8 拍 1120×780 | 74/76 | 0.82/0.93/1.00 | 0.66/0.79/0.97 | 867.6 → 867.4 | 0→0 |
| M 8 拍 1400×900 | 74/76 | 0.82/0.95/2.22 | 0.66/0.89/1.80 | 870.1 → 870.2 | 0→0 |
| H 16 拍 760×520 | 753/755 | 6.46/6.67/6.99 | 3.35/3.62/4.33 | 1942.0 → 1942.5 | 0→0 |
| H 16 拍 1120×780 | 753/755 | 6.45/6.65/6.99 | 2.99/3.78/4.32 | 1942.8 → 1943.3 | 0→0 |
| H 16 拍 1400×900 | 753/755 | 6.47/6.68/7.29 | 3.00/3.52/3.86 | 1942.8 → 1944.0 | 0→0 |
| H 1120×780 合成慢画布 8 µs | 753/753 | 22.54/23.04/31.31 | 18.53/19.21/19.35 | 1941.9 → 1882.0 | 0→2 |

- 二级保留信息后调用约 1,882 次/帧；这是有意保留目标框、刻线、标签的代价，仍低于无降级基线，并由核心把送帧降到 33 ms（约 30 fps）。
- 降级/恢复/停播/外部慢帧的完整状态机由 `v03-performance` 的 5 条 UI 用例覆盖；最终候选 `degradeSwitches=1`、最终 2 级、无恢复抖动（合成慢画布场景）。

### 5.9 E1 停播/关窗空闲（10 s，5 ms 心跳，无窗口 ack）

| 指标 | v0.2 | v0.3 候选 |
| --- | ---: | ---: |
| 传输属性读取 | 500 | 500（≤1,200） |
| 单片段音符核对 | 5 | 5（≤5） |
| 谱面发布 / 状态发布 | 0 / 0 | 0 / 0 |
| `ylwin` / `ylsnap` 消息 | 0 / 0 | 0 / 0 |

候选的 `nextDueAt` 到期唤醒与元数据上下文切换不改变 E1 的音符核对/传输读取计数；停播无窗元数据去抖为 0 只在变化发生后的首次轮询提交，不增加空闲同步次数。

## 6. 正确性与回归证据（离线）

| 主题 | 证据 |
| --- | --- |
| P0-03 延迟发布 | 新增 2 条 v03 用例：改音高/静音/删除/改起音 × 24/25/26/30ms；0.82 拍静音交叉场景。实际 MIDI Note On/Off 由 `env.out[0]` 解析；候选全通过，修复前 v0.3-r2 复现 12/16 错误与 `on:60 @410 / off:60 @415` |
| P1-04 轮询/命令/过渡/元数据/动态/角色 | 三处旧 `≤2050` 全部改为严格 `≤2000`；8 片段 7/26ms + 强制同时到期补读、播放 3 片段、uiHello/refresh/openRequest/retry 8 变体、片段元数据 3 变体、播放→停播 6 变体、单片段动态 6 场景、角色撤销/相位/多片段新轨 3 条回归全部通过；独立审查最终确认无剩余 >2000ms 与旧 MIDI 路径；E1 仍 500/5 |
| 8 片段公平/预算 | 8 片段 4ms 读、预算 2ms 分批不半发布；60 活跃饱和远端测试仍通过；普通任务绝对未读时长排序未回退 |
| 目标缓存（片段/音符） | 原有片段缓存等价测试 + 新增 150 步随机等长/变长/静音/重排/循环对拍；独立 3,000 步与审查 4,000 步随机对拍 0 差异；对象型 note_id 原地改值重建；未标记快照仍强制全量 |
| 改谱变化路径 | 模块 `editDetection` 109.78→14.60 ms；VM 554.28→26.69 ms；`editPath` 最大 bang 39.3–39.6 ms、gap 0、身份刷新 37.5–39.0 ms 独立拍；关闭/停用/收回前落定发布与指纹；持续轮询待办时优先刷新 |
| 签名/指纹语义 | 6,000 组原始输入规范化、30,000 组签名分类、3,000 组指纹随机对拍与旧版 0 差异；导出签名原始输入、指纹 `truthy` 口径回归通过 |
| UI 降级/恢复 | 固定 0.007 ms 负载 420 帧仅 1 次 0→1 并稳定；瞬时 4/6 帧卡顿恢复 0 级；保护窗内再遇 1/2 帧新尖峰仍恢复；1→2/2→1→0、停播 200ms、外部 30ms 慢帧 200 帧不振荡、窗口重开清档 |
| 二级保留信息 | 二级左右手刻线、目标键角色内框、音块标签、小节号文本断言全部通过；判定线/实按/时值/逐键符号保留 |
| 协议与旧行为 | **278/278**：`uiAck` 形态未变；`uiPerf` 仅级别变化发送；`yldiag` 新字段；E1–E3、`gapMs=100`、判定、循环/定位、MIDI 来源计数、重复设备纯逻辑、身份持久化、构建产物全部通过 |

## 7. 独立审查与处置

上一轮（第一轮复验）审查发现并已处理：P1-02 瞬时尖峰污染 EWMA 导致永久降级；保护窗内新尖峰被误判为倍率不足；P0-01 饱和轮询归一化 overdue 仍饿死远端；编辑后立即关闭/收回运行资格丢失挂起发布/指纹；持续轮询无限推迟指纹刷新；导出签名原始输入兼容；指纹标志 `truthy` 口径；过期文档/基准。上一轮最终复核确认五项复验问题离线闭环、无新 P0 阻塞。

本轮第二轮复验独立只读审查分多轮完成，发现并已处理：

| 来源 | 问题 | 处理与回归 |
| --- | --- | --- |
| 本轮审查（P1-04，高） | 编辑后 +500ms `uiHello`/`refresh` 重置普通轮询锚点，单片段停播检出 2460ms | 拆出 `lastNormalPollAt`，显式命令 `keepPollAnchor=true`；随后又改为 ScoreSync `nextDueAt` 到期驱动，命令空扫不再影响到期；新增 8 变体回归，最终复测 1937ms（独立审查 1840–1960ms） |
| 本轮审查（P1-04，高） | `openRequest`/`retryRuntime` 本体仍重置锚点（2067/2460ms） | `retryRuntime` active 同步改为 keep；到期驱动使命令空扫不再决定下一次核对；新增 openRequest/retry 变体 |
| 本轮审查（P1-04，高） | 播放→停播：活跃片段 2140ms、远端 3760ms（播放中空扫污染普通锚点，停播后重新等一整周期） | 停播无窗按 `nextDueAt` 到期唤醒；普通锚点只在非空扫推进；新增活跃/远端停播 6 变体回归，最终复测活跃 1937ms、远端 1602–1637ms，独立审查确认 1960ms 内 |
| 本轮审查（P1-04，中） | 8 片段 26ms/读为 2003ms（固定 1700ms/margin 50 不足） | 多片段普通轮询 1600ms；随后 nextDueAt 到期驱动使 7/26/40/50/60ms 读均 ≤2s；回归参数化 7/26ms 并验证强制同时到期补读 20→5→20ms |
| 本轮审查（P1/P07，中） | 停播无窗片段元数据去抖：`end_marker`/`muted`/`looping` 约 3920–3927ms（既有路径） | `nextDueAt` 纳入 pendingMeta 到期；播放/窗口保留 300ms 去抖，停播无窗首次观察即提交；最终复测 1937/1930/1937ms，新增元数据回归；独立审查 7–60ms 读均 ≤2000ms |
| 本轮审查（P2，低） | 对象型 note_id 原地改字符串仍复用旧目标 | `sameNoteForTargets` 对对象/函数字段一律重建该音符；新增对象 note_id 用例，独立 1,000–4,000 步随机对拍 0 差异 |
| 本轮审查（性能） | P0-03 前置目标构建可能叠加到 100ms，editPath 偶发 gap | 按音符增量目标缓存；最终 `preApplyTargets` 约 4–8ms，`editPath` gap 0；独立审查确认 |
| 本轮审查（文档） | 报告/JSON/哈希仍停留上一构建、测试计数过期 | 最终构建后重跑 `npm test`、三份基准并冻结重写本报告与 README |

第三轮独立审查又分多轮发现并已处理：

| 来源 | 问题 | 处理与回归 |
| --- | --- | --- |
| 第三轮审查（P0，角色路径） | `applyRoles` 改为下一拍同步后，播放中撤销角色仍按旧 `left` 目标发出 `on:60`；已有 pending 时还会先发出旧角色 `on:67` | 改角色前先落定旧 pending；播放/UI 活跃或有挂起时立即同步新角色；仅停播无窗无挂起才保留 35ms 相位；新增播放撤销（无/有 pending）与相位内起播 2 条回归 |
| 第三轮审查（P0，角色路径） | 角色切到需读取的多片段新轨、同步 incomplete 时旧 targets 仍持续约 100ms，实际发出旧 `on:60` | 新角色同步 incomplete/失败且无新版本时 `suspendAutomation('role_switch')`，完整新快照发布后恢复；新增 LH→RH 两片段 7ms 读回归，实际仅新角色 `on:64` |
| 第三轮审查（非阻塞） | 角色重配 incomplete 期间暂停所有自动音（含未变角色长音）且不补发；`role_switch` 复用 `snapshot_suspended` 诊断 | 明确记录为本轮保守取舍；旧角色绝不发声优先于未变长音连续，后续可细分只抑制被移除角色 |

第三轮最终独立复核（当前构建 core `5cad2b8f…`、278/278、v03 33/33、`git diff --check` 无输出）结论：**P0-03 角色路径、P1-04 单片段动态/E1、P2 全部闭环，无阻塞，可以冻结最终构建/基准/文档**。审查保留的非阻塞提示为：停播无窗 `metaDebounceMs=0` 会在持续拖动片段时每次轮询提交中间态（无声无画面，播放/开窗仍保留 300ms 合并）；多片段/单次读超过本轮覆盖规模时仍可能 >2s 的容量边界；单片段停播读取 >65ms 受 E1 约束不保证 2s；角色重配加载期间暂停所有自动音且不补发。均已写入 §4.2 与 design §2.4/§3.6。

## 8. 验收项对照（P01–P08 / V01–V10 / T01–T13）

| 编号 | 离线结论（本轮实际执行） | 真机 / 硬件结论 |
| --- | --- | --- |
| P01 无响应/崩溃/掉音/挂音/过期补音/误吞/重复 MIDI | 278/278 回归通过；心跳 gap=0、过期起音 0；P0-03 新目标切换经过实际 MIDI 字节验证；角色切换旧 MIDI 3 条回归通过 | **未执行**（无 Live/ASM49）；离线 98 个示范音符合 120 BPM 预期 |
| P02 E1 停播 10 s | 传输读取 500、单片段核对 5、重建/发布 0、UI 帧 0（§5.9） | **未执行**（CPU/后台真实停播） |
| P03 重复设备额外开销 | 假 Dict/双实例逻辑回归通过；`revoked` 分支停止后不再写状态/发轨道消息 | **未执行**（真实 Dict/生命周期） |
| P04 S/M/H 帧间隔与帧率 | 只有 JS paint 回放（M 0.66 ms、H 2.99 ms 中位）与合成慢画布闭环；真实呈现帧间隔未测 | **未执行**（60 fps / P95≤25 ms 目标） |
| P05 后台返回 | 旧逻辑回归通过（无失焦急停、hello 重取传输）；未改窗口状态机 | **未执行** |
| P06 起音到可见反馈/音频延迟/拍点偏差 | 判定/插值/计时回归通过；未改判定时间戳 | **未执行**（无 ASM49/声卡/音源） |
| P07 改谱生效 | 离线 `editPath` 三次最大 bang **39.3–39.6 ms**、gap 0；停播 8 片段 7/26ms **1636/1643 ms**、播放 3 片段 **1599 ms**、显式命令/播放→停播/片段元数据/单片段动态均严格 ≤2000 回归通过；**真实 LOM 耗时、保存时序未验证** | **未执行**（真机最慢单次 LOM/保存竞态、容量边界） |
| P08 资源稳定性 | E1 计数不变；UI 送帧只在级别变化报告；无真实 CPU/内存/30 分钟趋势 | **未执行** |
| V01 完整练习流程 | 核心↔UI 联动假绘制回归通过 | **未执行**（无录屏/实琴） |
| V02 三档尺寸/主题/键数/预览 | 760×520、1120×780、1400×900 与 49/61/88 键回归通过；调用数已核 | **未执行真实截图/主题** |
| V03 落线/按住/松开/余光/下一同音 | view-model/UI 模拟通过；缓存/索引改动有等价回归 | **未执行逐帧录像** |
| V04 E3/边界/校准/关反馈 | engine/UI/core 旧回归通过（未改判定规则） | **未执行实琴** |
| V05 重复设备 | 纯逻辑/假环境回归通过（revoked 状态先落定） | **未执行** |
| V06 前后台/长时间 | 未新增真机证据；停播/慢帧/恢复有离线回归 | **未执行** |
| V07 E2/失联/循环/恢复 | scheduler/core 旧回归通过；离线心跳 0 gap | **未执行** |
| V08 M/H 负载/缩放/降级/30 分钟 | §4.6/§5.8 离线对照；降级保留信息断言通过；真实 30 分钟未测 | **未执行** |
| V09 改谱/撤销/失败/重开 | 逐字段/撤销/顺序/预算不半发布/失败保留旧版/关闭落定通过；P0-03 改音高/静音/删除/改起音实际 MIDI 通过；P1-04 8/3 片段、命令、停播过渡、片段元数据、单片段动态严格 2s 回归通过；角色撤销/切换 multipart incomplete 旧 MIDI 回归通过 | **未执行真实 LOM 编辑与保存重开** |
| V10 ASM49/循环 20 轮/急停/旁通 | 旧 MIDI 字节/来源计数/panic 纯逻辑回归通过 | **未执行**（无硬件/音源） |
| T01–T13（原 PRD） | 适用离线回归通过；T12 性能部分有离线代理与 gap 数据 | **均未执行真机**；v0.2 未验证项清单继续有效 |

**结论**：两轮复验累计七项问题及第三轮收尾在离线实现、专项回归、固定方法基准上均已闭环：P0-01 轮询不再饥饿/饱和仍保远端、P0-02 变化路径分段压缩并分拍、P0-03 延迟发布与角色切换不再用旧目标触发旧 MIDI、P1-01 基准方法修正并扩展、P1-02 固定与瞬时负载稳定、P1-03 二级保留练琴信息、P1-04 音符/命令/停播过渡/片段元数据/单片段动态最坏轮询严格 ≤2000 ms。**Live 12 / 随附 Max / ASM49 真机加载、真实帧时间、资源与音频延迟验收仍未执行，不能对外宣称达到 P01–P08 或 V01–V10 的真机发布标准。**

## 9. 复现

```bash
npm test                         # 重建 build/ 与 dist/，再跑 278 项 Node 测试；期望 278 pass
git diff --check                 # 无输出
shasum -a 256 dist/YL-Practice.amxd build/core.bundle.js build/ui.bundle.js build/manifest.json

# 同条件前后对照（v0.2 基线 + 最终候选；当前脚本同时包含 upcomingEdit/pollingWorst）
node tools/bench-v03.mjs --label baseline \
  --core docs/03-performance-stability/baseline/core.bundle.js \
  --ui docs/03-performance-stability/baseline/ui.bundle.js \
  --module-src docs/03-performance-stability/baseline/src-v0.2 \
  --out docs/03-performance-stability/measurements/baseline-v0.2.json
node tools/bench-v03.mjs --label candidate \
  --out docs/03-performance-stability/measurements/candidate-v0.3.json

# 修复前 v0.3-r2 的 P0-03 / P1-04 对照（只跑 edit/upcoming/polling）
node tools/bench-v03.mjs --label v03-r2-pre-fix \
  --core docs/03-performance-stability/baseline/core-v0.3-r2.bundle.js \
  --ui docs/03-performance-stability/baseline/ui-v0.3-r2.bundle.js \
  --skip notes,notes-module,sync,heartbeat,ui,idle \
  --out docs/03-performance-stability/measurements/pre-fix-v0.3-r2.json

# 只看某一节（例如 upcoming/polling/editPath）：
node tools/bench-v03.mjs --label quick --skip notes,notes-module,sync,heartbeat,ui,idle --out /tmp/quick.json
```

对照时先核对 JSON 的 `environment.coreSha256/uiSha256` 与当前 `build/`、归档 bundle 哈希；修改 `src/`、测试或构建脚本后必须重跑 `npm test` 与对应基准再写交付记录。

## 10. 交付物清单

- 设备：[`dist/YL-Practice.amxd`](../../dist/YL-Practice.amxd)（432,420 bytes，哈希见 §2）；构建清单 [`build/manifest.json`](../../build/manifest.json)。
- 源码：`src/core/max-core.js`、`src/core/practice-engine.js`、`src/core/score.js`、`src/core/score-sync.js`、`src/core/target-index.js`、`src/core/settings-state.js`、`src/ui/practice-ui.js` 等。
- 测试：`test/v03-performance.test.js`（33 项）、`test/score.test.js`（13 项）、其余 232 项回归。
- 基准：`tools/bench-v03.mjs`（含 upcomingEdit/pollingWorst）、[`measurements/baseline-v0.2.json`](./measurements/baseline-v0.2.json)、[`measurements/candidate-v0.3.json`](./measurements/candidate-v0.3.json)、[`measurements/pre-fix-v0.3-r2.json`](./measurements/pre-fix-v0.3-r2.json)、归档修复前 bundle 与 [`baseline/`](./baseline/)。
- 文档：本报告、[design.md](./design.md)、[README.md](./README.md) 的 v0.3 状态；根 [README.md](../../README.md) 版本说明。
- 未交付（真机依赖）：Live 12 加载截图/控制台记录、真实帧间隔与 CPU/内存采样、ASM49 与音源录音、P01–P08 真机结论、V01–V10 实机结论。
