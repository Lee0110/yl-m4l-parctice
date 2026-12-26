<div align="center">

# 🎹 YL 练琴

**Ableton Live 12 · Max for Live MIDI Effect**

看谱 · 听示范 · 分手跟练 · 实时演奏反馈

把一台轻量、离线、只读谱面的练琴设备，放进你的 Ableton Live MIDI 轨。

[![Version](https://img.shields.io/badge/version-v0.2.0-2563EB?style=flat-square)](#当前版本-v020)
[![Platform](https://img.shields.io/badge/platform-Ableton%20Live%2012%20%C2%B7%20macOS-111827?style=flat-square)](#环境要求)
[![Tests](https://img.shields.io/badge/tests-242%20passed%20%C2%B7%20offline-16A34A?style=flat-square)](#验证与已知限制)
[![Runtime](https://img.shields.io/badge/runtime-zero%20dependencies-64748B?style=flat-square)](#从源码构建)
[![Real Device](https://img.shields.io/badge/real%20device-validation%20pending-D97706?style=flat-square)](#验证与已知限制)
[![License](https://img.shields.io/badge/license-MIT-3B82F6?style=flat-square)](LICENSE)

[功能亮点](#功能亮点) · [快速开始](#快速开始) · [操作速览](#操作速览) · [工程架构](#工程架构) · [验证与限制](#验证与已知限制) · [文档](#文档)

</div>

---

## 这是什么？

**YL 练琴**是运行在 Ableton Live 12 的 MIDI 轨上的单台自包含 Max for Live MIDI Effect。

- 从 Arrangement 的 MIDI clips 读取左手 / 右手 / 未分手声部，**只读谱面，不改 Live 路由、音源或音符数据**。
- 把乐谱画成可切换 49、61、88 键的瀑布流：未来音符、经过区、循环边界和正在持续的音，一屏看清。
- 可以在合适的时间替你弹出示范或单手伴弹，再把舞台交还给你。
- 根据当前宿主拍位判断每一次现场起音：准、偏早、偏晚、持续重合；不显示分数或“弹错了”的弹窗。
- 用独立来源计数协调“你按的键”和“设备自动弹出的键”，关窗、停播、急停、长间隔恢复都不吞现场输入。

> 设计目标是 **离线、零第三方运行依赖、只做练琴这一件事**。设备源码以纯 JavaScript 嵌入两个 Max patcher：核心 `v8` 与浮窗 `v8ui`。

## 当前版本 v0.2.0

v0.2 聚焦两件事：**更像练琴的演奏反馈**，以及**宿主重启、循环、拖动片段和失败时的可预期行为**。

| 方向 | 本版本能力 |
| --- | --- |
| 🎨 新版浮窗 | 单行顶栏、49 / 61 / 88 键、未来预览与经过区、80% 判定线、原位设置页、可折叠诊断 |
| 🎯 演奏反馈 | 逐键命中菱形与软早/软晚折角、长音持续扫光与白边、松手 520 ms 余光、三连音稳定对齐 |
| 🤝 分手跟练 | 双手 / 左手 / 右手；示范、单手伴弹、现场与自动音来源隔离、独立急停 |
| 🔁 节拍与循环 | 真实 Arrangement 循环折返、定位、长间隔保护、>400 ms 无新样本不再外推拍位 |
| 🧩 增量谱面同步 | 自适应分批读取、拖动元数据去抖、按需发布、读取失败保留上一有效版本 |
| 🛡️ 宿主稳定性 | 重复设备运行资格租约、关窗停推、传输失败退避、失败暂停自动声部、下次起播重新武装 |
| 💾 设置与身份 | 设置随 Set 持久化、基于谱面结构指纹恢复角色、歧义/缺失保留待确认、不按轨名猜身份 |
| 🧪 离线回归 | 242 项 Node 测试覆盖核心、界面、身份恢复、压力代理、构建产物与评审回归 |

## 功能亮点

### 🎼 看谱：只读 Arrangement，不写你的音乐

- 从一个或多个参与角色的 MIDI clips 展开可播放目标；静音、非 MIDI、空轨和弹奏轨不进入谱面。
- 预览拍数 4 / 8 / 16 拍；显示左右手配色或音名模式；经过区留下刚过线的短音与上一轮视觉副本。
- 循环开启时画出循环范围、折返线、当前轮与后续轮；循环前已经真实起音的长音保留尾音，不伪造未来重复。
- 界面每帧只查询可见窗口内的目标，不把整首曲子实例化到绘制层。

### 🤝 跟练：示范、单手、自己弹

- **示范**：按谱面自动触发音符，适合先听一遍；不点亮“实按”层，也不触发命中判定。
- **单手跟练**：例如左手跟弹、右手开启伴弹；回到双手模式时伴弹自动关闭。
- **来源计数**：同一音高既被现场按住又被设备自动弹奏时，按 MIDI 来源分别管理按下与松开，避免自动松键吞掉现场声音。
- **急停**：只释放设备已知生成的自动音并关闭自动开关，之后现场 MIDI 仍照常透传。

### 🎯 反馈：告诉你“哪里、偏多少、怎么偏”

| 情况 | 默认参数 | 屏幕反馈 |
| --- | --- | --- |
| 命中 | 校准后 ±40 ms | 薄荷色菱形 + 扩散短闪 |
| 偏早 / 偏晚 | 命中窗外、±150 ms 内 | 青色上折角 / 暖色下折角，带强调 |
| 过早 | 更早，且在保护窗外 | 只有向上软折角，不闪命中光 |
| 过晚但仍在长音内 | 当前拍位仍在同音目标的发声区间内 | 只有向下软折角；起音后 500 ms、1 s 补按仍可提示 |
| 持续重合 | 实按音高与经过判定线的目标匹配 | 从琴键连到谱面的窄光束，音块白边/扫光；松手后约 520 ms 余光 |

命中与早晚阈值可在设置里调节；校准值用于补偿监听延迟，不会移动谱面或改变发出的声音。反馈关闭只清除提示，不影响实按、谱面和演奏。

### 🛡️ 稳定：把练琴软件当宿主插件来写

- **运行资格**：同一 Set 只允许一台设备进入 `active`；重复实例保持 MIDI 直通并显示提示，不启动第二套调度或 UI 定时器。
- **独立轮询**：停播且关窗后没有周期性 UI 帧；传输属性分读，持续失败按 100 ms → 1 s 退避；正常停播 10 s 的离线逻辑回归中只做 500 次传输属性读取、5 次单片段音符核对、0 次发布、0 条 UI 快照。
- **分批同步**：`ScoreSync` 每轮按片段数量和调用节奏自适应读取 2–24 个片段的 notes；普通轮询到期不阻塞已经变化的内容发布完整新版本。
- **拖动保护**：片段元数据变化稳定约 300 ms 后才提交并重读 notes，避免拖动片段时整份重建。
- **失败可恢复**：元数据或音符读取失败、空返回值、非数值不会被当成空谱或 0；保留最后有效版本，持续失败满 1 s 暂停自动演奏，恢复后从当前位置继续。
- **长间隔保护**：相邻调度样本间隔 >100 ms、传输读取失败或定位后，先安全释放自动音并丢弃旧位置，不补发过期的短音、长音中段或错过的循环。

### 💾 设置、角色与身份恢复

- 持久化：双手/单手模式、示范与伴弹偏好、预览默认值、显示模式、反馈开关、命中窗、早晚窗、校准、键盘键数，以及角色记录。
- 身份：`fingerprintTrack` 只根据 MIDI clips 元数据与规范化音符内容计算结构指纹，不依赖轨名、轨序或运行时 ID；改名或重排后仍可能自动匹配。
- 歧义与缺失：同内容多候选、找不到、弹奏轨冲突等情况保留记录并显示待确认或缺失，不猜测；用户整组确认后再生效。
- 自动演奏偏好恢复后先处于“等下次起播”；打开一个已经在播放的 Set 不会突然自动出声。

> [!NOTE]
> 持久化与跨设备共享在离线回归中由假 `pattrstorage` / 假 `Dict` 验证；真实 Max/Live 中的对象行为仍需按[验证记录](docs/02-play-feedback-stability/verification.md)真机确认。

## 快速开始

### 环境要求

| 用途 | 要求 |
| --- | --- |
| 实际使用 | macOS（Apple Silicon）、Ableton Live 12 Suite（含随附 Max for Live）；目标输入设备为 ASM49，任意钢琴音源即可试奏 |
| 从源码构建 / 自测 | Node.js 24+；不需要 `npm install`，项目没有第三方运行依赖或开发依赖 |
| 真实练琴 | 推荐在**可丢弃的测试 Set** 首次加载；保存一份副本后再试角色恢复 |

### 直接加载设备

仓库已提交可拖入 Live 的自包含设备：[`dist/YL-Practice.amxd`](dist/YL-Practice.amxd)。

1. 克隆仓库或下载该文件：

   ```bash
   git clone git@github.com:Lee0110/yl-m4l-parctice.git
   cd yl-m4l-parctice
   ```

2. 在 Ableton Live 中打开测试 Set，把 `dist/YL-Practice.amxd` 拖到接 ASM49、带钢琴音源的 MIDI 轨**设备链首位**。
3. 把左手 / 右手 / 未分手谱面放在**其它 MIDI 轨**的 Arrangement clips 中，使用普通 MIDI clips 即可，不需要把设备放到谱面轨上。
4. 点击设备面板的「打开练琴窗」。如果是新 Set，在空态或设置页为谱面轨指定角色，点「完成」。
5. 按 Live 播放键。可以先开「示范」听一遍；关掉示范后自己弹，设备会显示实按与逐键/持续反馈。

> 同一 Set 不要同时启用两台旧版/新版练琴设备。新版设备不是音频效果器，也不负责加载钢琴音源。

### 从源码构建

```bash
npm run build   # 生成 build/*、dist/YL-Practice.amxd 与 build/manifest.json
npm test        # 先重建产物，再运行全部 242 项离线回归
npm run bench   # 重新生成 50,000 目标窗口查询的离线合成基准
```

只想单独跑测试：

```bash
npm run test:unit
node --test test/prd2-review-core.test.js   # 跑单项回归，需先构建
```

源码遵守零外部 JS 依赖：`tools/build.mjs` 把 `src/core/*` 与 `src/ui/practice-ui.js` 分别打成 `build/core.bundle.js`、`build/ui.bundle.js`，内嵌进 Max patcher，再封装 `.amxd`。

## 操作速览

| 我想…… | 在哪里操作 | 说明 |
| --- | --- | --- |
| 调整浮窗 | 拖动窗口边缘或角落 | 瀑布流和键盘随窗口宽高重新排版，预览拍数和音域保持不变 |
| 切换键盘 | 「设置」→「键盘」 | 默认 49 键 C2–C6，可选 61 键 C2–C7、88 键 A0–C8。随 Set 保存，只改变显示，不移调或过滤 MIDI |
| 选择谱面轨 | 顶栏「设置」或空态主按钮 | 只列 MIDI 轨；弹奏轨禁选；整组点「完成」才生效，「取消」不改现有配置 |
| 开始示范 | 顶栏「示范」或设备面板同名按钮 | 现场 MIDI 始终可同时输入；示范是独立音源，不触发实按 |
| 单手练、另一手自动补 | 顶栏先选手别，再开「伴弹」 | 双手模式禁用伴弹；仅单手模式有意义 |
| 自己跟弹 | 关闭「示范」；需要时保留伴弹 | 以当前宿主拍位判定，不修改实际 MIDI 路由 |
| 调校准 / 判定窗 / 预览 | 顶栏「设置」 | 设置原位覆盖演奏区；关闭后回到同一布局 |
| 显示音名 / 改配色语义 | 顶栏「设置」→ 显示模式 | 可在左右手配色与音名模式间切换 |
| 看当前状态 | 设置页「诊断」 | 默认折叠；展开才采集，不周期打印控制台 |
| 立刻停掉自动音 | 顶栏或设备面板「急停」 | 关闭示范与伴弹并释放设备自动音；现场仍可继续弹，必要时重新按键 |

校准提示：**正值 = 你听起来总是偏晚，就调大校准值**。如果提示总是相反，请检查音源/监听链路再调整，不要用校准掩盖谱面同步问题。

## 工程架构

```mermaid
flowchart LR
    MIDI["Live MIDI 输入"] --> CORE["max-core · v8"]
    ENGINE["PracticeEngine<br/>MidiArbiter / DemoScheduler / Judge"] --> CORE
    CORE --> OUT["MIDI 输出<br/>现场 + 设备自动音"]

    LOM["Arrangement 谱面轨<br/>Live Object Model · 只读"] --> SYNC["ScoreSync"]
    SYNC --> ENGINE
    CACHE["TargetIndex<br/>窗口查询 / 音高桶 / 最大结束拍树"] --> ENGINE

    CORE <-->|"ylwin / ylsnap / yltracks / yldiag"| UI["v8ui 浮窗<br/>纯绘制与操作命令"]
    CORE -->|"YL1 编码状态"| BLOB["pattrstorage Blob<br/>随 Set 保存"]
    CORE -->|"ylRoute / ylDemo"| PANEL["live.text 设备面板"]
    GUARD["RuntimeGuard<br/>运行资格租约"] --> CORE
```

<details>
<summary><b>核心模块与职责</b></summary>

| 路径 | 职责 |
| --- | --- |
| [`src/core/max-core.js`](src/core/max-core.js) | Max v8 胶水：运行资格、传输轮询、同步调度、UI 拉租约与帧流控、持久化/角色适配、面板输出 |
| [`src/core/practice-engine.js`](src/core/practice-engine.js) | 演奏状态机：实按/活动音、当前拍位、逐键反馈与持续重合、自动演奏闸门、急停 |
| [`src/core/score-sync.js`](src/core/score-sync.js) | 只读增量同步：自适应预算、300 ms 元数据去抖、签名隔离、一次性候选核对、候选证据冻结、错误保留 |
| [`src/core/target-index.js`](src/core/target-index.js) | 不可变目标索引：起音二分、音高桶、最大结束拍树、窗口 `queryDisplay` 与过去/未来循环视觉副本 |
| [`src/core/scheduler.js`](src/core/scheduler.js) | 示范/伴弹调度：起止、来源、循环折返、定位/长间隔保护与活动声部同步 |
| [`src/core/judge.js`](src/core/judge.js) | 判定与校准：命中/早晚/软提示、occurrence 命中消费与按轮次有界清理 |
| [`src/core/settings-state.js`](src/core/settings-state.js) | YL1 状态编码、轨道结构指纹、去重后的唯一角色绑定、歧义/缺失待确认 |
| [`src/core/runtime-guard.js`](src/core/runtime-guard.js) | 运行资格租约：`active` / `duplicate` / `unavailable`，写后读回分类与失效撤销 |
| [`src/core/view-model.js`](src/core/view-model.js) | 纯视图模型：键盘/音块/判定线/起音/持续光束/余光几何与匹配容差 |
| [`src/ui/practice-ui.js`](src/ui/practice-ui.js) | v8ui 界面：三档布局、自绘键盘、瀑布流、设置页、反馈动画、热区与 UI 命令 |
| [`src/core/lom-gateway.js`](src/core/lom-gateway.js) | Max `LiveAPI` 只读封装；缺失、空数组、非数值元数据显式抛错 |
| [`tools/build.mjs`](tools/build.mjs) | 自包含构建、Blob/面板接线、`build/manifest.json` 与 `.amxd` 打包 |
| [`test/`](test) | Node 原生测试；假 Live/Max、假 mgraphics、假时钟，不依赖 Live 进程 |

</details>

### 数据与发布规则

- **只读 LOM**：设备只读取轨道、Arrangement clips、音符与传输状态；不写 clips、不调用 Live 自动化写接口、不修改混音路由。
- **谱面版本**：只有活动角色谱面语义变化才使 engine `version` 递增；无关轨改名、候选轨编辑或只改概率等不升版本、不清判定。
- **三态独立**：实按来自现场 MIDI；自动音只由调度器产生；判定消费只由现场起音触发。三者不互相冒充。
- **UI 是拉模式**：窗口发 `uiHello`，核心发一份 `ylwin` / `ylsnap`，UI 真正绘完后 `uiAck`；无 ACK 不无界排队。

## 验证与已知限制

当前构建通过 **242 / 242** 项 Node 离线测试，见[浮窗与键盘复查](docs/02-play-feedback-stability/windows-ui-review.md)。[原版验证记录](docs/02-play-feedback-stability/verification.md)中的构建哈希仅对应当时的版本。

> [!WARNING]
> **v0.2 尚未完成 Live 12 / Max 真机验收。** 开发环境没有取得 macOS 辅助功能与屏幕录制权限，因此以下内容仍是待实测项，不能用 242 项离线回归替代：
>
> - 实际 Live 加载、Max 控制台报错、`v8ui` 真实字体/主题/渐变/像素与交互手感；
> - `pattrstorage` Blob 随 Set 保存重开、`init` 与恢复的真实先后顺序；
> - 命名 `Dict('yl_practice_runtime_v1')` 是否在多设备间共享，以及 `live_set.id` 在重开/新建 Set 后的作用域；
> - 真实 `live.text` 设备面板、窗口通知、停用/移除/关闭回调顺序。
>
> 如果命名 `Dict` 被证明不共享，重复设备保护将按设计文档回退到 fail-closed 方案，当前不宣称真机多实例安全已验收。

首次真机试用建议只观察四件事：

1. 在**可丢弃的测试 Set**里加载后，Max 控制台是否无红字，设备面板与浮窗能否正常出现和绘制。
2. 指定左右手谱面后，示范、实弹、伴弹、急停与切换循环是否正常。
3. 保存并重开同一个 Set 后，设置和角色是否恢复。
4. 再拖入第二台设备，是否只提示「练琴已在其他设备运行」且不启动第二套运行任务。

离线性能数字是 Node 合成代理，不是 Live CPU、GPU 或帧时间。真实 ASM49 音频延迟、60 fps 画质预算、30 分钟稳定性与实琴手感均未形成实测结论；详见[验证记录](docs/02-play-feedback-stability/verification.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用说明](docs/02-play-feedback-stability/README.md) | v0.2 安装、界面按钮、反馈规则、配谱恢复与故障说明 |
| [技术设计](docs/02-play-feedback-stability/design.md) | 宿主安全层、增量同步、调度与判定、界面、设置身份、真机回退方向 |
| [验证记录](docs/02-play-feedback-stability/verification.md) | 环境与权限阻塞、231 项测试分布、E1–E3、评审回归、性能合成基准、验收对照 |
| [PRD2 需求](docs/02-play-feedback-stability/PRD2.md) | v0.2 演奏反馈与 Live 稳定性需求来源 |
| [离线基准结果](docs/02-play-feedback-stability/offline-bench.json) | `tools/bench.mjs` 最近一次合成窗口查询数据 |
| [v0.1 历史文档](docs/01-m4l-practice-device/README.md) | 上一轮设备说明、设计、验证与旧 PRD |

## 许可证

本项目采用 [MIT License](LICENSE) 开源，© 2026 Lee0110。

## 反馈与参与

这是一个以真实练琴体验驱动的个人项目，欢迎通过 GitHub Issues 提交问题或建议。反馈问题时请尽量附上：

- macOS / Ableton Live / Max for Live 版本，以及 ASM49 或当前使用的输入设备；
- 使用的设备是 `dist/YL-Practice.amxd` 还是自行构建，附 `build/manifest.json` 中的版本或产物哈希；
- 复现步骤：是否正在播放、是否开启循环、Set 是否重开、是否加载了第二台设备；
- Max 控制台的完整红字与当时现象；如有截图或录屏更好。

<div align="center">

---

**如果它帮你把一段难练的乐句练顺了，就给仓库点一颗 ⭐。**

<sub>v0.2.0 · MIT Licensed · 离线优先 · 只读谱面 · 真机验收进行中</sub>

</div>
