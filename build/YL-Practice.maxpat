{
	"patcher": {
		"fileversion": 1,
		"appversion": {
			"major": 9,
			"minor": 1,
			"revision": 4,
			"architecture": "x64",
			"modernui": 1
		},
		"classnamespace": "box",
		"rect": [
			60,
			80,
			860,
			640
		],
		"openrect": [
			0,
			0,
			0,
			169
		],
		"bglocked": 0,
		"openinpresentation": 1,
		"default_fontsize": 10,
		"default_fontface": 0,
		"default_fontname": "Arial",
		"gridonopen": 1,
		"gridsize": [
			8,
			8
		],
		"gridsnaponopen": 1,
		"objectsnaponopen": 1,
		"statusbarvisible": 2,
		"toolbarvisible": 1,
		"lefttoolbarpinned": 0,
		"toptoolbarpinned": 0,
		"righttoolbarpinned": 0,
		"bottomtoolbarpinned": 0,
		"toolbars_unpinned_last_save": 0,
		"tallnewobj": 0,
		"boxanimatetime": 500,
		"enablehscroll": 1,
		"enablevscroll": 1,
		"devicewidth": 236,
		"description": "看谱、听示范、分手跟练的 Max for Live 练琴 MIDI 效果器",
		"digest": "",
		"tags": "",
		"style": "",
		"subpatcher_template": "",
		"title": "YL 练琴",
		"boxes": [
			{
				"box": {
					"id": "obj-1",
					"maxclass": "newobj",
					"text": "midiin",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"int"
					],
					"patching_rect": [
						40,
						60,
						50,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-2",
					"maxclass": "newobj",
					"text": "v8 2 1 @embed 1",
					"numinlets": 1,
					"numoutlets": 2,
					"outlettype": [
						"",
						""
					],
					"patching_rect": [
						160,
						60,
						180,
						22
					],
					"saved_object_attributes": {
						"parameter_enable": 0
					},
					"textfile": {
						"filename": "none",
						"flags": 1,
						"embed": 1,
						"autowatch": 1,
						"text": "/* ===== engine.js ===== */\n'use strict';\n\n/*\n * YL 练琴设备 —— 纯逻辑核心（无 Max 依赖）\n *\n * 本文件同时被 Node 单测 require，并被 tools/build.mjs 拼接进 v8 运行时。\n * 约定：只放纯函数/纯状态类，不调用 Max 全局对象；不使用 import/export。\n */\n\nfunction isNoteAttack(ev) {\n  return !!ev && ev.type === 'noteOn' && ev.velocity > 0;\n}\n\nfunction isNoteRelease(ev) {\n  return !!ev && (ev.type === 'noteOff' || (ev.type === 'noteOn' && ev.velocity === 0));\n}\n\nfunction statusExpectedLength(status) {\n  if (status >= 0x80 && status <= 0xEF) {\n    const hi = status & 0xF0;\n    return (hi === 0xC0 || hi === 0xD0) ? 1 : 2;\n  }\n  switch (status) {\n    case 0xF1: return 1;\n    case 0xF2: return 2;\n    case 0xF3: return 1;\n    default: return 0; // F4 F5 F6 F7\n  }\n}\n\nfunction makeChannelEvent(status, data) {\n  const hi = status & 0xF0;\n  const channel = status & 0x0F;\n  const bytes = [status].concat(data);\n  switch (hi) {\n    case 0x80:\n      return { type: 'noteOff', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };\n    case 0x90:\n      return { type: 'noteOn', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };\n    case 0xA0:\n      return { type: 'polyTouch', channel: channel, data: data, bytes: bytes, note: data[0], pressure: data[1] };\n    case 0xB0:\n      return { type: 'cc', channel: channel, data: data, bytes: bytes, controller: data[0], value: data[1] };\n    case 0xC0:\n      return { type: 'program', channel: channel, data: data, bytes: bytes, program: data[0] };\n    case 0xD0:\n      return { type: 'chanTouch', channel: channel, data: data, bytes: bytes, pressure: data[0] };\n    case 0xE0:\n      return { type: 'pitchBend', channel: channel, data: data, bytes: bytes, lsb: data[0], msb: data[1] };\n    default:\n      return { type: 'unknown', channel: channel, data: data, bytes: bytes };\n  }\n}\n\n/*\n * 把 M4L midiin 的原始字节流重组成完整 MIDI 消息。\n * 每个事件保留原始字节顺序；realtime 字节可插在其它消息中间并立即输出。\n * 输入流异常时尽量按原字节透传，不丢数据。\n */\nclass MidiStreamParser {\n  constructor() {\n    this.reset();\n  }\n\n  reset() {\n    this.runningStatus = 0;\n    this.current = null;   // { status, data: [] }\n    this.sysex = null;     // 累积中的 SysEx 字节（含 F0）\n  }\n\n  _emitCurrent(out) {\n    const status = this.current.status;\n    if (status >= 0x80 && status <= 0xEF) {\n      out.push(makeChannelEvent(status, this.current.data.slice()));\n    } else {\n      out.push({\n        type: 'system',\n        channel: null,\n        data: this.current.data.slice(),\n        bytes: [status].concat(this.current.data),\n      });\n    }\n    this.current = null;\n  }\n\n  feed(byte) {\n    const out = [];\n    if (typeof byte !== 'number' || !isFinite(byte)) return out;\n    byte = (Math.floor(byte) & 0xFF);\n\n    // Real-time 单字节消息：立即通过，不改变 running status / 解析状态\n    if (byte >= 0xF8) {\n      out.push({ type: 'realtime', channel: null, data: [byte], bytes: [byte] });\n      return out;\n    }\n\n    // SysEx 累积中\n    if (this.sysex) {\n      if (byte === 0xF7) {\n        this.sysex.push(byte);\n        out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1, -1), bytes: this.sysex.slice() });\n        this.sysex = null;\n        return out;\n      }\n      if (byte < 0x80) {\n        this.sysex.push(byte);\n        return out;\n      }\n      // 未以 F7 结束就遇到新状态字节：先把已收到的 SysEx 原样送出，再按新状态处理该字节\n      out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1), bytes: this.sysex.slice() });\n      this.sysex = null;\n    }\n\n    // 状态字节\n    if (byte & 0x80) {\n      if (byte === 0xF0) {\n        this.runningStatus = 0;\n        this.current = null;\n        this.sysex = [0xF0];\n        return out;\n      }\n      if (byte === 0xF7) {\n        this.runningStatus = 0;\n        this.current = null;\n        out.push({ type: 'sysex', channel: null, data: [], bytes: [0xF7] });\n        return out;\n      }\n      if (byte < 0xF0) {\n        this.runningStatus = byte;\n        this.current = { status: byte, data: [] };\n        return out;\n      }\n      // System Common 0xF1..0xF6\n      this.runningStatus = 0;\n      this.current = { status: byte, data: [] };\n      if (statusExpectedLength(byte) === 0) {\n        // F4/F5/F6：无数据字节，立即完成\n        out.push({ type: 'system', channel: null, data: [], bytes: [byte] });\n        this.current = null;\n      }\n      return out;\n    }\n\n    // 数据字节\n    if (!this.current) {\n      if (!this.runningStatus) {\n        // 孤立数据字节：原样送出，不让流卡死\n        out.push({ type: 'raw', channel: null, data: [byte], bytes: [byte] });\n        return out;\n      }\n      this.current = { status: this.runningStatus, data: [] };\n    }\n\n    this.current.data.push(byte);\n    if (this.current.data.length >= statusExpectedLength(this.current.status)) {\n      this._emitCurrent(out);\n    }\n    return out;\n  }\n}\n\nfunction arbKey(channel, pitch) {\n  return (channel & 0x0F) * 128 + (pitch & 0x7F);\n}\n\n/*\n * 现场输入与设备示范音的松音仲裁（PRD v0.2 方案 B）。\n *\n * 对每个 (channel, pitch)：\n *  - liveHeld: 现场输入是否仍按住（Note On vel>0 置真；Note Off / vel0 Note On 置假）\n *  - demo: 设备当前生成的示范按住来源数（多条示范同音分别计数）\n * 只有 demo 归零且现场不再按住时才向 midiout 发一次 Note Off；否则暂缓。\n * 纯现场输入（无示范重叠）时每条现场释放消息按原始字节/力度转发，\n * 现场同音重复按下再松开也不会被吞；仅与示范重叠时暂缓现场 Note Off。\n * panic 对所有含 demo 的键发 Note Off 并清空计数。\n */\nclass MidiArbiter {\n  constructor() {\n    this.byKey = new Map();\n  }\n\n  _get(channel, pitch) {\n    return this.byKey.get(arbKey(channel, pitch)) || null;\n  }\n\n  _ensure(channel, pitch) {\n    const k = arbKey(channel, pitch);\n    let e = this.byKey.get(k);\n    if (!e) {\n      e = { channel: channel & 0x0F, pitch: pitch & 0x7F, liveHeld: false, demo: 0 };\n      this.byKey.set(k, e);\n    }\n    return e;\n  }\n\n  _cleanup(channel, pitch, e) {\n    if (!e.liveHeld && e.demo <= 0) {\n      this.byKey.delete(arbKey(channel, pitch));\n    }\n  }\n\n  // 现场 Note On（velocity > 0）。返回需要转发的原始字节数组。\n  liveNoteOn(channel, pitch, velocity, rawBytes) {\n    const e = this._ensure(channel, pitch);\n    e.liveHeld = true;\n    return rawBytes ? rawBytes.slice() : [0x90 | (channel & 0x0F), pitch & 0x7F, velocity & 0x7F];\n  }\n\n  // 现场释放（Note Off，或力度 0 的 Note On）。无记录时按原字节透传。\n  liveNoteRelease(channel, pitch, rawBytes) {\n    const e = this._get(channel, pitch);\n    if (!e) return rawBytes ? rawBytes.slice() : [];\n    e.liveHeld = false;\n    if (e.demo === 0) {\n      const out = rawBytes ? rawBytes.slice() : [0x80 | (channel & 0x0F), pitch & 0x7F, 0];\n      this._cleanup(channel, pitch, e);\n      return out;\n    }\n    return [];\n  }\n\n  // 设备生成一个示范起音（通道已确定）。返回要发出的字节。\n  demoNoteOn(channel, pitch, velocity) {\n    const e = this._ensure(channel, pitch);\n    e.demo += 1;\n    const vel = Math.max(1, Math.min(127, Math.round(velocity || 0)));\n    return [0x90 | (channel & 0x0F), pitch & 0x7F, vel];\n  }\n\n  // 释放一个示范活动音。仍有其它来源按住时不发 Note Off。\n  demoNoteOff(channel, pitch) {\n    const e = this._get(channel, pitch);\n    if (!e || e.demo <= 0) return [];\n    e.demo -= 1;\n    if (!e.liveHeld && e.demo === 0) {\n      this._cleanup(channel, pitch, e);\n      return [0x80 | (channel & 0x0F), pitch & 0x7F, 0];\n    }\n    return [];\n  }\n\n  // 取消全部示范并清空计数；仅对已知含示范的键发 Note Off，不额外补发其它音。\n  panic() {\n    const out = [];\n    this.byKey.forEach(function (e) {\n      if (e.demo > 0) {\n        out.push([0x80 | (e.channel & 0x0F), e.pitch & 0x7F, 0]);\n      }\n    });\n    this.byKey.clear();\n    return out;\n  }\n\n  // 现场仍按住的音高（去重、升序），用于实按层/诊断。\n  getLivePitches() {\n    const set = new Set();\n    this.byKey.forEach(function (e) {\n      if (e.liveHeld) set.add(e.pitch);\n    });\n    return Array.from(set).sort(function (a, b) { return a - b; });\n  }\n\n  getDemoPitches() {\n    const set = new Set();\n    this.byKey.forEach(function (e) {\n      if (e.demo > 0) set.add(e.pitch);\n    });\n    return Array.from(set).sort(function (a, b) { return a - b; });\n  }\n\n  getCounts(channel, pitch) {\n    const e = this._get(channel, pitch);\n    return e ? { live: e.liveHeld ? 1 : 0, demo: e.demo } : { live: 0, demo: 0 };\n  }\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    MidiStreamParser: MidiStreamParser,\n    MidiArbiter: MidiArbiter,\n    isNoteAttack: isNoteAttack,\n    isNoteRelease: isNoteRelease,\n  };\n}\n\n\n/* ===== policy.js ===== */\n'use strict';\n\n/*\n * 手部策略与默认设置（纯函数，PRD 5.5.2 / 5.1.5 / 5.8.1）。\n * 手部模式：'both' | 'leftOnly' | 'rightOnly'\n * 角色：'left' | 'right' | 'unsplit'\n */\n\nvar HAND_NONE = 'none';\nvar HAND_BOTH = 'both';\nvar HAND_LEFT_ONLY = 'leftOnly';\nvar HAND_RIGHT_ONLY = 'rightOnly';\n\nvar ROLE_LEFT = 'left';\nvar ROLE_RIGHT = 'right';\nvar ROLE_UNSPLIT = 'unsplit';\n\nvar DEFAULT_SETTINGS = {\n  handMode: HAND_BOTH,      // 双手\n  demoOn: false,            // 示范关\n  accompanyOn: false,       // 伴弹关\n  previewBeats: 8,          // 预览 8 拍\n  lowKey: 36,               // 低键 MIDI 36 (C2)\n  feedbackOn: true,         // 反馈开\n  hitMs: 40,                // 命中 ±40 ms\n  earlyLateMs: 150,         // 早晚 ±150 ms\n  calibrationMs: 0,         // 延迟校准 0 ms\n  showDiagnostics: false,   // 诊断页收起（UI 状态，不持久化也可）\n};\n\nfunction normalizeHandMode(mode) {\n  if (mode === HAND_LEFT_ONLY || mode === HAND_RIGHT_ONLY || mode === HAND_BOTH) return mode;\n  return HAND_BOTH;\n}\n\nfunction normalizeSettings(settings) {\n  var s = Object.assign({}, DEFAULT_SETTINGS, settings || {});\n  s.handMode = normalizeHandMode(s.handMode);\n  s.demoOn = !!s.demoOn;\n  s.accompanyOn = !!s.accompanyOn;\n  s.feedbackOn = !!s.feedbackOn;\n  if (s.handMode === HAND_BOTH) s.accompanyOn = false; // 双手模式伴弹忽略并置关\n  if ([4, 8, 16].indexOf(s.previewBeats) < 0) s.previewBeats = 8;\n  s.lowKey = 36; // P0 固定 C2–C6；P1 才做音区平移\n  s.hitMs = clampNumber(s.hitMs, 40, 0, 2000);\n  s.earlyLateMs = clampNumber(s.earlyLateMs, 150, 0, 5000);\n  s.calibrationMs = clampNumber(s.calibrationMs, 0, -200, 200);\n  return s;\n}\n\nfunction clampNumber(v, fallback, min, max) {\n  var n = Number(v);\n  if (!isFinite(n)) return fallback;\n  return Math.min(max, Math.max(min, n));\n}\n\n/*\n * 根据已归一的设置计算策略结果。\n * visibleRoles: 瀑布/窗口中显示的目标角色\n * demoRoles:    示范开关打开时设备自动演奏的角色（示范）\n * accompanyRoles: 单手模式下自动演奏另一只手的角色（伴弹）\n * autoRoles:    demoRoles ∪ accompanyRoles（设备通过 midiout 生成的全部音符）\n * hiddenRoles:  当前模式下被隐藏的角色\n */\nfunction computePolicy(inputSettings) {\n  var s = normalizeSettings(inputSettings);\n  var visibleRoles = [];\n  var demoRoles = [];\n  var accompanyRoles = [];\n  var hiddenRoles = [];\n\n  if (s.handMode === HAND_BOTH) {\n    visibleRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];\n    hiddenRoles = [];\n    if (s.demoOn) demoRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];\n    // 双手模式伴弹恒关\n  } else if (s.handMode === HAND_LEFT_ONLY) {\n    visibleRoles = [ROLE_LEFT];\n    hiddenRoles = [ROLE_RIGHT, ROLE_UNSPLIT];\n    if (s.demoOn) demoRoles = [ROLE_LEFT];\n    if (s.accompanyOn) accompanyRoles = [ROLE_RIGHT];\n  } else { // rightOnly\n    visibleRoles = [ROLE_RIGHT];\n    hiddenRoles = [ROLE_LEFT, ROLE_UNSPLIT];\n    if (s.demoOn) demoRoles = [ROLE_RIGHT];\n    if (s.accompanyOn) accompanyRoles = [ROLE_LEFT];\n  }\n\n  var autoRoles = [];\n  for (var i = 0; i < demoRoles.length; i++) autoRoles.push(demoRoles[i]);\n  for (var j = 0; j < accompanyRoles.length; j++) {\n    if (autoRoles.indexOf(accompanyRoles[j]) < 0) autoRoles.push(accompanyRoles[j]);\n  }\n\n  return {\n    settings: s,\n    handMode: s.handMode,\n    demoOn: s.demoOn,\n    accompanyOn: s.accompanyOn,       // 已归一：双手模式为 false\n    effectiveAccompany: accompanyRoles.length > 0,\n    visibleRoles: visibleRoles,\n    demoRoles: demoRoles,\n    accompanyRoles: accompanyRoles,\n    autoRoles: autoRoles,\n    hiddenRoles: hiddenRoles,\n  };\n}\n\nfunction roleVisible(policy, role) {\n  return policy.visibleRoles.indexOf(role) >= 0;\n}\n\nfunction roleAutoPlayed(policy, role) {\n  return policy.autoRoles.indexOf(role) >= 0;\n}\n\n// 未分手目标在单手模式下被隐藏的数量（按目标出现计数）\nfunction hiddenUnsplitCount(policy, targets) {\n  if (policy.hiddenRoles.indexOf(ROLE_UNSPLIT) < 0) return 0;\n  var n = 0;\n  for (var i = 0; i < targets.length; i++) {\n    if (targets[i].role === ROLE_UNSPLIT) n++;\n  }\n  return n;\n}\n\n// 角色显示名（中文沿用 PRD 叫法）\nfunction roleLabel(role) {\n  if (role === ROLE_LEFT) return '左手谱';\n  if (role === ROLE_RIGHT) return '右手谱';\n  if (role === ROLE_UNSPLIT) return '未分手谱';\n  return '不参与';\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    HAND_NONE: HAND_NONE,\n    HAND_BOTH: HAND_BOTH,\n    HAND_LEFT_ONLY: HAND_LEFT_ONLY,\n    HAND_RIGHT_ONLY: HAND_RIGHT_ONLY,\n    ROLE_LEFT: ROLE_LEFT,\n    ROLE_RIGHT: ROLE_RIGHT,\n    ROLE_UNSPLIT: ROLE_UNSPLIT,\n    DEFAULT_SETTINGS: DEFAULT_SETTINGS,\n    normalizeSettings: normalizeSettings,\n    computePolicy: computePolicy,\n    roleVisible: roleVisible,\n    roleAutoPlayed: roleAutoPlayed,\n    hiddenUnsplitCount: hiddenUnsplitCount,\n    roleLabel: roleLabel,\n  };\n}\n\n\n/* ===== score.js ===== */\n'use strict';\n\n/*\n * Arrangement 谱面只读索引（PRD 5.2）。\n *\n * 输入是与 LOM 字段同名的普通对象快照（由 max-core 从 LiveAPI 只读采集），\n * 本模块不接触 Live，只计算“按 Arrangement 回放语义会响的目标出现”。\n *\n * 约定：\n *  - track.role: 'left' | 'right' | 'unsplit' | 'none'\n *  - clip: { is_midi_clip, muted, start_time, end_time, start_marker, end_marker,\n *            looping, loop_start, loop_end, notes:[{ note_id, pitch, start_time, duration, velocity, mute }] }\n *  - 所有时间单位为四分音符拍；note.start_time 为绝对 clip 时间（0 = clip 原点）\n *  - Arrangement 位置 = clip.start_time + 该次回放在片段内的已播放拍数\n */\n\nvar SCORE_EPS = 1e-9;\nvar MAX_PASSES_PER_CLIP = 100000;\n\nfunction numOrNaN(v) {\n  var n = Number(v);\n  return isFinite(n) ? n : NaN;\n}\n\nfunction activeRole(role) {\n  return role === 'left' || role === 'right' || role === 'unsplit';\n}\n\nfunction truthy(v) {\n  return v === true || v === 1 || v === '1';\n}\n\n/*\n * 计算单个 Arrangement clip 的可见目标出现（已展开片段循环、裁切与静音过滤）。\n * 不修改传入的 clip/notes。\n */\nfunction unfoldClip(clip, ctx, outTargets, stats) {\n  if (!clip) return;\n  if (clip.is_midi_clip === 0 || clip.is_midi_clip === false) {\n    stats.clipsNonMidi++;\n    return;\n  }\n  if (truthy(clip.muted)) {\n    stats.clipsMuted++;\n    return;\n  }\n\n  var start = numOrNaN(clip.start_time);\n  var end = numOrNaN(clip.end_time);\n  var startMarker = numOrNaN(clip.start_marker);\n  var endMarker = numOrNaN(clip.end_marker);\n  if (!isFinite(start) || !isFinite(end) || !isFinite(startMarker) || !isFinite(endMarker)) {\n    stats.clipsInvalid++;\n    return;\n  }\n  if (startMarker < 0) startMarker = 0; // 防御：正常 LOM 不会给出负 marker\n  var span = end - start;\n  if (!(span > SCORE_EPS)) {\n    stats.clipsEmpty++;\n    return;\n  }\n\n  var looping = truthy(clip.looping);\n  var loopStart = numOrNaN(clip.loop_start);\n  var loopEnd = numOrNaN(clip.loop_end);\n  var validLoop = looping && isFinite(loopStart) && isFinite(loopEnd)\n    && loopEnd - loopStart > SCORE_EPS\n    && loopEnd - startMarker > SCORE_EPS;\n\n  // 每次回放的映射：elapsed ∈ [e0, e1) → clip 时间 ∈ [clipStart, clipStart + (e1-e0))\n  var passes = [];\n  if (validLoop) {\n    var firstLen = Math.min(loopEnd - startMarker, span);\n    if (firstLen > SCORE_EPS) {\n      passes.push({ clipStart: startMarker, e0: 0, e1: firstLen });\n    }\n    var loopLen = loopEnd - loopStart;\n    var e0 = loopEnd - startMarker;\n    var guard = 0;\n    while (e0 < span - SCORE_EPS && guard < MAX_PASSES_PER_CLIP) {\n      var e1 = Math.min(e0 + loopLen, span);\n      if (e1 > e0 + SCORE_EPS) {\n        passes.push({ clipStart: loopStart, e0: e0, e1: e1 });\n      }\n      e0 += loopLen;\n      guard++;\n    }\n  } else {\n    var contentLen = Math.min(endMarker - startMarker, span);\n    if (contentLen > SCORE_EPS) {\n      passes.push({ clipStart: startMarker, e0: 0, e1: contentLen });\n    }\n  }\n  if (!passes.length) {\n    stats.clipsEmpty++;\n    return;\n  }\n\n  var notes = clip.notes || [];\n  stats.clipsConsidered++;\n  for (var ni = 0; ni < notes.length; ni++) {\n    var note = notes[ni];\n    if (!note) continue;\n    stats.notesConsidered++;\n    if (truthy(note.mute)) {\n      stats.notesMuted++;\n      continue;\n    }\n    var pitch = numOrNaN(note.pitch);\n    var noteStart = numOrNaN(note.start_time);\n    var duration = numOrNaN(note.duration);\n    if (!isFinite(pitch) || !isFinite(noteStart) || !isFinite(duration)) {\n      stats.notesInvalid++;\n      continue;\n    }\n    if (pitch < 0 || pitch > 127 || duration <= SCORE_EPS) {\n      stats.notesInvalid++;\n      continue;\n    }\n    pitch = Math.round(pitch);\n    var velRaw = numOrNaN(note.velocity);\n    var velocity = isFinite(velRaw) ? Math.max(1, Math.min(127, Math.round(velRaw))) : 100;\n    var noteKey = (note.note_id !== undefined && note.note_id !== null)\n      ? String(note.note_id)\n      : ((note.id !== undefined && note.id !== null) ? String(note.id) : String(ni));\n\n    for (var pi = 0; pi < passes.length; pi++) {\n      var pass = passes[pi];\n      var passLen = pass.e1 - pass.e0;\n      var local = noteStart - pass.clipStart;\n      // 只在本次回放覆盖的片段内起音的目标会触发（[clipStart, clipStart+passLen)）\n      if (local < -SCORE_EPS || local >= passLen - SCORE_EPS) continue;\n      var endLocal = Math.min(local + duration, passLen);\n      if (endLocal <= local + SCORE_EPS) continue;\n      var onsetBeat = start + pass.e0 + local;\n      var endBeat = start + pass.e0 + endLocal;\n      var id = ctx.trackKey + '/' + ctx.clipKey + '/' + noteKey + '/' + pi;\n      var target = {\n        id: id,\n        role: ctx.role,\n        trackIndex: ctx.trackIndex,\n        trackName: ctx.trackName,\n        clipKey: ctx.clipKey,\n        noteId: noteKey,\n        passIndex: pi,\n        pitch: pitch,\n        velocity: velocity,\n        onsetBeat: onsetBeat,\n        endBeat: endBeat,\n        duration: endBeat - onsetBeat,\n      };\n      outTargets.push(target);\n      stats.targets++;\n      stats.byRole[ctx.role]++;\n      if (pitch < 36) stats.belowRange++;\n      if (pitch > 84) stats.aboveRange++;\n    }\n  }\n}\n\n/*\n * 构建只读目标索引。\n * snapshot: { tracks: [ { index, name, key?, role, isPlayingTrack?, clips: [...] } ] }\n * 返回 { targets, counts, issues }\n */\nfunction buildArrangementTargets(snapshot) {\n  var tracks = (snapshot && snapshot.tracks) || [];\n  var targets = [];\n  var issues = [];\n  var stats = {\n    tracksSeen: tracks.length,\n    tracksActive: 0,\n    clipsTotal: 0,\n    clipsConsidered: 0,\n    clipsMuted: 0,\n    clipsNonMidi: 0,\n    clipsInvalid: 0,\n    clipsEmpty: 0,\n    notesConsidered: 0,\n    notesMuted: 0,\n    notesInvalid: 0,\n    targets: 0,\n    belowRange: 0,\n    aboveRange: 0,\n    byRole: { left: 0, right: 0, unsplit: 0 },\n  };\n\n  for (var ti = 0; ti < tracks.length; ti++) {\n    var track = tracks[ti];\n    if (!track) continue;\n    var role = track.role;\n    if (!activeRole(role)) continue; // 不参与 / 未注册\n    if (truthy(track.isPlayingTrack)) {\n      // PRD 5.1.2 / 5.2.2：弹奏轨自身不能被指定为谱面轨\n      issues.push({ type: 'playing_track_role', trackIndex: ti, trackName: track.name || '' });\n      continue;\n    }\n    stats.tracksActive++;\n    var clips = track.clips || [];\n    for (var ci = 0; ci < clips.length; ci++) {\n      var clip = clips[ci];\n      if (!clip) continue;\n      stats.clipsTotal++;\n      var trackKey = (track.key !== undefined && track.key !== null) ? String(track.key) : String(ti);\n      var clipKey = (clip.key !== undefined && clip.key !== null) ? String(clip.key) : String(ci);\n      unfoldClip(clip, {\n        trackIndex: ti,\n        trackName: track.name || '',\n        trackKey: trackKey,\n        clipKey: clipKey,\n        role: role,\n      }, targets, stats);\n    }\n  }\n\n  targets.sort(function (a, b) {\n    if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;\n    if (a.pitch !== b.pitch) return a.pitch - b.pitch;\n    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);\n  });\n\n  return { targets: targets, counts: stats, issues: issues };\n}\n\nfunction countTargetsByRole(targets, role) {\n  var n = 0;\n  for (var i = 0; i < targets.length; i++) if (targets[i].role === role) n++;\n  return n;\n}\n\n// 只保留当前手部模式可见的角色（用于瀑布/判定候选）\nfunction filterVisibleTargets(targets, policy) {\n  var out = [];\n  for (var i = 0; i < targets.length; i++) {\n    if (policy.visibleRoles.indexOf(targets[i].role) >= 0) out.push(targets[i]);\n  }\n  return out;\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    buildArrangementTargets: buildArrangementTargets,\n    unfoldClip: unfoldClip,\n    countTargetsByRole: countTargetsByRole,\n    filterVisibleTargets: filterVisibleTargets,\n  };\n}\n\n\n/* ===== scheduler.js ===== */\n'use strict';\n\n/*\n * 示范/伴弹调度器（纯逻辑，无 Max 依赖）。\n *\n * 时间坐标只用 Live Arrangement 拍位；由调用方每次轮询传入 Transport 拍位快照。\n * 负责：\n *  - 正常前进时按目标 onset 触发、到 endBeat 释放\n *  - 策略/角色切换、谱面同步时释放不再允许或已变化的活动示范音\n *  - 播放开始/暂停/停止/Arrangement loop 折返/定位时的释放与“不追补、不重触发长音”\n *  - 所有生成/释放都经 MidiArbiter，遵守方案 B 来源计数\n *\n * 性能：目标数组按引用缓存排序索引；每 tick 用二分定位起音区间，不再全量建 Map/扫描。\n */\n\nvar SCHED_EPS = 1e-9;\n\nfunction schedNum(v, fallback) {\n  var n = Number(v);\n  return isFinite(n) ? n : fallback;\n}\n\nfunction schedBool(v) {\n  return v === true || v === 1 || v === '1';\n}\n\nfunction schedIsArrangementLoop(transport) {\n  if (!transport || !schedBool(transport.loop)) return null;\n  var start = schedNum(transport.loopStart, NaN);\n  var end = schedNum(transport.loopEnd, NaN);\n  if (!isFinite(start) || !isFinite(end) || !(end - start > SCHED_EPS)) return null;\n  return { start: start, end: end };\n}\n\nfunction DemoScheduler(arbiter, options) {\n  options = options || {};\n  this.arbiter = arbiter;\n  this.channel = (options.channel !== undefined) ? (options.channel & 0x0F) : 0;\n  this.active = new Map(); // targetId -> voice\n  this.prevBeat = null;\n  this.prevWallMs = null;\n  this.wasPlaying = false;\n  this.hasSample = false;\n\n  // 目标缓存（按 targets 数组引用失效）\n  this._targetsRef = null;\n  this._sorted = [];\n  this._targetIndex = null; // id -> target，仅活动声部非空时按需构建\n\n  this.stats = {\n    triggered: 0,\n    released: 0,\n    skippedShort: 0,\n    discontinuities: 0,\n    wraps: 0,\n    locates: 0,\n  };\n}\n\nDemoScheduler.prototype._prepareTargets = function (targets) {\n  if (this._targetsRef === targets) return;\n  this._targetsRef = targets;\n  this._targetIndex = null;\n  var arr = targets.slice();\n  arr.sort(function (a, b) {\n    if (!a || !b) return 0;\n    if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;\n    if (a.pitch !== b.pitch) return a.pitch - b.pitch;\n    var ai = String(a.id), bi = String(b.id);\n    return ai < bi ? -1 : (ai > bi ? 1 : 0);\n  });\n  this._sorted = arr;\n};\n\nDemoScheduler.prototype._getTargetIndex = function () {\n  if (this._targetIndex) return this._targetIndex;\n  var map = new Map();\n  for (var i = 0; i < this._sorted.length; i++) {\n    var t = this._sorted[i];\n    if (t) map.set(t.id, t);\n  }\n  this._targetIndex = map;\n  return map;\n};\n\nDemoScheduler.prototype._lowerBound = function (onsetBeat) {\n  var a = this._sorted;\n  var lo = 0, hi = a.length;\n  while (lo < hi) {\n    var mid = (lo + hi) >> 1;\n    if (a[mid].onsetBeat < onsetBeat - 1e-12) lo = mid + 1;\n    else hi = mid;\n  }\n  return lo;\n};\n\nDemoScheduler.prototype._releaseVoice = function (voice, out, events, reason) {\n  if (!this.active.has(voice.targetId)) return;\n  this.active.delete(voice.targetId);\n  var bytes = this.arbiter.demoNoteOff(this.channel, voice.pitch);\n  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);\n  events.push({\n    type: 'off',\n    reason: reason || 'end',\n    targetId: voice.targetId,\n    pitch: voice.pitch,\n    role: voice.role,\n    beat: voice.endBeat,\n  });\n  this.stats.released++;\n};\n\nDemoScheduler.prototype._releaseAll = function (out, events, reason) {\n  var voices = Array.from(this.active.values());\n  voices.sort(function (a, b) {\n    if (a.pitch !== b.pitch) return a.pitch - b.pitch;\n    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);\n  });\n  for (var i = 0; i < voices.length; i++) this._releaseVoice(voices[i], out, events, reason);\n};\n\nDemoScheduler.prototype._trigger = function (target, out, events, nowBeat, skipEnded) {\n  if (this.active.has(target.id)) return false;\n  if (skipEnded && target.endBeat <= nowBeat + SCHED_EPS) {\n    this.stats.skippedShort++;\n    return false;\n  }\n  var bytes = this.arbiter.demoNoteOn(this.channel, target.pitch, target.velocity);\n  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);\n  var voice = {\n    targetId: target.id,\n    role: target.role,\n    pitch: target.pitch,\n    onsetBeat: target.onsetBeat,\n    endBeat: target.endBeat,\n    velocity: target.velocity,\n  };\n  this.active.set(target.id, voice);\n  events.push({\n    type: 'on',\n    targetId: target.id,\n    pitch: target.pitch,\n    role: target.role,\n    beat: target.onsetBeat,\n    endBeat: target.endBeat,\n  });\n  this.stats.triggered++;\n  return true;\n};\n\n/*\n * 与最新谱面索引/策略同步活动示范：\n *  - 目标消失、角色不再允许、音高或起音被改动 → 立即释放该活动音（不保留幽灵音）\n *  - 仅时值变化且 id/音高/起音一致 → 更新结束拍；若已过新结束拍则释放\n *  - 新目标不追补已经越过的起音（不在这里触发）\n */\nDemoScheduler.prototype._syncActive = function (allowedRoleSet, beat, out, events) {\n  if (this.active.size === 0) return;\n  var targetsById = this._getTargetIndex();\n  var voices = Array.from(this.active.values());\n  for (var i = 0; i < voices.length; i++) {\n    var v = voices[i];\n    var t = targetsById.get(v.targetId);\n    if (!t || !allowedRoleSet[t.role] || t.pitch !== v.pitch\n        || Math.abs(t.onsetBeat - v.onsetBeat) > 1e-6) {\n      this._releaseVoice(v, out, events, 'sync');\n      continue;\n    }\n    v.role = t.role;\n    v.velocity = t.velocity;\n    v.endBeat = t.endBeat;\n    if (v.endBeat <= beat + SCHED_EPS) {\n      this._releaseVoice(v, out, events, 'end');\n    }\n  }\n};\n\n/*\n * 处理一次轮询。\n * transport: { beat, bpm, playing, wallMs, loop, loopStart, loopEnd }\n * targets:   当前只读目标索引（数组）\n * allowedRoles: 允许设备自动演奏的角色数组（策略的 autoRoles；空数组=停止自动演奏）\n * 返回 { bytes: [midi bytes...], events: [...], discontinuity, jumpKind }\n */\nDemoScheduler.prototype.update = function (transport, targets, allowedRoles) {\n  var out = [];\n  var events = [];\n  var beat = schedNum(transport && transport.beat, 0);\n  var bpm = schedNum(transport && transport.bpm, 120);\n  if (!(bpm > 0)) bpm = 120;\n  var wallMs = schedNum(transport && transport.wallMs, 0);\n  var playing = schedBool(transport && transport.playing);\n  targets = targets || [];\n  allowedRoles = allowedRoles || [];\n\n  // 停止/暂停：释放全部示范活动音，现场输入由 core 继续转发；不触碰目标索引\n  if (!playing) {\n    if (this.wasPlaying || this.active.size > 0) {\n      this._releaseAll(out, events, 'stop');\n    }\n    this.prevBeat = beat;\n    this.prevWallMs = wallMs;\n    this.wasPlaying = false;\n    this.hasSample = true;\n    return { bytes: out, events: events, discontinuity: false, jumpKind: null };\n  }\n\n  this._prepareTargets(targets);\n\n  var allowedRoleSet = {};\n  for (var r = 0; r < allowedRoles.length; r++) allowedRoleSet[allowedRoles[r]] = true;\n\n  // 先按最新策略/谱面释放不再允许或已变化的示范音\n  this._syncActive(allowedRoleSet, beat, out, events);\n\n  var loop = schedIsArrangementLoop(transport);\n  var discontinuity = false;\n  var jumpKind = null;\n  var lowerBound = beat;\n  var upperBound = beat;\n  var expectedAdvance = 0;\n\n  if (!this.hasSample) {\n    // 设备首次看到播放：只允许恰好位于当前位置的起音\n    discontinuity = true;\n    jumpKind = 'start';\n    lowerBound = beat;\n    if (this.active.size > 0) this._releaseAll(out, events, 'start');\n  } else if (!this.wasPlaying) {\n    // 从停止/暂停恢复：区分原位恢复与换位置起播\n    expectedAdvance = Math.max(0, wallMs - (this.prevWallMs === null ? wallMs : this.prevWallMs)) * bpm / 60000;\n    discontinuity = true;\n    jumpKind = 'resume';\n    if (this.prevBeat !== null && Math.abs(beat - this.prevBeat) <= expectedAdvance + 0.02) {\n      // 位置基本未变：原位恢复，含恰好等于暂停位置的起音\n      lowerBound = this.prevBeat;\n    } else {\n      // 停止期间被定位/换位置，或失联后重同步：以实际起播位置为准，不追补旧的过去起音\n      lowerBound = beat - expectedAdvance - 1e-6;\n      if (this.prevBeat === null) lowerBound = beat;\n    }\n    if (this.active.size > 0) this._releaseAll(out, events, 'resume');\n  } else {\n    expectedAdvance = Math.max(0, wallMs - this.prevWallMs) * bpm / 60000;\n    var delta = beat - this.prevBeat;\n    var wrapTolerance = Math.max(expectedAdvance * 1.5 + 0.06, 0.06);\n    var isWrap = delta < -1e-9 && loop !== null\n      && this.prevBeat >= loop.start - SCHED_EPS && this.prevBeat <= loop.end + 0.001\n      && this.prevBeat >= loop.end - wrapTolerance\n      && beat >= loop.start - 1e-6 && beat <= loop.start + wrapTolerance;\n\n    if (isWrap) {\n      // 真实 Arrangement loop 折返：释放上一轮全部示范音，再从循环左边界处理到当前拍位\n      discontinuity = true;\n      jumpKind = 'wrap';\n      this.stats.wraps++;\n      lowerBound = loop.start;\n      upperBound = beat;\n      this._releaseAll(out, events, 'wrap');\n    } else if (delta < -1e-9) {\n      // 非折返的后退（关闭循环时向后定位/跳转）：释放全部，不追补\n      discontinuity = true;\n      jumpKind = 'locate';\n      this.stats.locates++;\n      lowerBound = beat;\n      this._releaseAll(out, events, 'locate');\n    } else if (delta > expectedAdvance * 1.5 + 0.05) {\n      // 播放中向前定位/跳转：释放全部活动音，不追补已越过的起音\n      discontinuity = true;\n      jumpKind = 'locate';\n      this.stats.locates++;\n      lowerBound = beat;\n      this._releaseAll(out, events, 'locate');\n    }\n  }\n\n  if (discontinuity) {\n    this.stats.discontinuities++;\n    // 区间 [lowerBound, upperBound] 内、且尚未结束的起音触发（按排序索引）\n    var startI = this._lowerBound(lowerBound - 1e-6);\n    for (var k = startI; k < this._sorted.length; k++) {\n      var tg = this._sorted[k];\n      if (!tg) continue;\n      if (tg.onsetBeat > upperBound + 1e-6) break;\n      if (!allowedRoleSet[tg.role]) continue;\n      if (tg.onsetBeat < lowerBound - 1e-6) continue;\n      // 循环有效区为 [loopStart, loopEnd)；折返时不处理循环右边界及之外的起音\n      if (jumpKind === 'wrap' && loop && tg.onsetBeat >= loop.end - SCHED_EPS) continue;\n      if (tg.endBeat <= beat + SCHED_EPS) {\n        this.stats.skippedShort++;\n        continue;\n      }\n      this._trigger(tg, out, events, beat, true);\n    }\n  } else {\n    // 正常前进：合并按拍排序的“到达结束拍释放”和“区间内起音触发”\n    var due = [];\n    this.active.forEach(function (v) {\n      if (v.endBeat <= beat + SCHED_EPS) {\n        due.push({ kind: 'release', beat: v.endBeat, voice: v, order: 0 });\n      }\n    });\n    var startN = this._lowerBound(this.prevBeat);\n    for (var k2 = startN; k2 < this._sorted.length; k2++) {\n      var tgt = this._sorted[k2];\n      if (!tgt) continue;\n      if (tgt.onsetBeat > beat + SCHED_EPS) break;\n      if (tgt.onsetBeat <= this.prevBeat + SCHED_EPS) continue;\n      if (!allowedRoleSet[tgt.role]) continue;\n      if (loop && tgt.onsetBeat >= loop.end - SCHED_EPS) continue; // 循环右边界开区间\n      due.push({ kind: 'onset', beat: tgt.onsetBeat, target: tgt, order: 1 });\n    }\n    due.sort(function (a, b) {\n      if (a.beat !== b.beat) return a.beat - b.beat;\n      if (a.order !== b.order) return a.order - b.order;\n      if (a.kind === 'onset' && b.kind === 'onset') {\n        if (a.target.pitch !== b.target.pitch) return a.target.pitch - b.target.pitch;\n        return a.target.id < b.target.id ? -1 : (a.target.id > b.target.id ? 1 : 0);\n      }\n      if (a.kind === 'release' && b.kind === 'release') {\n        if (a.voice.pitch !== b.voice.pitch) return a.voice.pitch - b.voice.pitch;\n        return a.voice.targetId < b.voice.targetId ? -1 : (a.voice.targetId > b.voice.targetId ? 1 : 0);\n      }\n      return 0;\n    });\n    for (var d = 0; d < due.length; d++) {\n      var ev = due[d];\n      if (ev.kind === 'release') {\n        // 可能已在 sync/前面事件中被移除；_releaseVoice 自带存在性检查\n        this._releaseVoice(ev.voice, out, events, 'end');\n      } else {\n        this._trigger(ev.target, out, events, beat, false);\n      }\n    }\n    // 若某个起音后的目标在同一次轮询内已经结束（极短音或大 tick 间隔），立即释放\n    if (this.active.size > 0) {\n      var ended = [];\n      this.active.forEach(function (v2) {\n        if (v2.endBeat <= beat + SCHED_EPS) ended.push(v2);\n      });\n      for (var e = 0; e < ended.length; e++) this._releaseVoice(ended[e], out, events, 'end');\n    }\n  }\n\n  this.prevBeat = beat;\n  this.prevWallMs = wallMs;\n  this.wasPlaying = true;\n  this.hasSample = true;\n  return {\n    bytes: out,\n    events: events,\n    discontinuity: discontinuity,\n    jumpKind: discontinuity ? jumpKind : null,\n  };\n};\n\n// 释放全部示范活动音（用于 panic/策略停止；不改变 transport 跟踪状态）\nDemoScheduler.prototype.releaseAllNow = function (reason) {\n  var out = [];\n  var events = [];\n  this._releaseAll(out, events, reason || 'manual');\n  return { bytes: out, events: events };\n};\n\n// Transport 失效：释放全部示范音并丢弃播放位置连续性；恢复后从当前位置起音，不追补失联期间事件\nDemoScheduler.prototype.transportLost = function (reason) {\n  var out = [];\n  var events = [];\n  this._releaseAll(out, events, reason || 'transport_lost');\n  this.prevBeat = null;\n  this.prevWallMs = null;\n  this.wasPlaying = false;\n  this.hasSample = true;\n  return { bytes: out, events: events };\n};\n\nDemoScheduler.prototype.getActiveVoices = function () {\n  return Array.from(this.active.values());\n};\n\n// 仅在外部已完成统一清理（如 panic）时丢弃活动表，不额外发 Note Off\nDemoScheduler.prototype.clearActive = function () {\n  this.active.clear();\n};\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = { DemoScheduler: DemoScheduler };\n}\n\n\n/* ===== judge.js ===== */\n'use strict';\n\n/*\n * 命中 / 早晚判定（纯逻辑，PRD 5.4）。\n *\n * 规则：\n *  - 只在 Live 播放中由调用方评估；暂停/停止不调用或传 playing:false\n *  - 候选只包含当前手部模式显示的目标（filterVisibleTargets 之后）\n *  - 同音高取时间上最近的目标起音；比较前应用延迟校准：\n *        偏差(ms) = (现场起音拍位 − 目标起音拍位) × 60000 / BPM − 校准值\n *    校准值正值 = 现场起音听起来比目标偏晚\n *  - |偏差| ≤ hitMs：命中；hitMs < |偏差| ≤ earlyLateMs：偏早/偏晚；\n *    |偏差| > earlyLateMs 或无对应目标：none（不判错、不扣分）\n *  - 每个目标出现最多命中一次；early/late 不消耗目标\n */\n\nvar JUDGE_EPS = 1e-9;\n\nfunction jNum(v, fallback) {\n  var n = Number(v);\n  return isFinite(n) ? n : fallback;\n}\n\nfunction Judge() {\n  this.hitIds = new Set();\n}\n\nJudge.prototype.reset = function () {\n  this.hitIds.clear();\n};\n\nJudge.prototype.evaluate = function (input) {\n  if (!input || input.playing === false) return { kind: 'none' };\n  var pitch = jNum(input.pitch, NaN);\n  var liveBeat = jNum(input.liveBeat, NaN);\n  if (!isFinite(pitch) || !isFinite(liveBeat)) return { kind: 'none' };\n  var bpm = jNum(input.bpm, 120);\n  if (!(bpm > 0)) bpm = 120;\n  var hitMs = Math.max(0, jNum(input.hitMs, 40));\n  var earlyLateMs = Math.max(0, jNum(input.earlyLateMs, 150));\n  var calibrationMs = jNum(input.calibrationMs, 0);\n  var targets = input.targets || [];\n\n  var best = null;\n  var bestAbs = Infinity;\n  var bestDelta = 0;\n  var bestMeasured = 0;\n  for (var i = 0; i < targets.length; i++) {\n    var t = targets[i];\n    if (!t || t.pitch !== pitch) continue;\n    if (this.hitIds.has(t.id)) continue;\n    var measured = (liveBeat - t.onsetBeat) * 60000 / bpm;\n    var adjusted = measured - calibrationMs;\n    var abs = Math.abs(adjusted);\n    if (abs < bestAbs - 1e-12 || (Math.abs(abs - bestAbs) <= 1e-12 && best && t.id < best.id)) {\n      best = t;\n      bestAbs = abs;\n      bestDelta = adjusted;\n      bestMeasured = measured;\n    }\n  }\n\n  if (!best) return { kind: 'none' };\n  if (bestAbs <= hitMs + JUDGE_EPS) {\n    this.hitIds.add(best.id);\n    return {\n      kind: 'hit',\n      targetId: best.id,\n      target: best,\n      pitch: pitch,\n      deltaMs: bestDelta,\n      measuredMs: bestMeasured,\n      calibrationMs: calibrationMs,\n    };\n  }\n  if (bestAbs <= earlyLateMs + JUDGE_EPS) {\n    return {\n      kind: bestDelta < 0 ? 'early' : 'late',\n      targetId: best.id,\n      target: best,\n      pitch: pitch,\n      deltaMs: bestDelta,\n      measuredMs: bestMeasured,\n      calibrationMs: calibrationMs,\n    };\n  }\n  return { kind: 'none' };\n};\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = { Judge: Judge };\n}\n\n\n/* ===== practice-engine.js ===== */\n'use strict';\n\n/*\n * PracticeEngine：把纯逻辑模块（解析器、来源仲裁、手部策略、谱面索引、\n * 示范调度、判定）编排为一台设备的内存状态机。\n * 不依赖 Max / LiveAPI，可在 Node 中完整测试；max-core.js 只负责 I/O 与 LOM 读取。\n */\n\n// 在 Node 单测中按 CommonJS 取依赖；在 Max v8 拼接包里直接引用同作用域声明。\nvar __PRACTICE_ENGINE_NODE_DEPS__ = null;\n\n\nfunction PracticeEngine(options) {\n  options = options || {};\n  var D = __PRACTICE_ENGINE_NODE_DEPS__ || {\n    normalizeSettings: normalizeSettings,\n    computePolicy: computePolicy,\n    MidiArbiter: MidiArbiter,\n    MidiStreamParser: MidiStreamParser,\n    isNoteAttack: isNoteAttack,\n    isNoteRelease: isNoteRelease,\n    DemoScheduler: DemoScheduler,\n    Judge: Judge,\n    buildArrangementTargets: buildArrangementTargets,\n    countTargetsByRole: countTargetsByRole,\n  };\n  this._D = D;\n  this.settings = D.normalizeSettings(options.settings || {});\n  this.policy = D.computePolicy(this.settings);\n  this.arbiter = new D.MidiArbiter();\n  this.parser = new D.MidiStreamParser();\n  this.scheduler = new D.DemoScheduler(this.arbiter, { channel: 0 });\n  this.judge = new D.Judge();\n  this.index = { targets: [], counts: null, issues: [] };\n  this.visibleTargets = [];\n  this.hiddenUnsplit = 0;\n  this.transport = { beat: 0, bpm: 120, playing: false, wallMs: 0, loop: false, loopStart: 0, loopEnd: 0 };\n  this.receivedLive = false;\n  this.lastJudgment = { kind: 'none' };\n  this.autoSuspended = false;\n  this.suspendReason = '';\n  this.stats = {\n    liveNoteOn: 0,\n    liveNoteOff: 0,\n    cc: 0,\n    other: 0,\n    demoOn: 0,\n    demoOff: 0,\n    hits: 0,\n    early: 0,\n    late: 0,\n    suspended: 0,\n  };\n}\n\nPracticeEngine.prototype.setSettings = function (partial) {\n  var merged = Object.assign({}, this.settings, partial || {});\n  this.settings = this._D.normalizeSettings(merged);\n  this.policy = this._D.computePolicy(this.settings);\n  if (!this.settings.feedbackOn) this.lastJudgment = { kind: 'none' };\n  this._refreshDerived();\n  return this.policy;\n};\n\nPracticeEngine.prototype.getSettings = function () {\n  return Object.assign({}, this.settings);\n};\n\nPracticeEngine.prototype.getPolicy = function () {\n  return this.policy;\n};\n\nPracticeEngine.prototype.setArrangementSnapshot = function (snapshot) {\n  this.snapshot = snapshot;\n  this.index = this._D.buildArrangementTargets(snapshot);\n  this._refreshDerived();\n  return this.index;\n};\n\nPracticeEngine.prototype._refreshDerived = function () {\n  this.visibleTargets = [];\n  for (var i = 0; i < this.index.targets.length; i++) {\n    var t = this.index.targets[i];\n    if (this.policy.visibleRoles.indexOf(t.role) >= 0) this.visibleTargets.push(t);\n  }\n  this.hiddenUnsplit = (this.policy.hiddenRoles.indexOf('unsplit') >= 0)\n    ? this._D.countTargetsByRole(this.index.targets, 'unsplit')\n    : 0;\n};\n\n// 每次轮询推进示范调度；返回要写入 midiout 的字节数组\nPracticeEngine.prototype.tick = function (transport) {\n  var tr = transport || {};\n  var beat = Number(tr.beat);\n  if (!isFinite(beat)) beat = this.transport.beat;\n  var bpm = Number(tr.bpm);\n  if (!(bpm > 0)) bpm = this.transport.bpm || 120;\n  var wallMs = Number(tr.wallMs);\n  if (!isFinite(wallMs)) wallMs = this.transport.wallMs;\n  this.transport = {\n    beat: beat,\n    bpm: bpm,\n    playing: !!tr.playing,\n    wallMs: wallMs,\n    loop: !!tr.loop,\n    loopStart: Number(tr.loopStart) || 0,\n    loopEnd: Number(tr.loopEnd) || 0,\n  };\n  // 谱面读取持续失败等导致自动演奏暂停时，仍跟踪 transport 但不生成新示范音\n  var roles = this.autoSuspended ? [] : this.policy.autoRoles;\n  var res = this.scheduler.update(this.transport, this.index.targets, roles);\n  if (res.discontinuity || !this.transport.playing) {\n    this.judge.reset();\n    this.lastJudgment = { kind: 'none' };\n  }\n  for (var i = 0; i < res.events.length; i++) {\n    if (res.events[i].type === 'on') this.stats.demoOn++;\n    else this.stats.demoOff++;\n  }\n  return res.bytes;\n};\n\nPracticeEngine.prototype.handleLiveByte = function (byte) {\n  var out = [];\n  var events = this.parser.feed(byte);\n  for (var i = 0; i < events.length; i++) {\n    var ev = events[i];\n    var bytes;\n    if (this._D.isNoteAttack(ev)) {\n      this.stats.liveNoteOn++;\n      this.receivedLive = true;\n      bytes = this.arbiter.liveNoteOn(ev.channel, ev.note, ev.velocity, ev.bytes);\n      this._evaluateLiveAttack(ev);\n    } else if (this._D.isNoteRelease(ev)) {\n      this.stats.liveNoteOff++;\n      bytes = this.arbiter.liveNoteRelease(ev.channel, ev.note, ev.bytes);\n    } else if (ev.type === 'cc') {\n      this.stats.cc++;\n      bytes = ev.bytes;\n    } else {\n      this.stats.other++;\n      bytes = ev.bytes;\n    }\n    if (!bytes) continue;\n    for (var j = 0; j < bytes.length; j++) out.push(bytes[j]);\n  }\n  return out;\n};\n\nPracticeEngine.prototype.handleLiveBytes = function (bytes) {\n  var out = [];\n  for (var i = 0; i < bytes.length; i++) {\n    var part = this.handleLiveByte(bytes[i]);\n    for (var j = 0; j < part.length; j++) out.push(part[j]);\n  }\n  return out;\n};\n\nPracticeEngine.prototype._evaluateLiveAttack = function (ev) {\n  if (!this.settings.feedbackOn || !this.transport.playing || this.autoSuspended) {\n    this.lastJudgment = { kind: 'none' };\n    return;\n  }\n  // 有效判定候选受 Arrangement loop 左闭右开区间约束（评审 CR-11）\n  var tr = this.transport;\n  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > 1e-9;\n  var candidates = [];\n  for (var i = 0; i < this.visibleTargets.length; i++) {\n    var t = this.visibleTargets[i];\n    if (loopOn) {\n      if (tr.beat >= tr.loopStart - 1e-9) {\n        if (!(t.onsetBeat >= tr.loopStart - 1e-9 && t.onsetBeat < tr.loopEnd - 1e-9)) continue;\n      } else if (t.onsetBeat >= tr.loopEnd - 1e-9) {\n        continue; // 播放头在循环前：循环右边界及之后的目标在本轮不会播放\n      }\n    }\n    candidates.push(t);\n  }\n  var result = this.judge.evaluate({\n    pitch: ev.note,\n    liveBeat: this.transport.beat,\n    bpm: this.transport.bpm,\n    hitMs: this.settings.hitMs,\n    earlyLateMs: this.settings.earlyLateMs,\n    calibrationMs: this.settings.calibrationMs,\n    targets: candidates,\n    playing: true,\n  });\n  this.lastJudgment = result;\n  if (result.kind === 'hit') this.stats.hits++;\n  else if (result.kind === 'early') this.stats.early++;\n  else if (result.kind === 'late') this.stats.late++;\n};\n\n// Transport 失联：释放示范活动音并丢弃位置连续性；现场输入不影响，恢复后不追补（CR-03）\nPracticeEngine.prototype.transportLost = function (reason) {\n  var res = this.scheduler.transportLost(reason || 'transport_lost');\n  this.judge.reset();\n  this.lastJudgment = { kind: 'none' };\n  for (var i = 0; i < res.events.length; i++) {\n    if (res.events[i].type === 'off') this.stats.demoOff++;\n  }\n  return res.bytes;\n};\n\n// 谱面持续不可用时停止自动演奏（释放示范、保护现场按住的音），恢复后显式恢复（CR-09）\nPracticeEngine.prototype.suspendAutomation = function (reason) {\n  if (this.autoSuspended) return [];\n  this.autoSuspended = true;\n  this.suspendReason = reason || 'suspended';\n  this.stats.suspended++;\n  var res = this.scheduler.releaseAllNow(this.suspendReason);\n  this.judge.reset();\n  this.lastJudgment = { kind: 'none' };\n  for (var i = 0; i < res.events.length; i++) {\n    if (res.events[i].type === 'off') this.stats.demoOff++;\n  }\n  return res.bytes;\n};\n\nPracticeEngine.prototype.resumeAutomation = function () {\n  if (!this.autoSuspended) return;\n  this.autoSuspended = false;\n  this.suspendReason = '';\n  this.judge.reset();\n};\n\n// panic：停止全部示范并清亮键；不影响 Live 播放与后续现场转发\nPracticeEngine.prototype.panic = function () {\n  // “停止示范并清亮键”：同时关闭示范与伴弹，直到用户主动重新打开（评审 CR-07）\n  this.setSettings({ demoOn: false, accompanyOn: false });\n  this.scheduler.clearActive();\n  this.judge.reset();\n  this.lastJudgment = { kind: 'none' };\n  var offs = this.arbiter.panic();\n  var out = [];\n  for (var i = 0; i < offs.length; i++) {\n    for (var j = 0; j < offs[i].length; j++) out.push(offs[i][j]);\n  }\n  return out;\n};\n\nPracticeEngine.prototype.getActiveDemoVoices = function () {\n  return this.scheduler.getActiveVoices();\n};\n\nPracticeEngine.prototype.getLivePitches = function () {\n  return this.arbiter.getLivePitches();\n};\n\n/*\n * 状态提示（PRD 5.3.9）。优先级：\n * 弹奏轨被误设为谱面轨 > 未配置任何谱面轨 > 配置了但总目标为 0 > 待确认问题\n * > 单手模式隐藏未分手目标（带数量） > 尚无现场输入 > 正常。\n * 每类返回一条可执行的下一步提示。\n */\nPracticeEngine.prototype.getStatus = function () {\n  var issues = this.index.issues || [];\n  for (var i = 0; i < issues.length; i++) {\n    if (issues[i].type === 'playing_track_role') {\n      return { code: 'playing_track_role', text: '弹奏轨不能作为谱面轨：请在设置里把它的角色改为“不参与”，谱面放到其它轨。' };\n    }\n  }\n  var counts = this.index.counts;\n  if (!this.snapshot || !counts || counts.tracksActive === 0) {\n    return { code: 'no_tracks', text: '还没有谱面轨：在设置里把放有谱面 clips 的 MIDI 轨指定为左手谱 / 右手谱 / 未分手谱。' };\n  }\n  if (counts.targets === 0) {\n    return { code: 'no_targets', text: '已配置谱面轨，但 Arrangement 里没有可用的 MIDI 目标：请放入或编辑 clips。' };\n  }\n  if (issues.length > 0) {\n    return { code: 'track_issue', text: '有谱面轨无法可靠对应，请在设置里确认其角色。' };\n  }\n  if (this.hiddenUnsplit > 0) {\n    return { code: 'hidden_unsplit', count: this.hiddenUnsplit, text: '单手模式隐藏了 ' + this.hiddenUnsplit + ' 个未分手目标：请先在 Live 里把它们分到左手/右手轨，或切回双手模式。' };\n  }\n  if (this.visibleTargets.length === 0) {\n    return { code: 'no_visible_targets', text: '当前手部模式下没有可显示的目标：检查谱面轨角色，或切回双手模式。' };\n  }\n  if (!this.receivedLive) {\n    return { code: 'no_input', text: '还没有收到现场输入：确认弹奏轨输入接 ASM49 并能监听。' };\n  }\n  return { code: 'ok', text: '' };\n};\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = { PracticeEngine: PracticeEngine };\n}\n\n\n/* ===== view-model.js ===== */\n'use strict';\n\n/*\n * 练琴窗纯视图模型（M1）：键盘几何、瀑布音块、循环预览、越界提示。\n * 不依赖 Max/mgraphics，输出可直接绘制的坐标与标签；v8ui 只负责画。\n *\n * 坐标约定（mgraphics 同向）：原点左上，x 向右，y 向下。\n * 瀑布纵轴以四分音符拍为单位：拍位越大越靠上（未来在上方），\n * 音块下沿 = 起音，上沿 = 结束时值；判定线 = 键盘上沿。\n */\n\nvar PRACTICE_LOW_KEY = 36;   // C2\nvar PRACTICE_HIGH_KEY = 84;  // C6\nvar WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];\nvar BLACK_PCS = [1, 3, 6, 8, 10];\nvar PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];\n\nfunction vmNoteName(pitch) {\n  var p = Math.max(0, Math.min(127, Math.round(pitch)));\n  return PITCH_NAMES[p % 12] + (Math.floor(p / 12) - 1);\n}\n\nfunction isBlackKey(pitch) {\n  return BLACK_PCS.indexOf(((pitch % 12) + 12) % 12) >= 0;\n}\n\nfunction roleGlyph(role) {\n  if (role === 'left') return 'L';\n  if (role === 'right') return 'R';\n  return '';\n}\n\n/*\n * 49 键 C2–C6 键盘几何。\n * 返回 { whiteKeys, blackKeys, keysByPitch, totalWhites, totalBlacks }\n */\nfunction buildKeyboardLayout(x, y, width, height) {\n  var low = PRACTICE_LOW_KEY;\n  var high = PRACTICE_HIGH_KEY;\n  var whitePitches = [];\n  for (var p = low; p <= high; p++) {\n    if (!isBlackKey(p)) whitePitches.push(p);\n  }\n  var unit = width / whitePitches.length;\n  var blackW = unit * 0.62;\n  var blackH = height * 0.62;\n  var whiteKeys = [];\n  var blackKeys = [];\n  var keysByPitch = {};\n  var whiteIndexBefore = 0;\n  for (var pp = low; pp <= high; pp++) {\n    if (!isBlackKey(pp)) {\n      var wk = {\n        pitch: pp, name: vmNoteName(pp), black: false,\n        x: x + whiteIndexBefore * unit, y: y, w: unit, h: height, whiteIndex: whiteIndexBefore,\n      };\n      whiteKeys.push(wk);\n      keysByPitch[pp] = wk;\n      whiteIndexBefore++;\n    } else {\n      var bk = {\n        pitch: pp, name: vmNoteName(pp), black: true,\n        x: x + whiteIndexBefore * unit - blackW / 2, y: y, w: blackW, h: blackH,\n        whiteIndex: whiteIndexBefore,\n      };\n      blackKeys.push(bk);\n      keysByPitch[pp] = bk;\n    }\n  }\n  return {\n    x: x, y: y, width: width, height: height,\n    unit: unit, whiteKeys: whiteKeys, blackKeys: blackKeys, keysByPitch: keysByPitch,\n    totalWhites: whiteKeys.length, totalBlacks: blackKeys.length,\n  };\n}\n\nfunction clamp(v, lo, hi) {\n  return Math.max(lo, Math.min(hi, v));\n}\n\nfunction vmTruthy(v) {\n  return v === true || v === 1 || v === '1';\n}\n\n/*\n * 生成显示用目标出现（含循环预览的视觉重复副本；副本只用于显示，不产生事件）。\n * loop: { enabled, start, end }\n */\nfunction buildDisplayOccurrences(targets, currentBeat, previewBeats, loop) {\n  var out = [];\n  var previewEnd = currentBeat + previewBeats;\n  var loopOn = !!(loop && vmTruthy(loop.enabled) && loop.end - loop.start > 1e-9\n    && currentBeat >= loop.start - 1e-9 && currentBeat < loop.end - 1e-9);\n  var i, t;\n  if (!loopOn) {\n    for (i = 0; i < targets.length; i++) {\n      t = targets[i];\n      if (!t) continue;\n      out.push({\n        id: t.id, visualId: t.id, pitch: t.pitch, role: t.role,\n        velocity: t.velocity, onsetBeat: t.onsetBeat, endBeat: t.endBeat,\n        roundIndex: 0, isPreviewCopy: false,\n      });\n    }\n    return { occurrences: out, loopActive: false, loopMarkers: [], loopInfo: null };\n  }\n\n  var loopStart = loop.start;\n  var loopEnd = loop.end;\n  var len = loopEnd - loopStart;\n  var maxRounds = Math.min(64, Math.ceil(previewBeats / len) + 1);\n  var markers = [];\n  for (var k = 0; k <= maxRounds; k++) {\n    var boundary = loopEnd + k * len;\n    if (boundary >= currentBeat - 1e-9 && boundary <= previewEnd + 1e-9) {\n      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });\n    }\n  }\n  for (i = 0; i < targets.length; i++) {\n    t = targets[i];\n    if (!t) continue;\n    if (t.onsetBeat < loopStart - 1e-9 || t.onsetBeat >= loopEnd - 1e-9) continue;\n    var baseEnd = Math.min(t.endBeat, loopEnd); // 跨右边界在循环边界裁断\n    if (!(baseEnd > t.onsetBeat + 1e-9)) continue;\n    for (var r = 0; r < maxRounds; r++) {\n      var vOnset = t.onsetBeat + r * len;\n      var vEnd = baseEnd + r * len;\n      if (vEnd <= currentBeat + 1e-9) continue; // 已结束的过去轮次不显示\n      if (vOnset >= previewEnd - 1e-9) break;   // 后续轮次更远，跳出\n      out.push({\n        id: t.id,\n        visualId: r === 0 ? t.id : (t.id + '@r' + r),\n        pitch: t.pitch, role: t.role, velocity: t.velocity,\n        onsetBeat: vOnset, endBeat: vEnd,\n        roundIndex: r, isPreviewCopy: r > 0,\n        baseOnsetBeat: t.onsetBeat, baseEndBeat: baseEnd,\n      });\n    }\n  }\n  return {\n    occurrences: out, loopActive: true, loopMarkers: markers,\n    loopInfo: { start: loopStart, end: loopEnd, length: len },\n  };\n}\n\n/*\n * 构建练琴窗练习区（瀑布 + 键盘）视图。\n *\n * input: {\n *   x, y, width, height,          // 练习区外框（不含窗口自绘标题/状态栏）\n *   currentBeat, previewBeats,    // 当前拍位、预览拍数（4/8/16）\n *   targets,                      // 当前手部模式可见的目标出现列表\n *   loop: {enabled,start,end},    // Live Arrangement loop 状态\n *   livePitches: [60,64]          // 现场仍按住的音高（实按层；不含示范）\n * }\n *\n * 返回视图状态，供 v8ui paint() 直接绘制。\n */\nfunction buildPracticeView(input) {\n  var x = Number(input.x) || 0;\n  var y = Number(input.y) || 0;\n  var width = Math.max(1, Number(input.width) || 1);\n  var height = Math.max(1, Number(input.height) || 1);\n  var currentBeat = Number(input.currentBeat);\n  if (!isFinite(currentBeat)) currentBeat = 0;\n  var previewBeats = Number(input.previewBeats);\n  if (!(previewBeats > 0)) previewBeats = 8;\n  var targets = input.targets || [];\n  var liveSet = {};\n  var liveList = input.livePitches || [];\n  for (var li = 0; li < liveList.length; li++) liveSet[liveList[li]] = true;\n\n  var keyboardHeight = Math.round(clamp(height * 0.24, 96, 196));\n  var keyboardY = y + height - keyboardHeight;\n  var waterfallTop = y;\n  var judgementY = keyboardY;\n  var waterfallHeight = Math.max(1, judgementY - waterfallTop);\n  var ppb = waterfallHeight / previewBeats; // 每拍像素\n\n  var keyboard = buildKeyboardLayout(x, keyboardY, width, keyboardHeight);\n  // 按键状态附加：live 实按层、以及可见目标出现过的角色（描边用）\n  var keyTargetRoles = {};\n  for (var kp in keyboard.keysByPitch) {\n    if (!Object.prototype.hasOwnProperty.call(keyboard.keysByPitch, kp)) continue;\n    var key = keyboard.keysByPitch[kp];\n    var pitchNum = key.pitch;\n    key.live = !!liveSet[pitchNum];\n    key.targetRoles = [];\n    keyTargetRoles[pitchNum] = [];\n  }\n\n  var disp = buildDisplayOccurrences(targets, currentBeat, previewBeats, input.loop || null);\n  var occurrences = disp.occurrences;\n  var blocks = [];\n  var outOfRange = {};\n  for (var i = 0; i < occurrences.length; i++) {\n    var occ = occurrences[i];\n    var keyRect = keyboard.keysByPitch[occ.pitch];\n    // 拍位视窗裁剪：已结束或还没进入预览窗口的目标不显示\n    if (occ.endBeat <= currentBeat + 1e-9) continue;\n    if (occ.onsetBeat >= currentBeat + previewBeats - 1e-9) continue;\n    if (!keyRect) {\n      // 超出 C2–C6：仅记录方向和音名提示（同样受可见拍位窗口约束）\n      var direction = occ.pitch < PRACTICE_LOW_KEY ? 'below' : 'above';\n      var hintKey = direction + ':' + occ.pitch;\n      if (!outOfRange[hintKey]) {\n        outOfRange[hintKey] = {\n          pitch: occ.pitch, name: vmNoteName(occ.pitch), direction: direction,\n          role: occ.role, onsetBeat: occ.onsetBeat, isPreviewCopy: occ.isPreviewCopy,\n        };\n      }\n      continue;\n    }\n    // 屏幕 y：起音下沿 = judgementY - (onset - currentBeat)*ppb；\n    // 结束时值上沿 = judgementY - (end - currentBeat)*ppb（结束越晚越靠上）。\n    var yBottom = judgementY - (occ.onsetBeat - currentBeat) * ppb;\n    var yTop = judgementY - (occ.endBeat - currentBeat) * ppb;\n    var drawTop = Math.max(yTop, waterfallTop);\n    var drawBottom = Math.min(yBottom, judgementY);\n    if (drawBottom - drawTop <= 0.25) continue; // 被视窗上/下沿裁没\n    var inset = keyRect.black ? 1 : 1.5;\n    blocks.push({\n      id: occ.id, visualId: occ.visualId, pitch: occ.pitch, role: occ.role,\n      velocity: occ.velocity,\n      onsetBeat: occ.onsetBeat, endBeat: occ.endBeat,\n      isPreviewCopy: occ.isPreviewCopy, roundIndex: occ.roundIndex,\n      x: keyRect.x + inset, y: drawTop, w: Math.max(1, keyRect.w - inset * 2), h: drawBottom - drawTop,\n      clippedTop: yTop < waterfallTop - 0.01,\n      clippedBottom: yBottom > judgementY + 0.01,\n      glyph: roleGlyph(occ.role),\n      keyBlack: keyRect.black,\n    });\n    if (keyRect.targetRoles.indexOf(occ.role) < 0) keyRect.targetRoles.push(occ.role);\n  }\n\n  var loopMarkers = [];\n  for (var m = 0; m < disp.loopMarkers.length; m++) {\n    var lm = disp.loopMarkers[m];\n    var my = judgementY - (lm.beat - currentBeat) * ppb;\n    if (my < waterfallTop - 0.5 || my > judgementY + 0.5) continue;\n    loopMarkers.push({ beat: lm.beat, nextBeat: lm.nextBeat, round: lm.round, y: clamp(my, waterfallTop, judgementY) });\n  }\n\n  var hintList = Object.keys(outOfRange).map(function (k) { return outOfRange[k]; });\n  hintList.sort(function (a, b) {\n    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;\n    return a.pitch - b.pitch;\n  });\n  var belowHints = hintList.filter(function (h) { return h.direction === 'below'; });\n  var aboveHints = hintList.filter(function (h) { return h.direction === 'above'; });\n\n  return {\n    bounds: { x: x, y: y, width: width, height: height },\n    waterfall: { top: waterfallTop, bottom: judgementY, height: waterfallHeight, pixelsPerBeat: ppb },\n    keyboard: keyboard,\n    keyboardY: keyboardY,\n    keyboardHeight: keyboardHeight,\n    judgementY: judgementY,\n    currentBeat: currentBeat,\n    previewBeats: previewBeats,\n    blocks: blocks,\n    loopActive: disp.loopActive,\n    loopInfo: disp.loopInfo,\n    loopMarkers: loopMarkers,\n    outOfRangeHints: hintList,\n    outOfRangeBelow: belowHints,\n    outOfRangeAbove: aboveHints,\n  };\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    PRACTICE_LOW_KEY: PRACTICE_LOW_KEY,\n    PRACTICE_HIGH_KEY: PRACTICE_HIGH_KEY,\n    noteName: vmNoteName,\n    isBlackKey: isBlackKey,\n    roleGlyph: roleGlyph,\n    buildKeyboardLayout: buildKeyboardLayout,\n    buildDisplayOccurrences: buildDisplayOccurrences,\n    buildPracticeView: buildPracticeView,\n  };\n}\n\n\n/* ===== lom-snapshot.js ===== */\n'use strict';\n\n/*\n * LOM → Arrangement 快照的只读适配层（纯逻辑）。\n *\n * 通过一个最小网关接口读取 Live，不直接依赖 LiveAPI，便于 Node 用假网关单测：\n *   gateway.getCount(path, child)       → number        子对象数量（失败应抛错）\n *   gateway.getNumber(path, prop)       → number        数值/bool 属性\n *   gateway.getString(path, prop)       → string        字符串属性\n *   gateway.getNotes(clipPath)          → note[]        音符数组；调用/解析失败必须抛错\n *   gateway.getObjectId(path)           → string|number|null 当前对象 id（仅作本次会话内身份）\n *   gateway.getOwnTrackPath()           → string        设备所在弹奏轨的路径\n *\n * 错误处理（评审 CR-09）：\n *  - 区分成功（complete=true，允许合法空谱）、部分失败与整体失败\n *  - readErrors 记录出错的 path / scope / 轨道或片段标识，不把读取失败当成空谱\n *  - 只读，不调用任何 setter / 写入函数\n *\n * 性能（评审 PERF-01）：\n *  - 只有角色为 left / right / unsplit 的轨道才枚举 clips；\n *  - 片段为静音或非 MIDI 时不读取音符；不参与轨道/伴奏轨不产生 get_notes_extended 调用。\n */\n\nfunction toFiniteNumber(v, fallback) {\n  var n = Number(Array.isArray(v) ? v[0] : v);\n  return isFinite(n) ? n : fallback;\n}\n\nfunction toBoolNumber(v) {\n  if (Array.isArray(v)) v = v[0];\n  if (v === true || v === 'true') return 1;\n  if (v === false || v === 'false') return 0;\n  var n = Number(v);\n  return isFinite(n) ? (n ? 1 : 0) : 0;\n}\n\nfunction gatewayNum(gateway, path, prop, fallback) {\n  try {\n    return toFiniteNumber(gateway.getNumber(path, prop), fallback !== undefined ? fallback : 0);\n  } catch (e) {\n    return fallback !== undefined ? fallback : 0;\n  }\n}\n\nfunction gatewayBool(gateway, path, prop, fallback) {\n  try {\n    return toBoolNumber(gateway.getNumber(path, prop));\n  } catch (e) {\n    return fallback ? 1 : 0;\n  }\n}\n\nfunction gatewayStr(gateway, path, prop, fallback) {\n  try {\n    var v = gateway.getString(path, prop);\n    if (Array.isArray(v)) v = v[0];\n    if (v === undefined || v === null) return fallback || '';\n    return String(v);\n  } catch (e) {\n    return fallback || '';\n  }\n}\n\n/*\n * 会话内角色映射只认唯一对象 ID（track.key），绝不回退到名称或索引（评审 CR-06）。\n * roles 为 function 时由调用方显式解析（测试/特殊场景）；对象映射只在 roles[track.key] 查找。\n * 跨 Set 的身份恢复/缺失提示属于 M3，不在这里用名称或索引冒充 ID。\n */\nfunction resolveRole(roles, info) {\n  if (!roles) return 'none';\n  if (typeof roles === 'function') {\n    var r = roles(info);\n    return (r === 'left' || r === 'right' || r === 'unsplit') ? r : 'none';\n  }\n  var key = info && info.key;\n  if (key === undefined || key === null) return 'none';\n  if (Object.prototype.hasOwnProperty.call(roles, key)) {\n    var v = roles[key];\n    if (v === 'left' || v === 'right' || v === 'unsplit') return v;\n  }\n  return 'none';\n}\n\nfunction readClipNotes(gateway, clipPath) {\n  var notes = gateway.getNotes(clipPath); // 失败必须抛错，由调用方记录\n  if (!Array.isArray(notes)) throw new Error('gateway.getNotes returned non-array');\n  var out = [];\n  for (var i = 0; i < notes.length; i++) {\n    var n = notes[i];\n    if (!n) continue;\n    out.push({\n      note_id: (n.note_id !== undefined && n.note_id !== null) ? n.note_id : ((n.id !== undefined) ? n.id : i),\n      pitch: toFiniteNumber(n.pitch, NaN),\n      start_time: toFiniteNumber(n.start_time !== undefined ? n.start_time : n.startTime, NaN),\n      duration: toFiniteNumber(n.duration, NaN),\n      velocity: toFiniteNumber(n.velocity, 100),\n      mute: toBoolNumber(n.mute !== undefined ? n.mute : n.muted),\n      probability: n.probability !== undefined ? toFiniteNumber(n.probability, 1) : 1,\n      velocity_deviation: n.velocity_deviation !== undefined ? toFiniteNumber(n.velocity_deviation, 0) : 0,\n      release_velocity: n.release_velocity !== undefined ? toFiniteNumber(n.release_velocity, 64) : 64,\n    });\n  }\n  return out;\n}\n\n/*\n * 读取当前 Live Set 的只读谱面快照。\n * roles: 以会话对象 ID（track.key）为键的角色映射，或显式函数（测试用）。\n * 返回 { tracks, readErrors, complete, counts }\n */\nfunction readArrangementSnapshot(gateway, roles) {\n  var readErrors = [];\n  var snapshot = {\n    tracks: [], readErrors: readErrors, complete: false,\n    counts: { tracks: 0, activeTracks: 0, skippedInactiveTracks: 0, clips: 0, notesReads: 0, notesSkippedMuted: 0, notesSkippedNonMidi: 0 },\n  };\n  var trackCount = 0;\n  try {\n    trackCount = toFiniteNumber(gateway.getCount('live_set', 'tracks'), 0);\n  } catch (e) {\n    readErrors.push({ path: 'live_set', scope: 'tracks', error: String((e && e.message) || e) });\n    return snapshot;\n  }\n  snapshot.counts.tracks = trackCount;\n  var ownPath = '';\n  try { ownPath = String(gateway.getOwnTrackPath() || ''); } catch (e2) { ownPath = ''; }\n  var ownId = null;\n  if (ownPath) {\n    try { ownId = gateway.getObjectId(ownPath); } catch (e2b) { ownId = null; }\n  }\n\n  for (var ti = 0; ti < trackCount; ti++) {\n    var tpath = 'live_set tracks ' + ti;\n    var trackId = null;\n    try { trackId = gateway.getObjectId(tpath); } catch (e3) { trackId = null; }\n    var info = {\n      key: (trackId !== null && trackId !== undefined) ? String(trackId) : tpath,\n      path: tpath,\n      index: ti,\n      name: gatewayStr(gateway, tpath, 'name', 'Track ' + (ti + 1)),\n    };\n    var role = resolveRole(roles, info);\n    var isPlayingTrack = ownPath && (tpath === ownPath || (ownId !== null && ownId !== undefined && trackId !== null && trackId !== undefined && String(ownId) === String(trackId)));\n\n    var track = {\n      key: info.key,\n      index: ti,\n      name: info.name,\n      role: role,\n      isPlayingTrack: !!isPlayingTrack,\n      clips: [],\n    };\n\n    var activeRole = (role === 'left' || role === 'right' || role === 'unsplit');\n    if (!activeRole) {\n      // 不参与/未配置的轨道：不枚举 clips、不读取音符（PERF-01）\n      snapshot.counts.skippedInactiveTracks++;\n      snapshot.tracks.push(track);\n      continue;\n    }\n    snapshot.counts.activeTracks++;\n\n    var clipCount = 0;\n    try {\n      clipCount = toFiniteNumber(gateway.getCount(tpath, 'arrangement_clips'), 0);\n    } catch (e5) {\n      readErrors.push({\n        path: tpath, scope: 'arrangement_clips', trackIndex: ti, trackKey: track.key, trackName: track.name,\n        error: String((e5 && e5.message) || e5),\n      });\n      clipCount = 0;\n    }\n    for (var ci = 0; ci < clipCount; ci++) {\n      var cpath = tpath + ' arrangement_clips ' + ci;\n      var clipId = null;\n      try { clipId = gateway.getObjectId(cpath); } catch (e6) { clipId = null; }\n      var isMidi = gatewayBool(gateway, cpath, 'is_midi_clip', 1);\n      var muted = gatewayBool(gateway, cpath, 'muted', 0);\n      var clip = {\n        key: (clipId !== null && clipId !== undefined) ? String(clipId) : cpath,\n        is_midi_clip: isMidi,\n        muted: muted,\n        start_time: gatewayNum(gateway, cpath, 'start_time', 0),\n        end_time: gatewayNum(gateway, cpath, 'end_time', 0),\n        start_marker: gatewayNum(gateway, cpath, 'start_marker', 0),\n        end_marker: gatewayNum(gateway, cpath, 'end_marker', 0),\n        looping: gatewayBool(gateway, cpath, 'looping', 0),\n        loop_start: gatewayNum(gateway, cpath, 'loop_start', 0),\n        loop_end: gatewayNum(gateway, cpath, 'loop_end', 0),\n        notes: [],\n      };\n      snapshot.counts.clips++;\n      if (!isMidi) {\n        snapshot.counts.notesSkippedNonMidi++;\n      } else if (muted) {\n        snapshot.counts.notesSkippedMuted++;\n      } else {\n        try {\n          snapshot.counts.notesReads++;\n          clip.notes = readClipNotes(gateway, cpath);\n        } catch (e7) {\n          var emsg = String((e7 && e7.message) || e7);\n          clip.notesError = emsg;\n          readErrors.push({\n            path: cpath, scope: 'notes', trackIndex: ti, trackKey: track.key, trackName: track.name,\n            clipIndex: ci, clipKey: clip.key, error: emsg,\n          });\n        }\n      }\n      track.clips.push(clip);\n    }\n    snapshot.tracks.push(track);\n  }\n  snapshot.complete = readErrors.length === 0;\n  return snapshot;\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    readArrangementSnapshot: readArrangementSnapshot,\n    readClipNotes: readClipNotes,\n    resolveRole: resolveRole,\n    toBoolNumber: toBoolNumber,\n  };\n}\n\n\n/* ===== lom-gateway.js ===== */\n'use strict';\n\n/*\n * LiveAPI 网关实现：把 v8 的 LiveAPI 只读调用包装成 lom-snapshot.js 需要的接口。\n * 不包含任何 set / call 写操作；只调用 get / getstring / getcount 和只读的\n * Clip.get_notes_extended。\n *\n * 评审 CR-09：get_notes_extended 调用或解析失败必须抛出，由快照层记录出错片段；\n * 合法空结果（如 {\"notes\":[]}）才返回空数组。不得把失败伪装成“空谱面”。\n *\n * 每次读取快照使用一个临时 API 缓存（beginRead/endRead），避免路径变化导致缓存陈旧，\n * 同时在一次读取内复用同一路径的 LiveAPI 对象。\n */\n\nfunction toNum(v, fallback) {\n  if (Array.isArray(v)) v = v[0];\n  var n = Number(v);\n  return isFinite(n) ? n : fallback;\n}\n\n/*\n * 严格解析 get_notes_extended 返回值：\n *  - JSON 字符串 / 已经是对象 / 已经是 notes 数组 / Max Dict 风格 get('notes')\n *  - null/undefined、非法 JSON、缺少 notes 的普通对象 → 抛出 Error\n */\nfunction parseNotesResult(res) {\n  if (res === null || res === undefined) throw new Error('empty get_notes_extended result');\n  if (typeof res === 'string') {\n    var parsed;\n    try {\n      parsed = JSON.parse(res);\n    } catch (e) {\n      throw new Error('invalid get_notes_extended JSON');\n    }\n    return parseNotesResult(parsed);\n  }\n  if (Array.isArray(res)) return res.slice();\n  if (typeof res === 'object') {\n    if (Array.isArray(res.notes)) return res.notes.slice();\n    if (typeof res.get === 'function') {\n      var n = res.get('notes');\n      if (n === undefined || n === null || n === res) throw new Error('notes missing in dict result');\n      return parseNotesResult(n);\n    }\n    var keys = Object.keys(res);\n    if (keys.length === 0) throw new Error('notes missing in empty object');\n    if (/^\\d+$/.test(keys[0])) {\n      var out = [];\n      for (var i = 0; i < keys.length; i++) {\n        if (res[String(i)] !== undefined) out.push(res[String(i)]);\n      }\n      return out;\n    }\n  }\n  throw new Error('invalid get_notes_extended result');\n}\n\n// 兼容旧导出名：现在是严格解析，非法输入会抛错\nfunction extractNotesFromValue(res) {\n  return parseNotesResult(res);\n}\n\nfunction MaxLomGateway(LiveAPICtor) {\n  this.LiveAPI = LiveAPICtor;\n  this._readCache = null;\n  this.lastError = '';\n  this.notesCalls = 0;\n}\n\nMaxLomGateway.prototype._api = function (path) {\n  if (!this._readCache) this._readCache = new Map();\n  var api = this._readCache.get(path);\n  if (!api) {\n    api = new this.LiveAPI(path);\n    this._readCache.set(path, api);\n  }\n  return api;\n};\n\nMaxLomGateway.prototype.beginRead = function () {\n  this._readCache = new Map();\n};\n\nMaxLomGateway.prototype.endRead = function () {\n  this._readCache = null;\n};\n\nMaxLomGateway.prototype.getCount = function (path, child) {\n  var api = this._api(path);\n  return toNum(api.getcount(child), 0);\n};\n\nMaxLomGateway.prototype.getNumber = function (path, prop) {\n  var api = this._api(path);\n  return toNum(api.get(prop), 0);\n};\n\nMaxLomGateway.prototype.getString = function (path, prop) {\n  var api = this._api(path);\n  var v;\n  if (typeof api.getstring === 'function') v = api.getstring(prop);\n  else v = api.get(prop);\n  if (Array.isArray(v)) v = v[0];\n  return (v === undefined || v === null) ? '' : String(v);\n};\n\nMaxLomGateway.prototype.getObjectId = function (path) {\n  var api = this._api(path);\n  var id = api.id;\n  if (id === undefined || id === null || id === 0 || id === '0') return null;\n  return id;\n};\n\nMaxLomGateway.prototype.getOwnTrackPath = function () {\n  var api = new this.LiveAPI('this_device canonical_parent');\n  var p = '';\n  if (api.unquotedpath) p = String(api.unquotedpath);\n  else if (api.path) p = String(api.path);\n  if (p.length >= 2 && p.charAt(0) === '\"' && p.charAt(p.length - 1) === '\"') {\n    p = p.slice(1, -1);\n  }\n  return p;\n};\n\nMaxLomGateway.prototype.getNotes = function (clipPath) {\n  var api = this._api(clipPath);\n  this.notesCalls++;\n  var res;\n  try {\n    res = api.call('get_notes_extended', 0, 128, 0, 1000000);\n  } catch (e) {\n    this.lastError = 'get_notes_extended failed: ' + String((e && e.message) || e);\n    throw new Error(this.lastError);\n  }\n  try {\n    var notes = parseNotesResult(res);\n    this.lastError = '';\n    return notes;\n  } catch (e2) {\n    this.lastError = 'parse notes failed: ' + String((e2 && e2.message) || e2);\n    throw new Error(this.lastError);\n  }\n};\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    MaxLomGateway: MaxLomGateway,\n    extractNotesFromValue: extractNotesFromValue,\n    parseNotesResult: parseNotesResult,\n  };\n}\n\n\n/* ===== max-core.js ===== */\n/* global outlet, post, LiveAPI, Date */\n\n/*\n * YL 练琴 v8 核心胶水（评审修复版）。\n *\n * 关键契约：\n *  - engine 在脚本加载时即创建（纯 JS）；LiveAPI/LOM 是否就绪不影响现场 MIDI 转发与按键计数（CR-02）\n *  - LiveAPI 初始化失败可重试；重试成功不重建 engine，不丢已按住的现场键\n *  - Song 循环读取 loop_start + loop_length 计算右边界（CR-01），不使用 Song 不存在的 loop_end\n *  - Transport 读取失败立即释放活动示范、保留现场按住来源并重置位置连续性（CR-03）\n *  - 谱面快照区分成功/部分失败/整体失败；短暂失败保留上次有效索引并提示，持续失败暂停自动演奏（CR-09）\n *  - 角色映射只按会话对象 ID（track.key）；禁止名称/索引回退（CR-06）\n *  - 目标清单按变更发送 ylchart；逐帧 ylsnap 只带状态（PERF-03）\n */\n\nvar engine = new PracticeEngine();\nvar gateway = null;\nvar liveSetApi = null;\nvar roles = {}; // 会话内角色映射：track.key（LiveAPI id）→ left/right/unsplit；不持久化\n\nvar initialized = false;\nvar initAttempted = false;\nvar nextInitRetryMs = 0;\nvar initErrorPosted = false;\nvar lastError = '';\n\nvar SNAPSHOT_INTERVAL_MS = 200;\nvar SNAPSHOT_FAILURE_GRACE_MS = 1000;\nvar lastSnapshotMs = 0;\nvar snapshotCount = 0;\nvar snapshotLastMs = 0;\nvar snapshotFailureSince = 0;\nvar snapshotReadErrors = [];\nvar lastSnapshotErrorText = '';\nvar trackList = [];\nvar playingTrackName = '';\nvar chartDirty = true;\nvar chartGen = 0;\n\nvar lastTickMs = 0;\nvar lastBeat = null;\nvar lastBeatChangeMs = 0;\nvar lastPostMs = 0;\nvar lastUiMs = 0;\nvar totalTicks = 0;\nvar totalSongUpdates = 0;\nvar win = null;\n\nfunction makeWindow(now) {\n  return {\n    startMs: now,\n    ticks: 0,\n    tickMin: Infinity,\n    tickMax: 0,\n    tickSum: 0,\n    songUpdates: 0,\n    songMin: Infinity,\n    songMax: 0,\n    songSum: 0,\n    lastSongDelta: 0,\n  };\n}\n\nfunction safeNum(x) {\n  if (Array.isArray(x)) x = x[0];\n  var n = Number(x);\n  return isFinite(n) ? n : null;\n}\n\nfunction readSetNumber(prop) {\n  try {\n    var v = liveSetApi.get(prop);\n    if (v === undefined || v === null) return null;\n    return safeNum(v);\n  } catch (e) {\n    lastError = String(e);\n    return null;\n  }\n}\n\nfunction round(n, digits) {\n  var f = Math.pow(10, digits);\n  return Math.round(n * f) / f;\n}\n\nfunction noteName(pitch) {\n  var names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];\n  var n = Math.max(0, Math.min(127, Math.floor(pitch)));\n  return names[n % 12] + (Math.floor(n / 12) - 1);\n}\n\nfunction pitchListText(list) {\n  if (!list || !list.length) return '—';\n  var parts = [];\n  for (var i = 0; i < list.length; i++) parts.push(noteName(list[i]) + '(' + list[i] + ')');\n  return parts.join(' ');\n}\n\nfunction emitBytes(bytes) {\n  if (!bytes) return;\n  for (var i = 0; i < bytes.length; i++) outlet(0, bytes[i]);\n}\n\nfunction formatReadError(e) {\n  if (!e) return 'unknown read error';\n  var scope = e.scope || 'read';\n  var path = e.path || '';\n  var msg = e.error || String(e);\n  return scope + (path ? ' @ ' + path : '') + ': ' + msg;\n}\n\nfunction updateTrackListFromSnapshot(snap) {\n  trackList = [];\n  playingTrackName = '';\n  for (var ti = 0; ti < snap.tracks.length; ti++) {\n    var trk = snap.tracks[ti];\n    trackList.push({\n      key: trk.key, index: trk.index, name: trk.name, role: trk.role,\n      isPlayingTrack: trk.isPlayingTrack ? 1 : 0,\n      clips: trk.clips ? trk.clips.length : 0,\n      midiClips: (trk.clips || []).filter(function (c) { return c.is_midi_clip && !c.muted; }).length,\n    });\n    if (trk.isPlayingTrack) playingTrackName = trk.name || ('轨道 ' + (trk.index + 1));\n  }\n}\n\nfunction refreshSnapshot(now) {\n  if (!initialized || !gateway) return;\n  if (now === undefined) now = Date.now();\n  var t0 = Date.now();\n  var snap = null;\n  try {\n    gateway.beginRead();\n    try {\n      snap = readArrangementSnapshot(gateway, roles);\n    } finally {\n      gateway.endRead();\n    }\n  } catch (e) {\n    snap = {\n      tracks: [], readErrors: [{ path: 'live_set', scope: 'snapshot', error: String((e && e.message) || e) }],\n      complete: false,\n    };\n  }\n  if (!snap) snap = { tracks: [], readErrors: [{ scope: 'snapshot', path: 'live_set', error: 'null snapshot' }], complete: false };\n  snapshotReadErrors = snap.readErrors || [];\n  var complete = snap.complete === true && snapshotReadErrors.length === 0;\n\n  if (complete) {\n    snapshotFailureSince = 0;\n    lastSnapshotErrorText = '';\n    engine.setArrangementSnapshot(snap);\n    updateTrackListFromSnapshot(snap);\n    chartDirty = true;\n    if (engine.autoSuspended) engine.resumeAutomation();\n  } else {\n    lastSnapshotErrorText = formatReadError(snapshotReadErrors[0]);\n    if (!snapshotFailureSince) snapshotFailureSince = now;\n    if (now - snapshotFailureSince >= SNAPSHOT_FAILURE_GRACE_MS && !engine.autoSuspended) {\n      // 持续失败：释放活动示范、保护现场按住音、暂停自动演奏（不覆盖最近有效显示/索引）\n      var released = engine.suspendAutomation('snapshot_unavailable');\n      emitBytes(released);\n    }\n  }\n  snapshotLastMs = Math.max(0, Date.now() - t0);\n  lastSnapshotMs = now;\n  snapshotCount++;\n}\n\nfunction setrole(trackKey, role) {\n  var key = String(trackKey);\n  if (role === 'left' || role === 'right' || role === 'unsplit') roles[key] = role;\n  else delete roles[key];\n  chartDirty = true;\n  if (initialized) refreshSnapshot(Date.now());\n  lastUiMs = 0;\n}\n\nfunction init() {\n  initAttempted = true;\n  if (initialized) return;\n  if (typeof LiveAPI === 'undefined') {\n    lastError = 'LiveAPI unavailable';\n    nextInitRetryMs = Date.now() + 1000;\n    return;\n  }\n  try {\n    liveSetApi = new LiveAPI(function () {}, 'live_set');\n    var probe = liveSetApi.get('tempo');\n    if (probe === undefined || probe === null) throw new Error('live_set probe returned empty');\n    gateway = new MaxLomGateway(LiveAPI);\n    initialized = true;\n    initErrorPosted = false;\n    var now = Date.now();\n    if (!win) win = makeWindow(now);\n    lastTickMs = now;\n    lastPostMs = now;\n    lastUiMs = 0;\n    lastBeat = null;\n    lastBeatChangeMs = now;\n    lastSnapshotMs = 0;\n    snapshotCount = 0;\n    snapshotFailureSince = 0;\n    snapshotReadErrors = [];\n    lastSnapshotErrorText = '';\n    refreshSnapshot(now);\n    chartDirty = true;\n    if (typeof post === 'function') post('[YL] core ready (v8 + LiveAPI, engine v0.3)\\n');\n  } catch (e) {\n    lastError = 'init pending: ' + String((e && e.message) || e);\n    nextInitRetryMs = Date.now() + 1000;\n    if (!initErrorPosted && typeof post === 'function') {\n      post('[YL] init pending: ' + String((e && e.message) || e) + '\\n');\n      initErrorPosted = true;\n    }\n  }\n}\n\nfunction sendUi(snap) {\n  outlet(1, 'ylsnap', JSON.stringify(snap));\n}\n\nfunction sendChart() {\n  var list = [];\n  for (var i = 0; i < engine.visibleTargets.length; i++) {\n    var t = engine.visibleTargets[i];\n    list.push([t.pitch, round(t.onsetBeat, 5), round(t.endBeat, 5), t.role]);\n  }\n  chartGen++;\n  chartDirty = false;\n  outlet(1, 'ylchart', JSON.stringify({\n    gen: chartGen,\n    targets: list,\n    visible: engine.visibleTargets.length,\n    total: engine.index.counts ? engine.index.counts.targets : 0,\n  }));\n}\n\nfunction readTransport(now) {\n  var beat = readSetNumber('current_song_time');\n  if (beat === null) return null;\n  var tempo = readSetNumber('tempo');\n  var playing = readSetNumber('is_playing');\n  var loop = readSetNumber('loop');\n  var loopStart = readSetNumber('loop_start');\n  var loopLength = readSetNumber('loop_length');\n  if (tempo === null || playing === null || loop === null || loopStart === null || loopLength === null) return null;\n  if (!(tempo > 0) || !(loopLength >= 0)) return null;\n  return {\n    beat: beat, bpm: tempo, playing: !!playing, loop: !!loop,\n    loopStart: loopStart, loopEnd: loopStart + loopLength, wallMs: now,\n  };\n}\n\nfunction buildUiSnapshot(tr, now) {\n  var livePitches = engine.getLivePitches();\n  var last = engine.lastJudgment || { kind: 'none' };\n  var active = engine.getActiveDemoVoices();\n  var status = engine.getStatus();\n  var statusCode = status.code;\n  var statusText = status.text;\n  if (lastSnapshotErrorText) {\n    if (engine.autoSuspended) {\n      statusCode = 'snapshot_suspended';\n      statusText = '谱面读取持续失败，已暂停自动演奏：' + lastSnapshotErrorText + '；现场输入仍可弹。';\n    } else {\n      statusCode = 'snapshot_error';\n      statusText = '谱面读取异常，暂保留上次谱面：' + lastSnapshotErrorText;\n    }\n  }\n  return {\n    t: now,\n    beat: round(tr.beat, 4),\n    bpm: round(tr.bpm, 2),\n    playing: tr.playing ? 1 : 0,\n    loop: tr.loop ? 1 : 0,\n    loopStart: round(tr.loopStart, 3),\n    loopEnd: round(tr.loopEnd, 3),\n    ticks: win.ticks,\n    tickAvg: win.ticks ? round(win.tickSum / win.ticks, 2) : 0,\n    tickMin: win.ticks && win.tickMin !== Infinity ? round(win.tickMin, 2) : 0,\n    tickMax: win.ticks ? round(win.tickMax, 2) : 0,\n    songUpdates: win.songUpdates,\n    songAvg: win.songUpdates ? round(win.songSum / win.songUpdates, 1) : 0,\n    songMax: win.songUpdates ? round(win.songMax, 1) : 0,\n    beatDelta: round(win.lastSongDelta, 5),\n    lastBeatAge: Math.max(0, Math.round(now - lastBeatChangeMs)),\n    totalTicks: totalTicks,\n    totalSongUpdates: totalSongUpdates,\n    noteOn: engine.stats.liveNoteOn,\n    noteOff: engine.stats.liveNoteOff,\n    cc: engine.stats.cc,\n    other: engine.stats.other,\n    livePitches: livePitches,\n    liveText: pitchListText(livePitches),\n    demoCount: active.length,\n    demoText: active.length ? pitchListText(active.map(function (v) { return v.pitch; })) : '—',\n    targets: engine.index.counts ? engine.index.counts.targets : 0,\n    visibleTargets: engine.visibleTargets.length,\n    demoActive: active.length,\n    demoOn: engine.settings.demoOn ? 1 : 0,\n    handMode: engine.settings.handMode,\n    feedbackOn: engine.settings.feedbackOn ? 1 : 0,\n    lastKind: last.kind || 'none',\n    lastDeltaMs: (last.kind && last.kind !== 'none' && typeof last.deltaMs === 'number') ? round(last.deltaMs, 2) : null,\n    statusCode: statusCode,\n    statusText: statusText,\n    accompanyOn: engine.settings.accompanyOn ? 1 : 0,\n    previewBeats: engine.settings.previewBeats,\n    hitMs: engine.settings.hitMs,\n    earlyLateMs: engine.settings.earlyLateMs,\n    calibrationMs: engine.settings.calibrationMs,\n    playingTrackName: playingTrackName,\n    chartGen: chartGen,\n    autoSuspended: engine.autoSuspended ? 1 : 0,\n    suspendReason: engine.suspendReason || '',\n    snapshotError: lastSnapshotErrorText,\n    tracks: trackList,\n    activeTargets: active.map(function (v) {\n      return { id: v.targetId, pitch: v.pitch, role: v.role, endBeat: v.endBeat };\n    }),\n    snapshotCount: snapshotCount,\n    snapshotLastMs: snapshotLastMs,\n    snapshotReadErrors: snapshotReadErrors.map(formatReadError),\n    error: lastError,\n  };\n}\n\nfunction bang() {\n  if (!initialized) {\n    if (initAttempted && Date.now() >= nextInitRetryMs) init();\n    if (!initialized) return;\n  }\n  var now = Date.now();\n  if (now - lastSnapshotMs >= SNAPSHOT_INTERVAL_MS) {\n    refreshSnapshot(now);\n  }\n  var tr = readTransport(now);\n  if (!tr) {\n    // Transport 不可用：停止自动演奏并释放活动示范音，现场转发继续（CR-03）\n    var lostBytes = engine.transportLost('transport_lost');\n    emitBytes(lostBytes);\n    return;\n  }\n\n  var bytes = engine.tick(tr);\n  emitBytes(bytes);\n  if (chartDirty) sendChart();\n\n  var dt = now - lastTickMs;\n  lastTickMs = now;\n  if (dt >= 0) {\n    win.ticks++;\n    win.tickSum += dt;\n    if (dt < win.tickMin) win.tickMin = dt;\n    if (dt > win.tickMax) win.tickMax = dt;\n  }\n  totalTicks++;\n\n  if (lastBeat === null) {\n    lastBeat = tr.beat;\n    lastBeatChangeMs = now;\n  } else if (!tr.playing) {\n    // 停止期间不统计拍位更新；重置基准，避免长时间停播后的首帧被记成超大 LOM 间隔\n    lastBeat = tr.beat;\n    lastBeatChangeMs = now;\n  } else if (tr.beat !== lastBeat) {\n    var sdt = now - lastBeatChangeMs;\n    win.songUpdates++;\n    totalSongUpdates++;\n    win.lastSongDelta = tr.beat - lastBeat;\n    if (sdt >= 0) {\n      win.songSum += sdt;\n      if (sdt < win.songMin) win.songMin = sdt;\n      if (sdt > win.songMax) win.songMax = sdt;\n    }\n    lastBeat = tr.beat;\n    lastBeatChangeMs = now;\n  }\n\n  if (now - lastUiMs >= 16) {\n    lastUiMs = now;\n    sendUi(buildUiSnapshot(tr, now));\n  }\n\n  if (now - lastPostMs >= 2000) {\n    var tickAvg = win.ticks ? win.tickSum / win.ticks : 0;\n    var songAvg = win.songUpdates ? win.songSum / win.songUpdates : 0;\n    var line = '[YL] diag'\n      + ' beat=' + tr.beat.toFixed(3)\n      + ' bpm=' + tr.bpm.toFixed(2)\n      + ' playing=' + (tr.playing ? 1 : 0)\n      + ' loop=' + (tr.loop ? 1 : 0)\n      + '[' + tr.loopStart.toFixed(2) + ',' + tr.loopEnd.toFixed(2) + ')'\n      + ' ticks=' + win.ticks\n      + ' tickAvg=' + round(tickAvg, 2)\n      + ' tickMin=' + (win.tickMin === Infinity ? 0 : round(win.tickMin, 2))\n      + ' tickMax=' + round(win.tickMax, 2)\n      + ' songUpdates=' + win.songUpdates\n      + ' songAvg=' + (win.songUpdates ? round(songAvg, 1) : 0)\n      + ' songMax=' + round(win.songMax, 1)\n      + ' events(on/off/cc/other)=' + engine.stats.liveNoteOn + '/' + engine.stats.liveNoteOff + '/' + engine.stats.cc + '/' + engine.stats.other\n      + ' demo(on/off)=' + engine.stats.demoOn + '/' + engine.stats.demoOff\n      + ' targets=' + (engine.index.counts ? engine.index.counts.targets : 0)\n      + ' visible=' + engine.visibleTargets.length\n      + ' activeDemo=' + engine.getActiveDemoVoices().length\n      + ' last=' + engine.lastJudgment.kind\n      + ' live=' + pitchListText(engine.getLivePitches())\n      + ' snapshotMs=' + snapshotLastMs;\n    if (typeof post === 'function') post(line + '\\n');\n    lastPostMs = now;\n    win = makeWindow(now);\n  }\n}\n\n/*\n * MIDI 入口：无论 LiveAPI/transport 是否可用都转发与计数（CR-02）。\n * 不在入口做 initialized 判断。\n */\nfunction msg_int(v) {\n  if (typeof v !== 'number') return;\n  if (v < 0 || v > 255) return;\n  var out = engine.handleLiveByte(v);\n  emitBytes(out);\n}\n\nfunction panic() {\n  var out = engine.panic();\n  emitBytes(out);\n  chartDirty = true;\n  lastUiMs = 0;\n}\n\n/*\n * 窗口/面板命令入口：\n *  cmd set <key> <value> | cmd role <trackKey> <role> | cmd panic | cmd refresh | cmd chart\n */\nfunction cmd() {\n  var args = Array.prototype.slice.call(arguments);\n  var op = args[0];\n  if (op === 'set') {\n    var key = args[1];\n    var value = args[2];\n    var partial = {};\n    if (key === 'demoOn' || key === 'accompanyOn' || key === 'feedbackOn') {\n      partial[key] = (value === true || value === 1 || value === '1' || value === 'on');\n    } else if (key === 'handMode') {\n      partial[key] = String(value);\n    } else if (key === 'previewBeats' || key === 'hitMs' || key === 'earlyLateMs' || key === 'calibrationMs') {\n      partial[key] = Number(value);\n    }\n    if (Object.keys(partial).length) {\n      engine.setSettings(partial);\n      chartDirty = true;\n      lastUiMs = 0;\n    }\n    return;\n  }\n  if (op === 'role') {\n    setrole(args[1], args[2]);\n    return;\n  }\n  if (op === 'panic') {\n    panic();\n    return;\n  }\n  if (op === 'refresh') {\n    refreshSnapshot(Date.now());\n    lastUiMs = 0;\n    return;\n  }\n  if (op === 'chart') {\n    sendChart();\n    return;\n  }\n}\n\nfunction msg_float(v) { /* ignore */ }\n"
					}
				}
			},
			{
				"box": {
					"id": "obj-3",
					"maxclass": "newobj",
					"text": "midiout",
					"numinlets": 1,
					"numoutlets": 0,
					"outlettype": [],
					"patching_rect": [
						420,
						60,
						54,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-4",
					"maxclass": "newobj",
					"text": "s ---yl_ui",
					"numinlets": 1,
					"numoutlets": 0,
					"outlettype": [],
					"patching_rect": [
						420,
						100,
						90,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-5",
					"maxclass": "newobj",
					"text": "metro 5",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						160,
						110,
						70,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-6",
					"maxclass": "message",
					"text": "1",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						40,
						110,
						40,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-7",
					"maxclass": "newobj",
					"text": "loadbang",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						40,
						150,
						56,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-8",
					"maxclass": "newobj",
					"text": "live.thisdevice",
					"numinlets": 1,
					"numoutlets": 3,
					"outlettype": [
						"bang",
						"int",
						"int"
					],
					"patching_rect": [
						160,
						150,
						86,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-9",
					"maxclass": "message",
					"text": "init",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						260,
						150,
						40,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-10",
					"maxclass": "newobj",
					"text": "r ---yl_cmd",
					"numinlets": 0,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						340,
						190,
						90,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-11",
					"maxclass": "message",
					"text": "open",
					"numinlets": 2,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						40,
						240,
						46,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-12",
					"maxclass": "newobj",
					"text": "pcontrol",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						""
					],
					"patching_rect": [
						110,
						240,
						58,
						22
					]
				}
			},
			{
				"box": {
					"id": "obj-20",
					"maxclass": "newobj",
					"text": "p 练琴窗",
					"numinlets": 1,
					"numoutlets": 0,
					"outlettype": [],
					"patching_rect": [
						190,
						240,
						90,
						22
					],
					"saved_object_attributes": {
						"description": "",
						"digest": "",
						"globalpatchername": "",
						"tags": ""
					},
					"patcher": {
						"fileversion": 1,
						"appversion": {
							"major": 9,
							"minor": 1,
							"revision": 4,
							"architecture": "x64",
							"modernui": 1
						},
						"classnamespace": "box",
						"rect": [
							0,
							0,
							1120,
							780
						],
						"openrect": [
							0,
							0,
							0,
							169
						],
						"bglocked": 0,
						"openinpresentation": 0,
						"default_fontsize": 10,
						"default_fontface": 0,
						"default_fontname": "Arial",
						"gridonopen": 1,
						"gridsize": [
							8,
							8
						],
						"gridsnaponopen": 1,
						"objectsnaponopen": 1,
						"statusbarvisible": 0,
						"toolbarvisible": 0,
						"lefttoolbarpinned": 0,
						"toptoolbarpinned": 0,
						"righttoolbarpinned": 0,
						"bottomtoolbarpinned": 0,
						"toolbars_unpinned_last_save": 0,
						"tallnewobj": 0,
						"boxanimatetime": 500,
						"enablehscroll": 0,
						"enablevscroll": 0,
						"devicewidth": 0,
						"description": "",
						"digest": "",
						"tags": "",
						"style": "",
						"subpatcher_template": "",
						"title": "练琴窗",
						"boxes": [
							{
								"box": {
									"id": "obj-14",
									"maxclass": "newobj",
									"text": "inlet",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										20,
										750,
										40,
										22
									]
								}
							},
							{
								"box": {
									"id": "obj-13",
									"maxclass": "v8ui",
									"filename": "none",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"parameter_enable": 0,
									"patching_rect": [
										0,
										0,
										1120,
										780
									],
									"textfile": {
										"filename": "none",
										"flags": 0,
										"embed": 1,
										"autowatch": 1,
										"text": "/* ===== view-model.js (UI 侧共用纯函数) ===== */\n'use strict';\n\n/*\n * 练琴窗纯视图模型（M1）：键盘几何、瀑布音块、循环预览、越界提示。\n * 不依赖 Max/mgraphics，输出可直接绘制的坐标与标签；v8ui 只负责画。\n *\n * 坐标约定（mgraphics 同向）：原点左上，x 向右，y 向下。\n * 瀑布纵轴以四分音符拍为单位：拍位越大越靠上（未来在上方），\n * 音块下沿 = 起音，上沿 = 结束时值；判定线 = 键盘上沿。\n */\n\nvar PRACTICE_LOW_KEY = 36;   // C2\nvar PRACTICE_HIGH_KEY = 84;  // C6\nvar WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];\nvar BLACK_PCS = [1, 3, 6, 8, 10];\nvar PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];\n\nfunction vmNoteName(pitch) {\n  var p = Math.max(0, Math.min(127, Math.round(pitch)));\n  return PITCH_NAMES[p % 12] + (Math.floor(p / 12) - 1);\n}\n\nfunction isBlackKey(pitch) {\n  return BLACK_PCS.indexOf(((pitch % 12) + 12) % 12) >= 0;\n}\n\nfunction roleGlyph(role) {\n  if (role === 'left') return 'L';\n  if (role === 'right') return 'R';\n  return '';\n}\n\n/*\n * 49 键 C2–C6 键盘几何。\n * 返回 { whiteKeys, blackKeys, keysByPitch, totalWhites, totalBlacks }\n */\nfunction buildKeyboardLayout(x, y, width, height) {\n  var low = PRACTICE_LOW_KEY;\n  var high = PRACTICE_HIGH_KEY;\n  var whitePitches = [];\n  for (var p = low; p <= high; p++) {\n    if (!isBlackKey(p)) whitePitches.push(p);\n  }\n  var unit = width / whitePitches.length;\n  var blackW = unit * 0.62;\n  var blackH = height * 0.62;\n  var whiteKeys = [];\n  var blackKeys = [];\n  var keysByPitch = {};\n  var whiteIndexBefore = 0;\n  for (var pp = low; pp <= high; pp++) {\n    if (!isBlackKey(pp)) {\n      var wk = {\n        pitch: pp, name: vmNoteName(pp), black: false,\n        x: x + whiteIndexBefore * unit, y: y, w: unit, h: height, whiteIndex: whiteIndexBefore,\n      };\n      whiteKeys.push(wk);\n      keysByPitch[pp] = wk;\n      whiteIndexBefore++;\n    } else {\n      var bk = {\n        pitch: pp, name: vmNoteName(pp), black: true,\n        x: x + whiteIndexBefore * unit - blackW / 2, y: y, w: blackW, h: blackH,\n        whiteIndex: whiteIndexBefore,\n      };\n      blackKeys.push(bk);\n      keysByPitch[pp] = bk;\n    }\n  }\n  return {\n    x: x, y: y, width: width, height: height,\n    unit: unit, whiteKeys: whiteKeys, blackKeys: blackKeys, keysByPitch: keysByPitch,\n    totalWhites: whiteKeys.length, totalBlacks: blackKeys.length,\n  };\n}\n\nfunction clamp(v, lo, hi) {\n  return Math.max(lo, Math.min(hi, v));\n}\n\nfunction vmTruthy(v) {\n  return v === true || v === 1 || v === '1';\n}\n\n/*\n * 生成显示用目标出现（含循环预览的视觉重复副本；副本只用于显示，不产生事件）。\n * loop: { enabled, start, end }\n */\nfunction buildDisplayOccurrences(targets, currentBeat, previewBeats, loop) {\n  var out = [];\n  var previewEnd = currentBeat + previewBeats;\n  var loopOn = !!(loop && vmTruthy(loop.enabled) && loop.end - loop.start > 1e-9\n    && currentBeat >= loop.start - 1e-9 && currentBeat < loop.end - 1e-9);\n  var i, t;\n  if (!loopOn) {\n    for (i = 0; i < targets.length; i++) {\n      t = targets[i];\n      if (!t) continue;\n      out.push({\n        id: t.id, visualId: t.id, pitch: t.pitch, role: t.role,\n        velocity: t.velocity, onsetBeat: t.onsetBeat, endBeat: t.endBeat,\n        roundIndex: 0, isPreviewCopy: false,\n      });\n    }\n    return { occurrences: out, loopActive: false, loopMarkers: [], loopInfo: null };\n  }\n\n  var loopStart = loop.start;\n  var loopEnd = loop.end;\n  var len = loopEnd - loopStart;\n  var maxRounds = Math.min(64, Math.ceil(previewBeats / len) + 1);\n  var markers = [];\n  for (var k = 0; k <= maxRounds; k++) {\n    var boundary = loopEnd + k * len;\n    if (boundary >= currentBeat - 1e-9 && boundary <= previewEnd + 1e-9) {\n      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });\n    }\n  }\n  for (i = 0; i < targets.length; i++) {\n    t = targets[i];\n    if (!t) continue;\n    if (t.onsetBeat < loopStart - 1e-9 || t.onsetBeat >= loopEnd - 1e-9) continue;\n    var baseEnd = Math.min(t.endBeat, loopEnd); // 跨右边界在循环边界裁断\n    if (!(baseEnd > t.onsetBeat + 1e-9)) continue;\n    for (var r = 0; r < maxRounds; r++) {\n      var vOnset = t.onsetBeat + r * len;\n      var vEnd = baseEnd + r * len;\n      if (vEnd <= currentBeat + 1e-9) continue; // 已结束的过去轮次不显示\n      if (vOnset >= previewEnd - 1e-9) break;   // 后续轮次更远，跳出\n      out.push({\n        id: t.id,\n        visualId: r === 0 ? t.id : (t.id + '@r' + r),\n        pitch: t.pitch, role: t.role, velocity: t.velocity,\n        onsetBeat: vOnset, endBeat: vEnd,\n        roundIndex: r, isPreviewCopy: r > 0,\n        baseOnsetBeat: t.onsetBeat, baseEndBeat: baseEnd,\n      });\n    }\n  }\n  return {\n    occurrences: out, loopActive: true, loopMarkers: markers,\n    loopInfo: { start: loopStart, end: loopEnd, length: len },\n  };\n}\n\n/*\n * 构建练琴窗练习区（瀑布 + 键盘）视图。\n *\n * input: {\n *   x, y, width, height,          // 练习区外框（不含窗口自绘标题/状态栏）\n *   currentBeat, previewBeats,    // 当前拍位、预览拍数（4/8/16）\n *   targets,                      // 当前手部模式可见的目标出现列表\n *   loop: {enabled,start,end},    // Live Arrangement loop 状态\n *   livePitches: [60,64]          // 现场仍按住的音高（实按层；不含示范）\n * }\n *\n * 返回视图状态，供 v8ui paint() 直接绘制。\n */\nfunction buildPracticeView(input) {\n  var x = Number(input.x) || 0;\n  var y = Number(input.y) || 0;\n  var width = Math.max(1, Number(input.width) || 1);\n  var height = Math.max(1, Number(input.height) || 1);\n  var currentBeat = Number(input.currentBeat);\n  if (!isFinite(currentBeat)) currentBeat = 0;\n  var previewBeats = Number(input.previewBeats);\n  if (!(previewBeats > 0)) previewBeats = 8;\n  var targets = input.targets || [];\n  var liveSet = {};\n  var liveList = input.livePitches || [];\n  for (var li = 0; li < liveList.length; li++) liveSet[liveList[li]] = true;\n\n  var keyboardHeight = Math.round(clamp(height * 0.24, 96, 196));\n  var keyboardY = y + height - keyboardHeight;\n  var waterfallTop = y;\n  var judgementY = keyboardY;\n  var waterfallHeight = Math.max(1, judgementY - waterfallTop);\n  var ppb = waterfallHeight / previewBeats; // 每拍像素\n\n  var keyboard = buildKeyboardLayout(x, keyboardY, width, keyboardHeight);\n  // 按键状态附加：live 实按层、以及可见目标出现过的角色（描边用）\n  var keyTargetRoles = {};\n  for (var kp in keyboard.keysByPitch) {\n    if (!Object.prototype.hasOwnProperty.call(keyboard.keysByPitch, kp)) continue;\n    var key = keyboard.keysByPitch[kp];\n    var pitchNum = key.pitch;\n    key.live = !!liveSet[pitchNum];\n    key.targetRoles = [];\n    keyTargetRoles[pitchNum] = [];\n  }\n\n  var disp = buildDisplayOccurrences(targets, currentBeat, previewBeats, input.loop || null);\n  var occurrences = disp.occurrences;\n  var blocks = [];\n  var outOfRange = {};\n  for (var i = 0; i < occurrences.length; i++) {\n    var occ = occurrences[i];\n    var keyRect = keyboard.keysByPitch[occ.pitch];\n    // 拍位视窗裁剪：已结束或还没进入预览窗口的目标不显示\n    if (occ.endBeat <= currentBeat + 1e-9) continue;\n    if (occ.onsetBeat >= currentBeat + previewBeats - 1e-9) continue;\n    if (!keyRect) {\n      // 超出 C2–C6：仅记录方向和音名提示（同样受可见拍位窗口约束）\n      var direction = occ.pitch < PRACTICE_LOW_KEY ? 'below' : 'above';\n      var hintKey = direction + ':' + occ.pitch;\n      if (!outOfRange[hintKey]) {\n        outOfRange[hintKey] = {\n          pitch: occ.pitch, name: vmNoteName(occ.pitch), direction: direction,\n          role: occ.role, onsetBeat: occ.onsetBeat, isPreviewCopy: occ.isPreviewCopy,\n        };\n      }\n      continue;\n    }\n    // 屏幕 y：起音下沿 = judgementY - (onset - currentBeat)*ppb；\n    // 结束时值上沿 = judgementY - (end - currentBeat)*ppb（结束越晚越靠上）。\n    var yBottom = judgementY - (occ.onsetBeat - currentBeat) * ppb;\n    var yTop = judgementY - (occ.endBeat - currentBeat) * ppb;\n    var drawTop = Math.max(yTop, waterfallTop);\n    var drawBottom = Math.min(yBottom, judgementY);\n    if (drawBottom - drawTop <= 0.25) continue; // 被视窗上/下沿裁没\n    var inset = keyRect.black ? 1 : 1.5;\n    blocks.push({\n      id: occ.id, visualId: occ.visualId, pitch: occ.pitch, role: occ.role,\n      velocity: occ.velocity,\n      onsetBeat: occ.onsetBeat, endBeat: occ.endBeat,\n      isPreviewCopy: occ.isPreviewCopy, roundIndex: occ.roundIndex,\n      x: keyRect.x + inset, y: drawTop, w: Math.max(1, keyRect.w - inset * 2), h: drawBottom - drawTop,\n      clippedTop: yTop < waterfallTop - 0.01,\n      clippedBottom: yBottom > judgementY + 0.01,\n      glyph: roleGlyph(occ.role),\n      keyBlack: keyRect.black,\n    });\n    if (keyRect.targetRoles.indexOf(occ.role) < 0) keyRect.targetRoles.push(occ.role);\n  }\n\n  var loopMarkers = [];\n  for (var m = 0; m < disp.loopMarkers.length; m++) {\n    var lm = disp.loopMarkers[m];\n    var my = judgementY - (lm.beat - currentBeat) * ppb;\n    if (my < waterfallTop - 0.5 || my > judgementY + 0.5) continue;\n    loopMarkers.push({ beat: lm.beat, nextBeat: lm.nextBeat, round: lm.round, y: clamp(my, waterfallTop, judgementY) });\n  }\n\n  var hintList = Object.keys(outOfRange).map(function (k) { return outOfRange[k]; });\n  hintList.sort(function (a, b) {\n    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;\n    return a.pitch - b.pitch;\n  });\n  var belowHints = hintList.filter(function (h) { return h.direction === 'below'; });\n  var aboveHints = hintList.filter(function (h) { return h.direction === 'above'; });\n\n  return {\n    bounds: { x: x, y: y, width: width, height: height },\n    waterfall: { top: waterfallTop, bottom: judgementY, height: waterfallHeight, pixelsPerBeat: ppb },\n    keyboard: keyboard,\n    keyboardY: keyboardY,\n    keyboardHeight: keyboardHeight,\n    judgementY: judgementY,\n    currentBeat: currentBeat,\n    previewBeats: previewBeats,\n    blocks: blocks,\n    loopActive: disp.loopActive,\n    loopInfo: disp.loopInfo,\n    loopMarkers: loopMarkers,\n    outOfRangeHints: hintList,\n    outOfRangeBelow: belowHints,\n    outOfRangeAbove: aboveHints,\n  };\n}\n\nif (typeof module !== 'undefined' && module.exports) {\n  module.exports = {\n    PRACTICE_LOW_KEY: PRACTICE_LOW_KEY,\n    PRACTICE_HIGH_KEY: PRACTICE_HIGH_KEY,\n    noteName: vmNoteName,\n    isBlackKey: isBlackKey,\n    roleGlyph: roleGlyph,\n    buildKeyboardLayout: buildKeyboardLayout,\n    buildDisplayOccurrences: buildDisplayOccurrences,\n    buildPracticeView: buildPracticeView,\n  };\n}\n\n\n/* ===== practice-ui.js ===== */\n/*\n * YL 练琴 浮窗 UI（Max v8ui / mgraphics）\n * M1：瀑布 + 49 键实按层 + 循环预览 + 越界提示 + 最简控制/角色选择 + 诊断页。\n * 只负责绘制与点击命令；权威状态全部在主 patcher 的 PracticeEngine 中。\n */\n\nmgraphics.init();\nmgraphics.autofill = 0;\nmgraphics.relative_coords = 0;\n\nvar snap = null;\nvar lastSnapAt = 0;\nvar hitRegions = [];\nvar diagOpen = false;\nvar chartTargets = null;   // 来自 ylchart 的可见目标清单（仅在谱面/角色变化时更新）\nvar chartGen = 0;\nvar lastChartRequestGen = -1;\nvar rolePage = 0;          // 轨道角色按钮分页（CR-10）\n\nvar C = {\n  bg: [0.070, 0.078, 0.095, 1.0],\n  bg2: [0.090, 0.101, 0.122, 1.0],\n  panel: [0.108, 0.119, 0.143, 1.0],\n  panelLine: [0.196, 0.216, 0.255, 1.0],\n  control: [0.155, 0.170, 0.200, 1.0],\n  controlOn: [0.130, 0.300, 0.450, 1.0],\n  controlDisabled: [0.110, 0.118, 0.135, 1.0],\n  text: [0.925, 0.940, 0.965, 1.0],\n  muted: [0.565, 0.605, 0.665, 1.0],\n  dim: [0.40, 0.44, 0.50, 1.0],\n  accent: [0.290, 0.620, 1.000, 1.0],\n  blue: [0.310, 0.620, 1.000, 1.0],\n  orange: [1.000, 0.620, 0.220, 1.0],\n  grayRole: [0.620, 0.655, 0.710, 1.0],\n  green: [0.310, 0.820, 0.560, 1.0],\n  red: [0.960, 0.400, 0.400, 1.0],\n  chipOn: [0.120, 0.290, 0.210, 1.0],\n  chipOff: [0.160, 0.170, 0.195, 1.0],\n  warnBg: [0.230, 0.160, 0.090, 1.0],\n  whiteKey: [0.910, 0.920, 0.945, 1.0],\n  whiteKeyStroke: [0.28, 0.30, 0.34, 1.0],\n  blackKey: [0.095, 0.105, 0.125, 1.0],\n  blackKeyStroke: [0.26, 0.28, 0.33, 1.0],\n  liveWhite: [0.240, 0.800, 0.720, 1.0],\n  liveBlack: [0.130, 0.560, 0.520, 1.0],\n  keyLabel: [0.30, 0.32, 0.36, 1.0],\n  grid: [0.135, 0.150, 0.178, 0.55],\n  gridOctave: [0.190, 0.215, 0.255, 0.75],\n};\n\nfunction ylsnap(json) {\n  try {\n    snap = JSON.parse(json);\n  } catch (e) {\n    snap = null;\n  }\n  if (snap && snap.chartGen !== undefined && snap.chartGen !== chartGen\n      && lastChartRequestGen !== snap.chartGen) {\n    lastChartRequestGen = snap.chartGen;\n    cmdChart();\n  }\n  lastSnapAt = Date.now();\n  mgraphics.redraw();\n}\n\nfunction ylchart(json) {\n  try {\n    var obj = JSON.parse(json);\n    chartTargets = Array.isArray(obj.targets) ? obj.targets : [];\n    chartGen = obj.gen || 0;\n  } catch (e2) {\n    chartTargets = null;\n  }\n  mgraphics.redraw();\n}\n\nfunction onresize() {\n  mgraphics.redraw();\n}\n\n// ---------- 基础绘图 ----------\n\nfunction useFont(size) {\n  mgraphics.select_font_face(\"PingFang SC\");\n  mgraphics.set_font_size(size);\n}\n\nfunction textWidth(s, size) {\n  useFont(size);\n  return mgraphics.text_measure(s)[0];\n}\n\nfunction textAt(s, x, y, size, color) {\n  useFont(size);\n  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);\n  mgraphics.move_to(x, y);\n  mgraphics.show_text(s);\n}\n\nfunction rightTextAt(s, rightX, y, size, color) {\n  var w = textWidth(s, size);\n  textAt(s, rightX - w, y, size, color);\n}\n\nfunction centerTextAt(s, cx, y, size, color) {\n  var w = textWidth(s, size);\n  textAt(s, cx - w / 2, y, size, color);\n}\n\nfunction fillRect(x, y, w, h, color) {\n  if (w <= 0 || h <= 0) return;\n  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);\n  mgraphics.rectangle(x, y, w, h);\n  mgraphics.fill();\n}\n\nfunction strokeRect(x, y, w, h, color, lw) {\n  if (w <= 0 || h <= 0) return;\n  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);\n  mgraphics.set_line_width(lw || 1);\n  mgraphics.rectangle(x, y, w, h);\n  mgraphics.stroke();\n}\n\nfunction alphaColor(c, a) {\n  return [c[0], c[1], c[2], a];\n}\n\nfunction roleColor(role) {\n  if (role === 'left') return C.blue;\n  if (role === 'right') return C.orange;\n  if (role === 'unsplit') return C.grayRole;\n  return C.panelLine;\n}\n\nfunction roleLabel(role) {\n  if (role === 'left') return '左手谱';\n  if (role === 'right') return '右手谱';\n  if (role === 'unsplit') return '未分手谱';\n  return '不参与';\n}\n\nfunction handLabel(mode) {\n  if (mode === 'leftOnly') return '只练左手';\n  if (mode === 'rightOnly') return '只练右手';\n  return '双手';\n}\n\n// ---------- 与核心通信 ----------\n\nfunction cmdSet(k, v) { outlet(0, 'cmd', 'set', k, v); }\nfunction cmdRole(k, v) { outlet(0, 'cmd', 'role', k, v); }\nfunction cmdPanic() { outlet(0, 'cmd', 'panic'); }\nfunction cmdChart() { outlet(0, 'cmd', 'chart'); }\n\nfunction addHit(x, y, w, h, action, a, b) {\n  hitRegions.push({ x: x, y: y, w: w, h: h, action: action, a: a, b: b });\n}\n\nfunction drawButton(x, y, h, label, active, enabled, accent, action, a, b) {\n  var w = Math.max(38, Math.ceil(textWidth(label, 13) + 22));\n  var fill = !enabled ? C.controlDisabled : (active ? C.controlOn : C.control);\n  fillRect(x, y, w, h, fill);\n  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, (active && enabled) ? accent : C.panelLine, 1);\n  centerTextAt(label, x + w / 2, y + h / 2 + 5, 13, enabled ? (active ? C.text : C.muted) : C.dim);\n  if (enabled) addHit(x, y, w, h, action, a, b);\n  return w;\n}\n\nfunction chip(label, rightX, y, on, onColor) {\n  var tw = textWidth(label, 14);\n  var padX = 12;\n  var w = Math.max(86, tw + padX * 2);\n  var x = rightX - w;\n  fillRect(x, y - 20, w, 28, on ? C.chipOn : C.chipOff);\n  strokeRect(x + 0.5, y - 19.5, w - 1, 27, on ? onColor : C.panelLine, 1);\n  centerTextAt(label, x + w / 2, y, 14, on ? onColor : C.muted);\n  return w;\n}\n\n// ---------- 各区域绘制 ----------\n\nfunction drawHeader(W, H) {\n  fillRect(0, 0, W, 70, C.panel);\n  fillRect(0, 69, W, 1, C.panelLine);\n  fillRect(20, 17, 4, 36, C.accent);\n  textAt(\"YL 练琴\", 38, 38, 24, C.text);\n  var subtitle = '弹奏轨：' + (snap && snap.playingTrackName ? snap.playingTrackName : '—');\n  textAt(subtitle, 38, 59, 13, C.muted);\n  if (snap) {\n    var right = W - 22;\n    var w1 = chip(snap.playing ? '播放中' : '已停止', right, 32, !!snap.playing, C.green);\n    right -= w1 + 8;\n    var w2 = chip(snap.loop ? '循环 开' : '循环 关', right, 32, !!snap.loop, C.accent);\n    right -= w2 + 14;\n    var meta = '预览 ' + snap.previewBeats + ' 拍 · 目标 ' + (snap.visibleTargets || 0) + '/' + (snap.targets || 0);\n    rightTextAt(meta, right, 29, 13, C.muted);\n  } else {\n    rightTextAt('等待 Live 数据…', W - 22, 36, 14, C.muted);\n  }\n}\n\nfunction drawStatusBanner(W, y, snap) {\n  if (!snap || !snap.statusCode || snap.statusCode === 'ok' || !snap.statusText) return false;\n  var warn = snap.statusCode === 'playing_track_role' || snap.statusCode === 'track_issue'\n    || snap.statusCode === 'snapshot_error' || snap.statusCode === 'snapshot_suspended';\n  var bg = warn ? C.warnBg : C.chipOff;\n  var fg = warn ? C.orange : C.text;\n  fillRect(24, y, W - 48, 30, bg);\n  strokeRect(24.5, y + 0.5, W - 49, 29, C.panelLine, 1);\n  textAt(snap.statusText, 36, y + 20, 13, fg);\n  return true;\n}\n\nfunction drawPractice(snap, x, y, w, h, showDiag) {\n  var targets = [];\n  // PERF-03：优先使用低频 ylchart 缓存；兼容旧快照中的 targetList 字段\n  var list = (chartTargets !== null) ? chartTargets : (snap.targetList || []);\n  for (var i = 0; i < list.length; i++) {\n    var a = list[i];\n    targets.push({ id: 't' + i, role: a[3], pitch: a[0], onsetBeat: a[1], endBeat: a[2], velocity: 80 });\n  }\n  var view = buildPracticeView({\n    x: x, y: y, width: w, height: h,\n    currentBeat: snap.beat,\n    previewBeats: snap.previewBeats,\n    targets: targets,\n    loop: { enabled: snap.loop, start: snap.loopStart, end: snap.loopEnd },\n    livePitches: snap.livePitches || [],\n  });\n\n  var wf = view.waterfall;\n  var kb = view.keyboard;\n\n  fillRect(x, y, w, wf.height, C.bg2);\n\n  // 列辅助线：白键分界 + 每个八度 C 线更明显\n  for (var wkIdx = 0; wkIdx < kb.whiteKeys.length; wkIdx++) {\n    var wk0 = kb.whiteKeys[wkIdx];\n    if (wk0.pitch % 12 === 0) {\n      fillRect(wk0.x, y, 1, wf.height, C.gridOctave);\n    } else {\n      fillRect(wk0.x, y, 1, wf.height, C.grid);\n    }\n  }\n\n  // 循环折返线\n  for (var lm = 0; lm < view.loopMarkers.length; lm++) {\n    var marker = view.loopMarkers[lm];\n    fillRect(x, marker.y - 0.5, w, 1.5, alphaColor(C.accent, 0.72));\n    rightTextAt('循环折返 → 下一轮', x + w - 8, marker.y - 5, 12, alphaColor(C.accent, 0.95));\n  }\n\n  // 音块\n  for (var b = 0; b < view.blocks.length; b++) {\n    var blk = view.blocks[b];\n    var col = roleColor(blk.role);\n    var alpha = blk.isPreviewCopy ? 0.52 : 0.92;\n    fillRect(blk.x, blk.y, blk.w, blk.h, alphaColor(col, alpha));\n    strokeRect(blk.x + 0.5, blk.y + 0.5, blk.w - 1, blk.h - 1, alphaColor([1, 1, 1, 1], blk.isPreviewCopy ? 0.25 : 0.38), 1);\n    if (blk.glyph && blk.w >= 13 && blk.h >= 15) {\n      centerTextAt(blk.glyph, blk.x + blk.w / 2, blk.y + Math.min(blk.h - 4, 15), 11, alphaColor([1, 1, 1, 1], blk.isPreviewCopy ? 0.7 : 0.96));\n    }\n  }\n\n  // 判定线\n  fillRect(x, view.judgementY - 1, w, 2, C.accent);\n\n  // 键盘：白键填充 → 黑键填充 → 白键描边/标签 → 黑键描边\n  var ki;\n  for (ki = 0; ki < kb.whiteKeys.length; ki++) {\n    var wkey = kb.whiteKeys[ki];\n    fillRect(wkey.x, wkey.y, wkey.w, wkey.h, wkey.live ? C.liveWhite : C.whiteKey);\n    strokeRect(wkey.x + 0.5, wkey.y + 0.5, wkey.w - 1, wkey.h - 1, C.whiteKeyStroke, 1);\n  }\n  for (ki = 0; ki < kb.blackKeys.length; ki++) {\n    var bkey = kb.blackKeys[ki];\n    fillRect(bkey.x, bkey.y, bkey.w, bkey.h, bkey.live ? C.liveBlack : C.blackKey);\n    strokeRect(bkey.x + 0.5, bkey.y + 0.5, bkey.w - 1, bkey.h - 1, C.blackKeyStroke, 1);\n  }\n  // 目标键描边（对应角色色）；实按填充已是另一种颜色，两者共存\n  for (ki = 0; ki < kb.whiteKeys.length; ki++) {\n    var wk1 = kb.whiteKeys[ki];\n    if (wk1.targetRoles && wk1.targetRoles.length) {\n      strokeRect(wk1.x + 2, wk1.y + 2, wk1.w - 4, wk1.h - 4, roleColor(wk1.targetRoles[0]), 3);\n    }\n    if (wk1.pitch % 12 === 0) {\n      centerTextAt(wk1.name, wk1.x + wk1.w / 2, wk1.y + wk1.h - 8, 11, C.keyLabel);\n    }\n  }\n  for (ki = 0; ki < kb.blackKeys.length; ki++) {\n    var bk1 = kb.blackKeys[ki];\n    if (bk1.targetRoles && bk1.targetRoles.length) {\n      strokeRect(bk1.x + 1.5, bk1.y + 1.5, bk1.w - 3, bk1.h - 3, roleColor(bk1.targetRoles[0]), 3);\n    }\n  }\n\n  // 越界提示\n  if (view.outOfRangeBelow.length) {\n    var belowNames = [];\n    for (var d = 0; d < view.outOfRangeBelow.length; d++) belowNames.push(view.outOfRangeBelow[d].name);\n    textAt('↓ 低于 C2：' + belowNames.join(' '), x + 10, view.judgementY - 10, 13, C.orange);\n  }\n  if (view.outOfRangeAbove.length) {\n    var aboveNames = [];\n    for (var u = 0; u < view.outOfRangeAbove.length; u++) aboveNames.push(view.outOfRangeAbove[u].name);\n    rightTextAt(aboveNames.join(' ') + ' 高于 C6 ↑', x + w - 10, view.judgementY - 10, 13, C.orange);\n  }\n\n  if (showDiag) drawDiagnosticsOverlay(snap, x, y, w, h);\n}\n\nfunction drawControls(snap, x, y, w, h) {\n  fillRect(x, y, w, h, C.panel);\n  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, C.panelLine, 1);\n  if (!snap) {\n    textAt('等待 Live 数据…', x + 14, y + 28, 14, C.muted);\n    return;\n  }\n  // 第一行：常用开关 + 预览 + 诊断 + panic\n  var rowY = y + 10;\n  var bh = 32;\n  var cx = x + 12;\n  var gap = 7;\n\n  // 示范\n  var demoLabel = '示范 ' + (snap.demoOn ? '开' : '关');\n  cx += drawButton(cx, rowY, bh, demoLabel, !!snap.demoOn, true, C.accent, 'set', 'demoOn', snap.demoOn ? 0 : 1) + gap;\n\n  // 手部模式\n  var handLabels = { both: '双手', leftOnly: '只练左手', rightOnly: '只练右手' };\n  cx += drawButton(cx, rowY, bh, '手部 ' + (handLabels[snap.handMode] || '双手'), snap.handMode !== 'both', true, C.accent, 'cycleHand') + gap;\n\n  // 伴弹（仅单手模式可用）\n  var accEnabled = snap.handMode !== 'both';\n  var accLabel = '伴弹 ' + (accEnabled ? (snap.accompanyOn ? '开' : '关') : '—');\n  cx += drawButton(cx, rowY, bh, accLabel, accEnabled && !!snap.accompanyOn, accEnabled, C.accent, 'set', 'accompanyOn', snap.accompanyOn ? 0 : 1) + gap;\n\n  // 反馈\n  var fbLabel = '反馈 ' + (snap.feedbackOn ? '开' : '关');\n  cx += drawButton(cx, rowY, bh, fbLabel, !!snap.feedbackOn, true, C.accent, 'set', 'feedbackOn', snap.feedbackOn ? 0 : 1) + gap;\n\n  // 预览拍数\n  textAt('预览', cx + 2, rowY + 21, 13, C.muted);\n  cx += Math.ceil(textWidth('预览', 13)) + 8;\n  var previews = [4, 8, 16];\n  for (var p = 0; p < previews.length; p++) {\n    var pv = previews[p];\n    cx += drawButton(cx, rowY, bh, String(pv), snap.previewBeats === pv, true, C.accent, 'preview', pv) + 5;\n  }\n  cx += 4;\n\n  // 诊断\n  cx += drawButton(cx, rowY, bh, '诊断', diagOpen, true, C.accent, 'diag') + gap;\n\n  // panic 右对齐\n  var panicLabel = '停止示范并清亮键';\n  var pw = Math.min(Math.max(150, Math.ceil(textWidth(panicLabel, 13) + 24)), Math.max(60, x + w - cx - 10));\n  var px = x + w - pw - 12;\n  if (px < cx) px = cx;\n  fillRect(px, rowY, pw, bh, [0.38, 0.16, 0.16, 1]);\n  strokeRect(px + 0.5, rowY + 0.5, pw - 1, bh - 1, alphaColor(C.red, 0.8), 1);\n  centerTextAt(panicLabel, px + pw / 2, rowY + 21, 13, C.text);\n  addHit(px, rowY, pw, bh, 'panic');\n\n  // 第二行：谱面角色\n  var row2Y = y + 56;\n  textAt('谱面角色', x + 14, row2Y + 21, 13, C.muted);\n  var rx = x + 14 + Math.ceil(textWidth('谱面角色', 13)) + 12;\n  var tracks = snap.tracks || [];\n  if (!tracks.length) {\n    textAt('未发现轨道', rx, row2Y + 21, 13, C.dim);\n    return;\n  }\n  var rightLimit = x + w - 12;\n  var pagerReserve = 86;\n  var avail = rightLimit - rx - pagerReserve;\n  if (avail < 96) avail = Math.max(60, rightLimit - rx - pagerReserve);\n  // 构建分页：长名称截断到单页可用宽度；每页至少放 1 条轨道，确保全部轨道可访问\n  var pages = [];\n  var curPage = [];\n  var used = 0;\n  for (var ti = 0; ti < tracks.length; ti++) {\n    var tr = tracks[ti];\n    var isPlaying = !!tr.isPlayingTrack;\n    var rawLabel = (tr.name || ('轨道 ' + (ti + 1))) + '：' + (isPlaying ? '弹奏轨（不可作谱面）' : roleLabel(tr.role));\n    var label = fitText(rawLabel, Math.max(24, avail - 22), 13);\n    var bw = Math.min(avail, Math.ceil(textWidth(label, 13)) + 22);\n    if (bw < 48) bw = Math.min(Math.max(48, avail), 48);\n    if (curPage.length > 0 && used + bw + 7 > avail) {\n      pages.push(curPage);\n      curPage = [];\n      used = 0;\n    }\n    curPage.push({ track: tr, label: label, width: bw, isPlaying: isPlaying });\n    used += bw + 7;\n  }\n  if (curPage.length) pages.push(curPage);\n  if (rolePage < 0) rolePage = 0;\n  if (rolePage >= pages.length) rolePage = pages.length - 1;\n  var page = pages[rolePage];\n  for (var pi = 0; pi < page.length; pi++) {\n    var item = page[pi];\n    var ptr = item.track;\n    var isPlay = item.isPlaying;\n    var rcol = isPlay ? C.panelLine : roleColor(ptr.role);\n    var rfill = isPlay ? C.controlDisabled : ((ptr.role && ptr.role !== 'none') ? C.controlOn : C.control);\n    fillRect(rx, row2Y, item.width, 32, rfill);\n    strokeRect(rx + 0.5, row2Y + 0.5, item.width - 1, 31, rcol, rcol === C.panelLine ? 1 : 1.5);\n    centerTextAt(item.label, rx + item.width / 2, row2Y + 21, 13, isPlay ? C.dim : C.text);\n    if (!isPlay) addHit(rx, row2Y, item.width, 32, 'roleCycle', ptr.key);\n    rx += item.width + 7;\n  }\n  if (pages.length > 1) {\n    var pagerX = rightLimit - 78;\n    var prevEnabled = rolePage > 0;\n    var nextEnabled = rolePage < pages.length - 1;\n    drawPagerButton(pagerX, row2Y, '‹', prevEnabled, 'rolePrev');\n    centerTextAt((rolePage + 1) + '/' + pages.length, pagerX + 39, row2Y + 21, 12, C.muted);\n    drawPagerButton(pagerX + 52, row2Y, '›', nextEnabled, 'roleNext');\n  }\n}\n\nfunction fitText(s, maxW, size) {\n  s = String(s);\n  if (maxW <= 8 || textWidth(s, size) <= maxW) return s;\n  var t = s;\n  while (t.length > 1 && textWidth(t + '…', size) > maxW) t = t.slice(0, -1);\n  return t + '…';\n}\n\nfunction drawPagerButton(x, y, glyph, enabled, action) {\n  fillRect(x, y, 26, 32, enabled ? C.control : C.controlDisabled);\n  strokeRect(x + 0.5, y + 0.5, 25, 31, C.panelLine, 1);\n  centerTextAt(glyph, x + 13, y + 22, 16, enabled ? C.text : C.dim);\n  if (enabled) addHit(x, y, 26, 32, action);\n}\n\nfunction drawDiagnosticsOverlay(snap, ax, ay, aw, ah) {\n  var w = Math.min(360, aw - 24);\n  var x = ax + aw - w - 12;\n  var y = ay + 12;\n  var lines = [\n    '拍位 ' + snap.beat.toFixed(3) + ' 拍 · ' + snap.bpm.toFixed(2) + ' BPM',\n    '播放 ' + (snap.playing ? '中' : '停') + ' · 循环 ' + (snap.loop ? '[' + snap.loopStart.toFixed(2) + ',' + snap.loopEnd.toFixed(2) + ')' : '关'),\n    '目标 可见 ' + snap.visibleTargets + ' / 总 ' + snap.targets + ' · 示范活动 ' + snap.demoActive,\n    'tick 均 ' + snap.tickAvg.toFixed(2) + ' ms（' + snap.tickMin.toFixed(2) + '–' + snap.tickMax.toFixed(2) + '）',\n    'LOM 拍位更新 ' + snap.songUpdates + ' 次/2s · 均 ' + snap.songAvg.toFixed(1) + ' ms',\n    '上次判定 ' + snap.lastKind + (snap.lastDeltaMs !== null ? ' · ' + snap.lastDeltaMs + ' ms' : ''),\n    '实按 ' + snap.liveText,\n    '校准 ' + snap.calibrationMs + ' ms · 命中 ±' + snap.hitMs + ' · 早晚 ±' + snap.earlyLateMs,\n    'LOM 快照 ' + snap.snapshotLastMs + ' ms/次 · 第 ' + snap.snapshotCount + ' 次',\n    '状态 ' + snap.statusCode + (snap.error ? ' · 错误 ' + snap.error : ''),\n  ];\n  var h = lines.length * 20 + 40;\n  fillRect(x, y, w, h, [0.06, 0.07, 0.085, 0.94]);\n  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, C.panelLine, 1);\n  textAt('诊断', x + 12, y + 22, 14, C.accent);\n  for (var i = 0; i < lines.length; i++) {\n    textAt(lines[i], x + 12, y + 44 + i * 20, 12, i === 9 && snap.statusCode !== 'ok' ? C.orange : C.muted);\n  }\n}\n\nfunction paint() {\n  hitRegions = [];\n  var size = mgraphics.size;\n  var W = size[0];\n  var H = size[1];\n  if (!(W > 0 && H > 0)) return;\n\n  fillRect(0, 0, W, H, C.bg);\n  drawHeader(W, H);\n\n  var top = 80;\n  if (snap && drawStatusBanner(W, top, snap)) top += 38;\n\n  var ctrlH = 100;\n  var ctrlY = H - ctrlH - 12;\n  var practiceX = 24;\n  var practiceY = top + 4;\n  var practiceW = W - 48;\n  var practiceH = Math.max(140, ctrlY - 8 - practiceY);\n\n  if (!snap) {\n    textAt('等待 Live 数据…（若一直空白，查看 Max 控制台）', 28, practiceY + 40, 16, C.muted);\n  } else {\n    drawPractice(snap, practiceX, practiceY, practiceW, practiceH, diagOpen);\n  }\n  drawControls(snap, 24, ctrlY, Math.max(100, W - 48), ctrlH);\n\n  if (snap && snap.error) {\n    rightTextAt('错误：' + snap.error, W - 24, H - 2, 11, C.red);\n  }\n}\n\n// ---------- 鼠标 ----------\n\nfunction onclick(x, y, but, cmd, shift, capslock, option, ctrl) {\n  if (but === 2) return; // 忽略右键\n  if (!snap) return;\n  for (var i = hitRegions.length - 1; i >= 0; i--) {\n    var r = hitRegions[i];\n    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {\n      handleAction(r);\n      return;\n    }\n  }\n}\n\nfunction handleAction(r) {\n  if (r.action === 'set') {\n    cmdSet(r.a, r.b);\n  } else if (r.action === 'cycleHand') {\n    var mode = snap.handMode || 'both';\n    var next = mode === 'both' ? 'leftOnly' : (mode === 'leftOnly' ? 'rightOnly' : 'both');\n    cmdSet('handMode', next);\n  } else if (r.action === 'preview') {\n    cmdSet('previewBeats', r.a);\n  } else if (r.action === 'roleCycle') {\n    var role = 'none';\n    var tracks = snap.tracks || [];\n    for (var i = 0; i < tracks.length; i++) if (tracks[i].key === r.a) role = tracks[i].role || 'none';\n    var order = ['none', 'left', 'right', 'unsplit'];\n    var idx = order.indexOf(role);\n    var nextRole = order[(idx + 1) % order.length];\n    cmdRole(r.a, nextRole);\n  } else if (r.action === 'rolePrev') {\n    if (rolePage > 0) rolePage--;\n    mgraphics.redraw();\n  } else if (r.action === 'roleNext') {\n    rolePage++;\n    mgraphics.redraw();\n  } else if (r.action === 'diag') {\n    diagOpen = !diagOpen;\n    mgraphics.redraw();\n  } else if (r.action === 'panic') {\n    cmdPanic();\n  }\n}\n"
									}
								}
							},
							{
								"box": {
									"id": "obj-15",
									"maxclass": "newobj",
									"text": "r ---yl_ui",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										20,
										790,
										90,
										22
									]
								}
							},
							{
								"box": {
									"id": "obj-16",
									"maxclass": "newobj",
									"text": "loadbang",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										20,
										830,
										60,
										22
									]
								}
							},
							{
								"box": {
									"id": "obj-17",
									"maxclass": "message",
									"text": "window flags float, window flags grow, window size 80 70 1200 850, window exec",
									"numinlets": 2,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										100,
										830,
										380,
										22
									]
								}
							},
							{
								"box": {
									"id": "obj-18",
									"maxclass": "newobj",
									"text": "thispatcher",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										500,
										830,
										80,
										22
									]
								}
							},
							{
								"box": {
									"id": "obj-19",
									"maxclass": "newobj",
									"text": "s ---yl_cmd",
									"numinlets": 1,
									"numoutlets": 1,
									"outlettype": [
										""
									],
									"patching_rect": [
										120,
										790,
										90,
										22
									]
								}
							}
						],
						"lines": [
							{
								"patchline": {
									"source": [
										"obj-15",
										0
									],
									"destination": [
										"obj-13",
										0
									]
								}
							},
							{
								"patchline": {
									"source": [
										"obj-13",
										0
									],
									"destination": [
										"obj-19",
										0
									]
								}
							},
							{
								"patchline": {
									"source": [
										"obj-16",
										0
									],
									"destination": [
										"obj-17",
										0
									]
								}
							},
							{
								"patchline": {
									"source": [
										"obj-17",
										0
									],
									"destination": [
										"obj-18",
										0
									]
								}
							}
						],
						"dependency_cache": [],
						"latency": 0,
						"project": {
							"version": 1,
							"creationdate": 3590052786,
							"modificationdate": 3590052786,
							"viewrect": [
								0,
								0,
								300,
								500
							],
							"autoorganize": 1,
							"hideprojectwindow": 1,
							"showdependencies": 1,
							"autolocalize": 0,
							"contents": {
								"patchers": {}
							},
							"layout": {},
							"searchpath": {},
							"detailsvisible": 0,
							"amxdtype": 1835887981,
							"readonly": 0,
							"devpathtype": 0,
							"devpath": ".",
							"sortmode": 0,
							"viewmode": 0
						},
						"autosave": 0,
						"assistshowspatchername": 0,
						"bgcolor": [
							0.09,
							0.1,
							0.12,
							1
						]
					}
				}
			},
			{
				"box": {
					"id": "obj-21",
					"maxclass": "live.comment",
					"text": "YL 练琴",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						300,
						20,
						120,
						20
					],
					"presentation": 1,
					"presentation_rect": [
						14,
						10,
						130,
						20
					],
					"textjustification": 0
				}
			},
			{
				"box": {
					"id": "obj-22",
					"maxclass": "live.comment",
					"text": "练琴窗",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						300,
						52,
						120,
						20
					],
					"presentation": 1,
					"presentation_rect": [
						56,
						46,
						130,
						20
					],
					"textjustification": 0
				}
			},
			{
				"box": {
					"id": "obj-23",
					"maxclass": "button",
					"numinlets": 1,
					"numoutlets": 1,
					"outlettype": [
						"bang"
					],
					"patching_rect": [
						40,
						320,
						28,
						28
					],
					"presentation": 1,
					"presentation_rect": [
						14,
						42,
						30,
						30
					]
				}
			},
			{
				"box": {
					"id": "obj-24",
					"maxclass": "live.comment",
					"text": "M0 · 直通 / 浮窗 / LOM 轮询",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						300,
						82,
						220,
						18
					],
					"presentation": 1,
					"presentation_rect": [
						14,
						80,
						210,
						18
					],
					"textjustification": 0
				}
			}
		],
		"lines": [
			{
				"patchline": {
					"source": [
						"obj-1",
						0
					],
					"destination": [
						"obj-2",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-2",
						0
					],
					"destination": [
						"obj-3",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-2",
						1
					],
					"destination": [
						"obj-4",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-7",
						0
					],
					"destination": [
						"obj-6",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-6",
						0
					],
					"destination": [
						"obj-5",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-5",
						0
					],
					"destination": [
						"obj-2",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-8",
						0
					],
					"destination": [
						"obj-9",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-9",
						0
					],
					"destination": [
						"obj-2",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-10",
						0
					],
					"destination": [
						"obj-2",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-23",
						0
					],
					"destination": [
						"obj-11",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-11",
						0
					],
					"destination": [
						"obj-12",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-12",
						0
					],
					"destination": [
						"obj-20",
						0
					]
				}
			}
		],
		"dependency_cache": [],
		"latency": 0,
		"project": {
			"version": 1,
			"creationdate": 3590052786,
			"modificationdate": 3590052786,
			"viewrect": [
				0,
				0,
				300,
				500
			],
			"autoorganize": 1,
			"hideprojectwindow": 1,
			"showdependencies": 1,
			"autolocalize": 0,
			"contents": {
				"patchers": {}
			},
			"layout": {},
			"searchpath": {},
			"detailsvisible": 0,
			"amxdtype": 1835887981,
			"readonly": 0,
			"devpathtype": 0,
			"devpath": ".",
			"sortmode": 0,
			"viewmode": 0
		},
		"autosave": 0
	}
}
