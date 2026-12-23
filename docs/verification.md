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
| 初次 M0 骨架 | 2026-12-23（首次提交前） | 36,285 字节 | 该批次测试数未单独留存 | 仅离线逻辑/VM/容器静态检查；未 Live 加载。旧记录把此批次大小与后一批次测试数混写，现校准为「未单独留存」，不编造数字 |
| 评审基线 | `e4e5eaf`（评审 2026-12-23-01 时工作区） | 120,647 字节 | 83 / 83 Node 测试 | 仅离线逻辑/假 LiveAPI/假 mgraphics；评审时 Git 无提交、未 Live 加载；评审发现 CR-01 至 CR-11 等 |
| 评审修复批次 | `1c896e8`（基线 `e4e5eaf` 之后） | 136,011 字节 | 108 / 108 Node 测试 | `npm test` 先重建再测；仅离线验证，Live 实测受桌面锁定阻塞（见 §4），不等于真机通过 |

## 3. 当前自动化与静态检查（修复批次）

| 编号 | 检查 | 结果 | 证据 |
| --- | --- | --- | --- |
| A01 | `npm test`（`node tools/verify.mjs`：先 `tools/build.mjs` 重建） | 通过 | 生成 `build/core.bundle.js`、`build/ui.bundle.js`、`build/YL-Practice.maxpat`、`dist/YL-Practice.amxd`（136,011 字节）及 `build/manifest.json` |
| A02 | `node --test test/*.test.js` | **108 / 108 通过** | 纯逻辑、LOM 网关/快照、假 Live Set 的 max-core VM 集成、假 mgraphics 的 UI 点击/重绘模拟、产物/清单结构；全部为离线 |
| A03 | 构建产物结构与哈希清单 | 通过 | `.amxd` 为 `ampf(mmmm)` + `meta` + `ptch`；所有 patchline 端点存在；嵌入源码为 v8/v8ui 自包含；`build/manifest.json` 输入/输出 SHA-256 与当前文件一致（ENG-02） |
| A04 | 过期产物识别 | 通过 | 在 `/tmp` 副本改 `src/core/policy.js` 后仅跑 `node --test test/artifact.test.js` 按预期失败（提示源码已变更请运行 `npm test`）；随后 `node tools/verify.mjs` 自动重建并 108/108 通过 |
| A05 | 评审回归（CR-01～CR-11 对应测试） | 通过（离线） | `test/review-regressions.test.js`（11 条）、`test/review-max-core.test.js`（7 条）、`test/lom.test.js`（CR-06/CR-09/PERF-01 等）、`test/practice-ui.test.js`（CR-10/PERF-03）、`test/artifact.test.js`（ENG-02）；具体映射见评审记录 |
| A06 | PERF-01 模拟调用量对比（同一 5 轨/5 片段夹具，3 条活动角色轨含静音/音频/未参与轨） | 通过（离线模拟） | 基线 `get_notes_extended` 5 次（含 2 条未参与轨与 1 个静音 MIDI 片段）、枚举 `arrangement_clips` 的轨 5 条；修复后音符读取 2 次（仅未静音 MIDI 片段）、枚举轨 3 条 |
| A07 | PERF-02 模拟热路径对比（5,000 目标 × 1,000 tick，120 BPM，同一 stub 仲裁器） | 通过（离线模拟） | 基线 888.4 ms、优化后 4.2 ms（约 210×），触发数均 1,999、输出字节均 11,991；测试断言含结果一致性；**非 Live CPU/延迟实测** |
| A08 | PERF-03 模拟消息大小/解析对比（5,000 目标） | 通过（离线模拟） | 旧逐帧 `ylsnap` 130,107 字节；新逐帧 `ylsnap` 827 字节（−99.4%），目标清单改由 `ylchart` 129,314 字节仅在变化时发送；单次 JSON.parse 平均 0.689 ms → 0.0025 ms（200 次平均，Node，非 v8ui 实测） |
| A09 | ENG-04 版本基线 | 已完成 | 基线提交 `e4e5eaf`（评审前工作区全量，含 review）；修复提交 `1c896e8`（源码、回归测试、文档、重建产物与清单）；详表见评审文档 |
| A10 | UI 模拟（假 mgraphics） | 通过（非渲染） | `test/practice-ui.test.js`：空/错误/暂停/循环/越界状态重绘不抛错；示范/预览/反馈/panic/手部/伴弹/角色按钮 cmd 正确；16 轨 + 长名称分页在 760×520 下全部非弹奏轨可访问；`ylchart` 缓存与缺图请求一次。**未验证真实像素、中文字体、窗口几何与真实鼠标坐标** |

