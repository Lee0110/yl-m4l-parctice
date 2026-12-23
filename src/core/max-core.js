/* global outlet, post, LiveAPI, Date */

/*
 * YL 练琴 v8 核心胶水（M0 诊断 + M1/M2 引擎接线）。
 * 拼接在 engine/policy/score/scheduler/judge/practice-engine/view-model/lom-* 之后。
 *
 * 职责：
 *  - midiin 原始字节 → PracticeEngine.handleLiveByte → midiout（逐字节）
 *  - 轮询 Live 传输拍位/BPM/播放/循环 → PracticeEngine.tick（示范调度）→ midiout
 *  - 定期只读采集 Arrangement 谱面快照 → PracticeEngine.setArrangementSnapshot
 *  - 生成 ylsnap 诊断/绘图消息给浮窗；保留 M0 控制台诊断行
 */

var engine = null;
var gateway = null;
var liveSetApi = null;
var roles = {}; // 角色映射（M1 临时；M3 接入持久化与轨道身份确认）
var trackList = [];
var playingTrackName = '';

var initialized = false;
var lastError = '';
var SNAPSHOT_INTERVAL_MS = 200;
var lastSnapshotMs = 0;
var snapshotCount = 0;
var snapshotLastMs = 0;
var snapshotReadErrors = [];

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

function refreshSnapshot() {
  if (!initialized) return;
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
    lastError = 'snapshot: ' + String(e);
    snap = { tracks: [], readErrors: [String(e)] };
  }
  if (!snap) snap = { tracks: [], readErrors: ['null snapshot'] };
  snapshotReadErrors = snap.readErrors || [];
  engine.setArrangementSnapshot(snap);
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
  snapshotLastMs = Math.max(0, Date.now() - t0);
  lastSnapshotMs = Date.now();
  snapshotCount++;
}

function setrole(trackKey, role) {
  if (role === 'left' || role === 'right' || role === 'unsplit') roles[String(trackKey)] = role;
  else delete roles[String(trackKey)];
  refreshSnapshot();
}

function clearsnapshotcache() {
  if (initialized && gateway) gateway.endRead();
}

function init() {
  if (initialized) return;
  if (typeof LiveAPI === 'undefined') {
    lastError = 'LiveAPI unavailable';
    return;
  }
  try {
    liveSetApi = new LiveAPI(function () {}, 'live_set');
    var probe = liveSetApi.get('tempo');
    if (probe === undefined || probe === null) {
      lastError = 'live_set probe returned empty';
      return;
    }
    engine = new PracticeEngine();
    gateway = new MaxLomGateway(LiveAPI);
    initialized = true;
    var now = Date.now();
    win = makeWindow(now);
    lastTickMs = now;
    lastPostMs = now;
    lastUiMs = 0;
    lastBeat = null;
    lastBeatChangeMs = now;
    lastSnapshotMs = 0;
    snapshotCount = 0;
    refreshSnapshot();
    if (typeof post === 'function') post('[YL] core ready (v8 + LiveAPI, engine v0.2)\n');
  } catch (e) {
    lastError = String(e);
    if (typeof post === 'function') post('[YL] init error: ' + lastError + '\n');
  }
}

function sendUi(snap) {
  outlet(1, 'ylsnap', JSON.stringify(snap));
}

function readTransport(now) {
  var beat = readSetNumber('current_song_time');
  if (beat === null) return null;
  var tempo = readSetNumber('tempo');
  var playing = readSetNumber('is_playing');
  var loop = readSetNumber('loop');
  var loopStart = readSetNumber('loop_start');
  var loopEnd = readSetNumber('loop_end');
  if (tempo === null || playing === null || loop === null || loopStart === null || loopEnd === null) return null;
  return {
    beat: beat, bpm: tempo, playing: !!playing, loop: !!loop,
    loopStart: loopStart, loopEnd: loopEnd, wallMs: now,
  };
}

function buildUiSnapshot(tr, now) {
  var livePitches = engine.getLivePitches();
  var last = engine.lastJudgment || { kind: 'none' };
  var status = engine.getStatus();
  var active = engine.getActiveDemoVoices();
  var targetList = [];
  for (var tl = 0; tl < engine.visibleTargets.length; tl++) {
    var tg = engine.visibleTargets[tl];
    targetList.push([tg.pitch, round(tg.onsetBeat, 5), round(tg.endBeat, 5), tg.role]);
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
    statusCode: status.code,
    statusText: status.text,
    accompanyOn: engine.settings.accompanyOn ? 1 : 0,
    previewBeats: engine.settings.previewBeats,
    hitMs: engine.settings.hitMs,
    earlyLateMs: engine.settings.earlyLateMs,
    calibrationMs: engine.settings.calibrationMs,
    playingTrackName: playingTrackName,
    targetList: targetList,
    tracks: trackList,
    activeTargets: active.map(function (v) {
      return { id: v.targetId, pitch: v.pitch, role: v.role, endBeat: v.endBeat };
    }),
    snapshotCount: snapshotCount,
    snapshotLastMs: snapshotLastMs,
    snapshotReadErrors: snapshotReadErrors,
    error: lastError,
  };
}

function bang() {
  if (!initialized) return;
  var now = Date.now();
  if (now - lastSnapshotMs >= SNAPSHOT_INTERVAL_MS) {
    refreshSnapshot();
  }
  var tr = readTransport(now);
  if (!tr) return;

  var bytes = engine.tick(tr);
  emitBytes(bytes);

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

function msg_int(v) {
  if (typeof v !== 'number') return;
  if (v < 0 || v > 255) return;
  if (!initialized || !engine) return;
  var out = engine.handleLiveByte(v);
  emitBytes(out);
}

function panic() {
  if (!initialized || !engine) return;
  var out = engine.panic();
  emitBytes(out);
  lastUiMs = 0;
}

/*
 * 窗口/面板命令入口（经 [r ---yl_cmd] 或测试直接调用）。
 * 支持：cmd('set', key, value)、cmd('role', trackKey, role)、cmd('panic')、cmd('refresh')。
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
      lastUiMs = 0;
    }
    return;
  }
  if (op === 'role') {
    setrole(args[1], args[2]);
    lastUiMs = 0;
    return;
  }
  if (op === 'panic') {
    panic();
    return;
  }
  if (op === 'refresh') {
    refreshSnapshot();
    lastUiMs = 0;
  }
}

function msg_float(v) { /* ignore */ }
