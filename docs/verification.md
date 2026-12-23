# YL 练琴 验证记录

> 记录原则：只写实际执行过的检查与实测数据；自动化/静态检查与 Live 真机结果分开；未执行项明确写「待执行」，不把未验证写成已通过。真机手感、延迟须 ASM49 + 实际音源 + 实际缓冲区手测，虚拟输入不能代替。

## 1. 环境

| 项 | 值 | 获取方式 |
| --- | --- | --- |
| 日期 | 2026-12-23 | 会话日期 |
| 系统 | macOS 27.2.1（Build 26B131），arm64 | `sw_vers` / `uname -m` |
| Live | Ableton Live 12 Suite **12.4.3**（2026-07-07_e3d8be4d07） | `Info.plist` |
| Max for Live | Live 随附 Max **9.1.4**（6cc4519e5c9） | 随附 `Max.app/Contents/Info.plist` |
| 工具 | Node.js v24.22.3、Python 3.9（Xcode） | `node -v` 等 |
| 测试素材 | 旧仓库 `yl-ai-daw/docs/DAW练琴轨_开发交接包/fixtures/` 可只读访问 | 本地核对 |
| 真机 ASM49 / 钢琴音源 / 音频接口 | 尚未验证（本轮未连接手测） | — |

素材只读核对（SMF 解析，未改动原文件）：

| 文件 | 核对结果 |
| --- | --- |
| `02-4536251-hands.mid` | 格式 1，division 480；轨 `LH` 8 个起音、音高 40–50；轨 `RH` 24 个起音、音高 59–72；与 T02 的 LH 8 + RH 24 = 32 一致 |
| `03-4536251-backing.mid` | `Bass` 16 个起音、`Drums` 96 个起音（普通伴奏轨） |
| `05-boundary.mid` | 格式 0，7 个起音，音高 35–85（含 C2=36 以下与 C6=84 以上的越界音，可用于越界提示） |
| `01-4536251-full.mid` | LH 8 / RH 24 / Bass 16 / Drums 96，与 hands 一致 |

## 2. 自动化与静态检查（已执行）

