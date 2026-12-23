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
