'use strict';

/*
 * PracticeEngine：纯逻辑演奏状态机（PRD2 改造）。
 *
 * 负责：MIDI 透传与来源仲裁、示范调度、按窗口候选判定、逐键起音反馈、
 * 持续重合、恢复自动演奏闸门、状态文案。不依赖 Max，可在 Node 完整测试；
 * max-core 只负责 Max I/O、LOM、持久化与可见性/运行资格适配。
 */

var __PRACTICE_ENGINE_NODE_DEPS__ = null;
/* NODE_DEPS_START 仅 Node 单测使用；打包进 Max 时由 build.mjs 去除 */
if (typeof module !== 'undefined' && module.exports) {
  var __peRequired = {
    engine: require('./engine.js'),
    policy: require('./policy.js'),
    score: require('./score.js'),
    scheduler: require('./scheduler.js'),
    judge: require('./judge.js'),
    targetIndex: require('./target-index.js'),
  };
  __PRACTICE_ENGINE_NODE_DEPS__ = {
    normalizeSettings: __peRequired.policy.normalizeSettings,
    computePolicy: __peRequired.policy.computePolicy,
    MidiArbiter: __peRequired.engine.MidiArbiter,
    MidiStreamParser: __peRequired.engine.MidiStreamParser,
    isNoteAttack: __peRequired.engine.isNoteAttack,
    isNoteRelease: __peRequired.engine.isNoteRelease,
    DemoScheduler: __peRequired.scheduler.DemoScheduler,
    Judge: __peRequired.judge.Judge,
    buildArrangementTargets: __peRequired.score.buildArrangementTargets,
    updateRangeCounts: __peRequired.score.updateRangeCounts,
    countTargetsByRole: __peRequired.score.countTargetsByRole,
    TargetIndex: __peRequired.targetIndex.TargetIndex,
  };
}
/* NODE_DEPS_END */

var PE_FEEDBACK_TOTAL_MS = 960;
var PE_GAP_FLOOR_MS = 100;
var PE_EPS = 1e-9;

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
    updateRangeCounts: updateRangeCounts,
    countTargetsByRole: countTargetsByRole,
    TargetIndex: TargetIndex,
  };
  this._D = D;
  this.settings = D.normalizeSettings(options.settings || {});
  this.policy = D.computePolicy(this.settings);
  this.arbiter = new D.MidiArbiter();
  this.parser = new D.MidiStreamParser();
  this.scheduler = new D.DemoScheduler(this.arbiter, { channel: 0, gapMs: options.gapMs });
  this.judge = new D.Judge();
  this.index = { targets: [], counts: null, issues: [] };
  this._targetCache = null;
  // 角色切换尚未完成时，仅从调度目标中屏蔽发生变化的轨道；UI/判定索引
  // 仍保留上一完整快照，未变轨道的活动声部与后续起音不受影响。
  this._roleTargets = null;
  this._roleTrackSig = '';
  this.targetIndex = new D.TargetIndex([]);
  this.visibleIndex = new D.TargetIndex([]);
  this.visibleTargets = [];
  this.hiddenUnsplit = 0;
  this.scoreVersion = 0;
  this._indexRebuildPending = false;
  this.transport = {
    beat: 0, bpm: 120, playing: false, wallMs: 0,
    loop: false, loopStart: 0, loopEnd: 0, valid: false,
  };
  this.receivedLive = false;
  this.lastJudgment = { kind: 'none' };
  this.autoSuspended = false;
  this.suspendReason = '';
  // 'open' = 正常跟随开关；'waitStart' = 已保存的自动演奏偏好，等下一次用户起播才放行。
  this.autoGate = 'open';
  this.sawStopped = false;
  this.feedbackEpoch = 0;
  this._onsetSeq = 0;
  this._onsetByPitch = {};
  this._wasPlaying = false;
  this.loopCycle = 0;
  this.stats = {
    liveNoteOn: 0, liveNoteOff: 0, cc: 0, other: 0,
    demoOn: 0, demoOff: 0, hits: 0, early: 0, late: 0, suspended: 0,
    softEarly: 0, softLate: 0, resyncs: 0, droppedFeedback: 0,
  };
}

