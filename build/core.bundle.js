/* ===== engine.js ===== */
'use strict';

/*
 * YL 练琴设备 —— 纯逻辑核心（无 Max 依赖）
 *
 * 本文件同时被 Node 单测 require，并被 tools/build.mjs 拼接进 v8 运行时。
 * 约定：只放纯函数/纯状态类，不调用 Max 全局对象；不使用 import/export。
 */

function isNoteAttack(ev) {
  return !!ev && ev.type === 'noteOn' && ev.velocity > 0;
}

function isNoteRelease(ev) {
  return !!ev && (ev.type === 'noteOff' || (ev.type === 'noteOn' && ev.velocity === 0));
}

function statusExpectedLength(status) {
  if (status >= 0x80 && status <= 0xEF) {
    const hi = status & 0xF0;
    return (hi === 0xC0 || hi === 0xD0) ? 1 : 2;
  }
  switch (status) {
    case 0xF1: return 1;
    case 0xF2: return 2;
    case 0xF3: return 1;
    default: return 0; // F4 F5 F6 F7
  }
}

function makeChannelEvent(status, data) {
  const hi = status & 0xF0;
  const channel = status & 0x0F;
  const bytes = [status].concat(data);
  switch (hi) {
    case 0x80:
      return { type: 'noteOff', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };
    case 0x90:
      return { type: 'noteOn', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };
    case 0xA0:
      return { type: 'polyTouch', channel: channel, data: data, bytes: bytes, note: data[0], pressure: data[1] };
    case 0xB0:
      return { type: 'cc', channel: channel, data: data, bytes: bytes, controller: data[0], value: data[1] };
    case 0xC0:
      return { type: 'program', channel: channel, data: data, bytes: bytes, program: data[0] };
    case 0xD0:
      return { type: 'chanTouch', channel: channel, data: data, bytes: bytes, pressure: data[0] };
    case 0xE0:
      return { type: 'pitchBend', channel: channel, data: data, bytes: bytes, lsb: data[0], msb: data[1] };
    default:
      return { type: 'unknown', channel: channel, data: data, bytes: bytes };
  }
}

/*
 * 把 M4L midiin 的原始字节流重组成完整 MIDI 消息。
 * 每个事件保留原始字节顺序；realtime 字节可插在其它消息中间并立即输出。
 * 输入流异常时尽量按原字节透传，不丢数据。
 */
class MidiStreamParser {
  constructor() {
    this.reset();
  }

  reset() {
    this.runningStatus = 0;
    this.current = null;   // { status, data: [] }
    this.sysex = null;     // 累积中的 SysEx 字节（含 F0）
  }

  _emitCurrent(out) {
    const status = this.current.status;
    if (status >= 0x80 && status <= 0xEF) {
      out.push(makeChannelEvent(status, this.current.data.slice()));
    } else {
      out.push({
        type: 'system',
        channel: null,
        data: this.current.data.slice(),
        bytes: [status].concat(this.current.data),
      });
    }
    this.current = null;
  }

  feed(byte) {
    const out = [];
    if (typeof byte !== 'number' || !isFinite(byte)) return out;
    byte = (Math.floor(byte) & 0xFF);

    // Real-time 单字节消息：立即通过，不改变 running status / 解析状态
    if (byte >= 0xF8) {
      out.push({ type: 'realtime', channel: null, data: [byte], bytes: [byte] });
      return out;
    }

    // SysEx 累积中
    if (this.sysex) {
      if (byte === 0xF7) {
        this.sysex.push(byte);
        out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1, -1), bytes: this.sysex.slice() });
        this.sysex = null;
        return out;
      }
      if (byte < 0x80) {
        this.sysex.push(byte);
        return out;
      }
      // 未以 F7 结束就遇到新状态字节：先把已收到的 SysEx 原样送出，再按新状态处理该字节
      out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1), bytes: this.sysex.slice() });
      this.sysex = null;
    }

    // 状态字节
    if (byte & 0x80) {
      if (byte === 0xF0) {
        this.runningStatus = 0;
        this.current = null;
        this.sysex = [0xF0];
        return out;
      }
      if (byte === 0xF7) {
        this.runningStatus = 0;
        this.current = null;
        out.push({ type: 'sysex', channel: null, data: [], bytes: [0xF7] });
        return out;
      }
      if (byte < 0xF0) {
        this.runningStatus = byte;
        this.current = { status: byte, data: [] };
        return out;
      }
      // System Common 0xF1..0xF6
      this.runningStatus = 0;
      this.current = { status: byte, data: [] };
      if (statusExpectedLength(byte) === 0) {
        // F4/F5/F6：无数据字节，立即完成
        out.push({ type: 'system', channel: null, data: [], bytes: [byte] });
        this.current = null;
      }
      return out;
    }

    // 数据字节
    if (!this.current) {
      if (!this.runningStatus) {
        // 孤立数据字节：原样送出，不让流卡死
        out.push({ type: 'raw', channel: null, data: [byte], bytes: [byte] });
        return out;
      }
      this.current = { status: this.runningStatus, data: [] };
    }

    this.current.data.push(byte);
    if (this.current.data.length >= statusExpectedLength(this.current.status)) {
      this._emitCurrent(out);
    }
    return out;
  }
}

function arbKey(channel, pitch) {
  return (channel & 0x0F) * 128 + (pitch & 0x7F);
}

/*
 * 现场输入与设备示范音的松音仲裁（PRD v0.2 方案 B）。
 *
 * 对每个 (channel, pitch)：
 *  - liveHeld: 现场输入是否仍按住（Note On vel>0 置真；Note Off / vel0 Note On 置假）
 *  - demo: 设备当前生成的示范按住来源数（多条示范同音分别计数）
 * 只有 demo 归零且现场不再按住时才向 midiout 发一次 Note Off；否则暂缓。
 * 纯现场输入（无示范重叠）时每条现场释放消息按原始字节/力度转发，
 * 现场同音重复按下再松开也不会被吞；仅与示范重叠时暂缓现场 Note Off。
 * panic 对所有含 demo 的键发 Note Off 并清空计数。
 */
class MidiArbiter {
  constructor() {
    this.byKey = new Map();
  }

  _get(channel, pitch) {
    return this.byKey.get(arbKey(channel, pitch)) || null;
  }

  _ensure(channel, pitch) {
    const k = arbKey(channel, pitch);
    let e = this.byKey.get(k);
    if (!e) {
      e = { channel: channel & 0x0F, pitch: pitch & 0x7F, liveHeld: false, demo: 0 };
      this.byKey.set(k, e);
    }
    return e;
  }

  _cleanup(channel, pitch, e) {
    if (!e.liveHeld && e.demo <= 0) {
      this.byKey.delete(arbKey(channel, pitch));
    }
  }

  // 现场 Note On（velocity > 0）。返回需要转发的原始字节数组。
  liveNoteOn(channel, pitch, velocity, rawBytes) {
    const e = this._ensure(channel, pitch);
    e.liveHeld = true;
    return rawBytes ? rawBytes.slice() : [0x90 | (channel & 0x0F), pitch & 0x7F, velocity & 0x7F];
  }

  // 现场释放（Note Off，或力度 0 的 Note On）。无记录时按原字节透传。
  liveNoteRelease(channel, pitch, rawBytes) {
    const e = this._get(channel, pitch);
    if (!e) return rawBytes ? rawBytes.slice() : [];
    e.liveHeld = false;
    if (e.demo === 0) {
      const out = rawBytes ? rawBytes.slice() : [0x80 | (channel & 0x0F), pitch & 0x7F, 0];
      this._cleanup(channel, pitch, e);
      return out;
    }
    return [];
  }

  // 设备生成一个示范起音（通道已确定）。返回要发出的字节。
  demoNoteOn(channel, pitch, velocity) {
    const e = this._ensure(channel, pitch);
    e.demo += 1;
    const vel = Math.max(1, Math.min(127, Math.round(velocity || 0)));
    return [0x90 | (channel & 0x0F), pitch & 0x7F, vel];
  }

  // 释放一个示范活动音。仍有其它来源按住时不发 Note Off。
  demoNoteOff(channel, pitch) {
    const e = this._get(channel, pitch);
    if (!e || e.demo <= 0) return [];
    e.demo -= 1;
    if (!e.liveHeld && e.demo === 0) {
      this._cleanup(channel, pitch, e);
      return [0x80 | (channel & 0x0F), pitch & 0x7F, 0];
    }
    return [];
  }

  // 取消全部示范并清空计数；仅对已知含示范的键发 Note Off，不额外补发其它音。
  panic() {
    const out = [];
    this.byKey.forEach(function (e) {
      if (e.demo > 0) {
        out.push([0x80 | (e.channel & 0x0F), e.pitch & 0x7F, 0]);
      }
    });
    this.byKey.clear();
    return out;
  }

  // 现场仍按住的音高（去重、升序），用于实按层/诊断。
  getLivePitches() {
    const set = new Set();
    this.byKey.forEach(function (e) {
      if (e.liveHeld) set.add(e.pitch);
    });
    return Array.from(set).sort(function (a, b) { return a - b; });
  }

  getDemoPitches() {
    const set = new Set();
    this.byKey.forEach(function (e) {
      if (e.demo > 0) set.add(e.pitch);
    });
    return Array.from(set).sort(function (a, b) { return a - b; });
  }

  getCounts(channel, pitch) {
    const e = this._get(channel, pitch);
    return e ? { live: e.liveHeld ? 1 : 0, demo: e.demo } : { live: 0, demo: 0 };
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MidiStreamParser: MidiStreamParser,
    MidiArbiter: MidiArbiter,
    isNoteAttack: isNoteAttack,
    isNoteRelease: isNoteRelease,
  };
}


/* ===== policy.js ===== */
'use strict';

/*
 * 手部策略与默认设置（纯函数，PRD 5.5.2 / 5.1.5 / 5.8.1）。
 * 手部模式：'both' | 'leftOnly' | 'rightOnly'
 * 角色：'left' | 'right' | 'unsplit'
 */

var HAND_NONE = 'none';
var HAND_BOTH = 'both';
var HAND_LEFT_ONLY = 'leftOnly';
var HAND_RIGHT_ONLY = 'rightOnly';

var ROLE_LEFT = 'left';
var ROLE_RIGHT = 'right';
var ROLE_UNSPLIT = 'unsplit';

var DEFAULT_SETTINGS = {
  handMode: HAND_BOTH,      // 双手
  demoOn: false,            // 示范关
  accompanyOn: false,       // 伴弹关
  previewBeats: 8,          // 预览 8 拍
  lowKey: 36,               // 低键 MIDI 36 (C2)
  feedbackOn: true,         // 反馈开
  hitMs: 40,                // 命中 ±40 ms
  earlyLateMs: 150,         // 早晚 ±150 ms
  calibrationMs: 0,         // 延迟校准 0 ms
  showDiagnostics: false,   // 诊断页收起（UI 状态，不持久化也可）
};

function normalizeHandMode(mode) {
  if (mode === HAND_LEFT_ONLY || mode === HAND_RIGHT_ONLY || mode === HAND_BOTH) return mode;
  return HAND_BOTH;
}

function normalizeSettings(settings) {
  var s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  s.handMode = normalizeHandMode(s.handMode);
  s.demoOn = !!s.demoOn;
  s.accompanyOn = !!s.accompanyOn;
  s.feedbackOn = !!s.feedbackOn;
  if (s.handMode === HAND_BOTH) s.accompanyOn = false; // 双手模式伴弹忽略并置关
  if ([4, 8, 16].indexOf(s.previewBeats) < 0) s.previewBeats = 8;
  s.lowKey = 36; // P0 固定 C2–C6；P1 才做音区平移
  s.hitMs = clampNumber(s.hitMs, 40, 0, 2000);
  s.earlyLateMs = clampNumber(s.earlyLateMs, 150, 0, 5000);
  s.calibrationMs = clampNumber(s.calibrationMs, 0, -200, 200);
  return s;
}

