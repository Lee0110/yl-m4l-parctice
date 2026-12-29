/* global outlet, post, LiveAPI, Dict, MaxString, Date, Math, JSON, String, Number, Array, Object, Set, Map, isFinite */

/*
 * YL 练琴 v8 核心胶水（PRD2 / v0.2）。
 *
 * 分工：
 *  - PracticeEngine + 纯模块负责 MIDI/示范/判定/反馈；
 *  - 本文件只做 Max 消息、LiveAPI、运行资格、有界 UI 传输和持久化适配；
 *  - 运行资格通过前只初始化引擎与直通，不启用 metro，不创建 gateway/scoreSync；
 *  - 会话内角色绑定与跨 Set 身份在 SS(settings-state) 中分离，pattr Blob 状态随 Set 保存。
 */

var engine = new PracticeEngine();
var liveSetApi = null;
var gateway = null;
var scoreSync = null;
var sharedStore = null;
var runtimeGuard = null;
var ownerId = 'yl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
var runtimeEnabled = true;
var runtimeState = 'passive'; // passive | active | duplicate | unavailable
var runtimeMessage = '';
var initialized = false;
var initAttempted = false;
var lastError = '';
var ownTrackName = '';
var transportReads = 0;

// 5ms 心跳粒度下，13ms 目标使实际发送落在 ~15ms 档，≥60fps 渲染触发。
var UI_FRAME_MS = 13;
var UI_LEASE_MS = 280;
var UI_HELLO_LEASE_MS = 1000;
var UI_STALL_RESEND_MS = 450;
// 浮窗按实测绘制耗时/帧间隔分级降级（PRD2 §07.2）：先减少装饰，再由核心降低送帧频率。
// 0=正常；1=装饰降级、20ms 一帧（约 50fps）；2=深度降级、33ms 一帧（约 30fps）。
var UI_FRAME_MS_DEGRADED_1 = 20;
var UI_FRAME_MS_DEGRADED_2 = 33;
var uiDegradeLevel = 0;
var uiPerfPaintMs = 0;
var uiPerfIntervalMs = 0;
var uiPerfReports = 0;
var IDLE_POLL_MS = 20;
var PLAY_POLL_MS = 5;
var PLAY_STATE_POLL_MS = 20;
var TEMPO_POLL_MS = 50;
var LOOP_POLL_MS = 50;
var STOP_FULL_POLL_MS = 250;
var UI_MARGIN_BEATS = 2;
// 单次 ScoreSync 的读取时间预算：一次心跳中最多连续读取约 6ms 的音符，剩余的普通到期片段
// 留到下一轮（强制/编辑片段优先），避免两个超大片段在同一拍叠加成一次百毫秒级阻塞。
var SCORE_SYNC_BUDGET_MS = 6;
// 片段元数据去抖：播放/窗口打开时扫描较密，保留 300ms 避免连续拖动中间态；
// 停播关窗的普通轮询间隔本身已达 1.6–1.9s，首次看到的变化已足够稳定，立即提交才能保持 2s 上限。
var SCORE_META_DEBOUNCE_MS = 300;
// 普通轮询目标间隔：单片段保持 1900 ms（E1 停播 10s 核对 5 次不增加空闲负载）；
// 有多个参与片段时提前到 1600 ms，为读取预算外的分批补读（含 P0-03 的 26ms
// 读取量级）、播放中主同步最多 180 ms 的检查相位与版本发布预留时间。
var SCORE_NORMAL_POLL_MS_SINGLE = 1900;
var SCORE_NORMAL_POLL_MS_MULTI = 1600;
// 播放中给单片段普通轮询预留 50ms 读取/发布余量；停播仍回到 1900ms 保 E1。
var SCORE_PLAYING_NORMAL_POLL_MS = 1850;
// 停播普通轮询的到期余量：40ms 读取/发布缓冲，配合到期前 5ms 精确心跳，
// 单片段 1900ms + 40ms + 60ms 动态读取仍不超过 2s。
var SCORE_NORMAL_SYNC_MARGIN_MS = 35;
// 停播到期前最后一段改用 5ms 心跳，避免 20ms 定时粒度把 60ms 读取推过 2000ms。
var SCORE_DUE_FAST_WINDOW_MS = 30;
// 预算用尽但仍有普通到期片段：下一心跳立即继续，不要等一个完整轮询周期。
var SCORE_SYNC_POLL_FOLLOWUP_MS = 5;
// 已初始化后的编辑：若本轮同步已耗时较多，引擎索引重建放到下一拍，避免叠加成 >100ms 心跳。
var SCORE_PUBLICATION_DEFER_SYNC_MS = 25;

var transport = { beat: 0, bpm: 120, playing: false, loop: false, loopStart: 0, loopEnd: 0, wallMs: 0, valid: false };
var playKnown = false;
var lastPlayStatePollAt = 0;
var lastTempoPollAt = 0;
var lastLoopPollAt = 0;
var lastStopFullPollAt = 0;
var forceTransportRead = true;
var transportRetryAt = 0;
var transportBackoffMs = 0;
var TRANSPORT_RETRY_MIN_MS = 100;
var TRANSPORT_RETRY_MAX_MS = 1000;
var transportErrorText = '';

var timerOn = false;
var timerMs = 0;

// Max 的普通文本消息会生成长期存在的符号。播放帧只发送固定的缓冲区名称和序号。
// 同一时间最多一帧在途，重发、强制更新时由接收方校验序号。
var frameBuffer = null;
var bufferUnavailable = false;
var loopWindowIds = new Map();
var loopWindowSize = 0;
var selectedWindowId = 0;
var loopWindowHits = 0;
var uiSeq = 0;
var uiAckedSeq = 0;
var uiPendingSeq = 0;
var uiPendingSince = 0;
var uiLeaseUntil = 0;
var nextUiSendAt = 0;
var uiDirty = true;
var windowDirty = true;
var feedbackTailUntil = 0;
var windowId = 0;
var lastWindowSig = '';
var settingsSubscribed = false;
var diagOpen = false;
var nextDiagAt = 0;

var stateEncoded = '';
var persistedState = null;
var persistedApplied = false;
var stateSeen = false;
var stateGraceUntil = 0;
var STATE_RESTORE_GRACE_MS = 1000;
var userTouched = false;
var roleBook = null;
var roleView = { applied: {}, pending: [] };
var restorePhase = 'idle'; // idle | meta（列轨）| notes（候选指纹核对）| active（应用角色后的首次谱面）
var scoreFailureSince = 0;
var scoreErrorText = '';
var scoreInitialized = false;
var lastScoreBatchAt = 0;
var lastNormalPollAt = 0; // 最近一次普通档同步（或主动读取音符）；不因窗租约早期空扫而重置
var scoreStats = { batches: 0, notesReads: 0, maxMs: 0, metaMaxMs: 0, lastMs: 0, published: 0 };
var scoreNextBatchAt = 0; // 尚有强制批次/读取错误时提前下一轮；普通轮询仍按主节奏
var scoreNextDueAt = 0; // ScoreSync 回报的最早普通轮询到期时刻（绝对时钟）
var scoreDrainFast = false; // 普通到期片段在预算外未读完：停播也临时用 5 ms 心跳
var scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE; // 按当前参与片段数选择的普通轮询目标
var scoreFollowup = false; // 身份刚改变：下一 tick 立即按新角色发布一次
var roleSyncNotBefore = 0; // 角色命令后的首次整轨同步相位，避免命令回调内重读并保留余量
var roleRefreshPending = false; // 改谱后的指纹刷新延后到下一空闲心跳，避免与编辑发布叠加
var roleRefreshDeferred = 0;
var roleRefreshRuns = 0;
var roleRefreshMaxMs = 0;
var scoreSyncRanThisTick = false;
var pendingScoreResult = null;
var scorePublicationDeferred = 0;
var diagStats = { ticks: 0, tickSumMs: 0, tickMaxMs: 0, uiFrames: 0, lastUiAt: 0,
  lastPlayingTick: null, playingTicksOver25: 0, longestPlayingGap: 0 };

function nowMs() { return Date.now(); }

function safeNum(x) {
  if (Array.isArray(x)) x = x[0];
  var n = Number(x);
  return isFinite(n) ? n : null;
}