PracticeEngine.prototype._refreshDerived = function () {
  var policy = this.policy;
  var allVisible = policy.visibleRoles.indexOf('left') >= 0
    && policy.visibleRoles.indexOf('right') >= 0
    && policy.visibleRoles.indexOf('unsplit') >= 0;
  var visible;
  if (allVisible) {
    visible = this.index.targets;
  } else {
    visible = [];
    for (var i = 0; i < this.index.targets.length; i++) {
      var t = this.index.targets[i];
      if (policy.visibleRoles.indexOf(t.role) >= 0) visible.push(t);
    }
  }
  this.visibleTargets = visible;
  // 双手/全部角色可见时（最常见的 49 键双手模式），可见目标就是全部目标：
  // 复用同一 TargetIndex，避免对 50k 目标重复建树/排序。手部模式或角色筛选
  // 产生子集时仍单独建 visibleIndex。
  if (visible.length === this.index.targets.length && this.targetIndex
      && this.targetIndex.count === this.index.targets.length) {
    this.visibleIndex = this.targetIndex;
  } else {
    this.visibleIndex = new this._D.TargetIndex(visible);
  }
  this.hiddenUnsplit = (policy.hiddenRoles.indexOf('unsplit') >= 0)
    ? this._D.countTargetsByRole(this.index.targets, 'unsplit')
    : 0;
};

PracticeEngine.prototype._rebuildIndexes = function (versionChanged) {
  var arr = (this.index && this.index.targets) || [];
  for (var i = 0; i < arr.length; i++) {
    // 稳定目标顺序供同分 tie-break；放在非枚举属性，避免影响消息序列化。
    if (arr[i]._order === i && Object.prototype.hasOwnProperty.call(arr[i], '_order')) continue;
    try {
      Object.defineProperty(arr[i], '_order', {
        value: i, enumerable: false, configurable: true, writable: true,
      });
    } catch (e) {
      arr[i]._order = i;
    }
  }
  this.targetIndex = new this._D.TargetIndex(arr);
  this._refreshDerived();
  if (versionChanged) this._invalidateMatches();
};

PracticeEngine.prototype._invalidateMatches = function () {
  this.judge.reset();
  this._clearTransientFeedback();
};

PracticeEngine.prototype._clearTransientFeedback = function () {
  this.lastJudgment = { kind: 'none' };
  this._onsetByPitch = {};
  this.feedbackEpoch++;
};

PracticeEngine.prototype.setSettings = function (partial, source) {
  partial = partial || {};
  var before = this.settings;
  var beforePolicy = this._D.computePolicy(before);
  var merged = Object.assign({}, before, partial);
  this.settings = this._D.normalizeSettings(merged);
  if (this.index.counts && this.settings.keyboardSize !== before.keyboardSize) {
    this._D.updateRangeCounts(this.index.counts, this.settings);
  }
  this.policy = this._D.computePolicy(this.settings);
  var handChanged = this.policy.handMode !== beforePolicy.handMode;
  // 角色可见集合变化时使旧匹配失效；仅改阈值/反馈不重置已命中记录。
  var visibleChanged = this.policy.visibleRoles.join(',') !== beforePolicy.visibleRoles.join(',');
  if (source === 'restore') {
    var wantsAuto = this.settings.demoOn ||
      (this.settings.handMode !== 'both' && this.settings.accompanyOn);
    this.autoGate = wantsAuto ? 'waitStart' : 'open';
    this.sawStopped = false;
  } else {
    // 用户显式打开任一自动演奏开关，立即解除"等下次起播"闸门。
    var autoTurnedOn = (this.settings.demoOn && !before.demoOn) ||
      (this.settings.accompanyOn && !before.accompanyOn);
    if (autoTurnedOn) { this.autoGate = 'open'; this.sawStopped = false; }
    // 用户手动关掉所有自动演奏时不需要保持 waitStart 的武装状态。
    if (!this.settings.demoOn && !this.settings.accompanyOn && this.autoGate === 'waitStart') {
      this.autoGate = 'open';
    }
  }
  if (!this.settings.feedbackOn) {
    this._clearTransientFeedback();
  }
  if (handChanged || visibleChanged) {
    this._clearTransientFeedback();
    this.judge.reset();
  }
  if (handChanged || visibleChanged || !this.visibleIndex) this._refreshDerived();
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
  this.index = this._D.buildArrangementTargets(snapshot, this.settings, this._targetCache);
  this._targetCache = this.index._cache || null;
  this._indexRebuildPending = false;
  this._roleTargets = null;
  this._roleTrackSig = '';
  this.scoreVersion++;
  this._rebuildIndexes(true);
  return this.index;
};