function clampNumber(v, fallback, min, max) {
  var n = Number(v);
  if (!isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/*
 * 根据已归一的设置计算策略结果。
 * visibleRoles: 瀑布/窗口中显示的目标角色
 * demoRoles:    示范开关打开时设备自动演奏的角色（示范）
 * accompanyRoles: 单手模式下自动演奏另一只手的角色（伴弹）
 * autoRoles:    demoRoles ∪ accompanyRoles（设备通过 midiout 生成的全部音符）
 * hiddenRoles:  当前模式下被隐藏的角色
 */
function computePolicy(inputSettings) {
  var s = normalizeSettings(inputSettings);
  var visibleRoles = [];
  var demoRoles = [];
  var accompanyRoles = [];
  var hiddenRoles = [];

  if (s.handMode === HAND_BOTH) {
    visibleRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];
    hiddenRoles = [];
    if (s.demoOn) demoRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];
    // 双手模式伴弹恒关
  } else if (s.handMode === HAND_LEFT_ONLY) {
    visibleRoles = [ROLE_LEFT];
    hiddenRoles = [ROLE_RIGHT, ROLE_UNSPLIT];
    if (s.demoOn) demoRoles = [ROLE_LEFT];
    if (s.accompanyOn) accompanyRoles = [ROLE_RIGHT];
  } else { // rightOnly
    visibleRoles = [ROLE_RIGHT];
    hiddenRoles = [ROLE_LEFT, ROLE_UNSPLIT];
    if (s.demoOn) demoRoles = [ROLE_RIGHT];
    if (s.accompanyOn) accompanyRoles = [ROLE_LEFT];
  }

  var autoRoles = [];
  for (var i = 0; i < demoRoles.length; i++) autoRoles.push(demoRoles[i]);
  for (var j = 0; j < accompanyRoles.length; j++) {
    if (autoRoles.indexOf(accompanyRoles[j]) < 0) autoRoles.push(accompanyRoles[j]);
  }

  return {
    settings: s,
    handMode: s.handMode,
    demoOn: s.demoOn,
    accompanyOn: s.accompanyOn,       // 已归一：双手模式为 false
    effectiveAccompany: accompanyRoles.length > 0,
    visibleRoles: visibleRoles,
    demoRoles: demoRoles,
    accompanyRoles: accompanyRoles,
    autoRoles: autoRoles,
    hiddenRoles: hiddenRoles,
  };
}

function roleVisible(policy, role) {
  return policy.visibleRoles.indexOf(role) >= 0;
}

function roleAutoPlayed(policy, role) {
  return policy.autoRoles.indexOf(role) >= 0;
}

// 未分手目标在单手模式下被隐藏的数量（按目标出现计数）
function hiddenUnsplitCount(policy, targets) {
  if (policy.hiddenRoles.indexOf(ROLE_UNSPLIT) < 0) return 0;
  var n = 0;
  for (var i = 0; i < targets.length; i++) {
    if (targets[i].role === ROLE_UNSPLIT) n++;
  }
  return n;
}

// 角色显示名（中文沿用 PRD 叫法）
function roleLabel(role) {
  if (role === ROLE_LEFT) return '左手谱';
  if (role === ROLE_RIGHT) return '右手谱';
  if (role === ROLE_UNSPLIT) return '未分手谱';
  return '不参与';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    HAND_NONE: HAND_NONE,
    HAND_BOTH: HAND_BOTH,
    HAND_LEFT_ONLY: HAND_LEFT_ONLY,
    HAND_RIGHT_ONLY: HAND_RIGHT_ONLY,
    ROLE_LEFT: ROLE_LEFT,
    ROLE_RIGHT: ROLE_RIGHT,
    ROLE_UNSPLIT: ROLE_UNSPLIT,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    normalizeSettings: normalizeSettings,
    computePolicy: computePolicy,
    roleVisible: roleVisible,
    roleAutoPlayed: roleAutoPlayed,
    hiddenUnsplitCount: hiddenUnsplitCount,
    roleLabel: roleLabel,
  };
}


/* ===== score.js ===== */
'use strict';

/*
 * Arrangement 谱面只读索引（PRD 5.2）。
 *
 * 输入是与 LOM 字段同名的普通对象快照（由 max-core 从 LiveAPI 只读采集），
 * 本模块不接触 Live，只计算“按 Arrangement 回放语义会响的目标出现”。
 *
 * 约定：
 *  - track.role: 'left' | 'right' | 'unsplit' | 'none'
 *  - clip: { is_midi_clip, muted, start_time, end_time, start_marker, end_marker,
 *            looping, loop_start, loop_end, notes:[{ note_id, pitch, start_time, duration, velocity, mute }] }
 *  - 所有时间单位为四分音符拍；note.start_time 为绝对 clip 时间（0 = clip 原点）
 *  - Arrangement 位置 = clip.start_time + 该次回放在片段内的已播放拍数
 */

var SCORE_EPS = 1e-9;
var MAX_PASSES_PER_CLIP = 100000;

function numOrNaN(v) {
  var n = Number(v);
  return isFinite(n) ? n : NaN;
}

function activeRole(role) {
  return role === 'left' || role === 'right' || role === 'unsplit';
}

function truthy(v) {
  return v === true || v === 1 || v === '1';
}

/*
 * 计算单个 Arrangement clip 的可见目标出现（已展开片段循环、裁切与静音过滤）。
 * 不修改传入的 clip/notes。
 */
function unfoldClip(clip, ctx, outTargets, stats) {
  if (!clip) return;
  if (clip.is_midi_clip === 0 || clip.is_midi_clip === false) {
    stats.clipsNonMidi++;
    return;
  }
  if (truthy(clip.muted)) {
    stats.clipsMuted++;
    return;
  }

  var start = numOrNaN(clip.start_time);
  var end = numOrNaN(clip.end_time);
  var startMarker = numOrNaN(clip.start_marker);
  var endMarker = numOrNaN(clip.end_marker);
  if (!isFinite(start) || !isFinite(end) || !isFinite(startMarker) || !isFinite(endMarker)) {
    stats.clipsInvalid++;
    return;
  }
  if (startMarker < 0) startMarker = 0; // 防御：正常 LOM 不会给出负 marker
  var span = end - start;
  if (!(span > SCORE_EPS)) {
    stats.clipsEmpty++;
    return;
  }

  var looping = truthy(clip.looping);
  var loopStart = numOrNaN(clip.loop_start);
  var loopEnd = numOrNaN(clip.loop_end);
  var validLoop = looping && isFinite(loopStart) && isFinite(loopEnd)
    && loopEnd - loopStart > SCORE_EPS
    && loopEnd - startMarker > SCORE_EPS;

  // 每次回放的映射：elapsed ∈ [e0, e1) → clip 时间 ∈ [clipStart, clipStart + (e1-e0))
  var passes = [];
  if (validLoop) {
    var firstLen = Math.min(loopEnd - startMarker, span);
    if (firstLen > SCORE_EPS) {
      passes.push({ clipStart: startMarker, e0: 0, e1: firstLen });
    }
    var loopLen = loopEnd - loopStart;
    var e0 = loopEnd - startMarker;
    var guard = 0;
    while (e0 < span - SCORE_EPS && guard < MAX_PASSES_PER_CLIP) {
      var e1 = Math.min(e0 + loopLen, span);
      if (e1 > e0 + SCORE_EPS) {
        passes.push({ clipStart: loopStart, e0: e0, e1: e1 });
      }
      e0 += loopLen;
      guard++;
    }
  } else {
    var contentLen = Math.min(endMarker - startMarker, span);
    if (contentLen > SCORE_EPS) {
      passes.push({ clipStart: startMarker, e0: 0, e1: contentLen });
    }
  }
  if (!passes.length) {
    stats.clipsEmpty++;
    return;
  }

  var notes = clip.notes || [];
  stats.clipsConsidered++;
  for (var ni = 0; ni < notes.length; ni++) {
    var note = notes[ni];
    if (!note) continue;
    stats.notesConsidered++;
    if (truthy(note.mute)) {
      stats.notesMuted++;
      continue;
    }
    var pitch = numOrNaN(note.pitch);
    var noteStart = numOrNaN(note.start_time);
    var duration = numOrNaN(note.duration);
    if (!isFinite(pitch) || !isFinite(noteStart) || !isFinite(duration)) {
      stats.notesInvalid++;
      continue;
    }
    if (pitch < 0 || pitch > 127 || duration <= SCORE_EPS) {
      stats.notesInvalid++;
      continue;
    }
    pitch = Math.round(pitch);
    var velRaw = numOrNaN(note.velocity);
    var velocity = isFinite(velRaw) ? Math.max(1, Math.min(127, Math.round(velRaw))) : 100;
    var noteKey = (note.note_id !== undefined && note.note_id !== null)
      ? String(note.note_id)
      : ((note.id !== undefined && note.id !== null) ? String(note.id) : String(ni));

    for (var pi = 0; pi < passes.length; pi++) {
      var pass = passes[pi];
      var passLen = pass.e1 - pass.e0;
      var local = noteStart - pass.clipStart;
      // 只在本次回放覆盖的片段内起音的目标会触发（[clipStart, clipStart+passLen)）
      if (local < -SCORE_EPS || local >= passLen - SCORE_EPS) continue;
      var endLocal = Math.min(local + duration, passLen);
      if (endLocal <= local + SCORE_EPS) continue;
      var onsetBeat = start + pass.e0 + local;
      var endBeat = start + pass.e0 + endLocal;
      var id = ctx.trackKey + '/' + ctx.clipKey + '/' + noteKey + '/' + pi;
      var target = {
        id: id,
        role: ctx.role,
        trackIndex: ctx.trackIndex,
        trackName: ctx.trackName,
        clipKey: ctx.clipKey,
        noteId: noteKey,
        passIndex: pi,
        pitch: pitch,
        velocity: velocity,
        onsetBeat: onsetBeat,
        endBeat: endBeat,
        duration: endBeat - onsetBeat,
      };
      outTargets.push(target);
      stats.targets++;
      stats.byRole[ctx.role]++;
      if (pitch < 36) stats.belowRange++;
      if (pitch > 84) stats.aboveRange++;
    }
  }
}

/*
 * 构建只读目标索引。
 * snapshot: { tracks: [ { index, name, key?, role, isPlayingTrack?, clips: [...] } ] }
 * 返回 { targets, counts, issues }
 */
function buildArrangementTargets(snapshot) {
  var tracks = (snapshot && snapshot.tracks) || [];
  var targets = [];
  var issues = [];
  var stats = {
    tracksSeen: tracks.length,
    tracksActive: 0,
    clipsTotal: 0,
    clipsConsidered: 0,
    clipsMuted: 0,
    clipsNonMidi: 0,
    clipsInvalid: 0,
    clipsEmpty: 0,
    notesConsidered: 0,
    notesMuted: 0,
    notesInvalid: 0,
    targets: 0,
    belowRange: 0,
    aboveRange: 0,
    byRole: { left: 0, right: 0, unsplit: 0 },
  };

  for (var ti = 0; ti < tracks.length; ti++) {
    var track = tracks[ti];
    if (!track) continue;
    var role = track.role;
    if (!activeRole(role)) continue; // 不参与 / 未注册
    if (truthy(track.isPlayingTrack)) {
      // PRD 5.1.2 / 5.2.2：弹奏轨自身不能被指定为谱面轨
      issues.push({ type: 'playing_track_role', trackIndex: ti, trackName: track.name || '' });
      continue;
    }
    stats.tracksActive++;
    var clips = track.clips || [];
    for (var ci = 0; ci < clips.length; ci++) {
      var clip = clips[ci];
      if (!clip) continue;
      stats.clipsTotal++;
      var trackKey = (track.key !== undefined && track.key !== null) ? String(track.key) : String(ti);
      var clipKey = (clip.key !== undefined && clip.key !== null) ? String(clip.key) : String(ci);
      unfoldClip(clip, {
        trackIndex: ti,
        trackName: track.name || '',
        trackKey: trackKey,
        clipKey: clipKey,
        role: role,
      }, targets, stats);
    }
  }

  targets.sort(function (a, b) {
    if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });

  return { targets: targets, counts: stats, issues: issues };
}

function countTargetsByRole(targets, role) {
  var n = 0;
  for (var i = 0; i < targets.length; i++) if (targets[i].role === role) n++;
  return n;
}