function round(n, digits) {
  var f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function emitBytes(bytes) {
  if (!bytes) return;
  for (var i = 0; i < bytes.length; i++) outlet(0, bytes[i]);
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

function readSetNumber(prop) {
  transportReads++;
  try {
    var v = liveSetApi.get(prop);
    if (v === undefined || v === null) return null;
    return safeNum(v);
  } catch (e) {
    lastError = String((e && e.message) || e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 运行资格 / 设备面板
// ---------------------------------------------------------------------------

function makeSharedStore() {
  if (typeof Dict === 'undefined') return null;
  try {
    var d = new Dict('yl_practice_runtime_v1');
    if (!d) return null;
    return {
      read: function (key) {
        var v = d.get(key);
        if (v === undefined || v === null || v === '') return null;
        if (typeof v === 'string') return JSON.parse(v);
        return JSON.parse(JSON.stringify(v));
      },
      write: function (key, rec) {
        d.set(key, JSON.stringify(rec));
      },
      remove: function (key) {
        d.set(key, JSON.stringify({ owner: '', hb: 0 }));
      },
    };
  } catch (e) {
    lastError = 'runtime store: ' + String((e && e.message) || e);
    return null;
  }
}

function deviceRouteText() {
  if (runtimeState === 'duplicate') return '练琴已在其他设备运行';
  if (runtimeState === 'unavailable') return '练琴暂不可用';
  return '';
}

// 关示范的设置消息可能先于最后一批自动 Note Off，须等释放后才能切回直通。
var midiPath = 1;
function syncMidiPath() {
  var automatic = initialized && runtimeState === 'active'
    && (engine.policy.autoRoles.length > 0 || engine.scheduler.active.size > 0);
  var next = automatic ? 2 : 1;
  if (midiPath === next) return;
  midiPath = next;
  outlet(4, 'ylMidiPath', next);
}

function emitDeviceState() {
  syncMidiPath();
  outlet(4, 'ylRoute', 'set', deviceRouteText());
  outlet(4, 'ylDemo', 'set', engine.settings.demoOn ? 1 : 0);
}

function setRuntimeState(state, message) {
  runtimeState = state;
  runtimeMessage = message || '';
  if (state === 'duplicate') runtimeMessage = '练琴已在其他设备运行';
  else if (state === 'unavailable') runtimeMessage = '练琴暂不可用';
  emitDeviceState();
}

function setTimer(ms) {
  if (!(ms > 0)) {
    if (timerOn) {
      outlet(2, 'stop');
      timerOn = false;
      timerMs = 0;
    }
    return;
  }
  if (!timerOn) {
    // Max metro 左入口以非零整数启动，可能同步返回首个 bang。
    // 先提交状态，避免首拍内 syncTimer 再次启动自身。
    timerOn = true;
    timerMs = ms;
    outlet(2, 'interval', ms);
    outlet(2, 1);
  } else if (timerMs !== ms) {
    outlet(2, 'interval', ms);
    timerMs = ms;
  }
}

function syncTimer() {
  if (runtimeState === 'active' && initialized) {
    var fast = (transport.valid && transport.playing) || scoreDrainFast || !!pendingScoreResult;
    if (!fast && scoreNextDueAt > 0) {
      var now = nowMs();
      // 停播无窗时只在到期前的小窗口内提高心跳精度；正常空闲仍为 20ms。
      if (now >= uiLeaseUntil && scoreNextDueAt + SCORE_NORMAL_SYNC_MARGIN_MS - now <= SCORE_DUE_FAST_WINDOW_MS) {
        fast = true;
      }
    }
    setTimer(fast ? PLAY_POLL_MS : IDLE_POLL_MS);
  } else {
    setTimer(0);
  }
}

function init() {
  initAttempted = true;
  if (!runtimeEnabled) return;
  if (runtimeState === 'active' && initialized) return;
  var now = nowMs();
  if (typeof LiveAPI === 'undefined') {
    setRuntimeState('unavailable', '练琴暂不可用');
    lastError = 'LiveAPI unavailable';
    syncTimer();
    return;
  }
  try {
    if (!liveSetApi) liveSetApi = new LiveAPI(function () {}, 'live_set');
    var probe = liveSetApi.get('tempo');
    if (probe === undefined || probe === null) throw new Error('live_set probe returned empty');
  } catch (e0) {
    setRuntimeState('unavailable', '练琴暂不可用');
    lastError = 'init: ' + String((e0 && e0.message) || e0);
    syncTimer();
    return;
  }
  var setToken = liveSetApi.id;
  if (!sharedStore) sharedStore = makeSharedStore();
  if (!runtimeGuard) runtimeGuard = new RuntimeGuard({ store: sharedStore, ownerId: ownerId });
  var claim = runtimeGuard.claim(setToken === undefined || setToken === null ? '' : String(setToken), now);
  if (claim.state !== 'active') {
    setRuntimeState(claim.state === 'duplicate' ? 'duplicate' : 'unavailable', '');
    lastError = claim.error || '';
    syncTimer();
    return;
  }
  runtimeState = 'active';
  runtimeMessage = '';
  if (!gateway) gateway = new MaxLomGateway(LiveAPI);
  if (!roleBook) roleBook = SS.createRoleIdentity(SS.createState(engine.getSettings()));
  initialized = true;
  transport.valid = false;
  playKnown = false;
  forceTransportRead = true;
  transportErrorText = '';
  transportRetryAt = 0;
  transportBackoffMs = 0;
  scoreFailureSince = 0;
  scoreErrorText = '';
  scoreInitialized = false;
  lastScoreBatchAt = 0;
  lastNormalPollAt = 0;
  scoreNextBatchAt = 0;
  scoreNextDueAt = 0;
  scoreDrainFast = false;
  scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE;
  scoreFollowup = false;
  roleSyncNotBefore = 0;
  roleRefreshPending = false;
  lastWindowSig = '';
  windowDirty = true;
  uiDirty = true;
  uiDegradeLevel = 0;
  uiPerfPaintMs = 0;
  uiPerfIntervalMs = 0;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  stateGraceUntil = now + STATE_RESTORE_GRACE_MS;
  if (persistedState && !persistedApplied && !userTouched) applyPersistedState();
  else publishScoreNow(now);
  readOwnName();
  emitDeviceState();
  syncTimer();
}

function releaseRuntime(reason) {
  if (pendingScoreResult) flushPendingScoreResult();
  if (roleRefreshPending && roleBook) runDeferredRoleRefresh();
  if (runtimeState === 'active') {
    var out = engine.transportLost(reason || 'runtime_release');
    emitBytes(out);
    engine.deferAutoUntilNextStart();
  }
  if (gateway) gateway.clearWatches();
  diagStats.lastPlayingTick = null;
  if (runtimeGuard) runtimeGuard.release();
  initialized = false;
  transport.valid = false;
  transport.playing = false;
  playKnown = false;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  uiLeaseUntil = 0;
  roleRefreshPending = false;
  setTimer(0);
}

function hostActive(v) {
  var on = v === true || v === 1 || v === '1' || v === 'true';
  if (!on) {
    releaseRuntime('device_disabled');
    runtimeEnabled = false;
    setRuntimeState('passive', '');
    syncTimer();
    return;
  }
  runtimeEnabled = true;
  if (runtimeState !== 'active' || !initialized) init();
}

function hostClose() {
  releaseRuntime('device_closed');
  runtimeEnabled = false;
  setRuntimeState('passive', '');
  syncTimer();
}

function retryRuntime(andOpen) {
  var now = nowMs();
  if (runtimeState === 'active' && initialized) {
    forceTransportRead = true;
    // 显式重开：先取当前传输拍位与播放状态，再按当前轮询节拍同步一次。
    pollTransport(now);
    publishScoreNow(now, true);
    uiDirty = true;
    windowDirty = true;
    if (andOpen) {
      outlet(4, 'ylOpen', 'open');
      wakeUi(now, true);
    }
    return;
  }
  // 重复设备/不可用设备的这次调用是用户显式重试，只检查一次。
  init();
  if (andOpen && runtimeState === 'active' && initialized) {
    outlet(4, 'ylOpen', 'open');
    wakeUi(now, true);
  }
}

function openRequest() {
  retryRuntime(true);
}

function devDemo(v) {
  cmd('set', 'demoOn', v);
}

// ---------------------------------------------------------------------------
// 状态持久化（pattrstorage Blob -> pattr symbol）
// ---------------------------------------------------------------------------

function applyPersistedState() {
  if (!persistedState || persistedApplied) return;
  engine.setSettings(persistedState.settings || {}, 'restore');
  roleBook = SS.createRoleIdentity(persistedState);
  persistedApplied = true;
  roleView = { applied: {}, pending: [] };
  // 恢复分两步：先枚举轨道，再以一次性候选扫描读取各 MIDI 轨的 clips/notes，
  // 在完整快照上按结构指纹匹配角色。不预知候选 key，也不让未决候选长期参与轮询。
  restorePhase = (persistedState.records && persistedState.records.length) ? 'meta' : 'idle';
  roleRefreshPending = false;
  if (initialized) {
    if (scoreSync) {
      scoreSync.setRoles({});
      scoreSync.clearCandidateKeys();
    }
    scoreInitialized = false;
    lastScoreBatchAt = 0;
    lastNormalPollAt = 0;
    scoreNextBatchAt = 0;
    scoreNextDueAt = 0;
    scoreDrainFast = false;
    scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE;
    scoreFollowup = false;
    roleSyncNotBefore = 0;
    uiDirty = true;
    windowDirty = true;
    publishScoreNow(nowMs());
    emitDeviceState();
  }
}

function ylState(text) {
  if (typeof text !== 'string' || !text) return;
  var payload = text.slice(0, 4) === 'YL1.' ? text.slice(4) : text;
  var full = text.slice(0, 4) === 'YL1.' ? text : 'YL1.' + text;
  var st = null;
  try { st = SS.decodeState(payload); } catch (e) { st = null; }
  if (!st) return;
  if (userTouched) return; // 本会话的用户显式配置优先，晚到的 Blob 不得覆盖
  if (persistedApplied && full === stateEncoded) return;
  stateSeen = true;
  stateEncoded = full;
  persistedState = st;
  persistedApplied = false;
  if (initialized) applyPersistedState();
}

function persistNow() {
  if (!initialized || !roleBook) return;
  // pattr autorestore 可能晚于 init 到达；在它出现前不把默认空状态写回，
  // 避免覆盖 Blob。用户显式修改立即可写；超过宽限仍无 Blob 则视为新设备。
  if (!stateSeen && !userTouched && nowMs() < stateGraceUntil) return;
  var encoded = 'YL1.' + SS.encodeState(roleBook.getState(engine.getSettings()));
  if (encoded === stateEncoded) return;
  stateEncoded = encoded;
  outlet(3, encoded);
}

// ---------------------------------------------------------------------------
// 谱面同步适配（ScoreSync API 由模块提供）
// ---------------------------------------------------------------------------

function readOwnName() {
  ownTrackName = '';
  if (!gateway) return;
  try {
    var p = gateway.getOwnTrackPath();
    if (p) ownTrackName = gateway.getString(p, 'name') || '';
  } catch (e) { lastError = String((e && e.message) || e); }
}

function rolePendingCount() {
  return roleView && roleView.pending ? roleView.pending.length : 0;
}

function trackSnapshotArray() {
  var arr = [];
  if (!scoreSync || !scoreSync.trackSnapshots) return arr;
  var map = scoreSync.trackSnapshots;
  for (var key in map) {
    if (Object.prototype.hasOwnProperty.call(map, key) && map[key]) arr.push(map[key]);
  }
  return arr;
}

function nonPlayingMidiKeys() {
  var out = [];
  var list = scoreSync && scoreSync.tracks ? scoreSync.tracks : [];
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (t && !t.isPlayingTrack) out.push(String(t.key));
  }
  return out;
}

function pendingCandidateKeys(view) {
  var map = {};
  var pending = (view && view.pending) || [];
  for (var i = 0; i < pending.length; i++) {
    var keys = pending[i].candidateKeys || [];
    for (var j = 0; j < keys.length; j++) map[String(keys[j])] = true;
  }
  return Object.keys(map);
}

function appliedSig(view) {
  var a = (view && view.applied) || {};
  var keys = Object.keys(a).sort();
  var parts = [];
  for (var i = 0; i < keys.length; i++) parts.push(keys[i] + '=' + a[keys[i]]);
  return parts.join(',');
}

/*
 * 角色切换期间只屏蔽角色发生变化的轨道：
 *  - 撤销/替换的旧角色立即退出调度；新增/替换的新角色从读取完成拍起加入；
 *  - 角色未变的轨继续使用上一完整快照的目标，长音与后续起音不中断；
 *  - handleScoreResult 在同步不完整/失败时也会调用，覆盖恢复、开窗等所有同步入口。
 */
function roleChangedTrackKeys(joining) {
  var out = [];
  if (!engine || !roleView) return out;
  var applied = roleView.applied || {};
  var seen = {};
  var tracks = (engine.snapshot && engine.snapshot.tracks) || [];
  for (var i = 0; i < tracks.length; i++) {
    var t = tracks[i];
    if (!t) continue;
    var key = String(t.key);
    if (seen[key]) continue;
    seen[key] = true;
    var oldRole = String(t.role || 'none');
    var newRole = String(applied[key] || 'none');
    if (oldRole !== newRole && (joining ? newRole : oldRole) !== 'none') out.push(key);
  }
  if (!joining) return out;
  var appliedKeys = Object.keys(applied);
  for (var j = 0; j < appliedKeys.length; j++) {
    var k = appliedKeys[j];
    if (seen[k]) continue;
    seen[k] = true;
    var role = String(applied[k] || 'none');
    if (role !== 'none') out.push(String(k));
  }
  return out;
}

function syncRoleTargetFilter() {
  if (!engine || !roleView) return [];
  var rel = engine.setRoleChangeTrackFilter(roleChangedTrackKeys());
  if (rel && rel.length) emitBytes(rel);
  return rel || [];
}

function applyEnginePublication(res) {
  if (!res || !res.changed || !res.snapshot) return false;
  // ScoreSync 只给完整快照；唯一的目标构造/显示判定索引在 engine.setPublishedIndex 内。
  var applied = false;
  if (engine._indexRebuildPending && engine.scoreVersion === Number(res.version)) {
    applied = engine.finishPublishedIndexes();
  } else {
    applied = engine.setPublishedIndex({ version: res.version, snapshot: res.snapshot });
  }
  if (applied) {
    scoreStats.published++;
    uiDirty = true;
    windowDirty = true;
  }
  return applied;
}

/* 未决身份的一次性候选核对：设置打开、刷新或轨道清单变化时调用，不在每轮重加。 */
function requestCandidateScan() {
  if (!scoreSync || restorePhase !== 'idle' || !roleBook) return false;
  var keys = pendingCandidateKeys(roleView);
  if (!keys.length) return false;
  scoreSync.setCandidateKeys(keys);
  scoreFollowup = true;
  return true;
}

function handleScoreResult(res, now, phaseAtCall) {
  if (!res) return;
  syncRoleTargetFilter();
  var stats = res.stats || {};
  var eligible = Number(stats.clipsEligible) || 0;
  if (eligible > 0) {
    var nextNormal = eligible > 1 ? SCORE_NORMAL_POLL_MS_MULTI : SCORE_NORMAL_POLL_MS_SINGLE;
    if (nextNormal !== scoreNormalPollMs) {
      scoreNormalPollMs = nextNormal;
      if (scoreSync) scoreSync.options.normalPollMs = nextNormal;
    }
  }
  scoreStats.notesReads += Number(stats.notesReads) || 0;
  var errs = res.readErrors || [];
  if (errs.length) {
    scoreErrorText = formatReadError(errs[0]);
    if (!scoreFailureSince) scoreFailureSince = now;
    enforceScoreFailureTimeout(now);
    scoreNextBatchAt = now + ((scoreSync && scoreSync.options.retryMs) || 300);
    scoreDrainFast = false;
    return;
  }
  if (!res.complete) {
    // 一批尚未读完（非错误）：保留旧版本，下一轮优先补齐强制片段。
    scoreNextBatchAt = now + 100;
    scoreDrainFast = false;
    return;
  }
  scoreFailureSince = 0;
  scoreErrorText = '';
  scoreNextBatchAt = 0;
  scoreDrainFast = false;
  if (engine.autoSuspended) { engine.resumeAutomation(); uiDirty = true; }
  applyEnginePublication(res);

  if (roleBook && phaseAtCall === 'idle' && restorePhase === 'idle') {
    if (res.identityChanged && !res.tracksChanged && scoreInitialized && rolePendingCount() === 0) {
      // 仅音符/片段内容变化、轨道与角色映射稳定且无未决记录：角色仍有效，
      // 只有“刷新已绑定记录指纹并持久化”需要重算。把它与编辑发布/索引重建分开，
      // 在下一空闲心跳执行；本轮仍立即发布谱面与索引。
      roleRefreshPending = true;
      roleRefreshDeferred++;
    } else if (res.identityChanged || !scoreInitialized) {
      var before = appliedSig(roleView);
      var view = roleBook.reconcile(trackSnapshotArray());
      roleView = view;
      var after = appliedSig(view);
      if (after !== before) {
        scoreSync.setRoles(view.applied || {});
        scoreFollowup = true;
        uiDirty = true;
      }
      syncRoleTargetFilter();
      // 未决记录不在这里重新加候选键；只有明确的刷新触发才开启下一轮核对。
      if (res.tracksChanged && rolePendingCount() > 0) requestCandidateScan();
      persistNow();
      if (settingsSubscribed) sendTracks();
    } else if (res.tracksChanged) {
      // 无关轨改名等只更新设置页轨道清单，不重算指纹、不清判定。
      sendTracks();
    }
  } else if (res.tracksChanged && settingsSubscribed && restorePhase === 'idle') {
    sendTracks();
  }
  if (Number(stats.pollsPending) > 0) {
    scoreNextBatchAt = now + SCORE_SYNC_POLL_FOLLOWUP_MS;
    scoreDrainFast = true;
  }
  scoreInitialized = true;
}

function enforceScoreFailureTimeout(now) {
  if (scoreFailureSince > 0 && now - scoreFailureSince >= 1000 && !engine.autoSuspended) {
    var rel = engine.suspendAutomation('snapshot_unavailable');
    emitBytes(rel);
    uiDirty = true;
  }
}

function flushPendingScoreResult() {
  if (!pendingScoreResult) return false;
  var p = pendingScoreResult;
  pendingScoreResult = null;
  handleScoreResult(p.res, p.now, p.phase);
  return true;
}

/*
 * 延后发布时，先在 engine.tick 之前只构造并切换调度目标（index.targets），
 * 让本轮示范调度直接读新谱面；判定/窗口索引在同拍 engine.tick 之后完成。
 * 这样既不会用旧谱面触发已失效的音符，也不会把整次索引重建挡在调度前。
 */
function preApplyPendingScoreTargets() {
  if (!pendingScoreResult) return false;
  var res = pendingScoreResult.res;
  if (!res || !res.complete || !res.changed || !res.snapshot) return false;
  return engine.applyPublishedTargets({ version: res.version, snapshot: res.snapshot });
}

/*
 * 驱动 ScoreSync 一次（元数据随每次调用重扫；音符按轮询/强制批次预算读取）。
 * 恢复顺序：meta（列轨）→ notes（一次性候选指纹核对）→ active（应用角色后首发）。
 * 普通同步只读取已绑定角色轨与显式候选；候选扫描完成即停。force 已移除：
 * 窗口重开/刷新只让这一次同步现在发生，不改变 notes 的轮询节奏。
 */
function publishScoreNow(now, keepPollAnchor) {
  if (!initialized || !gateway) return null;
  flushPendingScoreResult();
  scoreSyncRanThisTick = true;
  scoreFollowup = false;
  // 任何一次实际同步都已经使用当前角色，撤销停播无窗的角色同步相位。
  roleSyncNotBefore = 0;
  if (!scoreSync) {
    scoreSync = new ScoreSync(gateway, {
      roles: roleView.applied || {},
      activePollMs: 300,
      normalPollMs: scoreNormalPollMs,
      retryMs: 300,
      metaDebounceMs: SCORE_META_DEBOUNCE_MS,
      previewBeats: engine.settings.previewBeats,
      pastBeats: 1,
    });
    scoreInitialized = false;
  }
  var effectiveNormalPollMs = scoreNormalPollMs;
  if (transport.valid && transport.playing && effectiveNormalPollMs > SCORE_PLAYING_NORMAL_POLL_MS) {
    effectiveNormalPollMs = SCORE_PLAYING_NORMAL_POLL_MS;
  }
  if (scoreSync.options.normalPollMs !== effectiveNormalPollMs) {
    scoreSync.options.normalPollMs = effectiveNormalPollMs;
  }
  var metaDebounce = ((transport.valid && transport.playing) || now < uiLeaseUntil)
    ? SCORE_META_DEBOUNCE_MS : 0;
  if (scoreSync.options.metaDebounceMs !== metaDebounce) {
    scoreSync.options.metaDebounceMs = metaDebounce;
  }
  var t0 = nowMs();
  var phaseAtCall = restorePhase;
  scoreStats.batches++;
  var res = null;
  var envBase = {
    playing: transport.valid && transport.playing,
    currentBeat: transport.valid ? transport.beat : 0,
    previewBeats: engine.settings.previewBeats,
    pastBeats: 1,
    budgetMs: SCORE_SYNC_BUDGET_MS,
  };
  try {
    gateway.beginRead(phaseAtCall === 'idle' && transport.valid && transport.playing && transport.loop);
    try {
      if (phaseAtCall === 'meta') {
        scoreSync.clearCandidateKeys();
        scoreSync.setRoles({});
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: {} }));
      } else if (phaseAtCall === 'notes') {
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: {} }));
      } else {
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: roleView.applied || {} }));
      }
    } finally {
      gateway.endRead();
    }
  } catch (e) {
    res = {
      complete: false, changed: false, version: scoreSync.version, readErrors: [{ scope: 'sync', error: String((e && e.message) || e) }], stats: {},
    };
  }
  var dt = nowMs() - t0;
  scoreStats.lastMs = dt;
  if (res && res.stats && res.stats.metaMs > scoreStats.metaMaxMs) scoreStats.metaMaxMs = res.stats.metaMs;
  if (dt > scoreStats.maxMs) scoreStats.maxMs = dt;

  var succeeded = res && res.complete && !(res.readErrors && res.readErrors.length);
  // 读取期间宿主可能继续播放。只对新角色采样就绪拍，延迟发布也沿用这一拍。
  if (succeeded && res.changed && transport.valid && transport.playing && engine.scheduler.wasPlaying) {
    var joining = roleChangedTrackKeys(true);
    if (joining.length) engine.scheduler.markTracksReady(joining, readSetNumber('current_song_time'));
  }
  if (phaseAtCall === 'meta' && succeeded) {
    scoreSync.setCandidateKeys(nonPlayingMidiKeys());
    restorePhase = 'notes';
    scoreFollowup = true;
  } else if (phaseAtCall === 'notes' && succeeded) {
    // 候选 notes 已齐：只在完整快照上匹配持久身份；未决保持待确认，不长期轮询。
    var view = roleBook.reconcile(trackSnapshotArray());
    roleView = view;
    scoreSync.setRoles(view.applied || {});
    syncRoleTargetFilter();
    persistNow();
    if (settingsSubscribed) sendTracks();
    if (Object.keys(view.applied || {}).length) {
      restorePhase = 'active';
      scoreFollowup = true;
    } else {
      restorePhase = 'idle';
    }
  } else if (phaseAtCall === 'active' && succeeded) {
    restorePhase = 'idle';
  }
  if (res && res.complete && res.changed && scoreInitialized
      && dt >= SCORE_PUBLICATION_DEFER_SYNC_MS) {
    // 同步已用掉较多时间：先保留完整结果，下一拍再建索引/发布给引擎，
    // 避免同一次心跳叠加成长阻塞。ScoreSync 已发布完整版本，不存在半成品。
    pendingScoreResult = { res: res, now: now, phase: phaseAtCall };
    scorePublicationDeferred++;
    scoreNextBatchAt = 0;
    scoreDrainFast = false;
  } else {
    handleScoreResult(res, now, phaseAtCall);
  }
  scoreNextDueAt = res && res.stats ? Number(res.stats.nextDueAt) || 0 : 0;
  // 显式 UI 刷新/重开只重扫元数据；即使这次没读到到期音符，也不能推迟
  // 普通音符轮询的下一次到期（否则编辑后开窗/刷新会把 2s 上限推到 2.4s+）。
  if (!keepPollAnchor) {
    lastScoreBatchAt = now;
    var notesRead = res && res.stats ? Number(res.stats.notesReads) || 0 : 0;
    var activeUiEmpty = now < uiLeaseUntil && notesRead === 0;
    var playingEmpty = transport.valid && transport.playing && notesRead === 0;
    // 窗租约早期空扫、播放中空扫只更新时间戳，不改普通轮询锚点；实际读到音符才算完成一次核对。
    if (!activeUiEmpty && !playingEmpty) lastNormalPollAt = now;
  }
  return res;
}