/*
 * max-core 发布 ScoreSync 的完整谱面版本。ScoreSync 不再重复构造目标索引；
 * 这里从 snapshot 唯一一次 buildArrangementTargets，再建立显示/判定窗口。
 * 只有新版本号才替换；半成品由 ScoreSync 拦截，不会到这里。
 */
PracticeEngine.prototype.applyPublishedTargets = function (publication) {
  if (!publication) return false;
  var newVersion = Number(publication.version) || 0;
  if (!(newVersion > this.scoreVersion)) return false;
  this.scoreVersion = newVersion;
  this.snapshot = publication.snapshot || this.snapshot;
  this.index = this._D.buildArrangementTargets(this.snapshot, this.settings, this._targetCache);
  this._targetCache = this.index._cache || null;
  this._roleTargets = null;
  this._roleTrackSig = '';
  // 调度器只需要 index.targets；判定/窗口查询所需的 TargetIndex 留到同一拍的
  // engine.tick 之后完成，避免把“必须先换新目标再调度”与全量索引重建叠在一起。
  this._indexRebuildPending = true;
  return true;
};

/*
 * 角色切换 incomplete 期间的选择性调度过滤：
 *  - 旧快照中撤销/替换的轨道立即从自动调度中屏蔽并释放其活动音；
 *  - 未变轨道的目标、长音与后续起音完整保留；
 *  - 完整新快照发布后由 applyPublishedTargets/setArrangementSnapshot 自动解除。
 */