// 只保留当前手部模式可见的角色（用于瀑布/判定候选）
function filterVisibleTargets(targets, policy) {
  var out = [];
  for (var i = 0; i < targets.length; i++) {
    if (policy.visibleRoles.indexOf(targets[i].role) >= 0) out.push(targets[i]);
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildArrangementTargets: buildArrangementTargets,
    unfoldClip: unfoldClip,
    countTargetsByRole: countTargetsByRole,
    filterVisibleTargets: filterVisibleTargets,
  };
}


/* ===== scheduler.js ===== */
'use strict';

/*
 * 示范/伴弹调度器（纯逻辑，无 Max 依赖）。
 *
 * 时间坐标只用 Live Arrangement 拍位；由调用方每次轮询传入 Transport 拍位快照。
 * 负责：
 *  - 正常前进时按目标 onset 触发、到 endBeat 释放
 *  - 策略/角色切换、谱面同步时释放不再允许或已变化的活动示范音
 *  - 播放开始/暂停/停止/Arrangement loop 折返/定位时的释放与“不追补、不重触发长音”
 *  - 所有生成/释放都经 MidiArbiter，遵守方案 B 来源计数
 *
 * 性能：目标数组按引用缓存排序索引；每 tick 用二分定位起音区间，不再全量建 Map/扫描。
 */

var SCHED_EPS = 1e-9;

function schedNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function schedBool(v) {
  return v === true || v === 1 || v === '1';
}

function schedIsArrangementLoop(transport) {
  if (!transport || !schedBool(transport.loop)) return null;
  var start = schedNum(transport.loopStart, NaN);
  var end = schedNum(transport.loopEnd, NaN);
  if (!isFinite(start) || !isFinite(end) || !(end - start > SCHED_EPS)) return null;
  return { start: start, end: end };
}

function DemoScheduler(arbiter, options) {
  options = options || {};
  this.arbiter = arbiter;
  this.channel = (options.channel !== undefined) ? (options.channel & 0x0F) : 0;
  this.active = new Map(); // targetId -> voice
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this.hasSample = false;

  // 目标缓存（按 targets 数组引用失效）
  this._targetsRef = null;
  this._sorted = [];
  this._targetIndex = null; // id -> target，仅活动声部非空时按需构建

  this.stats = {
    triggered: 0,
    released: 0,
    skippedShort: 0,
    discontinuities: 0,
    wraps: 0,
    locates: 0,
  };
}

DemoScheduler.prototype._prepareTargets = function (targets) {
  if (this._targetsRef === targets) return;
  this._targetsRef = targets;
  this._targetIndex = null;
  var arr = targets.slice();
  arr.sort(function (a, b) {
    if (!a || !b) return 0;
    if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    var ai = String(a.id), bi = String(b.id);
    return ai < bi ? -1 : (ai > bi ? 1 : 0);
  });
  this._sorted = arr;
};

DemoScheduler.prototype._getTargetIndex = function () {
  if (this._targetIndex) return this._targetIndex;
  var map = new Map();
  for (var i = 0; i < this._sorted.length; i++) {
    var t = this._sorted[i];
    if (t) map.set(t.id, t);
  }
  this._targetIndex = map;
  return map;
};

DemoScheduler.prototype._lowerBound = function (onsetBeat) {
  var a = this._sorted;
  var lo = 0, hi = a.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (a[mid].onsetBeat < onsetBeat - 1e-12) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

DemoScheduler.prototype._releaseVoice = function (voice, out, events, reason) {
  if (!this.active.has(voice.targetId)) return;
  this.active.delete(voice.targetId);
  var bytes = this.arbiter.demoNoteOff(this.channel, voice.pitch);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  events.push({
    type: 'off',
    reason: reason || 'end',
    targetId: voice.targetId,
    pitch: voice.pitch,
    role: voice.role,
    beat: voice.endBeat,
  });
  this.stats.released++;
};

DemoScheduler.prototype._releaseAll = function (out, events, reason) {
  var voices = Array.from(this.active.values());
  voices.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);
  });
  for (var i = 0; i < voices.length; i++) this._releaseVoice(voices[i], out, events, reason);
};

DemoScheduler.prototype._trigger = function (target, out, events, nowBeat, skipEnded) {
  if (this.active.has(target.id)) return false;
  if (skipEnded && target.endBeat <= nowBeat + SCHED_EPS) {
    this.stats.skippedShort++;
    return false;
  }
  var bytes = this.arbiter.demoNoteOn(this.channel, target.pitch, target.velocity);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  var voice = {
    targetId: target.id,
    role: target.role,
    pitch: target.pitch,
    onsetBeat: target.onsetBeat,
    endBeat: target.endBeat,
    velocity: target.velocity,
  };
  this.active.set(target.id, voice);
  events.push({
    type: 'on',
    targetId: target.id,
    pitch: target.pitch,
    role: target.role,
    beat: target.onsetBeat,
    endBeat: target.endBeat,
  });
  this.stats.triggered++;
  return true;
};

/*
 * 与最新谱面索引/策略同步活动示范：
 *  - 目标消失、角色不再允许、音高或起音被改动 → 立即释放该活动音（不保留幽灵音）
 *  - 仅时值变化且 id/音高/起音一致 → 更新结束拍；若已过新结束拍则释放
 *  - 新目标不追补已经越过的起音（不在这里触发）
 */
DemoScheduler.prototype._syncActive = function (allowedRoleSet, beat, out, events) {
  if (this.active.size === 0) return;
  var targetsById = this._getTargetIndex();
  var voices = Array.from(this.active.values());
  for (var i = 0; i < voices.length; i++) {
    var v = voices[i];
    var t = targetsById.get(v.targetId);
    if (!t || !allowedRoleSet[t.role] || t.pitch !== v.pitch
        || Math.abs(t.onsetBeat - v.onsetBeat) > 1e-6) {
      this._releaseVoice(v, out, events, 'sync');
      continue;
    }
    v.role = t.role;
    v.velocity = t.velocity;
    v.endBeat = t.endBeat;
    if (v.endBeat <= beat + SCHED_EPS) {
      this._releaseVoice(v, out, events, 'end');
    }
  }
};

/*
 * 处理一次轮询。
 * transport: { beat, bpm, playing, wallMs, loop, loopStart, loopEnd }
 * targets:   当前只读目标索引（数组）
 * allowedRoles: 允许设备自动演奏的角色数组（策略的 autoRoles；空数组=停止自动演奏）
 * 返回 { bytes: [midi bytes...], events: [...], discontinuity, jumpKind }
 */
DemoScheduler.prototype.update = function (transport, targets, allowedRoles) {
  var out = [];
  var events = [];
  var beat = schedNum(transport && transport.beat, 0);
  var bpm = schedNum(transport && transport.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var wallMs = schedNum(transport && transport.wallMs, 0);
  var playing = schedBool(transport && transport.playing);
  targets = targets || [];
  allowedRoles = allowedRoles || [];

  // 停止/暂停：释放全部示范活动音，现场输入由 core 继续转发；不触碰目标索引
  if (!playing) {
    if (this.wasPlaying || this.active.size > 0) {
      this._releaseAll(out, events, 'stop');
    }
    this.prevBeat = beat;
    this.prevWallMs = wallMs;
    this.wasPlaying = false;
    this.hasSample = true;
    return { bytes: out, events: events, discontinuity: false, jumpKind: null };
  }

  this._prepareTargets(targets);

  var allowedRoleSet = {};
  for (var r = 0; r < allowedRoles.length; r++) allowedRoleSet[allowedRoles[r]] = true;

  // 先按最新策略/谱面释放不再允许或已变化的示范音
  this._syncActive(allowedRoleSet, beat, out, events);

  var loop = schedIsArrangementLoop(transport);
  var discontinuity = false;
  var jumpKind = null;
  var lowerBound = beat;
  var upperBound = beat;
  var expectedAdvance = 0;

  if (!this.hasSample) {
    // 设备首次看到播放：只允许恰好位于当前位置的起音
    discontinuity = true;
    jumpKind = 'start';
    lowerBound = beat;
    if (this.active.size > 0) this._releaseAll(out, events, 'start');
  } else if (!this.wasPlaying) {
    // 从停止/暂停恢复：区分原位恢复与换位置起播
    expectedAdvance = Math.max(0, wallMs - (this.prevWallMs === null ? wallMs : this.prevWallMs)) * bpm / 60000;
    discontinuity = true;
    jumpKind = 'resume';
    if (this.prevBeat !== null && Math.abs(beat - this.prevBeat) <= expectedAdvance + 0.02) {
      // 位置基本未变：原位恢复，含恰好等于暂停位置的起音
      lowerBound = this.prevBeat;
    } else {
      // 停止期间被定位/换位置，或失联后重同步：以实际起播位置为准，不追补旧的过去起音
      lowerBound = beat - expectedAdvance - 1e-6;
      if (this.prevBeat === null) lowerBound = beat;
    }
    if (this.active.size > 0) this._releaseAll(out, events, 'resume');
  } else {
    expectedAdvance = Math.max(0, wallMs - this.prevWallMs) * bpm / 60000;
    var delta = beat - this.prevBeat;
    var wrapTolerance = Math.max(expectedAdvance * 1.5 + 0.06, 0.06);
    var isWrap = delta < -1e-9 && loop !== null
      && this.prevBeat >= loop.start - SCHED_EPS && this.prevBeat <= loop.end + 0.001
      && this.prevBeat >= loop.end - wrapTolerance
      && beat >= loop.start - 1e-6 && beat <= loop.start + wrapTolerance;

    if (isWrap) {
      // 真实 Arrangement loop 折返：释放上一轮全部示范音，再从循环左边界处理到当前拍位
      discontinuity = true;
      jumpKind = 'wrap';
      this.stats.wraps++;
      lowerBound = loop.start;
      upperBound = beat;
      this._releaseAll(out, events, 'wrap');
    } else if (delta < -1e-9) {
      // 非折返的后退（关闭循环时向后定位/跳转）：释放全部，不追补
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      this._releaseAll(out, events, 'locate');
    } else if (delta > expectedAdvance * 1.5 + 0.05) {
      // 播放中向前定位/跳转：释放全部活动音，不追补已越过的起音
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      this._releaseAll(out, events, 'locate');
    }
  }

  if (discontinuity) {
    this.stats.discontinuities++;
    // 区间 [lowerBound, upperBound] 内、且尚未结束的起音触发（按排序索引）
    var startI = this._lowerBound(lowerBound - 1e-6);
    for (var k = startI; k < this._sorted.length; k++) {
      var tg = this._sorted[k];
      if (!tg) continue;
      if (tg.onsetBeat > upperBound + 1e-6) break;
      if (!allowedRoleSet[tg.role]) continue;
      if (tg.onsetBeat < lowerBound - 1e-6) continue;
      // 循环有效区为 [loopStart, loopEnd)；折返时不处理循环右边界及之外的起音
      if (jumpKind === 'wrap' && loop && tg.onsetBeat >= loop.end - SCHED_EPS) continue;
      if (tg.endBeat <= beat + SCHED_EPS) {
        this.stats.skippedShort++;
        continue;
      }
      this._trigger(tg, out, events, beat, true);
    }
  } else {
    // 正常前进：合并按拍排序的“到达结束拍释放”和“区间内起音触发”
    var due = [];
    this.active.forEach(function (v) {
      if (v.endBeat <= beat + SCHED_EPS) {
        due.push({ kind: 'release', beat: v.endBeat, voice: v, order: 0 });
      }
    });
    var startN = this._lowerBound(this.prevBeat);
    for (var k2 = startN; k2 < this._sorted.length; k2++) {
      var tgt = this._sorted[k2];
      if (!tgt) continue;
      if (tgt.onsetBeat > beat + SCHED_EPS) break;
      if (tgt.onsetBeat <= this.prevBeat + SCHED_EPS) continue;
      if (!allowedRoleSet[tgt.role]) continue;
      if (loop && tgt.onsetBeat >= loop.end - SCHED_EPS) continue; // 循环右边界开区间
      due.push({ kind: 'onset', beat: tgt.onsetBeat, target: tgt, order: 1 });
    }
    due.sort(function (a, b) {
      if (a.beat !== b.beat) return a.beat - b.beat;
      if (a.order !== b.order) return a.order - b.order;
      if (a.kind === 'onset' && b.kind === 'onset') {
        if (a.target.pitch !== b.target.pitch) return a.target.pitch - b.target.pitch;
        return a.target.id < b.target.id ? -1 : (a.target.id > b.target.id ? 1 : 0);
      }
      if (a.kind === 'release' && b.kind === 'release') {
        if (a.voice.pitch !== b.voice.pitch) return a.voice.pitch - b.voice.pitch;
        return a.voice.targetId < b.voice.targetId ? -1 : (a.voice.targetId > b.voice.targetId ? 1 : 0);
      }
      return 0;
    });
    for (var d = 0; d < due.length; d++) {
      var ev = due[d];
      if (ev.kind === 'release') {
        // 可能已在 sync/前面事件中被移除；_releaseVoice 自带存在性检查
        this._releaseVoice(ev.voice, out, events, 'end');
      } else {
        this._trigger(ev.target, out, events, beat, false);
      }
    }
    // 若某个起音后的目标在同一次轮询内已经结束（极短音或大 tick 间隔），立即释放
    if (this.active.size > 0) {
      var ended = [];
      this.active.forEach(function (v2) {
        if (v2.endBeat <= beat + SCHED_EPS) ended.push(v2);
      });
      for (var e = 0; e < ended.length; e++) this._releaseVoice(ended[e], out, events, 'end');
    }
  }

  this.prevBeat = beat;
  this.prevWallMs = wallMs;
  this.wasPlaying = true;
  this.hasSample = true;
  return {
    bytes: out,
    events: events,
    discontinuity: discontinuity,
    jumpKind: discontinuity ? jumpKind : null,
  };
};

// 释放全部示范活动音（用于 panic/策略停止；不改变 transport 跟踪状态）
DemoScheduler.prototype.releaseAllNow = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'manual');
  return { bytes: out, events: events };
};

