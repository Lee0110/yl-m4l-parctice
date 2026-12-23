# YL 练琴（Max for Live 练琴设备）

> 当前状态：**v0.1 第一版可用，交付提交见 git 历史。** 离线 **110 条 Node 测试全部通过**；`YL-Practice.amxd` 可在 Live 12 Suite 12.4.3 加载，能读取 Arrangement 左右手谱面、显示 49 键瀑布、播放示范并经 ASM49/音源现场使用。已修复窗口打开/边界、标题布局、停播诊断间隔及 MIDI/LOM 异常边界；用户已用“今日练琴 MIDI”+ ASM49 实际试玩，反馈主路径正常。完整性能对照、持久化/主题和后续里程碑见 [PRD](./PRD.md)、设计 [design.md](./design.md) 与验证记录 [verification.md](./verification.md)。

## 构建与测试

环境：Node.js 24+（仅用于构建/单测，设备运行不依赖 Node）。

```bash
npm test                      # 统一入口：先重建产物并写 build/manifest.json，再跑 110 条测试
npm run build                 # 仅生成 build/YL-Practice.maxpat、dist/YL-Practice.amxd 与清单
node --test test/*.test.js    # 仅跑测试（直接运行时产物哈希清单会提示过期产物）
```

产物：

- `dist/YL-Practice.amxd`：可拖入 Live 的 Max for Live MIDI Effect（自包含嵌入 JS，无外部依赖）。
- `build/YL-Practice.maxpat`：可阅读/调试的 patcher 源。

## 当前已写好的内容（部分已 Live 实测）

- 主 patcher：`midiin → v8(engine + max-core) → midiout` 逐字节转发，含来源计数仲裁（方案 B：同音重叠时最后松开的来源才发 Note Off）。
- 设备面板：标题、提示、圆点按钮；点击按钮经 `pcontrol` 打开浮动子 patcher「练琴窗」。
- `max-core.js`：只读采集活动 Arrangement 谱面轨和 clips（每 200 ms，PERF-01 按角色/静音/类型缩小读取范围），会话内角色只按轨道对象 ID 绑定；消费 LOM 拍位（Song `loop_length` 算右边界）并驱动示范/伴弹调度与判定；读取失败保留上次有效索引、持续失败暂停自动演奏；目标清单通过低频 `ylchart` 单独发送（PERF-03）。
- 练琴窗（v8ui 自绘 M1）：瀑布与音块（左蓝/右橙/未分灰 + L/R 标识）、49 键 C2–C6、实按层与目标键描边、循环折返预览与多轮展开、越界方向/音名提示、最简控制（示范、手部、伴弹、反馈、预览 4/8/16、诊断、panic、轨道角色循环）。
- 诊断：Max 控制台每约 2 秒输出 `[YL] M0 diag …`。

## 在 Live 中试加载（M0）

1. 打开 Ableton Live 12 Suite，新建 Set，建一条 MIDI 轨并加载钢琴/电钢音源（M0 时先把音源放在设备后）。
2. 从 Finder 将 `dist/YL-Practice.amxd` 拖到该 MIDI 轨设备链首位。
3. 确认设备显示正常、Max 控制台无报错（设备标题栏右键 → Open Max Window）。
4. 点击面板上的圆点按钮打开「练琴窗」，播放/停止/改 BPM/设循环，观察诊断数字更新。

M0 的已知待验证项见 [verification.md](./verification.md) §3；在 M0 实测通过前不宣称已可练琴。

## 已离线完成并通过 Node 测试的纯逻辑

- 手部策略与伴弹组合（5.5.2 表）、未分手隐藏计数
- Arrangement clip 裁切/循环展开为只读目标索引，弹奏轨误设拒绝
- 示范/伴弹调度：起止、和声顺序、暂停/停止/恢复/定位、真实循环折返与手动定位区分、策略与谱面同步、与现场同音重叠保护；热路径按起音索引查找并缓存（PERF-02）
- 命中/早晚/校准判定（按目标消耗、暂停/循环重置）
- 练琴窗纯视图模型：49 键几何、瀑布音块、循环预览与折返线、越界提示
- `PracticeEngine` 内存状态机将以上逻辑与来源计数仲裁编排在一起

这些逻辑由 `max-core.js` 与 `practice-ui.js` 代码接入：Node VM 假 Live Set 跑通“配角色 → 播放 → 示范 → 现场命中”；真实 Live 已跑通加载、开窗、读 Arrangement 音符、显示目标块与示范计数归零，用户也已用 ASM49 和钢琴音源实际使用。v0.1 尚未包含跨 Set 设置持久化、轨道身份待确认、完整评分与主题适配；性能数据是离线模拟与单实例基线，不是完整 T02–T13 对照报告。

## 规划中的范围（M1–M3）

按 PRD：双手示范与单手伴弹、命中/早晚/校准的完整视觉反馈、设置页与随 Set 持久化、轨道身份确认/待确认提示、Live 原生参数外观与主题适配、性能实测与验收记录。尚未完成或未验证，不在此处宣称可用。