function formatReadError(e) {
  if (!e) return 'unknown read error';
  var scope = e.scope || 'read';
  var path = e.path || '';
  var msg = e.error || String(e);
  return scope + (path ? ' @ ' + path : '') + ': ' + msg;
}

function maybeSyncScores(now) {
  if (!initialized) return;
  if (scoreFollowup) {
    if (roleSyncNotBefore > 0 && now < roleSyncNotBefore) return;
    roleSyncNotBefore = 0;
    publishScoreNow(now);
    return;
  }
  if (scoreNextBatchAt > 0) {
    if (now >= scoreNextBatchAt) publishScoreNow(now);
    return;
  }
  var interval = 180;
  var activeUi = now < uiLeaseUntil;
  var playing = transport.valid && transport.playing;
  var anchor = lastScoreBatchAt;
  // 停播仍需满足轮询字段上限；主同步在普通轮询到期后 50ms 触发，
  // 为 6ms 预算外尚未读完的片段（每拍至少读 1 个）留出补读与发布时间。
  // E1 单片段 10s 内核对 5 次（初始预热读取不计入该窗口）。
  if (!playing) {
    interval = activeUi ? 400 : scoreNormalPollMs + SCORE_NORMAL_SYNC_MARGIN_MS;
    // 停播空闲用普通轮询锚点，避免窗租约结束前最后一次 400ms 空扫把到期的音符再推后 1950ms。
    if (!activeUi) anchor = lastNormalPollAt;
  }
  if (!scoreInitialized) {
    // 首次同步通常已在 init/状态恢复中完成；这里兜底并限制等待。
    if (now - lastScoreBatchAt >= 100) publishScoreNow(now);
    return;
  }
  if (playing && (gateway.notesChanged || (scoreNextDueAt > 0 && now >= scoreNextDueAt))) {
    publishScoreNow(now);
    return;
  }
  // 停播空闲有 ScoreSync 回报的最早到期时刻时按到期唤醒，不再依赖“上次空扫”
  // 的粗粒度锚点；这样窗租约结束、播放→停播、显式刷新都不会把到期音符推后。
  if (!playing && !activeUi && scoreNextDueAt > 0) {
    // 与旧主节奏保留同样的 50ms 余量：单片段 10s 仍恰为 5 次核对，且给读取/发布留时间。
    if (now >= scoreNextDueAt + SCORE_NORMAL_SYNC_MARGIN_MS) publishScoreNow(now);
    return;
  }
  if (now - anchor >= interval) publishScoreNow(now);
}