// Transport 失效：释放全部示范音并丢弃播放位置连续性；恢复后从当前位置起音，不追补失联期间事件
DemoScheduler.prototype.transportLost = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'transport_lost');
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this.hasSample = true;
  return { bytes: out, events: events };
};

DemoScheduler.prototype.getActiveVoices = function () {
  return Array.from(this.active.values());
};

// 仅在外部已完成统一清理（如 panic）时丢弃活动表，不额外发 Note Off
DemoScheduler.prototype.clearActive = function () {
  this.active.clear();
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DemoScheduler: DemoScheduler };
}


/* ===== judge.js ===== */
'use strict';

/*
 * 命中 / 早晚判定（纯逻辑，PRD 5.4）。
 *
 * 规则：
 *  - 只在 Live 播放中由调用方评估；暂停/停止不调用或传 playing:false
 *  - 候选只包含当前手部模式显示的目标（filterVisibleTargets 之后）
 *  - 同音高取时间上最近的目标起音；比较前应用延迟校准：
 *        偏差(ms) = (现场起音拍位 − 目标起音拍位) × 60000 / BPM − 校准值
 *    校准值正值 = 现场起音听起来比目标偏晚
 *  - |偏差| ≤ hitMs：命中；hitMs < |偏差| ≤ earlyLateMs：偏早/偏晚；
 *    |偏差| > earlyLateMs 或无对应目标：none（不判错、不扣分）
 *  - 每个目标出现最多命中一次；early/late 不消耗目标
 */

var JUDGE_EPS = 1e-9;

function jNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function Judge() {
  this.hitIds = new Set();
}

Judge.prototype.reset = function () {
  this.hitIds.clear();
};