PracticeEngine.prototype.setRoleChangeTrackFilter = function (blockedTrackKeys) {
  var keys = Array.isArray(blockedTrackKeys) ? blockedTrackKeys : [];
  var norm = [];
  for (var i = 0; i < keys.length; i++) norm.push(String(keys[i]));
  norm.sort();
  var sig = norm.join('\u0000');
  if (sig === this._roleTrackSig) return [];
  this._roleTrackSig = sig;
  if (norm.length === 0) {
    this._roleTargets = null;
    return [];
  }
  var blocked = new Map();
  for (var j = 0; j < norm.length; j++) blocked.set(norm[j], true);
  var source = (this.index && this.index.targets) || [];
  var filtered = [];
  for (var k = 0; k < source.length; k++) {
    if (!blocked.has(String(source[k].trackKey))) filtered.push(source[k]);
  }
  // 旧索引里没有这些轨道的目标（例如纯新增角色）时仍使用原数组，
  // 避免无谓地让调度器按新数组重建排序/索引。
  this._roleTargets = filtered.length === source.length ? null : filtered;
  var res = this.scheduler.releaseTracksNow(blocked, 'role_change');
  for (var ri = 0; ri < res.events.length; ri++) {
    if (res.events[ri].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.finishPublishedIndexes = function () {
  if (!this._indexRebuildPending) return false;
  this._indexRebuildPending = false;
  this._rebuildIndexes(true);
  return true;
};

PracticeEngine.prototype.setPublishedIndex = function (publication) {
  if (!publication) return false;
  var newVersion = Number(publication.version) || 0;
  if (!this.applyPublishedTargets(publication)) {
    if (this._indexRebuildPending && newVersion === this.scoreVersion) {
      return this.finishPublishedIndexes();
    }
    return false;
  }
  this.finishPublishedIndexes();
  return true;
};

PracticeEngine.prototype._elapsedBeats = function (atMs) {
  var tr = this.transport;
  if (!tr.playing) return 0;
  var dt = Number(atMs) - Number(tr.wallMs);
  if (!isFinite(dt) || dt <= 0) return 0;
  if (dt > 1000) dt = 1000; // 没有宿主新样本时不让外推无限增长
  return dt * tr.bpm / 60000;
};

PracticeEngine.prototype._estimateBeat = function (atMs) {
  var tr = this.transport;
  var beat = tr.beat + this._elapsedBeats(atMs);
  if (tr.playing && tr.loop && tr.loopEnd - tr.loopStart > PE_EPS && atMs > tr.wallMs) {
    if (tr.beat >= tr.loopStart - PE_EPS && tr.beat < tr.loopEnd - PE_EPS) {
      var len = tr.loopEnd - tr.loopStart;
      if (beat >= tr.loopEnd) beat = tr.loopStart + ((beat - tr.loopStart) % len);
    }
  }
  return beat;
};

PracticeEngine.prototype._autoAllowed = function () {
  if (this.autoSuspended) return [];
  if (this.autoGate === 'waitStart') return [];
  return this.policy.autoRoles;
};

PracticeEngine.prototype.tick = function (transport) {
  var tr = transport || {};
  var beat = Number(tr.beat);
  if (!isFinite(beat)) beat = this.transport.beat;
  var bpm = Number(tr.bpm);
  if (!(bpm > 0)) bpm = this.transport.bpm || 120;
  var wallMs = Number(tr.wallMs);
  if (!isFinite(wallMs)) wallMs = this.transport.wallMs;
  var playing = !!tr.playing;
  this.transport = {
    beat: beat, bpm: bpm, playing: playing, wallMs: wallMs,
    loop: !!tr.loop,
    loopStart: Number(tr.loopStart) || 0,
    loopEnd: Number(tr.loopEnd) || 0,
    valid: tr.valid !== false,
  };
  var now = wallMs;
  var gapMs = this._lastTickWallMs === undefined || this._lastTickWallMs === null ? 0 : now - this._lastTickWallMs;
  this._lastTickWallMs = now;

  // 保存的自动演奏偏好：只有先看到停播（或用户显式打开）后的下一次起播才放行。
  if (!playing) {
    this.sawStopped = true;
  } else if (this.autoGate === 'waitStart' && this.sawStopped) {
    this.autoGate = 'open';
  }

  var roles = this._autoAllowed();
  var loopKeyBefore = this.transport.loop ? (this.transport.loopStart + ':' + this.transport.loopEnd) : 'off';
  var loopKeyChanged = this._loopKey !== undefined && this._loopKey !== loopKeyBefore;
  this._loopKey = loopKeyBefore;
  if (loopKeyChanged) { this.judge.reset(); this._clearTransientFeedback(); this.loopCycle = 0; }

  var res = this.scheduler.update(this.transport, this._roleTargets || this.index.targets, roles);
  if (res.discontinuity) {
    this.stats.resyncs++;
    this._clearTransientFeedback();
    if (res.jumpKind === 'wrap') {
      // 真实折返进入下一轮；提前命中下一轮时使用的绝对轮次键保持不变。
      this.loopCycle++;
      this.judge.dropCyclesBefore(this.loopCycle);
    } else if (res.jumpKind === 'locate' || res.jumpKind === 'gap' || res.jumpKind === 'start' || res.jumpKind === 'resume') {
      this.judge.reset();
      this.loopCycle = 0;
    }
  } else if (!playing && this._wasPlaying) {
    this._clearTransientFeedback();
  }
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'on') this.stats.demoOn++;
    else this.stats.demoOff++;
  }
  this._wasPlaying = playing;
  return res.bytes;
};

/*
 * 起音候选取自 visibleIndex + 循环轮次；不扫描全曲。返回实际出现副本，
 * occurrenceKey 区分轮次；cross-boundary 早击/晚击都按连续时间比较。
 */
PracticeEngine.prototype._candidatesForJudgment = function (pitch, liveBeat) {
  var tr = this.transport;
  var out = [];
  if (!this.visibleIndex) return out;
  var bpm = tr.bpm > 0 ? tr.bpm : 120;
  var hitMs = this.settings.hitMs;
  var earlyLateMs = Math.max(hitMs, this.settings.earlyLateMs);
  var calibration = this.settings.calibrationMs;
  var maxEarlyMs = Math.max(400, earlyLateMs) + Math.max(0, calibration);
  var maxLateMs = earlyLateMs + Math.max(0, -calibration);
  var backBeats = maxEarlyMs * bpm / 60000 + 1e-6;
  var forwardBeats = maxLateMs * bpm / 60000 + 1e-6;
  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > PE_EPS;
  var loopStart = tr.loopStart, loopEnd = tr.loopEnd, len = loopEnd - loopStart;

  function addCandidate(base, onset, end, key, round) {
    var copy = Object.create(base);
    copy.id = base.id;
    copy.occurrenceKey = key;
    copy.roundIndex = round;
    copy.onsetBeat = onset;
    copy.endBeat = end;
    copy.baseOnsetBeat = base.onsetBeat;
    copy.baseEndBeat = base.endBeat;
    copy.pitch = base.pitch;
    copy.role = base.role;
    copy.velocity = base.velocity;
    try {
      Object.defineProperty(copy, '_order', { value: base._order, enumerable: false, configurable: true, writable: true });
    } catch (e) { copy._order = base._order; }
    out.push(copy);
  }

  if (!loopOn) {
    var baseList = this.visibleIndex.queryPitchRange(pitch, liveBeat - backBeats, liveBeat + forwardBeats) || [];
    for (var i = 0; i < baseList.length; i++) {
      var t = baseList[i];
      addCandidate(t, t.onsetBeat, t.endBeat, t.id, 0);
    }
    return out;
  }

  if (liveBeat < loopEnd - PE_EPS) {
    if (liveBeat < loopStart - PE_EPS) {
      var before = this.visibleIndex.queryPitchRange(pitch, liveBeat - backBeats, Math.min(liveBeat + forwardBeats, loopEnd)) || [];
      for (var b = 0; b < before.length; b++) {
        var tb = before[b];
        if (tb.onsetBeat >= loopEnd - PE_EPS) continue;
        if (tb.onsetBeat < loopStart - PE_EPS) {
          addCandidate(tb, tb.onsetBeat, tb.endBeat, tb.id + '@' + this.loopCycle, 0);
        } else {
          addCandidate(tb, tb.onsetBeat, Math.min(tb.endBeat, loopEnd), tb.id + '@' + this.loopCycle, 0);
        }
      }
      return out;
    }
    // 在循环内：按连续演奏时间展开附近轮次，区间由判定窗口反推。
    var rMin = Math.floor((liveBeat - backBeats - loopEnd) / len) - 1;
    var rMax = Math.ceil((liveBeat + forwardBeats - loopStart) / len) + 1;
    if (rMax - rMin > 31) { rMax = rMin + 31; }
    for (var r = rMin; r <= rMax; r++) {
      var lo = Math.max(loopStart, liveBeat - backBeats - r * len);
      var hi = Math.min(loopEnd, liveBeat + forwardBeats - r * len);
      if (hi < lo - PE_EPS) continue;
      var arr = this.visibleIndex.queryPitchRange(pitch, lo, hi) || [];
      for (var j = 0; j < arr.length; j++) {
        var t2 = arr[j];
        if (t2.onsetBeat < loopStart - PE_EPS || t2.onsetBeat >= loopEnd - PE_EPS) continue;
        var onset = t2.onsetBeat + r * len;
        var end = Math.min(t2.endBeat, loopEnd) + r * len;
        if (end <= onset + PE_EPS) continue;
        addCandidate(t2, onset, end, t2.id + '@' + (this.loopCycle + r), r);
      }
    }
  }
  return out;
};

PracticeEngine.prototype._onsetEvent = function (pitch, kind, accent, atMs, result) {
  if (kind === 'none') {
    delete this._onsetByPitch[pitch];
    return;
  }
  this._onsetSeq++;
  this._onsetByPitch[pitch] = {
    seq: this._onsetSeq,
    pitch: pitch,
    kind: kind,
    accent: accent ? 1 : 0,
    t: atMs,
    targetId: result && result.targetId !== undefined ? result.targetId : null,
    occurrenceKey: result && result.occurrenceKey !== undefined ? result.occurrenceKey : null,
  };
};

PracticeEngine.prototype._evaluateLiveAttack = function (ev, atMs) {
  if (!this.settings.feedbackOn || !this.transport.playing || this.autoSuspended || !this.transport.valid) {
    return;
  }
  var now = Number(atMs);
  if (!isFinite(now)) now = this.transport.wallMs;
  var liveBeat = this._estimateBeat(now);
  var candidates = this._candidatesForJudgment(ev.note, liveBeat);
  // 过晚补按不限在起音附近：另按当前拍位查整个仍在发声的同音小节。
  // 这里复用与持续重合相同的窗口，让 500ms/1s 后的长音补按仍能给向下折角。
  var overlaps = this._soundingTargetsAt(liveBeat, ev.note);
  var result = this.judge.evaluate({
    pitch: ev.note,
    liveBeat: liveBeat,
    bpm: this.transport.bpm,
    hitMs: this.settings.hitMs,
    earlyLateMs: this.settings.earlyLateMs,
    calibrationMs: this.settings.calibrationMs,
    targets: candidates,
    lateOverlapTargets: overlaps,
    playing: true,
  });
  this.lastJudgment = result;
  if (result.kind === 'hit') this.stats.hits++;
  else if (result.kind === 'early') { this.stats.early++; if (!result.accent) this.stats.softEarly++; }
  else if (result.kind === 'late') { this.stats.late++; if (!result.accent) this.stats.softLate++; }
  var eventKind = result.kind === 'none' ? 'none' : result.kind;
  this._onsetEvent(ev.note, eventKind, !!result.accent, now, result);
  // 所有 MIDI 音高各保留一次最新事件，显示音域由浮窗决定。
  if (Object.keys(this._onsetByPitch).length > 128) this._pruneOnsets(now);
};

/*
 * 当前拍位下仍与判定线相交的可见目标出现（当前轮；循环内裁到右边界）。
 * 与窗口/判定相同的绝对轮次键；用于 sustained 显示和过晚补按。
 */
PracticeEngine.prototype._soundingTargetsAt = function (beat, pitch) {
  var out = [];
  if (!this.visibleIndex) return out;
  var tr = this.transport;
  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > PE_EPS;
  var inLoop = loopOn && beat >= tr.loopStart - PE_EPS && beat < tr.loopEnd - PE_EPS;
  var baseList = this.visibleIndex.queryOverlaps(beat, beat + PE_EPS) || [];
  for (var i = 0; i < baseList.length; i++) {
    var t = baseList[i];
    if (pitch !== undefined && t.pitch !== pitch) continue;
    if (loopOn) {
      if (inLoop) {
        if (t.onsetBeat < tr.loopStart - PE_EPS || t.onsetBeat >= tr.loopEnd - PE_EPS) continue;
      } else if (t.onsetBeat >= tr.loopEnd - PE_EPS) {
        continue;
      }
    }
    var end = inLoop ? Math.min(t.endBeat, tr.loopEnd) : t.endBeat;
    if (beat < t.onsetBeat - PE_EPS || beat >= end - PE_EPS) continue;
    var copy = Object.create(t);
    copy.id = t.id;
    copy.onsetBeat = t.onsetBeat;
    copy.endBeat = end;
    copy.baseOnsetBeat = t.onsetBeat;
    copy.baseEndBeat = end;
    copy.roundIndex = 0;
    copy.occurrenceKey = loopOn ? (t.id + '@' + this.loopCycle) : t.id;
    out.push(copy);
  }
  return out;
};

PracticeEngine.prototype._pruneOnsets = function (now) {
  var keys = Object.keys(this._onsetByPitch);
  for (var i = 0; i < keys.length; i++) {
    var e = this._onsetByPitch[keys[i]];
    if (!e || now - e.t >= PE_FEEDBACK_TOTAL_MS) {
      delete this._onsetByPitch[keys[i]];
      this.stats.droppedFeedback++;
    }
  }
};

// Max 传入即时输出回调，先交付经过仲裁的 MIDI，再处理可选的演奏反馈。
// 纯模块调用者未传回调时仍按原约定返回字节数组。
PracticeEngine.prototype.handleLiveByte = function (byte, atMs, send) {
  var out = [];
  var events = this.parser.feed(byte);
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    var bytes;
    var attack = this._D.isNoteAttack(ev);
    if (attack) {
      this.stats.liveNoteOn++;
      this.receivedLive = true;
      bytes = this.arbiter.liveNoteOn(ev.channel, ev.note, ev.velocity, ev.bytes);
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
    if (send) send(bytes);
    else for (var j = 0; j < bytes.length; j++) out.push(bytes[j]);
    if (attack) {
      try {
        this._evaluateLiveAttack(ev, atMs);
      } catch (e) {
        delete this._onsetByPitch[ev.note];
        this.stats.feedbackErrors = (this.stats.feedbackErrors || 0) + 1;
        this.lastFeedbackError = String((e && e.message) || e);
      }
    }
  }
  return out;
};

PracticeEngine.prototype.handleLiveBytes = function (bytes, atMs) {
  var out = [];
  for (var i = 0; i < bytes.length; i++) {
    var part = this.handleLiveByte(bytes[i], atMs);
    for (var j = 0; j < part.length; j++) out.push(part[j]);
  }
  return out;
};

/* Transport 失联：释放自动音，丢弃位置连续性，现场键不动。 */
PracticeEngine.prototype.transportLost = function (reason) {
  var res = this.scheduler.transportLost(reason || 'transport_lost');
  this.transport.valid = false;
  this.transport.playing = false;
  this.judge.reset();
  this._clearTransientFeedback();
  this._wasPlaying = false;
  this.loopCycle = 0;
  this._lastTickWallMs = null;
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.suspendAutomation = function (reason) {
  if (this.autoSuspended) return [];
  this.autoSuspended = true;
  this.suspendReason = reason || 'suspended';
  this.stats.suspended++;
  var res = this.scheduler.releaseAllNow(this.suspendReason);
  this.judge.reset();
  this._clearTransientFeedback();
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

/* 设备停用/失去资格后，即使设置里示范仍为开，也要等重新启用后的下一次起播。 */
PracticeEngine.prototype.deferAutoUntilNextStart = function () {
  var wants = this.settings.demoOn ||
    (this.settings.handMode !== 'both' && this.settings.accompanyOn);
  this.autoGate = wants ? 'waitStart' : 'open';
  this.sawStopped = false;
};

/* 设备停用/移除/运行资格丢失：只释放本机生成的自动音，不改变现场键事实。 */
PracticeEngine.prototype.releaseAutomation = function (reason) {
  var res = this.scheduler.releaseAllNow(reason || 'runtime_release');
  this.judge.reset();
  this._clearTransientFeedback();
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.panic = function () {
  this.setSettings({ demoOn: false, accompanyOn: false });
  this.scheduler.clearActive();
  this.judge.reset();
  this._clearTransientFeedback();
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
 * 反馈所需的当前状态。起音事件带墙钟时间戳与目标身份；持续重合在核心用
 * 同一窗口索引计算，UI 只负责按时间播放动画。
 */
PracticeEngine.prototype.getFeedbackView = function (now) {
  if (!this.settings.feedbackOn) {
    return { onsets: [], sustains: [], feedbackEpoch: this.feedbackEpoch };
  }
  var at = Number(now);
  if (!isFinite(at)) at = this.transport.wallMs;
  this._pruneOnsets(at);
  var onsets = [];
  var keys = Object.keys(this._onsetByPitch);
  for (var i = 0; i < keys.length; i++) {
    var e = this._onsetByPitch[keys[i]];
    if (!e || e.kind === 'none') continue;
    if (at - e.t < PE_FEEDBACK_TOTAL_MS) onsets.push(e);
  }
  onsets.sort(function (a, b) { return a.pitch - b.pitch; });

  var sustains = [];
  var live = this.getLivePitches();
  if (live.length && this.visibleIndex) {
    var beat = this._estimateBeat(at);
    var sounding = this._soundingTargetsAt(beat);
    for (var li = 0; li < live.length; li++) {
      var pitch = live[li];
      for (var ai = 0; ai < sounding.length; ai++) {
        var t = sounding[ai];
        if (t.pitch !== pitch) continue;
        sustains.push({
          key: t.id,
          targetId: t.id,
          occurrenceKey: t.occurrenceKey,
          pitch: t.pitch,
          role: t.role,
          onsetBeat: t.onsetBeat,
          endBeat: t.endBeat,
          roundIndex: 0,
        });
      }
    }
  }
  return { onsets: onsets, sustains: sustains, feedbackEpoch: this.feedbackEpoch };
};

PracticeEngine.prototype.getStatus = function () {
  var issues = this.index.issues || [];
  for (var i = 0; i < issues.length; i++) {
    if (issues[i].type === 'playing_track_role') {
      return { code: 'playing_track_role', text: '这条轨不能作为谱面轨', action: 'settings' };
    }
  }
  var counts = this.index.counts;
  if (!this.snapshot || !counts || counts.tracksActive === 0) {
    return { code: 'no_tracks', text: '选择谱面轨', action: 'settings' };
  }
  if (counts.targets === 0) {
    return { code: 'no_targets', text: '谱面为空', action: 'settings' };
  }
  if (issues.length > 0) {
    return { code: 'track_issue', text: '确认谱面轨', action: 'settings' };
  }
  var hand = this.settings.handMode;
  var byRole = counts.byRole || {};
  if (hand === 'leftOnly') {
    if (!byRole.left) return { code: 'missing_left', text: '缺少左手谱', action: 'settings' };
  } else if (hand === 'rightOnly') {
    if (!byRole.right) return { code: 'missing_right', text: '缺少右手谱', action: 'settings' };
  }
  if (this.visibleTargets.length === 0) {
    if (hand === 'leftOnly') return { code: 'missing_left', text: '缺少左手谱', action: 'settings' };
    if (hand === 'rightOnly') return { code: 'missing_right', text: '缺少右手谱', action: 'settings' };
    return { code: 'no_visible_targets', text: '谱面为空', action: 'settings' };
  }
  if (this.hiddenUnsplit > 0) {
    return { code: 'hidden_unsplit', count: this.hiddenUnsplit, text: '', action: '' };
  }
  if (!this.receivedLive) return { code: 'no_input', text: '', action: '' };
  return { code: 'ok', text: '', action: '' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PracticeEngine: PracticeEngine,
    PE_FEEDBACK_TOTAL_MS: PE_FEEDBACK_TOTAL_MS,
    PE_GAP_FLOOR_MS: PE_GAP_FLOOR_MS,
  };
}