// ---------------------------------------------------------------------------
// 传输轮询：属性分开读取；停播/关闭时低频；失败立即停自动
// ---------------------------------------------------------------------------

function failTransport(now, detail) {
  if (gateway) gateway.clearWatches();
  transportErrorText = detail || 'transport read failed';
  var wasValid = transport.valid;
  transport.valid = false;
  transport.playing = false;
  playKnown = false;
  forceTransportRead = false;
  lastError = transportErrorText;
  if (wasValid || engine.transport.valid) {
    var lost = engine.transportLost('transport_lost');
    emitBytes(lost);
  }
  // 传输失联按 100ms → 1s 退避重试，不在每个心跳上强制重读。
  transportBackoffMs = transportBackoffMs > 0
    ? Math.min(TRANSPORT_RETRY_MAX_MS, transportBackoffMs * 2)
    : TRANSPORT_RETRY_MIN_MS;
  transportRetryAt = now + transportBackoffMs;
  syncTimer();
  uiDirty = true;
  windowDirty = true;
}

function pollTransport(now) {
  // 传输无效时只有显式 force（重开/重试）或退避到期才碰 LOM；
  // transport.failures 的连续失败会指数拉长间隔，恢复成功即清零。
  if (!transport.valid && !forceTransportRead && now < transportRetryAt) return false;
  var force = forceTransportRead || !playKnown || !transport.valid;
  forceTransportRead = false;

  var observedPlaying = transport.playing;
  var needPlayState = !force && now - lastPlayStatePollAt >= PLAY_STATE_POLL_MS;
  if (needPlayState) {
    var p = readSetNumber('is_playing');
    lastPlayStatePollAt = now;
    if (p === null) { failTransport(now, 'is_playing read failed'); return false; }
    observedPlaying = !!p;
    if (observedPlaying !== transport.playing) force = true;
  }

  // 停播静止时不会有新的 paint。最后一帧已确认的窗口仍要能感知定位。
  var uiActive = now < uiLeaseUntil || uiCanWake();
  var needFullStopped = !transport.playing && (force || (uiActive && now - lastStopFullPollAt >= STOP_FULL_POLL_MS));
  var temp = {
    beat: transport.beat, bpm: transport.bpm, playing: transport.playing,
    loop: transport.loop, loopStart: transport.loopStart, loopEnd: transport.loopEnd,
    wallMs: transport.wallMs,
  };

  if (force) {
    // Read every property for a coherent starting sample; never partially apply.
    var b0 = readSetNumber('current_song_time');
    var p0 = readSetNumber('is_playing');
    var t0 = readSetNumber('tempo');
    var l0 = readSetNumber('loop');
    var ls0 = readSetNumber('loop_start');
    var ll0 = readSetNumber('loop_length');
    if (b0 === null || p0 === null || t0 === null || l0 === null || ls0 === null || ll0 === null
        || !(t0 > 0) || !(ll0 >= 0)) {
      failTransport(now, 'transport read failed');
      return false;
    }
    temp.beat = b0; temp.bpm = t0; temp.playing = !!p0; temp.loop = !!l0;
    observedPlaying = temp.playing;
    temp.loopStart = ls0; temp.loopEnd = ls0 + ll0; temp.wallMs = now;
    lastTempoPollAt = now; lastLoopPollAt = now; lastPlayStatePollAt = now;
    if (!temp.playing) lastStopFullPollAt = now;
  } else if (temp.playing) {
    var b1 = readSetNumber('current_song_time');
    if (b1 === null) { failTransport(now, 'current_song_time read failed'); return false; }
    temp.beat = b1; temp.wallMs = now;
    if (now - lastTempoPollAt >= TEMPO_POLL_MS) {
      var t1 = readSetNumber('tempo');
      if (t1 === null || !(t1 > 0)) { failTransport(now, 'tempo read failed'); return false; }
      temp.bpm = t1; lastTempoPollAt = now;
    }
    if (now - lastLoopPollAt >= LOOP_POLL_MS) {
      var l1 = readSetNumber('loop');
      var ls1 = readSetNumber('loop_start');
      var ll1 = readSetNumber('loop_length');
      if (l1 === null || ls1 === null || ll1 === null || !(ll1 >= 0)) {
        failTransport(now, 'loop read failed'); return false;
      }
      temp.loop = !!l1; temp.loopStart = ls1; temp.loopEnd = ls1 + ll1; lastLoopPollAt = now;
    }
  } else if (needFullStopped) {
    var b2 = readSetNumber('current_song_time');
    var t2 = readSetNumber('tempo');
    var l2 = readSetNumber('loop');
    var ls2 = readSetNumber('loop_start');
    var ll2 = readSetNumber('loop_length');
    if (b2 === null || t2 === null || l2 === null || ls2 === null || ll2 === null || !(t2 > 0) || !(ll2 >= 0)) {
      failTransport(now, 'stopped transport read failed');
      return false;
    }
    temp.beat = b2; temp.bpm = t2; temp.loop = !!l2; temp.loopStart = ls2; temp.loopEnd = ls2 + ll2;
    temp.wallMs = now; lastTempoPollAt = now; lastLoopPollAt = now; lastStopFullPollAt = now;
  }

  // Set-length/loop bounds validation; no NaN in scheduler.
  if (!isFinite(temp.beat) || temp.loopEnd - temp.loopStart < 0) {
    failTransport(now, 'transport validation failed');
    return false;
  }

  if (!force) temp.playing = observedPlaying;

  // 直接比较采样字段，避免每个 5ms 心跳把拍位和循环边界反复转成字符串。
  var loopChanged = temp.loop !== transport.loop || (temp.loop &&
    (temp.loopStart !== transport.loopStart || temp.loopEnd !== transport.loopEnd));
  if (loopChanged) windowDirty = true;
  if (!transport.valid || loopChanged || temp.playing !== transport.playing
      || temp.beat !== transport.beat || temp.bpm !== transport.bpm) uiDirty = true;
  transport.beat = temp.beat; transport.bpm = temp.bpm; transport.playing = temp.playing;
  transport.loop = temp.loop; transport.loopStart = temp.loopStart; transport.loopEnd = temp.loopEnd;
  transport.wallMs = temp.wallMs; transport.valid = true;
  playKnown = true;
  transportErrorText = '';
  transportBackoffMs = 0;
  transportRetryAt = 0;

  if (gateway && gateway.observeLoop && (!transport.playing || !transport.loop)) {
    gateway.clearWatches();
    scoreNextDueAt = now;
  }
  syncTimer();
  return true;
}