Judge.prototype.evaluate = function (input) {
  if (!input || input.playing === false) return { kind: 'none' };
  var pitch = jNum(input.pitch, NaN);
  var liveBeat = jNum(input.liveBeat, NaN);
  if (!isFinite(pitch) || !isFinite(liveBeat)) return { kind: 'none' };
  var bpm = jNum(input.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var hitMs = Math.max(0, jNum(input.hitMs, 40));
  var earlyLateMs = Math.max(0, jNum(input.earlyLateMs, 150));
  var calibrationMs = jNum(input.calibrationMs, 0);
  var targets = input.targets || [];

  var best = null;
  var bestAbs = Infinity;
  var bestDelta = 0;
  var bestMeasured = 0;
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (!t || t.pitch !== pitch) continue;
    if (this.hitIds.has(t.id)) continue;
    var measured = (liveBeat - t.onsetBeat) * 60000 / bpm;
    var adjusted = measured - calibrationMs;
    var abs = Math.abs(adjusted);
    if (abs < bestAbs - 1e-12 || (Math.abs(abs - bestAbs) <= 1e-12 && best && t.id < best.id)) {
      best = t;
      bestAbs = abs;
      bestDelta = adjusted;
      bestMeasured = measured;
    }
  }

  if (!best) return { kind: 'none' };
  if (bestAbs <= hitMs + JUDGE_EPS) {
    this.hitIds.add(best.id);
    return {
      kind: 'hit',
      targetId: best.id,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
  }
  if (bestAbs <= earlyLateMs + JUDGE_EPS) {
    return {
      kind: bestDelta < 0 ? 'early' : 'late',
      targetId: best.id,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
  }
  return { kind: 'none' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Judge: Judge };
}


/* ===== practice-engine.js ===== */
'use strict';

/*
 * PracticeEngine：把纯逻辑模块（解析器、来源仲裁、手部策略、谱面索引、
 * 示范调度、判定）编排为一台设备的内存状态机。
 * 不依赖 Max / LiveAPI，可在 Node 中完整测试；max-core.js 只负责 I/O 与 LOM 读取。
 */

// 在 Node 单测中按 CommonJS 取依赖；在 Max v8 拼接包里直接引用同作用域声明。
var __PRACTICE_ENGINE_NODE_DEPS__ = null;


function PracticeEngine(options) {
  options = options || {};
  var D = __PRACTICE_ENGINE_NODE_DEPS__ || {
    normalizeSettings: normalizeSettings,
    computePolicy: computePolicy,
    MidiArbiter: MidiArbiter,
    MidiStreamParser: MidiStreamParser,
    isNoteAttack: isNoteAttack,
    isNoteRelease: isNoteRelease,
    DemoScheduler: DemoScheduler,
    Judge: Judge,
    buildArrangementTargets: buildArrangementTargets,
    countTargetsByRole: countTargetsByRole,
  };
  this._D = D;
  this.settings = D.normalizeSettings(options.settings || {});
  this.policy = D.computePolicy(this.settings);
  this.arbiter = new D.MidiArbiter();
  this.parser = new D.MidiStreamParser();
  this.scheduler = new D.DemoScheduler(this.arbiter, { channel: 0 });
  this.judge = new D.Judge();
  this.index = { targets: [], counts: null, issues: [] };
  this.visibleTargets = [];
  this.hiddenUnsplit = 0;
  this.transport = { beat: 0, bpm: 120, playing: false, wallMs: 0, loop: false, loopStart: 0, loopEnd: 0 };
  this.receivedLive = false;
  this.lastJudgment = { kind: 'none' };
  this.autoSuspended = false;
  this.suspendReason = '';
  this.stats = {
    liveNoteOn: 0,
    liveNoteOff: 0,
    cc: 0,
    other: 0,
    demoOn: 0,
    demoOff: 0,
    hits: 0,
    early: 0,
    late: 0,
    suspended: 0,
  };
}

PracticeEngine.prototype.setSettings = function (partial) {
  var merged = Object.assign({}, this.settings, partial || {});
  this.settings = this._D.normalizeSettings(merged);
  this.policy = this._D.computePolicy(this.settings);
  if (!this.settings.feedbackOn) this.lastJudgment = { kind: 'none' };
  this._refreshDerived();
  return this.policy;
};

PracticeEngine.prototype.getSettings = function () {
  return Object.assign({}, this.settings);
};

PracticeEngine.prototype.getPolicy = function () {
  return this.policy;
};

PracticeEngine.prototype.setArrangementSnapshot = function (snapshot) {
  this.snapshot = snapshot;
  this.index = this._D.buildArrangementTargets(snapshot);
  this._refreshDerived();
  return this.index;
};

PracticeEngine.prototype._refreshDerived = function () {
  this.visibleTargets = [];
  for (var i = 0; i < this.index.targets.length; i++) {
    var t = this.index.targets[i];
    if (this.policy.visibleRoles.indexOf(t.role) >= 0) this.visibleTargets.push(t);
  }
  this.hiddenUnsplit = (this.policy.hiddenRoles.indexOf('unsplit') >= 0)
    ? this._D.countTargetsByRole(this.index.targets, 'unsplit')
    : 0;
};

// 每次轮询推进示范调度；返回要写入 midiout 的字节数组
PracticeEngine.prototype.tick = function (transport) {
  var tr = transport || {};
  var beat = Number(tr.beat);
  if (!isFinite(beat)) beat = this.transport.beat;
  var bpm = Number(tr.bpm);
  if (!(bpm > 0)) bpm = this.transport.bpm || 120;
  var wallMs = Number(tr.wallMs);
  if (!isFinite(wallMs)) wallMs = this.transport.wallMs;
  this.transport = {
    beat: beat,
    bpm: bpm,
    playing: !!tr.playing,
    wallMs: wallMs,
    loop: !!tr.loop,
    loopStart: Number(tr.loopStart) || 0,
    loopEnd: Number(tr.loopEnd) || 0,
  };
  // 谱面读取持续失败等导致自动演奏暂停时，仍跟踪 transport 但不生成新示范音
  var roles = this.autoSuspended ? [] : this.policy.autoRoles;
  var res = this.scheduler.update(this.transport, this.index.targets, roles);
  if (res.discontinuity || !this.transport.playing) {
    this.judge.reset();
    this.lastJudgment = { kind: 'none' };
  }
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'on') this.stats.demoOn++;
    else this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.handleLiveByte = function (byte) {
  var out = [];
  var events = this.parser.feed(byte);
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    var bytes;
    if (this._D.isNoteAttack(ev)) {
      this.stats.liveNoteOn++;
      this.receivedLive = true;
      bytes = this.arbiter.liveNoteOn(ev.channel, ev.note, ev.velocity, ev.bytes);
      this._evaluateLiveAttack(ev);
    } else if (this._D.isNoteRelease(ev)) {
      this.stats.liveNoteOff++;
      bytes = this.arbiter.liveNoteRelease(ev.channel, ev.note, ev.bytes);
    } else if (ev.type === 'cc') {
      this.stats.cc++;
      bytes = ev.bytes;
    } else {
      this.stats.other++;
      bytes = ev.bytes;
    }
    if (!bytes) continue;
    for (var j = 0; j < bytes.length; j++) out.push(bytes[j]);
  }
  return out;
};

PracticeEngine.prototype.handleLiveBytes = function (bytes) {
  var out = [];
  for (var i = 0; i < bytes.length; i++) {
    var part = this.handleLiveByte(bytes[i]);
    for (var j = 0; j < part.length; j++) out.push(part[j]);
  }
  return out;
};

PracticeEngine.prototype._evaluateLiveAttack = function (ev) {
  if (!this.settings.feedbackOn || !this.transport.playing || this.autoSuspended) {
    this.lastJudgment = { kind: 'none' };
    return;
  }
  // 有效判定候选受 Arrangement loop 左闭右开区间约束（评审 CR-11）
  var tr = this.transport;
  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > 1e-9;
  var candidates = [];
  for (var i = 0; i < this.visibleTargets.length; i++) {
    var t = this.visibleTargets[i];
    if (loopOn) {
      if (tr.beat >= tr.loopStart - 1e-9) {
        if (!(t.onsetBeat >= tr.loopStart - 1e-9 && t.onsetBeat < tr.loopEnd - 1e-9)) continue;
      } else if (t.onsetBeat >= tr.loopEnd - 1e-9) {
        continue; // 播放头在循环前：循环右边界及之后的目标在本轮不会播放
      }
    }
    candidates.push(t);
  }
  var result = this.judge.evaluate({
    pitch: ev.note,
    liveBeat: this.transport.beat,
    bpm: this.transport.bpm,
    hitMs: this.settings.hitMs,
    earlyLateMs: this.settings.earlyLateMs,
    calibrationMs: this.settings.calibrationMs,
    targets: candidates,
    playing: true,
  });
  this.lastJudgment = result;
  if (result.kind === 'hit') this.stats.hits++;
  else if (result.kind === 'early') this.stats.early++;
  else if (result.kind === 'late') this.stats.late++;
};

// Transport 失联：释放示范活动音并丢弃位置连续性；现场输入不影响，恢复后不追补（CR-03）
PracticeEngine.prototype.transportLost = function (reason) {
  var res = this.scheduler.transportLost(reason || 'transport_lost');
  this.judge.reset();
  this.lastJudgment = { kind: 'none' };
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

// 谱面持续不可用时停止自动演奏（释放示范、保护现场按住的音），恢复后显式恢复（CR-09）
PracticeEngine.prototype.suspendAutomation = function (reason) {
  if (this.autoSuspended) return [];
  this.autoSuspended = true;
  this.suspendReason = reason || 'suspended';
  this.stats.suspended++;
  var res = this.scheduler.releaseAllNow(this.suspendReason);
  this.judge.reset();
  this.lastJudgment = { kind: 'none' };
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.resumeAutomation = function () {
  if (!this.autoSuspended) return;
  this.autoSuspended = false;
  this.suspendReason = '';
  this.judge.reset();
};

// panic：停止全部示范并清亮键；不影响 Live 播放与后续现场转发
PracticeEngine.prototype.panic = function () {
  // “停止示范并清亮键”：同时关闭示范与伴弹，直到用户主动重新打开（评审 CR-07）
  this.setSettings({ demoOn: false, accompanyOn: false });
  this.scheduler.clearActive();
  this.judge.reset();
  this.lastJudgment = { kind: 'none' };
  var offs = this.arbiter.panic();
  var out = [];
  for (var i = 0; i < offs.length; i++) {
    for (var j = 0; j < offs[i].length; j++) out.push(offs[i][j]);
  }
  return out;
};

PracticeEngine.prototype.getActiveDemoVoices = function () {
  return this.scheduler.getActiveVoices();
};

PracticeEngine.prototype.getLivePitches = function () {
  return this.arbiter.getLivePitches();
};

/*
 * 状态提示（PRD 5.3.9）。优先级：
 * 弹奏轨被误设为谱面轨 > 未配置任何谱面轨 > 配置了但总目标为 0 > 待确认问题
 * > 单手模式隐藏未分手目标（带数量） > 尚无现场输入 > 正常。
 * 每类返回一条可执行的下一步提示。
 */
PracticeEngine.prototype.getStatus = function () {
  var issues = this.index.issues || [];
  for (var i = 0; i < issues.length; i++) {
    if (issues[i].type === 'playing_track_role') {
      return { code: 'playing_track_role', text: '弹奏轨不能作为谱面轨：请在设置里把它的角色改为“不参与”，谱面放到其它轨。' };
    }
  }
  var counts = this.index.counts;
  if (!this.snapshot || !counts || counts.tracksActive === 0) {
    return { code: 'no_tracks', text: '还没有谱面轨：在设置里把放有谱面 clips 的 MIDI 轨指定为左手谱 / 右手谱 / 未分手谱。' };
  }
  if (counts.targets === 0) {
    return { code: 'no_targets', text: '已配置谱面轨，但 Arrangement 里没有可用的 MIDI 目标：请放入或编辑 clips。' };
  }
  if (issues.length > 0) {
    return { code: 'track_issue', text: '有谱面轨无法可靠对应，请在设置里确认其角色。' };
  }
  if (this.hiddenUnsplit > 0) {
    return { code: 'hidden_unsplit', count: this.hiddenUnsplit, text: '单手模式隐藏了 ' + this.hiddenUnsplit + ' 个未分手目标：请先在 Live 里把它们分到左手/右手轨，或切回双手模式。' };
  }
  if (this.visibleTargets.length === 0) {
    return { code: 'no_visible_targets', text: '当前手部模式下没有可显示的目标：检查谱面轨角色，或切回双手模式。' };
  }
  if (!this.receivedLive) {
    return { code: 'no_input', text: '还没有收到现场输入：确认弹奏轨输入接 ASM49 并能监听。' };
  }
  return { code: 'ok', text: '' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PracticeEngine: PracticeEngine };
}


/* ===== view-model.js ===== */
'use strict';

/*
 * 练琴窗纯视图模型（M1）：键盘几何、瀑布音块、循环预览、越界提示。
 * 不依赖 Max/mgraphics，输出可直接绘制的坐标与标签；v8ui 只负责画。
 *
 * 坐标约定（mgraphics 同向）：原点左上，x 向右，y 向下。
 * 瀑布纵轴以四分音符拍为单位：拍位越大越靠上（未来在上方），
 * 音块下沿 = 起音，上沿 = 结束时值；判定线 = 键盘上沿。
 */

var PRACTICE_LOW_KEY = 36;   // C2
var PRACTICE_HIGH_KEY = 84;  // C6
var WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];
var BLACK_PCS = [1, 3, 6, 8, 10];
var PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function vmNoteName(pitch) {
  var p = Math.max(0, Math.min(127, Math.round(pitch)));
  return PITCH_NAMES[p % 12] + (Math.floor(p / 12) - 1);
}

function isBlackKey(pitch) {
  return BLACK_PCS.indexOf(((pitch % 12) + 12) % 12) >= 0;
}

function roleGlyph(role) {
  if (role === 'left') return 'L';
  if (role === 'right') return 'R';
  return '';
}

/*
 * 49 键 C2–C6 键盘几何。
 * 返回 { whiteKeys, blackKeys, keysByPitch, totalWhites, totalBlacks }
 */
function buildKeyboardLayout(x, y, width, height) {
  var low = PRACTICE_LOW_KEY;
  var high = PRACTICE_HIGH_KEY;
  var whitePitches = [];
  for (var p = low; p <= high; p++) {
    if (!isBlackKey(p)) whitePitches.push(p);
  }
  var unit = width / whitePitches.length;
  var blackW = unit * 0.62;
  var blackH = height * 0.62;
  var whiteKeys = [];
  var blackKeys = [];
  var keysByPitch = {};
  var whiteIndexBefore = 0;
  for (var pp = low; pp <= high; pp++) {
    if (!isBlackKey(pp)) {
      var wk = {
        pitch: pp, name: vmNoteName(pp), black: false,
        x: x + whiteIndexBefore * unit, y: y, w: unit, h: height, whiteIndex: whiteIndexBefore,
      };
      whiteKeys.push(wk);
      keysByPitch[pp] = wk;
      whiteIndexBefore++;
    } else {
      var bk = {
        pitch: pp, name: vmNoteName(pp), black: true,
        x: x + whiteIndexBefore * unit - blackW / 2, y: y, w: blackW, h: blackH,
        whiteIndex: whiteIndexBefore,
      };
      blackKeys.push(bk);
      keysByPitch[pp] = bk;
    }
  }
  return {
    x: x, y: y, width: width, height: height,
    unit: unit, whiteKeys: whiteKeys, blackKeys: blackKeys, keysByPitch: keysByPitch,
    totalWhites: whiteKeys.length, totalBlacks: blackKeys.length,
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function vmTruthy(v) {
  return v === true || v === 1 || v === '1';
}

/*
 * 生成显示用目标出现（含循环预览的视觉重复副本；副本只用于显示，不产生事件）。
 * loop: { enabled, start, end }
 */
function buildDisplayOccurrences(targets, currentBeat, previewBeats, loop) {
  var out = [];
  var previewEnd = currentBeat + previewBeats;
  var loopOn = !!(loop && vmTruthy(loop.enabled) && loop.end - loop.start > 1e-9
    && currentBeat >= loop.start - 1e-9 && currentBeat < loop.end - 1e-9);
  var i, t;
  if (!loopOn) {
    for (i = 0; i < targets.length; i++) {
      t = targets[i];
      if (!t) continue;
      out.push({
        id: t.id, visualId: t.id, pitch: t.pitch, role: t.role,
        velocity: t.velocity, onsetBeat: t.onsetBeat, endBeat: t.endBeat,
        roundIndex: 0, isPreviewCopy: false,
      });
    }
    return { occurrences: out, loopActive: false, loopMarkers: [], loopInfo: null };
  }

  var loopStart = loop.start;
  var loopEnd = loop.end;
  var len = loopEnd - loopStart;
  var maxRounds = Math.min(64, Math.ceil(previewBeats / len) + 1);
  var markers = [];
  for (var k = 0; k <= maxRounds; k++) {
    var boundary = loopEnd + k * len;
    if (boundary >= currentBeat - 1e-9 && boundary <= previewEnd + 1e-9) {
      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });
    }
  }
  for (i = 0; i < targets.length; i++) {
    t = targets[i];
    if (!t) continue;
    if (t.onsetBeat < loopStart - 1e-9 || t.onsetBeat >= loopEnd - 1e-9) continue;
    var baseEnd = Math.min(t.endBeat, loopEnd); // 跨右边界在循环边界裁断
    if (!(baseEnd > t.onsetBeat + 1e-9)) continue;
    for (var r = 0; r < maxRounds; r++) {
      var vOnset = t.onsetBeat + r * len;
      var vEnd = baseEnd + r * len;
      if (vEnd <= currentBeat + 1e-9) continue; // 已结束的过去轮次不显示
      if (vOnset >= previewEnd - 1e-9) break;   // 后续轮次更远，跳出
      out.push({
        id: t.id,
        visualId: r === 0 ? t.id : (t.id + '@r' + r),
        pitch: t.pitch, role: t.role, velocity: t.velocity,
        onsetBeat: vOnset, endBeat: vEnd,
        roundIndex: r, isPreviewCopy: r > 0,
        baseOnsetBeat: t.onsetBeat, baseEndBeat: baseEnd,
      });
    }
  }
  return {
    occurrences: out, loopActive: true, loopMarkers: markers,
    loopInfo: { start: loopStart, end: loopEnd, length: len },
  };
}

/*
 * 构建练琴窗练习区（瀑布 + 键盘）视图。
 *
 * input: {
 *   x, y, width, height,          // 练习区外框（不含窗口自绘标题/状态栏）
 *   currentBeat, previewBeats,    // 当前拍位、预览拍数（4/8/16）
 *   targets,                      // 当前手部模式可见的目标出现列表
 *   loop: {enabled,start,end},    // Live Arrangement loop 状态
 *   livePitches: [60,64]          // 现场仍按住的音高（实按层；不含示范）
 * }
 *
 * 返回视图状态，供 v8ui paint() 直接绘制。
 */
function buildPracticeView(input) {
  var x = Number(input.x) || 0;
  var y = Number(input.y) || 0;
  var width = Math.max(1, Number(input.width) || 1);
  var height = Math.max(1, Number(input.height) || 1);
  var currentBeat = Number(input.currentBeat);
  if (!isFinite(currentBeat)) currentBeat = 0;
  var previewBeats = Number(input.previewBeats);
  if (!(previewBeats > 0)) previewBeats = 8;
  var targets = input.targets || [];
  var liveSet = {};
  var liveList = input.livePitches || [];
  for (var li = 0; li < liveList.length; li++) liveSet[liveList[li]] = true;

  var keyboardHeight = Math.round(clamp(height * 0.24, 96, 196));
  var keyboardY = y + height - keyboardHeight;
  var waterfallTop = y;
  var judgementY = keyboardY;
  var waterfallHeight = Math.max(1, judgementY - waterfallTop);
  var ppb = waterfallHeight / previewBeats; // 每拍像素

  var keyboard = buildKeyboardLayout(x, keyboardY, width, keyboardHeight);
  // 按键状态附加：live 实按层、以及可见目标出现过的角色（描边用）
  var keyTargetRoles = {};
  for (var kp in keyboard.keysByPitch) {
    if (!Object.prototype.hasOwnProperty.call(keyboard.keysByPitch, kp)) continue;
    var key = keyboard.keysByPitch[kp];
    var pitchNum = key.pitch;
    key.live = !!liveSet[pitchNum];
    key.targetRoles = [];
    keyTargetRoles[pitchNum] = [];
  }

  var disp = buildDisplayOccurrences(targets, currentBeat, previewBeats, input.loop || null);
  var occurrences = disp.occurrences;
  var blocks = [];
  var outOfRange = {};
  for (var i = 0; i < occurrences.length; i++) {
    var occ = occurrences[i];
    var keyRect = keyboard.keysByPitch[occ.pitch];
    // 拍位视窗裁剪：已结束或还没进入预览窗口的目标不显示
    if (occ.endBeat <= currentBeat + 1e-9) continue;
    if (occ.onsetBeat >= currentBeat + previewBeats - 1e-9) continue;
    if (!keyRect) {
      // 超出 C2–C6：仅记录方向和音名提示（同样受可见拍位窗口约束）
      var direction = occ.pitch < PRACTICE_LOW_KEY ? 'below' : 'above';
      var hintKey = direction + ':' + occ.pitch;
      if (!outOfRange[hintKey]) {
        outOfRange[hintKey] = {
          pitch: occ.pitch, name: vmNoteName(occ.pitch), direction: direction,
          role: occ.role, onsetBeat: occ.onsetBeat, isPreviewCopy: occ.isPreviewCopy,
        };
      }
      continue;
    }
    // 屏幕 y：起音下沿 = judgementY - (onset - currentBeat)*ppb；
    // 结束时值上沿 = judgementY - (end - currentBeat)*ppb（结束越晚越靠上）。
    var yBottom = judgementY - (occ.onsetBeat - currentBeat) * ppb;
    var yTop = judgementY - (occ.endBeat - currentBeat) * ppb;
    var drawTop = Math.max(yTop, waterfallTop);
    var drawBottom = Math.min(yBottom, judgementY);
    if (drawBottom - drawTop <= 0.25) continue; // 被视窗上/下沿裁没
    var inset = keyRect.black ? 1 : 1.5;
    blocks.push({
      id: occ.id, visualId: occ.visualId, pitch: occ.pitch, role: occ.role,
      velocity: occ.velocity,
      onsetBeat: occ.onsetBeat, endBeat: occ.endBeat,
      isPreviewCopy: occ.isPreviewCopy, roundIndex: occ.roundIndex,
      x: keyRect.x + inset, y: drawTop, w: Math.max(1, keyRect.w - inset * 2), h: drawBottom - drawTop,
      clippedTop: yTop < waterfallTop - 0.01,
      clippedBottom: yBottom > judgementY + 0.01,
      glyph: roleGlyph(occ.role),
      keyBlack: keyRect.black,
    });
    if (keyRect.targetRoles.indexOf(occ.role) < 0) keyRect.targetRoles.push(occ.role);
  }

  var loopMarkers = [];
  for (var m = 0; m < disp.loopMarkers.length; m++) {
    var lm = disp.loopMarkers[m];
    var my = judgementY - (lm.beat - currentBeat) * ppb;
    if (my < waterfallTop - 0.5 || my > judgementY + 0.5) continue;
    loopMarkers.push({ beat: lm.beat, nextBeat: lm.nextBeat, round: lm.round, y: clamp(my, waterfallTop, judgementY) });
  }

  var hintList = Object.keys(outOfRange).map(function (k) { return outOfRange[k]; });
  hintList.sort(function (a, b) {
    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;
    return a.pitch - b.pitch;
  });
  var belowHints = hintList.filter(function (h) { return h.direction === 'below'; });
  var aboveHints = hintList.filter(function (h) { return h.direction === 'above'; });

  return {
    bounds: { x: x, y: y, width: width, height: height },
    waterfall: { top: waterfallTop, bottom: judgementY, height: waterfallHeight, pixelsPerBeat: ppb },
    keyboard: keyboard,
    keyboardY: keyboardY,
    keyboardHeight: keyboardHeight,
    judgementY: judgementY,
    currentBeat: currentBeat,
    previewBeats: previewBeats,
    blocks: blocks,
    loopActive: disp.loopActive,
    loopInfo: disp.loopInfo,
    loopMarkers: loopMarkers,
    outOfRangeHints: hintList,
    outOfRangeBelow: belowHints,
    outOfRangeAbove: aboveHints,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PRACTICE_LOW_KEY: PRACTICE_LOW_KEY,
    PRACTICE_HIGH_KEY: PRACTICE_HIGH_KEY,
    noteName: vmNoteName,
    isBlackKey: isBlackKey,
    roleGlyph: roleGlyph,
    buildKeyboardLayout: buildKeyboardLayout,
    buildDisplayOccurrences: buildDisplayOccurrences,
    buildPracticeView: buildPracticeView,
  };
}


/* ===== lom-snapshot.js ===== */
'use strict';

/*
 * LOM → Arrangement 快照的只读适配层（纯逻辑）。
 *
 * 通过一个最小网关接口读取 Live，不直接依赖 LiveAPI，便于 Node 用假网关单测：
 *   gateway.getCount(path, child)       → number        子对象数量（失败应抛错）
 *   gateway.getNumber(path, prop)       → number        数值/bool 属性
 *   gateway.getString(path, prop)       → string        字符串属性
 *   gateway.getNotes(clipPath)          → note[]        音符数组；调用/解析失败必须抛错
 *   gateway.getObjectId(path)           → string|number|null 当前对象 id（仅作本次会话内身份）
 *   gateway.getOwnTrackPath()           → string        设备所在弹奏轨的路径
 *
 * 错误处理（评审 CR-09）：
 *  - 区分成功（complete=true，允许合法空谱）、部分失败与整体失败
 *  - readErrors 记录出错的 path / scope / 轨道或片段标识，不把读取失败当成空谱
 *  - 只读，不调用任何 setter / 写入函数
 *
 * 性能（评审 PERF-01）：
 *  - 只有角色为 left / right / unsplit 的轨道才枚举 clips；
 *  - 片段为静音或非 MIDI 时不读取音符；不参与轨道/伴奏轨不产生 get_notes_extended 调用。
 */

function toFiniteNumber(v, fallback) {
  var n = Number(Array.isArray(v) ? v[0] : v);
  return isFinite(n) ? n : fallback;
}

function toBoolNumber(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === true || v === 'true') return 1;
  if (v === false || v === 'false') return 0;
  var n = Number(v);
  return isFinite(n) ? (n ? 1 : 0) : 0;
}

function gatewayNum(gateway, path, prop, fallback) {
  try {
    return toFiniteNumber(gateway.getNumber(path, prop), fallback !== undefined ? fallback : 0);
  } catch (e) {
    return fallback !== undefined ? fallback : 0;
  }
}

function gatewayBool(gateway, path, prop, fallback) {
  try {
    return toBoolNumber(gateway.getNumber(path, prop));
  } catch (e) {
    return fallback ? 1 : 0;
  }
}

function gatewayStr(gateway, path, prop, fallback) {
  try {
    var v = gateway.getString(path, prop);
    if (Array.isArray(v)) v = v[0];
    if (v === undefined || v === null) return fallback || '';
    return String(v);
  } catch (e) {
    return fallback || '';
  }
}

/*
 * 会话内角色映射只认唯一对象 ID（track.key），绝不回退到名称或索引（评审 CR-06）。
 * roles 为 function 时由调用方显式解析（测试/特殊场景）；对象映射只在 roles[track.key] 查找。
 * 跨 Set 的身份恢复/缺失提示属于 M3，不在这里用名称或索引冒充 ID。
 */
function resolveRole(roles, info) {
  if (!roles) return 'none';
  if (typeof roles === 'function') {
    var r = roles(info);
    return (r === 'left' || r === 'right' || r === 'unsplit') ? r : 'none';
  }
  var key = info && info.key;
  if (key === undefined || key === null) return 'none';
  if (Object.prototype.hasOwnProperty.call(roles, key)) {
    var v = roles[key];
    if (v === 'left' || v === 'right' || v === 'unsplit') return v;
  }
  return 'none';
}

function readClipNotes(gateway, clipPath) {
  var notes = gateway.getNotes(clipPath); // 失败必须抛错，由调用方记录
  if (!Array.isArray(notes)) throw new Error('gateway.getNotes returned non-array');
  var out = [];
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    if (!n) continue;
    out.push({
      note_id: (n.note_id !== undefined && n.note_id !== null) ? n.note_id : ((n.id !== undefined) ? n.id : i),
      pitch: toFiniteNumber(n.pitch, NaN),
      start_time: toFiniteNumber(n.start_time !== undefined ? n.start_time : n.startTime, NaN),
      duration: toFiniteNumber(n.duration, NaN),
      velocity: toFiniteNumber(n.velocity, 100),
      mute: toBoolNumber(n.mute !== undefined ? n.mute : n.muted),
      probability: n.probability !== undefined ? toFiniteNumber(n.probability, 1) : 1,
      velocity_deviation: n.velocity_deviation !== undefined ? toFiniteNumber(n.velocity_deviation, 0) : 0,
      release_velocity: n.release_velocity !== undefined ? toFiniteNumber(n.release_velocity, 64) : 64,
    });
  }
  return out;
}

