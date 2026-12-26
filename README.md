# YL 练琴（Ableton Live Max for Live MIDI Effect）

把“看谱、听示范、分手跟练、演奏反馈”做成挂在弹奏 MIDI 轨上的一台 Max for Live MIDI Effect。macOS Apple Silicon、Ableton Live 12 Suite（含随附 Max for Live）；零第三方运行依赖、离线、只读 Arrangement 谱面、不改 Live 路由。

## 当前版本：v0.2（PRD2：演奏反馈与 Live 稳定性）

- 新版浮窗：单行顶栏、49 键 C2–C6、未来/经过区瀑布、80% 判定线、逐键起音反馈与持续重合余光、设置原位覆盖、折叠诊断。
- 新宿主安全层：运行资格租约、单独传输轮询、增量/分批谱面同步、>100 ms 长间隔重同步、关窗停 UI 帧、失败暂停自动声部、设置/角色持久化与基于结构指纹的身份确认。
- 离线验证：`npm test` 重建产物并通过 **231** 项 Node 测试；未完成 Live 12/ASM49 真机验收（详见下面链接）。

### 文档

- [本轮使用说明与已知限制](./docs/02-play-feedback-stability/README.md)
- [本轮设计](./docs/02-play-feedback-stability/design.md)
- [本轮验证记录（真机未验证项）](./docs/02-play-feedback-stability/verification.md)
- [PRD2 需求](./docs/02-play-feedback-stability/PRD2.md)
- [上一轮 v0.1 文档与交付历史](./docs/01-m4l-practice-device/README.md)

### 快速开始

```bash
npm test           # 构建 build/*、dist/YL-Practice.amxd 并跑全部回归
npm run build      # 只构建
npm run bench      # 50k 目标窗口查询离线基准（不是 Live 帧/CPU）
```

把 `dist/YL-Practice.amxd` 拖到接 ASM49、带钢琴音源的 MIDI 轨设备链首位；把左手/右手/未分手谱面放在其它 MIDI 轨的 Arrangement clips。打开练琴窗，在空态/设置里一次性选择谱面轨角色，再播放、示范或跟弹。不要在同一 Set 同时启用两台练琴设备。

> **状态提醒**：本轮开发环境未获得 macOS 辅助功能/屏幕权限，Live/Max 真机与 ASM49 音频未在本轮重新实测；`.amxd` 里的新 `pattrstorage` Blob、`Dict` 共享、原生面板和 v8ui 绘制均需先按验证记录在测试 Set 里确认。不要把离线 231 项测试当作真机或性能预算通过。