// ---------------------------------------------------------------------------
// UI 传输：有界、单份待绘状态；关闭/不可见由 ack 租约自然停推
// ---------------------------------------------------------------------------

function uiLeaseActive(now) { return runtimeState === 'active' && initialized && now < uiLeaseUntil; }

function uiCanWake() {
  return uiAckedSeq > 0 && uiAckedSeq === uiSeq && uiPendingSeq === 0;
}

function wakeUi(now, force) {
  // 旧动画由 UI 在 uiHello/长间隔时自行清理；核心保留最近的判定/起音，
  // 刚命中后打开窗口仍能看到余留反馈。
  uiLeaseUntil = now + UI_HELLO_LEASE_MS;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  uiDirty = true;
  windowDirty = true;
  nextUiSendAt = 0;
  if (now === undefined) now = nowMs();
  pumpUi(now, force !== false);
}

// 窗口子 patcher 的 loadbang 直接发裸消息 uiHello（不是 cmd uiHello）。
function uiHello() { cmd('uiHello'); }

function uiAck(seq) {
  var n = Number(seq);
  if (!uiPendingSeq || n !== uiPendingSeq) return;
  uiAckedSeq = n;
  uiPendingSeq = 0;
  uiLeaseUntil = nowMs() + UI_LEASE_MS;
}

function seqToWindowText(occ) {
  return [
    occ.id, occ.visualId, occ.pitch, round(occ.onsetBeat, 5), round(occ.endBeat, 5),
    occ.role, occ.velocity, occ.isPreviewCopy ? 1 : 0, occ.roundIndex,
    round(occ.baseOnsetBeat, 5), round(occ.baseEndBeat, 5),
  ];
}

function uiFrameIntervalMs() {
  if (uiDegradeLevel >= 2) return UI_FRAME_MS_DEGRADED_2;
  if (uiDegradeLevel >= 1) return UI_FRAME_MS_DEGRADED_1;
  return UI_FRAME_MS;
}

function activeCarryIds(anchor) {
  var ids = [];
  if (!transport.loop || anchor < transport.loopStart || anchor >= transport.loopEnd) return ids;
  try {
    var voices = engine.scheduler.getActiveVoices() || [];
    for (var i = 0; i < voices.length; i++) {
      if (voices[i] && voices[i].onsetBeat < transport.loopStart - 1e-9
          && voices[i].targetId !== undefined && voices[i].targetId !== null) {
        ids.push(String(voices[i].targetId));
      }
    }
  } catch (e) { ids = []; }
  ids.sort();
  return ids;
}