/*
 * 读取当前 Live Set 的只读谱面快照。
 * roles: 以会话对象 ID（track.key）为键的角色映射，或显式函数（测试用）。
 * 返回 { tracks, readErrors, complete, counts }
 */
function readArrangementSnapshot(gateway, roles) {
  var readErrors = [];
  var snapshot = {
    tracks: [], readErrors: readErrors, complete: false,
    counts: { tracks: 0, activeTracks: 0, skippedInactiveTracks: 0, clips: 0, notesReads: 0, notesSkippedMuted: 0, notesSkippedNonMidi: 0 },
  };
  var trackCount = 0;
  try {
    trackCount = toFiniteNumber(gateway.getCount('live_set', 'tracks'), 0);
  } catch (e) {
    readErrors.push({ path: 'live_set', scope: 'tracks', error: String((e && e.message) || e) });
    return snapshot;
  }
  snapshot.counts.tracks = trackCount;
  var ownPath = '';
  try { ownPath = String(gateway.getOwnTrackPath() || ''); } catch (e2) { ownPath = ''; }
  var ownId = null;
  if (ownPath) {
    try { ownId = gateway.getObjectId(ownPath); } catch (e2b) { ownId = null; }
  }

  for (var ti = 0; ti < trackCount; ti++) {
    var tpath = 'live_set tracks ' + ti;
    var trackId = null;
    try { trackId = gateway.getObjectId(tpath); } catch (e3) { trackId = null; }
    var info = {
      key: (trackId !== null && trackId !== undefined) ? String(trackId) : tpath,
      path: tpath,
      index: ti,
      name: gatewayStr(gateway, tpath, 'name', 'Track ' + (ti + 1)),
    };
    var role = resolveRole(roles, info);
    var isPlayingTrack = ownPath && (tpath === ownPath || (ownId !== null && ownId !== undefined && trackId !== null && trackId !== undefined && String(ownId) === String(trackId)));

    var track = {
      key: info.key,
      index: ti,
      name: info.name,
      role: role,
      isPlayingTrack: !!isPlayingTrack,
      clips: [],
    };

    var activeRole = (role === 'left' || role === 'right' || role === 'unsplit');
    if (!activeRole) {
      // 不参与/未配置的轨道：不枚举 clips、不读取音符（PERF-01）
      snapshot.counts.skippedInactiveTracks++;
      snapshot.tracks.push(track);
      continue;
    }
    snapshot.counts.activeTracks++;

    var clipCount = 0;
    try {
      clipCount = toFiniteNumber(gateway.getCount(tpath, 'arrangement_clips'), 0);
    } catch (e5) {
      readErrors.push({
        path: tpath, scope: 'arrangement_clips', trackIndex: ti, trackKey: track.key, trackName: track.name,
        error: String((e5 && e5.message) || e5),
      });
      clipCount = 0;
    }
    for (var ci = 0; ci < clipCount; ci++) {
      var cpath = tpath + ' arrangement_clips ' + ci;
      var clipId = null;
      try { clipId = gateway.getObjectId(cpath); } catch (e6) { clipId = null; }
      var isMidi = gatewayBool(gateway, cpath, 'is_midi_clip', 1);
      var muted = gatewayBool(gateway, cpath, 'muted', 0);
      var clip = {
        key: (clipId !== null && clipId !== undefined) ? String(clipId) : cpath,
        is_midi_clip: isMidi,
        muted: muted,
        start_time: gatewayNum(gateway, cpath, 'start_time', 0),
        end_time: gatewayNum(gateway, cpath, 'end_time', 0),
        start_marker: gatewayNum(gateway, cpath, 'start_marker', 0),
        end_marker: gatewayNum(gateway, cpath, 'end_marker', 0),
        looping: gatewayBool(gateway, cpath, 'looping', 0),
        loop_start: gatewayNum(gateway, cpath, 'loop_start', 0),
        loop_end: gatewayNum(gateway, cpath, 'loop_end', 0),
        notes: [],
      };
      snapshot.counts.clips++;
      if (!isMidi) {
        snapshot.counts.notesSkippedNonMidi++;
      } else if (muted) {
        snapshot.counts.notesSkippedMuted++;
      } else {
        try {
          snapshot.counts.notesReads++;
          clip.notes = readClipNotes(gateway, cpath);
        } catch (e7) {
          var emsg = String((e7 && e7.message) || e7);
          clip.notesError = emsg;
          readErrors.push({
            path: cpath, scope: 'notes', trackIndex: ti, trackKey: track.key, trackName: track.name,
            clipIndex: ci, clipKey: clip.key, error: emsg,
          });
        }
      }
      track.clips.push(clip);
    }
    snapshot.tracks.push(track);
  }
  snapshot.complete = readErrors.length === 0;
  return snapshot;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    readArrangementSnapshot: readArrangementSnapshot,
    readClipNotes: readClipNotes,
    resolveRole: resolveRole,
    toBoolNumber: toBoolNumber,
  };
}