说明：A01–A10 均为离线检查。运行态 LiveAPI/v8/v8ui、真实音源发声、实际 MIDI 延迟、CPU 与 ASM49 手感均未验证。

## 4. Live 实际进度（已操作，但尚未加载设备）

Computer Use 已获授权并确认可以控制 Live 窗口（读取窗口列表与截图；向主窗口发送点击 `dispatched: true`）。实际尝试步骤：

1. 观察到 Live 主窗口 `Untitled`（1512×949，AX title `Untitled`）与上述 4 轨空工程；Max 控制台未查看。
2. 在浏览器 Places 调用 “Add Folder…”：首次误把 `/Users/lee0110/Developer` 添加为 `Developer`（仍留在 Live 浏览器 Places，待解锁后可移除）。
3. 重新打开 Add Folder 原生对话框，通过搜索定位到项目 `dist` 文件夹并选中，界面显示 `YL-Practice.amxd`；**在点击 Open 前 macOS 会话锁定**，Computer Use 返回 `SESSION_LOCKED`，按规则停止 UI 操作，未重试。
4. 因此 `dist/YL-Practice.amxd` 尚未放入 Live 浏览器/轨设备链，未加载、未发声、未测 M0。

| 编号 | 验证项 | 当前状态 | 说明 |
| --- | --- | --- | --- |
| V-M0-01 | Live 12.4.3 加载 `.amxd`、Max 控制台无错误、v8/v8ui/LiveAPI 可用 | **待执行（桌面锁定）** | 原生对话框停在选中 `dist` 状态；解锁后点击 Open/加载再记录 |
| V-M0-02 | `midiin → v8 → midiout` 实际事件完整性与额外延迟 | **待执行** | 需先加载；需实际 MIDI 输入/音源；ASM49 手测 |
| V-M0-03 | `[metro 5]` 轮询 `current_song_time` 实际步进/抖动/读取耗时 | **待执行** | 解锁后看浮窗/控制台 `[YL] diag` 并记录 |
| V-M0-04 | 浮窗打开/关闭/重开/缩放/中文渲染；关窗不中断核心 | **待执行** | 需实际 v8ui 截图/点击 |
| V-M0-05 | LOM 实际 Arrangement clips 属性、Loop/静音语义、读取失败状态 | **待执行** | 真实 LiveAPI 与假对象可能有差异，需实测 |
| LIVE-02 | T02–T09、T12 演奏闭环、性能与 20 轮循环 | **待执行** | 依赖 §4 解锁后的 M0/M1 实测；真机项另需 ASM49/音源 |

## 5. 未验证与已知限制

- Live 实测为 0 项通过：桌面锁定发生在设备加载前；不能宣称 `.amxd` 实际可加载、可发声或 UI 可见。`Developer` 为本次操作误加的 Places，需要解锁后清理。
- 未在 Live 中确认 `v8 2 1 @embed 1` 参数语法、`live.thisdevice → init`、`[pcontrol]` 浮窗、`v8ui` mgraphics 中文字体、`LiveAPI.get_notes_extended` 返回形态（当前网关兼容 JSON 字符串/对象/Dict 风格但真实形态待实测）。
- 性能数字 A06–A08 是 Node/VM 模拟对比，不是 Live 的 CPU/tick 抖动/帧耗时；Live 性能需在解锁后同一工程对比。
- 功能范围：M0/M1 逻辑与界面代码已写；设置持久化（M3，含角色映射随 Set 保存/重开恢复）、轨道对象 ID 跨 Set 身份恢复与缺失提示、Live 原生 `live.*` 参数外观与主题、完整命中/早晚视觉反馈、真实音频/ASM49 验收尚未完成或未验证。
- 评审发现的 CR-01～CR-11 均已修复并有离线回归；因 Live 复验未完成，评审文档中对应复选框保持未勾选，未改名为 `-done`。

## 6. 解锁后继续步骤

1. 解锁 macOS；确认 Live 仍运行（原生 Add Folder 对话框/浏览器 `Developer` place 状态）。
2. 在 Add Folder 对话框确认选中 `dist` → Open；或直接在浏览器选中 `dist` 下的 `YL-Practice.amxd` 加载到 `1 MIDI` 轨设备链首位。
3. 查看 Max 控制台是否有加载报错；记录 v8/v8ui/LiveAPI 实际行为；逐步执行 V-M0-01～05、PERF 与 LIVE-02。
4. 清理误加的 `Developer` place，并把实际结果补入 §4，再按 [review/AGENTS.md](../review/AGENTS.md) 勾选评审项与决定是否改名 `-done`。