function buildWindow(anchorBeat, carry) {
  var preview = engine.settings.previewBeats + UI_MARGIN_BEATS;
  // 经过区高度约为预览区的 1/4（4/8/16 拍 → 1/2/4 拍），再留 0.25 拍余量。
  var pastBeats = engine.settings.previewBeats * 0.25 + 0.25;
  // 循环激活前已经真实起音且调度器仍按住的长音，只保留本轮尾音；折返后不复活。
  var loop = { enabled: transport.loop, start: transport.loopStart, end: transport.loopEnd, carry: carry };
  var disp = engine.visibleIndex.queryDisplay(anchorBeat, preview, loop, { pastBeats: pastBeats });
  var occ = [];
  for (var i = 0; i < disp.occurrences.length; i++) occ.push(seqToWindowText(disp.occurrences[i]));
  return {
    id: ++windowId,
    version: engine.scoreVersion || 0,
    anchorBeat: round(anchorBeat, 5),
    throughBeat: round(anchorBeat + preview, 5),
    previewBeats: engine.settings.previewBeats,
    loopActive: !!disp.loopActive,
    loopInfo: disp.loopInfo || null,
    loopMarkers: disp.loopMarkers || [],
    truncated: !!disp.truncated,
    occurrences: occ,
  };
}

function windowSignature(anchorBeat, carry) {
  return [engine.scoreVersion, engine.visibleIndex.targets.length, engine.settings.previewBeats,
    transport.loop ? 1 : 0, round(transport.loopStart, 4), round(transport.loopEnd, 4),
    carry.join(','), anchorBeat].join('|');
}

function buildUiSnapshot(now, currentWinId) {
  var fb = engine.getFeedbackView(now);
  var status = engine.getStatus();
  if (runtimeState !== 'active') {
    status = { code: 'route_' + runtimeState, text: runtimeMessage, action: runtimeState === 'unavailable' ? 'retry' : 'none' };
  } else if (rolePendingCount() > 0) {
    status = { code: 'track_issue', text: '确认谱面轨', action: 'settings' };
  } else if (transportErrorText || scoreFailureSince > 0 || engine.autoSuspended) {
    status = { code: engine.autoSuspended ? 'snapshot_suspended' : 'snapshot_error', text: '同步暂停', action: 'retry' };
  }
  var playing = transport.valid && transport.playing;
  // 与 ylwin occurrence 同一 5 位取整，避免三连音等 1/3 拍值因浮点尾差匹配不到音块。
  var sustainsOut = [];
  for (var si = 0; si < fb.sustains.length; si++) {
    var su = fb.sustains[si];
    var suOut = {};
    for (var sk in su) if (Object.prototype.hasOwnProperty.call(su, sk)) suOut[sk] = su[sk];
    suOut.onsetBeat = round(su.onsetBeat, 5);
    suOut.endBeat = round(su.endBeat, 5);
    sustainsOut.push(suOut);
  }
  return {
    seq: uiSeq,
    t: playing ? transport.wallMs : now,
    beat: round(transport.beat, 5),
    bpm: round(transport.bpm, 2),
    playing: playing ? 1 : 0,
    loop: transport.loop ? 1 : 0,
    loopStart: round(transport.loopStart, 4),
    loopEnd: round(transport.loopEnd, 4),
    beatValid: transport.valid ? 1 : 0,
    scoreVersion: engine.scoreVersion || 0,
    winId: currentWinId || 0,
    playingTrackName: ownTrackName || '—',
    handMode: engine.settings.handMode,
    demoOn: engine.settings.demoOn ? 1 : 0,
    demoArmed: engine.autoGate === 'waitStart' ? 1 : 0,
    accompanyOn: (engine.settings.accompanyOn && engine.settings.handMode !== 'both') ? 1 : 0,
    feedbackOn: engine.settings.feedbackOn ? 1 : 0,
    previewBeats: engine.settings.previewBeats,
    keyboardSize: engine.settings.keyboardSize,
    displayMode: engine.settings.displayMode,
    hitMs: engine.settings.hitMs,
    earlyLateMs: engine.settings.earlyLateMs,
    calibrationMs: engine.settings.calibrationMs,
    livePitches: engine.getLivePitches(),
    sustains: sustainsOut,
    onsets: fb.onsets,
    feedbackEpoch: fb.feedbackEpoch,
    hiddenUnsplit: engine.hiddenUnsplit,
    route: { state: runtimeState, message: runtimeMessage },
    status: status,
    chart: {
      total: engine.index.counts ? engine.index.counts.targets : 0,
      visible: engine.visibleTargets.length,
    },
    pendingRoles: rolePendingCount(),
  };
}

function resetWindowCache() {
  loopWindowIds.clear();
  loopWindowSize = 0;
  selectedWindowId = 0;
}

function canBufferFrames() {
  if (bufferUnavailable || typeof MaxString !== 'function') return false;
  if (frameBuffer) return true;
  try {
    frameBuffer = new MaxString('', '@name', ownerId + '-frame');
    if (!frameBuffer.name) throw new Error('unnamed frame');
    return true;
  } catch (e) {
    bufferUnavailable = true;
    return false;
  }
}

function pumpUi(now, force) {
  if (!uiLeaseActive(now)) {
    // 静止到期不等同于关窗。首次变化仅请求一次重绘，不排队、不发谱面。
    // 只有窗口真的 paint 并回送 uiHello 后，才恢复最新快照。
    if (runtimeState === 'active' && initialized && uiDirty && uiCanWake()) {
      uiAckedSeq = 0;
      outlet(1, 'ylwake');
    }
    return;
  }
  if (!force && now < nextUiSendAt) return;
  if (uiPendingSeq > 0 && now >= uiPendingSince && now - uiPendingSince < UI_STALL_RESEND_MS) {
    // 一帧在途时不排队；等待下一次 paint 的 ack。
    if (!force) return;
  }
  if (!uiDirty && !force) return;
  var currentBeat = transport.valid ? engine._estimateBeat(now) : transport.beat;
  // 已有两拍预读，每拍发一次完整窗口。小数循环边界必须切回对应的时间轴。
  var anchor = Math.floor(currentBeat);
  if (transport.loop && currentBeat >= transport.loopStart && currentBeat < transport.loopEnd) {
    anchor = Math.max(anchor, transport.loopStart);
  } else if (transport.loop && currentBeat >= transport.loopEnd) {
    anchor = Math.max(anchor, transport.loopEnd);
  }
  var carry = activeCarryIds(anchor);
  var sig = windowSignature(anchor, carry);
  var buffered = canBufferFrames();
  var reset = windowDirty || (uiPendingSeq > 0 && buffered);
  if (reset) resetWindowCache();
  var win = null;
  if (reset || sig !== lastWindowSig) {
    var cacheable = buffered && transport.loop && anchor >= transport.loopStart && anchor < transport.loopEnd;
    if (cacheable && loopWindowIds.has(sig)) {
      selectedWindowId = loopWindowIds.get(sig);
      loopWindowHits++;
    } else {
      win = buildWindow(anchor, carry);
      if (cacheable && win.occurrences.length <= 8192) {
        if (loopWindowIds.size >= 32 || loopWindowSize + win.occurrences.length > 8192) {
          resetWindowCache();
          reset = true;
        }
        loopWindowIds.set(sig, win.id);
        loopWindowSize += win.occurrences.length;
      }
      selectedWindowId = win.id;
    }
    lastWindowSig = sig;
    windowDirty = false;
  }
  uiSeq++;
  uiPendingSeq = uiSeq;
  uiPendingSince = now;
  var snap = buildUiSnapshot(now, selectedWindowId);
  if (buffered) {
    try {
      frameBuffer.parse(JSON.stringify({ snap: snap, win: win, reset: reset }));
      outlet(1, 'ylframe', frameBuffer.name, uiSeq);
    } catch (e) {
      bufferUnavailable = true;
      buffered = false;
      resetWindowCache();
      win = buildWindow(anchor, carry);
      selectedWindowId = snap.winId = win.id;
    }
  }
  if (!buffered) {
    if (win) outlet(1, 'ylwin', JSON.stringify(win));
    outlet(1, 'ylsnap', JSON.stringify(snap));
  }
  // hello 的一次性宽限期在真正发出帧后收回：窗口不 paint/ack 时最多一个租约周期即停推。
  if (uiLeaseUntil > now + UI_LEASE_MS) uiLeaseUntil = now + UI_LEASE_MS;
  nextUiSendAt = now + uiFrameIntervalMs();
  uiDirty = windowDirty || (transport.valid && transport.playing);
  diagStats.uiFrames++;
  diagStats.lastUiAt = now;
}

