'use strict';

/*
 * PracticeEngine：把纯逻辑模块（解析器、来源仲裁、手部策略、谱面索引、
 * 示范调度、判定）编排为一台设备的内存状态机。
 * 不依赖 Max / LiveAPI，可在 Node 中完整测试；max-core.js 只负责 I/O 与 LOM 读取。
 */

// 在 Node 单测中按 CommonJS 取依赖；在 Max v8 拼接包里直接引用同作用域声明。
var __PRACTICE_ENGINE_NODE_DEPS__ = null;
/* NODE_DEPS_START 仅 Node 单测使用；打包进 Max 时由 build.mjs 去除 */
if (typeof module !== 'undefined' && module.exports) {
  var __peRequired = {
    engine: require('./engine.js'),
    policy: require('./policy.js'),
    score: require('./score.js'),
    scheduler: require('./scheduler.js'),
    judge: require('./judge.js'),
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
    countTargetsByRole: __peRequired.score.countTargetsByRole,
  };
}
/* NODE_DEPS_END */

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