| 编号 | 检查 | 结果 | 证据 |
| --- | --- | --- | --- |
| A01 | `node tools/build.mjs` 构建 `.maxpat` / `.amxd` | 通过 | `build/YL-Practice.maxpat`、`dist/YL-Practice.amxd` 生成；本次 `.amxd` 36,285 字节 |
| A02 | `node --test test/*.test.js` | **83 / 83 通过** | 引擎解析/仲裁、手部策略、Arrangement 目标索引、示范调度、判定、PracticeEngine 集成、视图模型、LOM 快照/网关、Max 胶水 VM 模拟（含假 Live Set 集成）、v8ui 假绘图/点击模拟、产物结构 |
| A03 | MIDI 字节流解析单测 | 通过 | Note On/Off、力度 0、运行状态、CC、弯音、触后、Program、Channel Pressure、SysEx、Real-time、System Common、孤立字节 |
| A04 | 方案 B 同音重叠仲裁单测 | 通过 | 示范先按/现场先松、现场先按/示范先松、双方都松开、同音多示范来源、不同通道/音高独立、力度 0 Note On、panic 只对含示范键发 Off 并清空 |
| A05 | Max 胶水层 VM 模拟 | 通过 | 用假的 `LiveAPI`/`outlet`/`post` 运行 `build/core.bundle.js`：初始化前不出声、初始化后快照字段正确、原始字节按消息顺序输出（运行状态会补回显式状态字节，语义等价）、同音重叠暂缓 Note Off、panic 输出正确 |
| A06 | 产物结构检查 | 通过 | `.amxd` 为 `ampf(mmmm)` + `meta` + `ptch` 容器；嵌入源码为 `v8`/`v8ui` `textfile.embed=1`；`pcontrol → p 练琴窗` 连线存在；无第三方依赖、无 `require(` |
| A07 | 手部策略（`policy.js`） | 通过 | 默认设置、双手/只练左手/只练右手 × 示范 × 伴弹全部组合符合 5.5.2 表；双手自动关闭伴弹；未分手隐藏计数；参数边界归一 |
| A08 | Arrangement 目标索引（`score.js`） | 通过 | 片段位置/起止标记裁切/长音裁断；片段 Loop 开关与循环括号展开（含 start_marker 非零、片段右缘短于 loop_end）；片段/音符静音、非 MIDI、未参与角色过滤；弹奏轨误设为谱面轨拒绝并报告；越界音统计；目标 id 稳定可同步 |
| A09 | 示范调度（`scheduler.js`） | 通过 | 起止触发/结束释放；和弦顺序；播放/暂停/恢复/停止；循环折返先释放新轮首音不重复；定位长音中间不重触发；向前定位不追补；策略切换释放不允许的活动音；谱面删除/改音高/改起音/改时值同步；90 BPM 与轮询延迟不误判定位；同音重叠方案 B 保护现场按住音 |
| A10 | 判定（`judge.js`） | 通过 | ±40 ms 含边界命中；40–150 ms early/late；>150 ms none；最近同音高目标；不同音高不匹配；同目标只命中一次；校准正负号与减法；按 BPM 换算；播放外不判定 |
| A11 | PracticeEngine 集成（`practice-engine.js`） | 通过 | T02 目标的角色筛选/隐藏计数；T03 示范与现场共存、现场长音不被示范释放截断；切换手部/关示范释放；循环折返重置判定并允许下一轮命中；校准/阈值即时生效与反馈关闭；panic 清理与恢复；状态文案分支；谱面改动无幽灵音 |
| A12 | 练琴窗视图模型（`view-model.js`） | 通过 | 49 键 C2–C6（29 白 + 20 黑）几何；音块下沿=起音、上沿=结束；长音跨判定线只画剩余；预览 4/8/16 只改窗口；循环内短循环多轮展开、跨右边界裁断、折返线；loop 外/已结束不画；越界音方向与音名提示；实按与目标同键两个状态同时保留 |
| A13 | LOM 只读快照/网关（`lom-snapshot.js` / `lom-gateway.js`） | 通过（假 LiveAPI） | 遍历 tracks / arrangement_clips，读取时间线位置/标记/循环/静音/clip 类型/notes；角色按 key/name/index 或函数解析；弹奏轨按 path/id 标记；notes 结果兼容 JSON 字符串/对象/Dict 风格；异常返回空并记录不崩溃；全程只读调用 |
| A14 | max-core v0.2 集成 VM 模拟 | 通过 | 用假 LiveAPI 构造 2 轨 Set（弹奏轨 + LH 谱面 clip）：初建无目标 → `cmd role` 配角色 → `cmd set demoOn 1` → 播放到 onset 发示范 Note On → 现场同音按下原样转发并命中 → UI 快照含 targets/visibleTargets/demoActive/lastKind/statusCode/tracks；改角色后活动示范在下一次轮询释放 |
| A15 | v8ui 界面逻辑模拟（假 mgraphics + 假 outlet） | 通过（非真实渲染） | 空快照/正常/错误/暂停/循环/越界/不同窗口尺寸下 `paint()` 不抛错；点击示范、预览、反馈、panic、手部循环、伴弹（仅单手可用）、角色循环发出的 `cmd` 消息正确；弹奏轨无角色按钮；诊断浮层可切换；空白/右键不发送命令。**没有验证真实像素、中文字体渲染、窗口尺寸与鼠标坐标** |

说明：A05 是 Node VM 中的逻辑模拟，验证的是胶水逻辑与事件顺序，**不代表 Live 已加载或已发声**；A03/A04 中的运行状态输入在输出端会展开成显式状态字节（如 `90 40 00`），MIDI 语义一致，不是逐字节压缩格式的 bit-for-bit 复制。

## 3. M0 设备级验证（待执行）

