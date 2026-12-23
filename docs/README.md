# YL 练琴（Max for Live 练琴设备）

> 当前状态：**M0/M1 代码已接好，Live 内实测待授权执行**；纯逻辑、假 Live Set 的 VM 模拟与假 mgraphics 的 v8ui 点击模拟通过 83 条 Node 测试，`max-core.js` 已接 `PracticeEngine` 与只读 LOM 网关，`practice-ui.js` 已写 M1 瀑布/49 键/循环预览/最简控制界面，但**尚未在 Live 中加载运行**，界面未实测。功能范围与验收以 [PRD](./PRD.md) 为准，架构见 [design.md](./design.md)，实测记录见 [verification.md](./verification.md)。

## 构建与测试

环境：Node.js 24+（仅用于构建/单测，设备运行不依赖 Node）。

```bash
node tools/build.mjs          # 生成 build/YL-Practice.maxpat 和 dist/YL-Practice.amxd
node --test test/*.test.js    # 83 条纯逻辑/假 LOM/胶水模拟/v8ui 点击模拟/产物结构测试
```

产物：

- `dist/YL-Practice.amxd`：可拖入 Live 的 Max for Live MIDI Effect（自包含嵌入 JS，无外部依赖）。
- `build/YL-Practice.maxpat`：可阅读/调试的 patcher 源。

## 当前已写好的内容（待 Live 实测）

- 主 patcher：`midiin → v8(engine + max-core) → midiout` 逐字节转发，含来源计数仲裁（方案 B：同音重叠时最后松开的来源才发 Note Off）。
- 设备面板：标题、提示、圆点按钮；点击按钮经 `pcontrol` 打开浮动子 patcher「练琴窗」。
- `max-core.js` v0.2：只读采集 Arrangement 谱面轨和 clips（每 200 ms）、角色映射、消费 LOM 拍位并驱动示范/伴弹调度与判定、状态文案。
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
- 示范/伴弹调度：起止、和声顺序、暂停/停止/循环折返/定位、策略与谱面同步、与现场同音重叠保护
- 命中/早晚/校准判定（按目标消耗、暂停/循环重置）
- 练琴窗纯视图模型：49 键几何、瀑布音块、循环预览与折返线、越界提示
- `PracticeEngine` 内存状态机将以上逻辑与来源计数仲裁编排在一起

这些逻辑已由 `max-core.js` v0.2 与 `practice-ui.js` M1 代码接入，并在 Node VM 的假 Live Set 中跑通“配角色 → 播放 → 示范 → 现场命中”；但 **Live 加载、实际 LOM 读取、浮窗绘制/点击、音源发声与性能全部待实测**。设置持久化、轨道身份确认/缺失提示、Live 原生参数外观与主题适配、性能记录仍属 M3/后续范围，尚未实现。

## 规划中的范围（M1–M3）

按 PRD：双手示范与单手伴弹、命中/早晚/校准的完整视觉反馈、设置页与随 Set 持久化、轨道身份确认/待确认提示、Live 原生参数外观与主题适配、性能实测与验收记录。尚未完成或未验证，不在此处宣称可用。