function sendDiag(now) {
  if (!diagOpen || !uiLeaseActive(now) || now < nextDiagAt) return;
  nextDiagAt = now + 250;
  var active = engine.getActiveDemoVoices();
  var last = engine.lastJudgment || { kind: 'none' };
  var d = {
    midiPath: midiPath === 1 ? 'direct' : 'arbitrated',
    frameBuffer: !!frameBuffer && !bufferUnavailable, loopWindowHits: loopWindowHits,
    watches: gateway ? gateway.noteWatches.size : 0, hostNoteReads: gateway ? gateway.notesCalls : 0,
    hostNoteMaxMs: gateway ? gateway.hostNoteMaxMs : 0,
    metaMaxMs: scoreStats.metaMaxMs, playingTicksOver25: diagStats.playingTicksOver25,
    longestPlayingGap: diagStats.longestPlayingGap,
    liveOn: engine.stats.liveNoteOn, liveOff: engine.stats.liveNoteOff,
    feedbackErrors: engine.stats.feedbackErrors || 0, feedbackError: engine.lastFeedbackError || '',
    t: now, beat: round(transport.beat, 4), bpm: round(transport.bpm, 2), playing: transport.valid && transport.playing ? 1 : 0,
    loop: transport.loop ? 1 : 0, loopStart: round(transport.loopStart, 3), loopEnd: round(transport.loopEnd, 3),
    targets: engine.index.counts ? engine.index.counts.targets : 0, visible: engine.visibleTargets.length,
    scoreVersion: engine.scoreVersion || 0, noteReads: scoreStats.notesReads, scoreBatches: scoreStats.batches,
    lastScoreMs: round(scoreStats.lastMs, 2), maxScoreMs: round(scoreStats.maxMs, 2), lastScoreErr: scoreErrorText,
    transportReads: transportReads, ticks: diagStats.ticks, tickAvg: diagStats.ticks ? round(diagStats.tickSumMs / diagStats.ticks, 2) : 0,
    tickMax: round(diagStats.tickMaxMs, 2), uiFrames: diagStats.uiFrames, lastUiAt: diagStats.lastUiAt,
    liveText: pitchListText(engine.getLivePitches()), demoText: active.length ? pitchListText(active.map(function (v) { return v.pitch; })) : '—',
    lastKind: last.kind || 'none', lastDeltaMs: (last.kind && last.kind !== 'none' && typeof last.deltaMs === 'number') ? round(last.deltaMs, 2) : null,
    lastTargetId: last.targetId || '', lastOccurrence: last.occurrenceKey || '',
    hitMs: engine.settings.hitMs, earlyLateMs: engine.settings.earlyLateMs, calibrationMs: engine.settings.calibrationMs,
    resyncs: engine.stats.resyncs, softEarly: engine.stats.softEarly, softLate: engine.stats.softLate,
    route: runtimeState, routeMessage: runtimeMessage, errors: scoreErrorText || transportErrorText || lastError || '',
    snapshots: scoreStats.published, schedulerGaps: engine.scheduler.stats.gaps || 0,
    pendingRoles: rolePendingCount(),
    uiDegrade: uiDegradeLevel, uiPaintMs: round(uiPerfPaintMs, 1), uiFrameIntervalMs: uiFrameIntervalMs(),
    uiPerfIntervalMs: round(uiPerfIntervalMs, 1), uiPerfReports: uiPerfReports,
    scoreFastSkips: scoreSync ? scoreSync.counters.notesFastSkips : 0,
    scoreParseSkips: scoreSync ? scoreSync.counters.notesParseSkips : 0,
    scoreSlowReads: scoreSync ? scoreSync.counters.notesSlowReads : 0,
    scoreSigBuilds: scoreSync ? scoreSync.counters.signatureBuilds : 0,
    scorePublicationDeferred: scorePublicationDeferred,
    scorePublicationPending: pendingScoreResult ? 1 : 0,
    roleRefreshPending: roleRefreshPending ? 1 : 0,
    roleRefreshDeferred: roleRefreshDeferred,
    roleRefreshRuns: roleRefreshRuns,
    roleRefreshMaxMs: round(roleRefreshMaxMs, 2),
  };
  outlet(1, 'yldiag', JSON.stringify(d));
}

// ---------------------------------------------------------------------------
// 角色设置：当前轨列表与整组应用
// ---------------------------------------------------------------------------

function buildTracksPayload() {
  var tracksOut = [];
  var source = scoreSync && Array.isArray(scoreSync.tracks) ? scoreSync.tracks : [];
  var applied = roleView.applied || {};
  var pendingByKey = {};
  var pendingList = roleView.pending || [];
  for (var pi = 0; pi < pendingList.length; pi++) {
    var pkeys = pendingList[pi].candidateKeys || [];
    for (var pk = 0; pk < pkeys.length; pk++) pendingByKey[String(pkeys[pk])] = true;
  }
  for (var i = 0; i < source.length; i++) {
    var t = source[i];
    if (!t) continue;
    var key = String(t.key);
    tracksOut.push({
      key: key, index: t.index, name: t.name || ('轨道 ' + (t.index + 1)),
      role: applied[key] || 'none', isPlayingTrack: t.isPlayingTrack ? 1 : 0,
      clips: Number(t.clips) || 0,
      midiClips: Number(t.midiClips) || 0,
      pending: pendingByKey[key] ? 1 : 0,
      missing: 0,
      isMidi: true,
    });
  }
  var pending = [];
  var pl = roleView.pending || [];
  for (var j = 0; j < pl.length; j++) {
    var p = pl[j];
    var reason = p.status === 'missing' ? 'missing' : 'pending';
    pending.push({ role: p.role, status: p.status, reason: p.reason || reason, fingerprint: p.fingerprint || '' });
  }
  return { tracks: tracksOut, pending: pending, pendingCount: pending.length };
}

function sendTracks() {
  if (!settingsSubscribed) return;
  outlet(1, 'yltracks', JSON.stringify(buildTracksPayload()));
}

function cmdSettingsOpen(on) {
  settingsSubscribed = !!on;
  if (!settingsSubscribed) return;
  sendTracks();
  // 打开设置时对未决候选做一次核对；完成后等待下次明确触发，不每轮重加。
  var now = nowMs();
  if (requestCandidateScan()) publishScoreNow(now, true);
}