| 编号 | 验证项（对应设计 §5） | 状态 | 备注 / 下一步 |
| --- | --- | --- | --- |
| V-M0-01 | Live 12.4.3 加载 `dist/YL-Practice.amxd`，Max 控制台无错误；`v8`/`v8ui`/`LiveAPI` 在 M4L 运行时可用 | **待执行** | 尝试用桌面控制打开 Live 时，访问授权请求超时；按工具规则未重试。需用户批准桌面控制授权后执行，或用户手动加载 |
| V-M0-02 | `midiin → v8 → midiout` 实机事件完整性（Note/CC/Bend/Aftertouch/SysEx）与相对直连模板的额外延迟 | **待执行** | 前置 V-M0-01；需实际发声与 MIDI 监视；真机 ASM49 手测 |
| V-M0-03 | `[metro 5]` 轮询 `current_song_time` 实际节拍、更新步进与抖动；一次读取耗时 | **待执行** | 前置 V-M0-01；看浮窗诊断与 Max 控制台 `[YL] M0 diag …`；据此确定 M1 调度周期/插值 |
| V-M0-04 | 浮窗打开/关闭/重开/缩放/中文渲染；关闭窗口不影响核心轮询与 MIDI 转发 | **待执行** | 前置 V-M0-01；需截图记录窗口外观与实际尺寸 |
| V-M0-05 | LOM 读取 Arrangement clips 的最小自检（属性可用性、Loop/静音语义） | **待执行** | M0 读取自检 + M1 用素材复核；不写入任何 clip |

## 4. 未验证与已知限制（随进度更新）

- 真机与 Live 实测全部 **未执行**：目前仅完成离线逻辑测试与构建产物结构检查，不能宣称 M0 已通过。
- 尚未在 Live 中确认 `v8 2 1 @embed 1` 的双 outlet 参数语法、`live.thisdevice → init` 消息分发、`v8ui` 在 M4L 中的可用性与 `mgraphics` 中文字体渲染。
- 尚未确认 `[pcontrol]` 打开的子 patcher 浮窗在 Live 12.4.3 下的初始尺寸、缩放行为与关闭后重开行为。
- 尚未实测 `LiveAPI.get('current_song_time')` 的更新粒度，因此设计中关于插值与调度的假设仍待 V-M0-03 回填。
- 功能范围：M0 设备骨架已构建；`max-core.js` v0.2 已接 `PracticeEngine`、只读 `MaxLomGateway` 与 `readArrangementSnapshot`；`practice-ui.js` 已写 M1 的瀑布/49 键/实按层/循环预览/越界提示/最简控制（示范、手部、伴弹、反馈、预览、诊断、panic、角色循环）；纯逻辑与 VM 模拟 78/78 通过。**但 v8/v8ui/LiveAPI 的真实行为、界面绘制与交互均未在 Live 内验证**；设置持久化、轨道身份确认/待确认、主题适配、Live 原生参数外观、性能实测等 M2/M3 内容尚未实现或未验证。

## 5. 如何继续 M0 实测（人工替代路径）

1. 确认 macOS 桌面控制/辅助功能授权给 DSH 的 Computer Use 助手（或自己操作 Live）。
2. 打开 `/Applications/Ableton Live 12 Suite.app`，新建 Set，建一条 MIDI 轨并加载音源。
3. 从 Finder 把 `dist/YL-Practice.amxd` 拖到该 MIDI 轨设备链首位。
4. 检查 Live 是否正常加载、Max 控制台是否无错误（右键设备标题栏 → Open Max Window）。
5. 点击设备面板的圆点按钮打开「练琴窗」，确认浮窗可缩放、诊断数字在播放时更新；播放中改变 Live BPM / 循环区间观察数字与节拍。
6. 用 ASM49 或测试键盘弹奏、发 CC/弯音，确认正常发声且浮窗 Note On/Off/CC 计数增加。
7. 将观察结果、环境、耗时/刷新数据补填到上表，再进入 M1。