/* ===== lom-gateway.js ===== */
'use strict';

/*
 * LiveAPI 网关实现：把 v8 的 LiveAPI 只读调用包装成 lom-snapshot.js 需要的接口。
 * 不包含任何 set / call 写操作；只调用 get / getstring / getcount 和只读的
 * Clip.get_notes_extended。
 *
 * 评审 CR-09：get_notes_extended 调用或解析失败必须抛出，由快照层记录出错片段；
 * 合法空结果（如 {"notes":[]}）才返回空数组。不得把失败伪装成“空谱面”。
 *
 * 每次读取快照使用一个临时 API 缓存（beginRead/endRead），避免路径变化导致缓存陈旧，
 * 同时在一次读取内复用同一路径的 LiveAPI 对象。
 */

function toNum(v, fallback) {
  if (Array.isArray(v)) v = v[0];
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

/*
 * 严格解析 get_notes_extended 返回值：
 *  - JSON 字符串 / 已经是对象 / 已经是 notes 数组 / Max Dict 风格 get('notes')
 *  - null/undefined、非法 JSON、缺少 notes 的普通对象 → 抛出 Error
 */
function parseNotesResult(res) {
  if (res === null || res === undefined) throw new Error('empty get_notes_extended result');
  if (typeof res === 'string') {
    var parsed;
    try {
      parsed = JSON.parse(res);
    } catch (e) {
      throw new Error('invalid get_notes_extended JSON');
    }
    return parseNotesResult(parsed);
  }
  if (Array.isArray(res)) return res.slice();
  if (typeof res === 'object') {
    if (Array.isArray(res.notes)) return res.notes.slice();
    if (typeof res.get === 'function') {
      var n = res.get('notes');
      if (n === undefined || n === null || n === res) throw new Error('notes missing in dict result');
      return parseNotesResult(n);
    }
    var keys = Object.keys(res);
    if (keys.length === 0) throw new Error('notes missing in empty object');
    if (/^\d+$/.test(keys[0])) {
      var out = [];
      for (var i = 0; i < keys.length; i++) {
        if (res[String(i)] !== undefined) out.push(res[String(i)]);
      }
      return out;
    }
  }
  throw new Error('invalid get_notes_extended result');
}

// 兼容旧导出名：现在是严格解析，非法输入会抛错
function extractNotesFromValue(res) {
  return parseNotesResult(res);
}

function MaxLomGateway(LiveAPICtor) {
  this.LiveAPI = LiveAPICtor;
  this._readCache = null;
  this.lastError = '';
  this.notesCalls = 0;
}

MaxLomGateway.prototype._api = function (path) {
  if (!this._readCache) this._readCache = new Map();
  var api = this._readCache.get(path);
  if (!api) {
    api = new this.LiveAPI(path);
    this._readCache.set(path, api);
  }
  return api;
};

MaxLomGateway.prototype.beginRead = function () {
  this._readCache = new Map();
};

MaxLomGateway.prototype.endRead = function () {
  this._readCache = null;
};

MaxLomGateway.prototype.getCount = function (path, child) {
  var api = this._api(path);
  return toNum(api.getcount(child), 0);
};

MaxLomGateway.prototype.getNumber = function (path, prop) {
  var api = this._api(path);
  return toNum(api.get(prop), 0);
};

MaxLomGateway.prototype.getString = function (path, prop) {
  var api = this._api(path);
  var v;
  if (typeof api.getstring === 'function') v = api.getstring(prop);
  else v = api.get(prop);
  if (Array.isArray(v)) v = v[0];
  return (v === undefined || v === null) ? '' : String(v);
};

MaxLomGateway.prototype.getObjectId = function (path) {
  var api = this._api(path);
  var id = api.id;
  if (id === undefined || id === null || id === 0 || id === '0') return null;
  return id;
};

MaxLomGateway.prototype.getOwnTrackPath = function () {
  var api = new this.LiveAPI('this_device canonical_parent');
  var p = '';
  if (api.unquotedpath) p = String(api.unquotedpath);
  else if (api.path) p = String(api.path);
  if (p.length >= 2 && p.charAt(0) === '"' && p.charAt(p.length - 1) === '"') {
    p = p.slice(1, -1);
  }
  return p;
};

MaxLomGateway.prototype.getNotes = function (clipPath) {
  var api = this._api(clipPath);
  this.notesCalls++;
  var res;
  try {
    res = api.call('get_notes_extended', 0, 128, 0, 1000000);
  } catch (e) {
    this.lastError = 'get_notes_extended failed: ' + String((e && e.message) || e);
    throw new Error(this.lastError);
  }
  try {
    var notes = parseNotesResult(res);
    this.lastError = '';
    return notes;
  } catch (e2) {
    this.lastError = 'parse notes failed: ' + String((e2 && e2.message) || e2);
    throw new Error(this.lastError);
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MaxLomGateway: MaxLomGateway,
    extractNotesFromValue: extractNotesFromValue,
    parseNotesResult: parseNotesResult,
  };
}


/* ===== max-core.js ===== */
/* global outlet, post, LiveAPI, Date */

/*
 * YL 练琴 v8 核心胶水（评审修复版）。
 *
 * 关键契约：
 *  - engine 在脚本加载时即创建（纯 JS）；LiveAPI/LOM 是否就绪不影响现场 MIDI 转发与按键计数（CR-02）
 *  - LiveAPI 初始化失败可重试；重试成功不重建 engine，不丢已按住的现场键
 *  - Song 循环读取 loop_start + loop_length 计算右边界（CR-01），不使用 Song 不存在的 loop_end
 *  - Transport 读取失败立即释放活动示范、保留现场按住来源并重置位置连续性（CR-03）
 *  - 谱面快照区分成功/部分失败/整体失败；短暂失败保留上次有效索引并提示，持续失败暂停自动演奏（CR-09）
 *  - 角色映射只按会话对象 ID（track.key）；禁止名称/索引回退（CR-06）
 *  - 目标清单按变更发送 ylchart；逐帧 ylsnap 只带状态（PERF-03）
 */

var engine = new PracticeEngine();
var gateway = null;
var liveSetApi = null;
var roles = {}; // 会话内角色映射：track.key（LiveAPI id）→ left/right/unsplit；不持久化

var initialized = false;
var initAttempted = false;
var nextInitRetryMs = 0;
var initErrorPosted = false;
var lastError = '';

var SNAPSHOT_INTERVAL_MS = 200;
var SNAPSHOT_FAILURE_GRACE_MS = 1000;
var lastSnapshotMs = 0;
var snapshotCount = 0;
var snapshotLastMs = 0;
var snapshotFailureSince = 0;
var snapshotReadErrors = [];
var lastSnapshotErrorText = '';
var trackList = [];
var playingTrackName = '';
var chartDirty = true;
var chartGen = 0;

var lastTickMs = 0;
var lastBeat = null;
var lastBeatChangeMs = 0;
var lastPostMs = 0;
var lastUiMs = 0;
var totalTicks = 0;
var totalSongUpdates = 0;
var win = null;

function makeWindow(now) {
  return {
    startMs: now,
    ticks: 0,
    tickMin: Infinity,
    tickMax: 0,
    tickSum: 0,
    songUpdates: 0,
    songMin: Infinity,
    songMax: 0,
    songSum: 0,
    lastSongDelta: 0,
  };
}

function safeNum(x) {
  if (Array.isArray(x)) x = x[0];
  var n = Number(x);
  return isFinite(n) ? n : null;
}

function readSetNumber(prop) {
  try {
    var v = liveSetApi.get(prop);
    if (v === undefined || v === null) return null;
    return safeNum(v);
  } catch (e) {
    lastError = String(e);
    return null;
  }
}

function round(n, digits) {
  var f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function noteName(pitch) {
  var names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var n = Math.max(0, Math.min(127, Math.floor(pitch)));
  return names[n % 12] + (Math.floor(n / 12) - 1);
}

function pitchListText(list) {
  if (!list || !list.length) return '—';
  var parts = [];
  for (var i = 0; i < list.length; i++) parts.push(noteName(list[i]) + '(' + list[i] + ')');
  return parts.join(' ');
}

function emitBytes(bytes) {
  if (!bytes) return;
  for (var i = 0; i < bytes.length; i++) outlet(0, bytes[i]);
}

function formatReadError(e) {
  if (!e) return 'unknown read error';
  var scope = e.scope || 'read';
  var path = e.path || '';
  var msg = e.error || String(e);
  return scope + (path ? ' @ ' + path : '') + ': ' + msg;
}

function updateTrackListFromSnapshot(snap) {
  trackList = [];
  playingTrackName = '';
  for (var ti = 0; ti < snap.tracks.length; ti++) {
    var trk = snap.tracks[ti];
    trackList.push({
      key: trk.key, index: trk.index, name: trk.name, role: trk.role,
      isPlayingTrack: trk.isPlayingTrack ? 1 : 0,
      clips: trk.clips ? trk.clips.length : 0,
      midiClips: (trk.clips || []).filter(function (c) { return c.is_midi_clip && !c.muted; }).length,
    });
    if (trk.isPlayingTrack) playingTrackName = trk.name || ('轨道 ' + (trk.index + 1));
  }
}

function refreshSnapshot(now) {
  if (!initialized || !gateway) return;
  if (now === undefined) now = Date.now();
  var t0 = Date.now();
  var snap = null;
  try {
    gateway.beginRead();
    try {
      snap = readArrangementSnapshot(gateway, roles);
    } finally {
      gateway.endRead();
    }
  } catch (e) {
    snap = {
      tracks: [], readErrors: [{ path: 'live_set', scope: 'snapshot', error: String((e && e.message) || e) }],
      complete: false,
    };
  }
  if (!snap) snap = { tracks: [], readErrors: [{ scope: 'snapshot', path: 'live_set', error: 'null snapshot' }], complete: false };
  snapshotReadErrors = snap.readErrors || [];
  var complete = snap.complete === true && snapshotReadErrors.length === 0;

  if (complete) {
    snapshotFailureSince = 0;
    lastSnapshotErrorText = '';
    engine.setArrangementSnapshot(snap);
    updateTrackListFromSnapshot(snap);
    chartDirty = true;
    if (engine.autoSuspended) engine.resumeAutomation();
  } else {
    lastSnapshotErrorText = formatReadError(snapshotReadErrors[0]);
    if (!snapshotFailureSince) snapshotFailureSince = now;
    if (now - snapshotFailureSince >= SNAPSHOT_FAILURE_GRACE_MS && !engine.autoSuspended) {
      // 持续失败：释放活动示范、保护现场按住音、暂停自动演奏（不覆盖最近有效显示/索引）
      var released = engine.suspendAutomation('snapshot_unavailable');
      emitBytes(released);
    }
  }
  snapshotLastMs = Math.max(0, Date.now() - t0);
  lastSnapshotMs = now;
  snapshotCount++;
}

function setrole(trackKey, role) {
  var key = String(trackKey);
  if (role === 'left' || role === 'right' || role === 'unsplit') roles[key] = role;
  else delete roles[key];
  chartDirty = true;
  if (initialized) refreshSnapshot(Date.now());
  lastUiMs = 0;
}

function init() {
  initAttempted = true;
  if (initialized) return;
  if (typeof LiveAPI === 'undefined') {
    lastError = 'LiveAPI unavailable';
    nextInitRetryMs = Date.now() + 1000;
    return;
  }
  try {
    liveSetApi = new LiveAPI(function () {}, 'live_set');
    var probe = liveSetApi.get('tempo');
    if (probe === undefined || probe === null) throw new Error('live_set probe returned empty');
    gateway = new MaxLomGateway(LiveAPI);
    initialized = true;
    initErrorPosted = false;
    var now = Date.now();
    if (!win) win = makeWindow(now);
    lastTickMs = now;
    lastPostMs = now;
    lastUiMs = 0;
    lastBeat = null;
    lastBeatChangeMs = now;
    lastSnapshotMs = 0;
    snapshotCount = 0;
    snapshotFailureSince = 0;
    snapshotReadErrors = [];
    lastSnapshotErrorText = '';
    refreshSnapshot(now);
    chartDirty = true;
    if (typeof post === 'function') post('[YL] core ready (v8 + LiveAPI, engine v0.3)\n');
  } catch (e) {
    lastError = 'init pending: ' + String((e && e.message) || e);
    nextInitRetryMs = Date.now() + 1000;
    if (!initErrorPosted && typeof post === 'function') {
      post('[YL] init pending: ' + String((e && e.message) || e) + '\n');
      initErrorPosted = true;
    }
  }
}

function sendUi(snap) {
  outlet(1, 'ylsnap', JSON.stringify(snap));
}

function sendChart() {
  var list = [];
  for (var i = 0; i < engine.visibleTargets.length; i++) {
    var t = engine.visibleTargets[i];
    list.push([t.pitch, round(t.onsetBeat, 5), round(t.endBeat, 5), t.role]);
  }
  chartGen++;
  chartDirty = false;
  outlet(1, 'ylchart', JSON.stringify({
    gen: chartGen,
    targets: list,
    visible: engine.visibleTargets.length,
    total: engine.index.counts ? engine.index.counts.targets : 0,
  }));
}

function readTransport(now) {
  var beat = readSetNumber('current_song_time');
  if (beat === null) return null;
  var tempo = readSetNumber('tempo');
  var playing = readSetNumber('is_playing');
  var loop = readSetNumber('loop');
  var loopStart = readSetNumber('loop_start');
  var loopLength = readSetNumber('loop_length');
  if (tempo === null || playing === null || loop === null || loopStart === null || loopLength === null) return null;
  if (!(tempo > 0) || !(loopLength >= 0)) return null;
  return {
    beat: beat, bpm: tempo, playing: !!playing, loop: !!loop,
    loopStart: loopStart, loopEnd: loopStart + loopLength, wallMs: now,
  };
}

function buildUiSnapshot(tr, now) {
  var livePitches = engine.getLivePitches();
  var last = engine.lastJudgment || { kind: 'none' };
  var active = engine.getActiveDemoVoices();
  var status = engine.getStatus();
  var statusCode = status.code;
  var statusText = status.text;
  if (lastSnapshotErrorText) {
    if (engine.autoSuspended) {
      statusCode = 'snapshot_suspended';
      statusText = '谱面读取持续失败，已暂停自动演奏：' + lastSnapshotErrorText + '；现场输入仍可弹。';
    } else {
      statusCode = 'snapshot_error';
      statusText = '谱面读取异常，暂保留上次谱面：' + lastSnapshotErrorText;
    }
  }
  return {
    t: now,
    beat: round(tr.beat, 4),
    bpm: round(tr.bpm, 2),
    playing: tr.playing ? 1 : 0,
    loop: tr.loop ? 1 : 0,
    loopStart: round(tr.loopStart, 3),
    loopEnd: round(tr.loopEnd, 3),
    ticks: win.ticks,
    tickAvg: win.ticks ? round(win.tickSum / win.ticks, 2) : 0,
    tickMin: win.ticks && win.tickMin !== Infinity ? round(win.tickMin, 2) : 0,
    tickMax: win.ticks ? round(win.tickMax, 2) : 0,
    songUpdates: win.songUpdates,
    songAvg: win.songUpdates ? round(win.songSum / win.songUpdates, 1) : 0,
    songMax: win.songUpdates ? round(win.songMax, 1) : 0,
    beatDelta: round(win.lastSongDelta, 5),
    lastBeatAge: Math.max(0, Math.round(now - lastBeatChangeMs)),
    totalTicks: totalTicks,
    totalSongUpdates: totalSongUpdates,
    noteOn: engine.stats.liveNoteOn,
    noteOff: engine.stats.liveNoteOff,
    cc: engine.stats.cc,
    other: engine.stats.other,
    livePitches: livePitches,
    liveText: pitchListText(livePitches),
    demoCount: active.length,
    demoText: active.length ? pitchListText(active.map(function (v) { return v.pitch; })) : '—',
    targets: engine.index.counts ? engine.index.counts.targets : 0,
    visibleTargets: engine.visibleTargets.length,
    demoActive: active.length,
    demoOn: engine.settings.demoOn ? 1 : 0,
    handMode: engine.settings.handMode,
    feedbackOn: engine.settings.feedbackOn ? 1 : 0,
    lastKind: last.kind || 'none',
    lastDeltaMs: (last.kind && last.kind !== 'none' && typeof last.deltaMs === 'number') ? round(last.deltaMs, 2) : null,
    statusCode: statusCode,
    statusText: statusText,
    accompanyOn: engine.settings.accompanyOn ? 1 : 0,
    previewBeats: engine.settings.previewBeats,
    hitMs: engine.settings.hitMs,
    earlyLateMs: engine.settings.earlyLateMs,
    calibrationMs: engine.settings.calibrationMs,
    playingTrackName: playingTrackName,
    chartGen: chartGen,
    autoSuspended: engine.autoSuspended ? 1 : 0,
    suspendReason: engine.suspendReason || '',
    snapshotError: lastSnapshotErrorText,
    tracks: trackList,
    activeTargets: active.map(function (v) {
      return { id: v.targetId, pitch: v.pitch, role: v.role, endBeat: v.endBeat };
    }),
    snapshotCount: snapshotCount,
    snapshotLastMs: snapshotLastMs,
    snapshotReadErrors: snapshotReadErrors.map(formatReadError),
    error: lastError,
  };
}

function bang() {
  if (!initialized) {
    if (initAttempted && Date.now() >= nextInitRetryMs) init();
    if (!initialized) return;
  }
  var now = Date.now();
  if (now - lastSnapshotMs >= SNAPSHOT_INTERVAL_MS) {
    refreshSnapshot(now);
  }
  var tr = readTransport(now);
  if (!tr) {
    // Transport 不可用：停止自动演奏并释放活动示范音，现场转发继续（CR-03）
    var lostBytes = engine.transportLost('transport_lost');
    emitBytes(lostBytes);
    return;
  }

  var bytes = engine.tick(tr);
  emitBytes(bytes);
  if (chartDirty) sendChart();

  var dt = now - lastTickMs;
  lastTickMs = now;
  if (dt >= 0) {
    win.ticks++;
    win.tickSum += dt;
    if (dt < win.tickMin) win.tickMin = dt;
    if (dt > win.tickMax) win.tickMax = dt;
  }
  totalTicks++;

  if (lastBeat === null) {
    lastBeat = tr.beat;
    lastBeatChangeMs = now;
  } else if (!tr.playing) {
    // 停止期间不统计拍位更新；重置基准，避免长时间停播后的首帧被记成超大 LOM 间隔
    lastBeat = tr.beat;
    lastBeatChangeMs = now;
  } else if (tr.beat !== lastBeat) {
    var sdt = now - lastBeatChangeMs;
    win.songUpdates++;
    totalSongUpdates++;
    win.lastSongDelta = tr.beat - lastBeat;
    if (sdt >= 0) {
      win.songSum += sdt;
      if (sdt < win.songMin) win.songMin = sdt;
      if (sdt > win.songMax) win.songMax = sdt;
    }
    lastBeat = tr.beat;
    lastBeatChangeMs = now;
  }

  if (now - lastUiMs >= 16) {
    lastUiMs = now;
    sendUi(buildUiSnapshot(tr, now));
  }

  if (now - lastPostMs >= 2000) {
    var tickAvg = win.ticks ? win.tickSum / win.ticks : 0;
    var songAvg = win.songUpdates ? win.songSum / win.songUpdates : 0;
    var line = '[YL] diag'
      + ' beat=' + tr.beat.toFixed(3)
      + ' bpm=' + tr.bpm.toFixed(2)
      + ' playing=' + (tr.playing ? 1 : 0)
      + ' loop=' + (tr.loop ? 1 : 0)
      + '[' + tr.loopStart.toFixed(2) + ',' + tr.loopEnd.toFixed(2) + ')'
      + ' ticks=' + win.ticks
      + ' tickAvg=' + round(tickAvg, 2)
      + ' tickMin=' + (win.tickMin === Infinity ? 0 : round(win.tickMin, 2))
      + ' tickMax=' + round(win.tickMax, 2)
      + ' songUpdates=' + win.songUpdates
      + ' songAvg=' + (win.songUpdates ? round(songAvg, 1) : 0)
      + ' songMax=' + round(win.songMax, 1)
      + ' events(on/off/cc/other)=' + engine.stats.liveNoteOn + '/' + engine.stats.liveNoteOff + '/' + engine.stats.cc + '/' + engine.stats.other
      + ' demo(on/off)=' + engine.stats.demoOn + '/' + engine.stats.demoOff
      + ' targets=' + (engine.index.counts ? engine.index.counts.targets : 0)
      + ' visible=' + engine.visibleTargets.length
      + ' activeDemo=' + engine.getActiveDemoVoices().length
      + ' last=' + engine.lastJudgment.kind
      + ' live=' + pitchListText(engine.getLivePitches())
      + ' snapshotMs=' + snapshotLastMs;
    if (typeof post === 'function') post(line + '\n');
    lastPostMs = now;
    win = makeWindow(now);
  }
}

/*
 * MIDI 入口：无论 LiveAPI/transport 是否可用都转发与计数（CR-02）。
 * 不在入口做 initialized 判断。
 */
function msg_int(v) {
  if (typeof v !== 'number') return;
  if (v < 0 || v > 255) return;
  var out = engine.handleLiveByte(v);
  emitBytes(out);
}

function panic() {
  var out = engine.panic();
  emitBytes(out);
  chartDirty = true;
  lastUiMs = 0;
}

/*
 * 窗口/面板命令入口：
 *  cmd set <key> <value> | cmd role <trackKey> <role> | cmd panic | cmd refresh | cmd chart
 */
function cmd() {
  var args = Array.prototype.slice.call(arguments);
  var op = args[0];
  if (op === 'set') {
    var key = args[1];
    var value = args[2];
    var partial = {};
    if (key === 'demoOn' || key === 'accompanyOn' || key === 'feedbackOn') {
      partial[key] = (value === true || value === 1 || value === '1' || value === 'on');
    } else if (key === 'handMode') {
      partial[key] = String(value);
    } else if (key === 'previewBeats' || key === 'hitMs' || key === 'earlyLateMs' || key === 'calibrationMs') {
      partial[key] = Number(value);
    }
    if (Object.keys(partial).length) {
      engine.setSettings(partial);
      chartDirty = true;
      lastUiMs = 0;
    }
    return;
  }
  if (op === 'role') {
    setrole(args[1], args[2]);
    return;
  }
  if (op === 'panic') {
    panic();
    return;
  }
  if (op === 'refresh') {
    refreshSnapshot(Date.now());
    lastUiMs = 0;
    return;
  }
  if (op === 'chart') {
    sendChart();
    return;
  }
}

function msg_float(v) { /* ignore */ }