function applyRolesJson(json) {
  if (!initialized || !roleBook) return;
  var sel = [];
  try { sel = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { return; }
  if (!Array.isArray(sel)) return;
  userTouched = true;
  // 改角色前先落定上一轮完整结果：否则下一拍可能先预应用旧角色的目标，
  // 在角色已经撤销/迁移后仍按旧角色触发 MIDI。落定后本命令内会立即用新角色再同步。
  var hadPending = !!pendingScoreResult;
  if (hadPending) flushPendingScoreResult();
  // 使用 ScoreSync 最近完整轨道快照（含 active track clips/notes），不额外读非参与轨。
  var view = roleBook.applyRoles(sel, trackSnapshotArray());
  roleView = view;
  if (scoreSync) {
    scoreSync.setRoles(view.applied || {});
    // 用户刚分配角色：立刻让待确认候选的 notes 进入一轮核对，完整发布后自动清空。
    scoreSync.setCandidateKeys(pendingCandidateKeys(view));
  }
  syncRoleTargetFilter();
  restorePhase = 'idle';
  roleRefreshPending = false;
  scoreNextBatchAt = 0;
  scoreDrainFast = false;
  scoreFollowup = false;
  persistNow();
  sendTracks();
  uiDirty = true; windowDirty = true;
  // 播放中、窗口活跃或刚落定过挂起结果时必须立即按新角色同步，保证下一拍
  // engine.tick 前目标已切换。只有停播无窗且没有挂起结果的首次整轨同步
  // 才让出一个 35ms 相位，用于单片段 1900+35ms 周期与 E1 10s 五次核对。
  var now = nowMs();
  if (hadPending || (transport.valid && transport.playing) || now < uiLeaseUntil) {
    roleSyncNotBefore = 0;
    publishScoreNow(now);
  } else {
    roleSyncNotBefore = now + 35;
    scoreFollowup = true;
  }
}

// 兼容旧测试与旧消息入口：单轨角色变更仍走整组应用（不猜测未列出的轨）。
function setrole(trackKey, role) {
  applyRolesJson(JSON.stringify([{ key: String(trackKey), role: String(role) }]));
}

// ---------------------------------------------------------------------------
// 命令入口
// ---------------------------------------------------------------------------

function setSetting(key, value) {
  if (!initialized) return;
  var partial = {};
  if (key === 'demoOn' || key === 'accompanyOn' || key === 'feedbackOn') {
    partial[key] = (value === true || value === 1 || value === '1' || value === 'on');
  } else if (key === 'handMode') {
    partial[key] = String(value);
  } else if (key === 'displayMode') {
    partial[key] = String(value);
  } else if (key === 'keyboardSize' || key === 'previewBeats' || key === 'hitMs' || key === 'earlyLateMs' || key === 'calibrationMs') {
    partial[key] = Number(value);
  } else {
    return;
  }
  userTouched = true;
  engine.setSettings(partial, 'user');
  persistNow();
  emitDeviceState();
  uiDirty = true;
  // 音域仅改变键盘投影，已有窗口包含全部音高。
  if (key !== 'keyboardSize') windowDirty = true;
  if (transport.valid && transport.playing) {
    var now = nowMs();
    pumpUi(now, true);
  }
}

function cmd() {
  var args = Array.prototype.slice.call(arguments);
  var op = args[0];
  if (op === 'set') {
    setSetting(args[1], args[2]);
    return;
  }
  if (op === 'role') {
    // 旧版单轨轮换命令保留兼容：改为整组应用只改这一条。
    var key = String(args[1]); var role = String(args[2]);
    applyRolesJson(JSON.stringify([{ key: key, role: role }]));
    return;
  }
  if (op === 'applyRoles') {
    applyRolesJson(args[1]);
    return;
  }
  if (op === 'panic') {
    var out = engine.panic();
    emitBytes(out);
    persistNow();
    emitDeviceState();
    uiDirty = true; windowDirty = true;
    return;
  }
  if (op === 'retry') {
    var wasActive = runtimeState === 'active' && initialized;
    retryRuntime(false);
    if (wasActive) {
      // 显式重试：传输立即取一次；仅确实有未决候选时开启一次候选核对。
      if (requestCandidateScan()) publishScoreNow(nowMs(), true);
      uiDirty = true;
    }
    return;
  }
  if (op === 'uiHello') {
    var helloNow = nowMs();
    // 新窗口/重建的 UI 上下文从正常档开始：清掉上一窗口遗留的降级限速，等新窗口重新报告。
    uiDegradeLevel = 0;
    uiPerfPaintMs = 0;
    uiPerfIntervalMs = 0;
    if (runtimeState === 'active' && initialized && helloNow >= uiLeaseUntil) {
      forceTransportRead = true;
      pollTransport(helloNow);
      // 窗口重开只让元数据现在重扫一次；音符轮询节奏与强制读取批次保持原计划。
      publishScoreNow(helloNow, true);
    }
    wakeUi(helloNow, true);
    return;
  }
  if (op === 'uiFrameRetry') {
    if (Number(args[1]) !== uiPendingSeq) return;
    if (Number(args[2])) bufferUnavailable = true;
    uiPendingSeq = 0;
    windowDirty = uiDirty = true;
    nextUiSendAt = 0;
    return;
  }
  if (op === 'uiAck') { uiAck(args[1]); return; }
  if (op === 'uiPerf') {
    // 浮窗只在降级级别变化时报告：等级、paint EWMA、帧间隔 EWMA。
    var lvl = Number(args[1]);
    uiDegradeLevel = lvl >= 2 ? 2 : (lvl >= 1 ? 1 : 0);
    var pm = Number(args[2]);
    var im = Number(args[3]);
    if (isFinite(pm) && pm >= 0) uiPerfPaintMs = pm;
    if (isFinite(im) && im >= 0) uiPerfIntervalMs = im;
    uiPerfReports++;
    nextUiSendAt = nowMs();
    uiDirty = true;
    return;
  }
  if (op === 'settingsOpen') { cmdSettingsOpen(args[1]); return; }
  if (op === 'diag') {
    diagOpen = !!(args[1] === true || args[1] === 1 || args[1] === '1');
    nextDiagAt = 0;
    if (diagOpen) sendDiag(nowMs());
    return;
  }
  if (op === 'refresh') {
    // 显式刷新：立即重扫元数据并让未决候选做一次核对；普通 notes 仍遵循轮询/退避。
    var refreshNow = nowMs();
    forceTransportRead = true;
    pollTransport(refreshNow);
    requestCandidateScan();
    publishScoreNow(refreshNow, true);
    uiDirty = true; windowDirty = true;
    return;
  }
  if (op === 'chart') { windowDirty = true; uiDirty = true; return; }
}

function msg_int(v) { handleInput(v, emitBytes); }

// 原生直通的观察副本只更新按键与判定。即使开关刚变，也不重发排队中的副本。
function ylObserved(v) { handleInput(v, observeOnly); }
function observeOnly() {}

function handleInput(v, send) {
  if (typeof v !== 'number') return;
  if (v < 0 || v > 255) return;
  var now = nowMs();
  var beforeOn = engine.stats.liveNoteOn;
  var beforeOff = engine.stats.liveNoteOff;
  engine.handleLiveByte(v, now, send);
  // CC/弯音/触后/未完成的数据字节不改变可见状态；只有算作音符按下/松开的
  // 完整 MIDI 消息才使 UI 脏，并启动停播时的余光/淡出尾帧。
  if (engine.stats.liveNoteOn !== beforeOn || engine.stats.liveNoteOff !== beforeOff) {
    uiDirty = true;
    if (engine.settings.feedbackOn) feedbackTailUntil = now + 1100;
  }
}

function msg_float(v) { /* ignore */ }

function panic() { cmd('panic'); }

// ---------------------------------------------------------------------------
// 主心跳
// ---------------------------------------------------------------------------

function finishTick(now, t0) {
  var dt = now - t0;
  if (transport.valid && transport.playing) {
    if (diagStats.lastPlayingTick !== null) {
      var gap = t0 - diagStats.lastPlayingTick;
      if (gap > 25) diagStats.playingTicksOver25++;
      if (gap > diagStats.longestPlayingGap) diagStats.longestPlayingGap = gap;
    }
    diagStats.lastPlayingTick = t0;
  } else {
    diagStats.lastPlayingTick = null;
  }
  diagStats.ticks++;
  diagStats.tickSumMs += dt;
  if (dt > diagStats.tickMaxMs) diagStats.tickMaxMs = dt;
}

function runDeferredRoleRefresh() {
  if (!roleRefreshPending || !initialized || !roleBook) return;
  roleRefreshPending = false;
  var started = nowMs();
  var before = appliedSig(roleView);
  var view = roleBook.reconcile(trackSnapshotArray());
  roleView = view;
  syncRoleTargetFilter();
  var after = appliedSig(view);
  if (after !== before) {
    if (scoreSync) scoreSync.setRoles(view.applied || {});
    scoreFollowup = true;
    uiDirty = true;
  }
  persistNow();
  if (settingsSubscribed) sendTracks();
  var ms = nowMs() - started;
  roleRefreshRuns++;
  if (ms > roleRefreshMaxMs) roleRefreshMaxMs = ms;
}

function bang() {
  if (runtimeState !== 'active' || !initialized) return;
  var hadPending = !!pendingScoreResult;
  // 上次改谱留下的身份指纹刷新优先占一个空闲拍：即使轮询持续有到期片段，
  // 也先暂停一次谱面同步完成指纹/持久化，避免刷新被饱和轮询无限推迟。
  var rolePriority = roleRefreshPending && !hadPending;
  var pendingFlushed = false;
  scoreSyncRanThisTick = false;
  var tickStart = nowMs();
  var renew = runtimeGuard.renew(tickStart);
  if (renew.revoked) {
    // 在判定为重复/不可用并停表之前，先把上拍完整结果与待刷新指纹落定；
    // 之后不再触发持久化或轨道消息，避免重复设备写状态。
    if (hadPending) flushPendingScoreResult();
    if (roleRefreshPending && roleBook) runDeferredRoleRefresh();
    if (gateway) gateway.clearWatches();
    var rel = engine.transportLost('ownership_lost');
    emitBytes(rel);
    engine.deferAutoUntilNextStart();
    initialized = false;
    transport.valid = false;
    playKnown = false;
    setRuntimeState(renew.state === 'duplicate' ? 'duplicate' : 'unavailable', '');
    setTimer(0);
    finishTick(tickStart, tickStart);
    return;
  }
  // 新谱面必须在本拍调度前切换调度目标（index.targets）；判定/窗口索引在
  // engine.tick 之后完成，因此既不会触发旧音符，也不把整次重建压在调度前。
  if (hadPending) preApplyPendingScoreTargets();
  var t0 = nowMs();
  var polled = pollTransport(t0);
  if (polled && roleSyncNotBefore > 0
    && ((transport.valid && transport.playing) || t0 < uiLeaseUntil)) {
    // 停播无窗的角色相位等待期间开始播放/打开窗口：取消等待，并在
    // engine.tick 前用新角色同步（结果过重时也先预切换目标），绝不按旧角色发声。
    roleSyncNotBefore = 0;
    publishScoreNow(t0);
    if (pendingScoreResult) {
      preApplyPendingScoreTargets();
      hadPending = true;
    }
  }
  if (polled) {
    if (transport.valid) {
      var bytes = engine.tick({
        beat: transport.beat, bpm: transport.bpm, playing: transport.playing,
        wallMs: t0, loop: transport.loop, loopStart: transport.loopStart, loopEnd: transport.loopEnd, valid: true,
      });
      emitBytes(bytes);
      if (midiPath === 2) syncMidiPath();
      if (transport.playing) uiDirty = true;
    }
    // 调度已使用本拍切换后的新目标；此刻完成判定/窗口索引与发布记账。
    if (hadPending) {
      pendingFlushed = flushPendingScoreResult();
      if (pendingFlushed) scoreSyncRanThisTick = true;
    }
    if (!pendingFlushed && !rolePriority) maybeSyncScores(t0);
  } else if (hadPending) {
    pendingFlushed = flushPendingScoreResult();
    if (pendingFlushed) scoreSyncRanThisTick = true;
  }
  // 已记录的快照读取持续失败不依赖本轮传输是否成功，满 1s 必须挂起自动声部。
  enforceScoreFailureTimeout(t0);
  if (transport.valid && transport.playing) uiDirty = true;
  if (t0 < feedbackTailUntil && t0 < uiLeaseUntil) uiDirty = true;
  pumpUi(t0);
  sendDiag(t0);
  // 指纹/持久身份刷新与改谱发布分拍执行：本拍若已做谱面同步则留到下一空闲心跳。
  if (roleRefreshPending && !scoreSyncRanThisTick) runDeferredRoleRefresh();
  // 普通轮询补读状态变化后立即收/放慢心跳，不等下一次传输轮询。
  syncTimer();
  finishTick(nowMs(), tickStart);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {};
}
