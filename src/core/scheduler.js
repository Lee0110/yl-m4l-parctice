'use strict';

/*
 * 示范/伴弹调度器（纯逻辑，无 Max 依赖）。
 *
 * 时间坐标只用 Live Arrangement 拍位；由调用方每次轮询传入 Transport 拍位快照。
 * 负责：
 *  - 正常前进时按目标 onset 触发、到 endBeat 释放
 *  - 策略/角色切换、谱面同步时释放不再允许或已变化的活动示范音
 *  - 播放开始/暂停/停止/循环折返/定位时的释放与“不追补、不重触发长音”
 *  - 所有生成/释放都经 MidiArbiter，遵守方案 B 来源计数
 */

var SCHED_EPS = 1e-9;

function schedNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function schedBool(v) {
  return v === true || v === 1 || v === '1';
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
  this.stats = {
    triggered: 0,
    released: 0,
    skippedShort: 0,
    discontinuities: 0,
    wraps: 0,
    locates: 0,
  };
}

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
DemoScheduler.prototype._syncActive = function (targetsById, allowedRoleSet, beat, out, events) {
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
 * transport: { beat, bpm, playing, wallMs }
 * targets:   当前只读目标索引（数组，按 onsetBeat 排序）
 * allowedRoles: 允许设备自动演奏的角色数组（策略的 autoRoles）
 * 返回 { bytes: [midi bytes...], events: [...] }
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

  var allowedRoleSet = {};
  for (var r = 0; r < allowedRoles.length; r++) allowedRoleSet[allowedRoles[r]] = true;

  var targetsById = new Map();
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (t) targetsById.set(t.id, t);
  }

  // 停止/暂停：释放全部示范活动音，现场输入由 core 继续转发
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

  // 先按最新策略/谱面释放不再允许或已变化的示范音
  this._syncActive(targetsById, allowedRoleSet, beat, out, events);

  var discontinuity = false;
  var jumpKind = 'start';
  var lowerBound = beat;
  var expectedAdvance = 0;

  if (!this.hasSample || !this.wasPlaying) {
    // 设备首次看到播放，或从停止/暂停恢复：从当前位置（含恰好等于位置）的下一个起音开始
    lowerBound = (this.prevBeat !== null) ? this.prevBeat : beat;
    discontinuity = true;
    jumpKind = this.wasPlaying ? 'resume' : 'start';
    if (this.active.size > 0) this._releaseAll(out, events, 'resume');
  } else {
    expectedAdvance = Math.max(0, wallMs - this.prevWallMs) * bpm / 60000;
    var delta = beat - this.prevBeat;
    if (delta < -1e-9) {
      // 向后跳：Arrangement loop 折返或向后定位；均先释放上一轮全部示范音
      discontinuity = true;
      jumpKind = 'wrap';
      if (delta < -0.25) this.stats.wraps++;
      lowerBound = beat - expectedAdvance - 1e-6;
      this._releaseAll(out, events, 'wrap');
    } else if (delta > expectedAdvance * 1.5 + 0.05) {
      // 播放中向前定位/跳转：释放全部活动音，不追补已越过的起音
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat - expectedAdvance - 1e-6;
      this._releaseAll(out, events, 'locate');
    }
  }

  if (discontinuity) {
    this.stats.discontinuities++;
    // 区间 [lowerBound, beat] 内、且尚未结束的起音触发（同一时刻按索引顺序）
    for (var k = 0; k < targets.length; k++) {
      var tg = targets[k];
      if (!tg || !allowedRoleSet[tg.role]) continue;
      if (tg.onsetBeat < lowerBound - 1e-6 || tg.onsetBeat > beat + 1e-6) continue;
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
    for (var k2 = 0; k2 < targets.length; k2++) {
      var tgt = targets[k2];
      if (!tgt || !allowedRoleSet[tgt.role]) continue;
      if (tgt.onsetBeat <= this.prevBeat + SCHED_EPS) continue;
      if (tgt.onsetBeat > beat + SCHED_EPS) continue;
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
    var ended = [];
    this.active.forEach(function (v2) {
      if (v2.endBeat <= beat + SCHED_EPS) ended.push(v2);
    });
    for (var e = 0; e < ended.length; e++) this._releaseVoice(ended[e], out, events, 'end');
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

// 释放全部示范活动音（用于禁用设备/panic 前；不改变 transport 跟踪状态）
DemoScheduler.prototype.releaseAllNow = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'manual');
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
