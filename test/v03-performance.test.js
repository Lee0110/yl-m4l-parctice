'use strict';

// v0.3 性能与稳定性回归：未改谱快速路径、改谱语义保持、读取预算、UI 降级与恢复、核心降帧联动。
// 全部为离线 Node 假环境；不主张 Live 真机帧率或 CPU。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeEnv } = require('./helpers/max-env.js');
const {
  ScoreSync, scoreSyncNormalizeNotes, scoreSyncNotesSig, scoreSyncIdentityNotesSig,
  scoreSyncStateNotesSig, scoreSyncNotesUnchanged,
} = require('../src/core/score-sync.js');

// ---------- ScoreSync 假网关 ----------
function makeNote(extra) {
  return Object.assign({ note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90, mute: 0 }, extra || {});
}
function makeClip(extra) {
  return Object.assign({
    id: 101, is_midi_clip: 1, muted: 0, start_time: 0, end_time: 8,
    start_marker: 0, end_marker: 8, looping: 0, loop_start: 0, loop_end: 8,
    notes: [],
  }, extra || {});
}
function makeSyncState(notesA, notesB) {
  return {
    tracks: [
      { id: 11, name: 'Piano', midi: 1, clips: [] },
      { id: 21, name: 'LH', midi: 1, clips: [makeClip({ id: 101, end_time: 100, end_marker: 100, notes: notesA || [] })] },
      { id: 22, name: 'RH', midi: 1, clips: [makeClip({ id: 102, end_time: 100, end_marker: 100, notes: notesB || [] })] },
    ],
    mode: 'reuse',       // reuse | fresh
    readDelayMs: 0,
    reads: 0,
    copyOnRead: {},      // clipId -> notes 覆盖（模拟真实编辑，下次 getNotes 返回新内容）
  };
}
function gatewayFor(state) {
  function clipOf(p) {
    const m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
    if (!m) return null;
    const t = state.tracks[+m[1]];
    return t && t.clips ? t.clips[+m[2]] : null;
  }
  return {
    getOwnTrackPath() { return 'live_set tracks 0'; },
    getObjectId(p) {
      let m = /^live_set tracks (\d+)$/.exec(p);
      if (m && state.tracks[+m[1]]) return state.tracks[+m[1]].id;
      m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      const c = clipOf(p);
      return c ? c.id : null;
    },
    getCount(p, child) {
      if (p === 'live_set' && child === 'tracks') return state.tracks.length;
      if (child === 'arrangement_clips') {
        const m = /^live_set tracks (\d+)$/.exec(p);
        return m && state.tracks[+m[1]] ? state.tracks[+m[1]].clips.length : 0;
      }
      return 0;
    },
    getNumber(p, prop) {
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm) {
        const t = state.tracks[+tm[1]] || {};
        if (prop === 'has_midi_input') return t.midi === undefined ? 1 : t.midi;
        return 0;
      }
      const c = clipOf(p);
      return c ? (c[prop] === undefined ? 0 : c[prop]) : 0;
    },
    getString(p, prop) {
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm && prop === 'name') return (state.tracks[+tm[1]] || {}).name || '';
      return '';
    },
    getNotes(p) {
      state.reads++;
      if (state.readDelayMs > 0) {
        const until = Date.now() + state.readDelayMs;
        while (Date.now() < until) { /* busy wait: 模拟单次宿主读取耗时 */ }
      }
      const c = clipOf(p);
      if (!c) throw new Error('unknown clip ' + p);
      const src = Object.prototype.hasOwnProperty.call(state.copyOnRead, c.id) ? state.copyOnRead[c.id] : c.notes;
      if (state.mode === 'fresh') return src.map((n) => Object.assign({}, n));
      return src;
    },
  };
}
function newSync(notesA, notesB, options) {
  const state = makeSyncState(notesA, notesB);
  const sync = new ScoreSync(gatewayFor(state), Object.assign({
    roles: { '21': 'left', '22': 'right' },
    activePollMs: 300, normalPollMs: 1900, metaDebounceMs: 0,
  }, options || {}));
  return { state, sync };
}
function initialSync(sync, now) {
  let res = null;
  for (let i = 0; i < 20; i++) {
    res = sync.sync((now || 1000) + i * 10, { playing: false, currentBeat: 0 });
    if (res.complete) break;
  }
  return res;
}

function midiEventsFromBytes(bytes) {
  const events = [];
  for (let i = 0; i + 2 < bytes.length; i += 3) {
    const type = bytes[i] & 0xf0;
    const pitch = bytes[i + 1];
    const velocity = bytes[i + 2];
    if (type === 0x90 && velocity > 0) events.push({ type: 'on', pitch, velocity });
    else if (type === 0x80 || (type === 0x90 && velocity === 0)) events.push({ type: 'off', pitch });
  }
  return events;
}

// P0-03：真实核心 VM、示范开启、120 BPM，音符在 onsetBeat 起音的假环境。
function makeDemoEnv(onsetBeat) {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: onsetBeat, duration: 0.25, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 80 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(120, 20);
  ctx.cmd('set', 'demoOn', 1);
  env.run(40, 10);
  return { env, ctx };
}

// P0-04：左手 201 + 右手 202 的示范角色切换环境，读取耗时可在测试中途调整。
function makeRoleP004Env(options) {
  const tracks = [
    { id: 101, name: 'Piano', own: true },
    { id: 201, name: 'LH', clips: options.lhClips },
    { id: 202, name: 'RH', clips: options.rhClips },
  ];
  if (options.extraTrack) tracks.push(options.extraTrack);
  const env = makeEnv({
    tracks,
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  let readDelay = options.readDelay === undefined ? 7 : options.readDelay;
  gw.getNotes = (p) => { env.clock.now += readDelay; return origGetNotes(p); };
  ctx.cmd('applyRoles', JSON.stringify(options.initialRoles || [
    { key: '201', role: options.lhRole || 'left' },
    { key: '202', role: options.rhRole || 'right' },
  ]));
  const waitPitches = options.waitPitches || [];
  let ready = false;
  for (let i = 0; i < 400; i++) {
    env.run(20, 20);
    if (waitPitches.every((p) => ctx.engine.index.targets.some((t) => t.pitch === p))) { ready = true; break; }
  }
  assert.equal(ready, true, '前置：初始角色与谱面目标应已就绪');
  env.run(120, 20);
  ctx.cmd('set', 'demoOn', 1);
  env.run(40, 10);
  return { env, ctx, setReadDelay: (d) => { readDelay = d; } };
}

// 按实际 bang 步进记录 MIDI 字节及其当时的宿主拍位，供时间线断言使用。
function makeMidiTimeline(env) {
  let offset = 0;
  const events = [];
  function drain(beat) {
    const bytes = env.out[0].slice(offset);
    offset = env.out[0].length;
    const parsed = midiEventsFromBytes(bytes).map((e) => Object.assign(
      { beat: beat === undefined ? env.values.current_song_time : beat }, e));
    for (const e of parsed) events.push(e);
    return { bytes, events: parsed };
  }
  function advance(ms, step) {
    env.run(ms, step || 5, { after: () => { drain(env.values.current_song_time); } });
  }
  return { events, drain, advance };
}

test('v0.3 ScoreSync 未改谱快速路径：复用数组与新数组同内容都不重算签名、不发布', () => {
  const notesA = [makeNote({ note_id: 1, pitch: 60, start_time: 1 }), makeNote({ note_id: 2, pitch: 64, start_time: 2 })];
  const notesB = [makeNote({ note_id: 3, pitch: 67, start_time: 1.5 })];
  const { state, sync } = newSync(notesA, notesB);
  const first = initialSync(sync);
  assert.equal(first.complete, true);
  assert.equal(sync.version, 1);
  assert.equal(sync.counters.notesSlowReads, 2);
  assert.equal(sync.counters.signatureBuilds, 6);
  const versionAfter = sync.version;
  const snapshotRef = sync.snapshot;
  const lastSuccessBefore = sync._trackCache.get('21').clips[0].lastSuccessMs;

  // 复用同一数组
  let now = 5000;
  const r1 = sync.sync(now, { playing: false, currentBeat: 0 });
  assert.equal(r1.stats.notesReads, 2);
  assert.equal(r1.stats.notesFastSkips, 2);
  assert.equal(r1.stats.notesSlowReads, 0);
  assert.equal(r1.stats.signatureBuilds, 0);
  assert.equal(r1.stats.notesChanged, 0);
  assert.equal(r1.stats.publishes, 0);
  assert.equal(r1.stats.statePublishes, 0);
  assert.equal(r1.version, versionAfter);
  assert.equal(sync.snapshot, snapshotRef, '未改谱不得重建 snapshot');
  assert.equal(sync._trackCache.get('21').clips[0].lastSuccessMs, now);
  assert.ok(sync._trackCache.get('21').clips[0].lastSuccessMs > lastSuccessBefore);

  // 新数组、新对象、相同内容
  state.mode = 'fresh';
  now += 1900;
  const r2 = sync.sync(now, { playing: false, currentBeat: 0 });
  assert.equal(r2.stats.notesReads, 2);
  assert.equal(r2.stats.notesFastSkips, 2);
  assert.equal(r2.stats.signatureBuilds, 0);
  assert.equal(r2.stats.statePublishes, 0);
  assert.equal(r2.version, versionAfter);
  assert.equal(sync.counters.notesFastSkips, 4);
  assert.equal(sync.counters.signatureBuilds, 6);
});

test('v0.3 ScoreSync 逐字段改谱：快路径后仍按原三类签名语义发布完整版本', () => {
  const baseA = [
    makeNote({ note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90, mute: 0 }),
    makeNote({ note_id: 2, pitch: 64, start_time: 2, duration: 0.5, velocity: 70, mute: 0 }),
  ];
  const baseB = [makeNote({ note_id: 3, pitch: 67, start_time: 3 })];
  const cases = [
    { name: 'pitch', patch: { pitch: 61 }, score: true, identity: true, state: true },
    { name: 'start', patch: { start_time: 2.25 }, score: true, identity: true, state: true },
    { name: 'duration', patch: { duration: 2 }, score: true, identity: true, state: true },
    { name: 'velocity', patch: { velocity: 91 }, score: true, identity: true, state: true },
    { name: 'mute', patch: { mute: 1 }, score: true, identity: true, state: true },
    { name: 'probability', patch: { probability: 0.5 }, score: false, identity: true, state: true },
    { name: 'velocity_deviation', patch: { velocity_deviation: 5 }, score: false, identity: true, state: true },
    { name: 'release_velocity', patch: { release_velocity: 20 }, score: false, identity: true, state: true },
    { name: 'note_id', patch: { note_id: 99 }, score: false, identity: false, state: true },
  ];
  for (const c of cases) {
    const notesA = baseA.map((n) => Object.assign({}, n));
    const { state, sync } = newSync(notesA, baseB.map((n) => Object.assign({}, n)));
    initialSync(sync);
    assert.equal(sync.version, 1, c.name);
    const edited = notesA.map((n, i) => (i === 0 ? Object.assign({}, n, c.patch) : Object.assign({}, n)));
    state.copyOnRead[101] = edited; // 新内容（下一轮 getNotes 返回）
    state.mode = 'fresh';
    const res = sync.sync(5000, { playing: false, currentBeat: 0 });
    assert.equal(res.stats.notesReads, 2, c.name);
    assert.equal(res.stats.notesSlowReads, 1, c.name + ' 只应重算被改的片段');
    assert.equal(res.stats.notesFastSkips, 1, c.name);
    assert.equal(res.stats.notesChanged, 1, c.name);
    assert.equal(res.changed, c.score, c.name + ' score 语义');
    assert.equal(res.identityChanged, c.identity, c.name + ' identity 语义');
    assert.equal(res.stateChanged, true, c.name + ' state 必须更新');
    assert.equal(sync.version, c.score ? 2 : 1, c.name + ' version');
    const clipA = sync._trackCache.get('21').clips[0];
    const norm = scoreSyncNormalizeNotes(edited);
    assert.equal(clipA.scoreNotesSig, scoreSyncNotesSig(norm), c.name + ' score sig 与导出函数一致');
    assert.equal(clipA.identityNotesSig, scoreSyncIdentityNotesSig(norm), c.name + ' identity sig 一致');
    assert.equal(clipA.stateNotesSig, scoreSyncStateNotesSig(norm), c.name + ' state sig 一致');
    assert.equal(res.snapshot.tracks[1].clips[0].notes[0].pitch, edited[0].pitch, c.name + ' 快照为新值');
  }

  // 撤销回到原内容：score 版本再次增加；随后稳定读取不再发布
  {
    const notesA = baseA.map((n) => Object.assign({}, n));
    const { state, sync } = newSync(notesA, baseB.map((n) => Object.assign({}, n)));
    initialSync(sync);
    const edited = notesA.map((n, i) => (i === 1 ? Object.assign({}, n, { velocity: 20 }) : Object.assign({}, n)));
    state.copyOnRead[101] = edited;
    let r = sync.sync(5000, { playing: false, currentBeat: 0 });
    assert.equal(r.changed, true);
    assert.equal(sync.version, 2);
    state.copyOnRead[101] = notesA.map((n) => Object.assign({}, n));
    r = sync.sync(6900, { playing: false, currentBeat: 0 });
    assert.equal(r.changed, true, '撤销必须被识别');
    assert.equal(sync.version, 3);
    const snapRef = sync.snapshot;
    r = sync.sync(8800, { playing: false, currentBeat: 0 });
    assert.equal(r.stats.notesFastSkips, 2);
    assert.equal(r.stats.statePublishes, 0);
    assert.equal(sync.snapshot, snapRef);
    assert.equal(sync.version, 3);
  }

  // 仅顺序变化：score/identity 不变、state 变化、不升版本；同音连奏等顺序敏感字段仍更新快照
  {
    const notesA = baseA.map((n) => Object.assign({}, n));
    const { state, sync } = newSync(notesA, baseB.map((n) => Object.assign({}, n)));
    initialSync(sync);
    state.mode = 'fresh';
    state.copyOnRead[101] = [Object.assign({}, notesA[1]), Object.assign({}, notesA[0])];
    const r = sync.sync(5000, { playing: false, currentBeat: 0 });
    assert.equal(r.stats.notesSlowReads, 1);
    assert.equal(r.stats.notesFastSkips, 1);
    assert.equal(r.changed, false);
    assert.equal(r.identityChanged, false);
    assert.equal(r.stateChanged, true);
    assert.equal(sync.version, 1);
    assert.equal(r.snapshot.tracks[1].clips[0].notes[0].pitch, 64, '快照顺序按新数组更新');
  }
});

test('v0.3 ScoreSync 比较函数与 normalize 口径一致：默认值/类型别名/逐字段差异', () => {
  const variants = [
    [makeNote({ note_id: undefined, id: 7 })],
    [makeNote({ note_id: null, id: 9 })],
    [makeNote({ note_id: null, id: undefined })],
    [makeNote({ pitch: [60] })],
    [makeNote({ pitch: '60.0', velocity: '90', mute: 'false' })],
    [makeNote({ start_time: undefined, startTime: 1.5 })],
    [makeNote({ probability: undefined, velocity_deviation: undefined, release_velocity: undefined })],
    [makeNote({ probability: null })],
    [makeNote({ mute: true }), makeNote({ note_id: 2, pitch: 62 })],
    [makeNote({ pitch: NaN })],
    [makeNote({ velocity: -0 })],
    [makeNote({ note_id: NaN })],
    [makeNote({ note_id: 0, pitch: NaN, velocity: Infinity })],
    [null, makeNote({ note_id: 1 })], // 假值项被跳过
  ];
  for (const raw of variants) {
    const norm = scoreSyncNormalizeNotes(raw);
    assert.equal(scoreSyncNotesUnchanged(raw, norm), true, JSON.stringify(raw));
    assert.equal(scoreSyncNotesUnchanged(scoreSyncNormalizeNotes(raw.map((n) => (n ? Object.assign({}, n) : n))), norm), true);
  }
  // 每个字段的真差异必须判为已改
  const base = [makeNote({ note_id: 1, pitch: 60, start_time: 1.5, duration: 1, velocity: 90, mute: 0 })];
  const baseNorm = scoreSyncNormalizeNotes(base);
  const diffs = [
    { pitch: 61 }, { start_time: 1.75 }, { duration: 0.5 }, { velocity: 91 }, { mute: 1 },
    { probability: 0.5 }, { velocity_deviation: 1 }, { release_velocity: 63 }, { note_id: 2 }, { note_id: '1' }, { pitch: '61' },
  ];
  for (const d of diffs) {
    const raw = [Object.assign({}, base[0], d)];
    assert.equal(scoreSyncNotesUnchanged(raw, baseNorm), false, JSON.stringify(d));
  }
  // 顺序变化
  const two = [makeNote({ note_id: 1, pitch: 60, start_time: 1 }), makeNote({ note_id: 2, pitch: 64, start_time: 2 })];
  assert.equal(scoreSyncNotesUnchanged([two[1], two[0]], scoreSyncNormalizeNotes(two)), false);
  // 长度变化（删除/新增）
  assert.equal(scoreSyncNotesUnchanged([two[0]], scoreSyncNormalizeNotes(two)), false);
  assert.equal(scoreSyncNotesUnchanged(two, scoreSyncNormalizeNotes([two[0]])), false);
  // NaN 相等视为相同（保持 normalize 后 NaN 值不变）
  const nanNote = [makeNote({ pitch: NaN })];
  assert.equal(scoreSyncNotesUnchanged(nanNote, scoreSyncNormalizeNotes(nanNote)), true);
});

test('v0.3 ScoreSync 播放中真实编辑仍按时生效（假时钟，活跃片段轮询 300ms）', () => {
  const notesA = [makeNote({ note_id: 1, pitch: 60, start_time: 1 }), makeNote({ note_id: 2, pitch: 64, start_time: 2 })];
  const { state, sync } = newSync(notesA, [makeNote({ note_id: 3, pitch: 67, start_time: 1 })]);
  initialSync(sync);
  let now = 4000;
  // 稳定播放：每 180ms 同步一次，快路径读取，不发布
  for (let i = 0; i < 4; i++) {
    now += 180;
    const r = sync.sync(now, { playing: true, currentBeat: 1, previewBeats: 8, pastBeats: 1 });
    assert.equal(r.stats.publishes, 0);
    assert.equal(r.stats.statePublishes, 0);
  }
  const editAt = now;
  state.copyOnRead[101] = [makeNote({ note_id: 1, pitch: 62, start_time: 1 }), makeNote({ note_id: 2, pitch: 64, start_time: 2 })];
  state.mode = 'fresh';
  let detectedAt = null;
  for (let i = 0; i < 6; i++) {
    now += 180;
    const r = sync.sync(now, { playing: true, currentBeat: 1 + i * 0.36, previewBeats: 8, pastBeats: 1 });
    if (r.changed) { detectedAt = now; break; }
  }
  assert.ok(detectedAt !== null, '编辑必须发布新版本');
  assert.ok(detectedAt - editAt <= 600, '180ms 同步节奏下应在 600ms 内生效，实际 ' + (detectedAt - editAt));
  assert.equal(sync.version, 2);
  assert.equal(sync.snapshot.tracks[1].clips[0].notes[0].pitch, 62);
});

test('v0.3 ScoreSync 读取预算：大批次分轮读取、不发布半成品、强制片段优先且每轮至少读 1 个', () => {
  const tracks = [{ id: 11, name: 'Piano', midi: 1, clips: [] }];
  const clips = [];
  for (let i = 0; i < 8; i++) {
    clips.push(makeClip({ id: 200 + i, end_time: 8, end_marker: 8, notes: [makeNote({ note_id: i + 1, pitch: 60 + i, start_time: i })] }));
  }
  tracks.push({ id: 21, name: 'LH', midi: 1, clips });
  const state = { tracks, reads: 0, readDelayMs: 4, mode: 'reuse', copyOnRead: {} };
  const sync = new ScoreSync(gatewayFor(state), {
    roles: { '21': 'left' }, metaDebounceMs: 0, budgetMs: 2, maxNotesReadsPerRound: 24,
  });
  let now = 1000;
  const readsPerRound = [];
  let publishedVersionWhileIncomplete = 0;
  let res = null;
  for (let i = 0; i < 20; i++) {
    now += 10;
    const before = state.reads;
    res = sync.sync(now, { playing: false, currentBeat: 0 });
    readsPerRound.push(state.reads - before);
    if (!res.complete && sync.version > 0) publishedVersionWhileIncomplete++;
    if (res.complete) break;
  }
  assert.equal(res.complete, true);
  assert.equal(sync.version, 1);
  assert.equal(publishedVersionWhileIncomplete, 0, '半成品不得发布');
  assert.equal(state.reads, 8);
  assert.equal(readsPerRound.reduce((a, b) => a + b, 0), 8);
  assert.ok(readsPerRound.every((n) => n >= 1), '每轮至少读 1 个到期片段');
  assert.ok(readsPerRound[0] < 8, '首轮应受预算限制只读部分片段，实际 ' + readsPerRound[0]);
  assert.ok(readsPerRound.length >= 3, '8 个片段应在多轮内完成，实际轮数 ' + readsPerRound.length);
  assert.equal(res.stats.budgetExhausted || sync.counters.publishes === 1, true);
  // 完成后稳定读取走快路径，不允许每次重新规范化
  const fastBefore = sync.counters.notesFastSkips;
  res = sync.sync(now + 1900, { playing: false, currentBeat: 0 });
  assert.ok(res.stats.notesFastSkips >= 1);
  assert.ok(sync.counters.notesFastSkips > fastBefore);
});

test('v0.3 停播关窗：6ms 预算下第二个片段改为 7ms/次读取仍在 2 秒内生效（P0-01 回归）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 100, notes: [
        makeNote({ note_id: 1, pitch: 48, start_time: 0.1 }), makeNote({ note_id: 2, pitch: 52, start_time: 0.5 }),
      ] }] },
      { id: 202, name: 'RH', clips: [{ id: 502, start_time: 0, end_time: 100, notes: [
        makeNote({ note_id: 1, pitch: 64, start_time: 0.1 }), makeNote({ note_id: 2, pitch: 67, start_time: 0.5 }),
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 7; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  for (let i = 0; i < 80 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(60, 20);
  // 对齐到一次完整轮询刚结束之后，制造停播关窗的最坏起点
  const beforeReads = env.calls.noteByClip[502] || 0;
  let guard = 0;
  while ((env.calls.noteByClip[502] || 0) <= beforeReads && guard++ < 200) env.run(20, 20);
  env.tick(1);
  const versionBefore = ctx.engine.scoreVersion;
  env.clip(202, 0).notes[0].pitch = 65;
  const started = env.clock.now;
  let elapsed = null;
  for (let t = 0; t <= 5000; t += 20) {
    env.tick(20);
    if (ctx.engine.scoreVersion > versionBefore) { elapsed = env.clock.now - started; break; }
  }
  assert.notEqual(elapsed, null, '修改必须在 5 秒内被发现');
  assert.ok(elapsed <= 2000, '停播关窗下第二片段修改应在 2 秒内生效，实际 ' + elapsed + ' ms');
});

test('v0.3 播放中活跃片段不饿死远端片段（P0-01 回归）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [
        { id: 501, start_time: 100, end_time: 200, notes: [
          makeNote({ note_id: 1, pitch: 48, start_time: 100.1 }), makeNote({ note_id: 2, pitch: 52, start_time: 100.5 }),
        ] },
        { id: 503, start_time: 500, end_time: 508, notes: [
          makeNote({ note_id: 1, pitch: 50, start_time: 500.1 }), makeNote({ note_id: 2, pitch: 54, start_time: 500.5 }),
        ] },
      ] },
      { id: 202, name: 'RH', clips: [
        { id: 502, start_time: 100, end_time: 200, notes: [
          makeNote({ note_id: 1, pitch: 64, start_time: 100.1 }), makeNote({ note_id: 2, pitch: 67, start_time: 100.5 }),
        ] },
      ] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 7; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  for (let i = 0; i < 120 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(60, 20);
  env.play(100);
  env.run(300, 5);
  const activeBefore = { 501: env.calls.noteByClip[501] || 0, 502: env.calls.noteByClip[502] || 0 };
  const versionBefore = ctx.engine.scoreVersion;
  env.clip(201, 1).notes[0].pitch = 51;
  const started = env.clock.now;
  let elapsed = null;
  for (let t = 0; t <= 3000; t += 5) {
    env.tick(5);
    if (ctx.engine.scoreVersion > versionBefore) { elapsed = env.clock.now - started; break; }
  }
  assert.notEqual(elapsed, null, '远端片段修改不得被活跃片段饿死（3 秒内应发现）');
  assert.ok(elapsed <= 2000, '远端片段修改应在普通轮询 2 秒目标内生效，实际 ' + elapsed + ' ms');
  assert.ok((env.calls.noteByClip[501] || 0) > activeBefore[501], '活跃片段期间仍按节奏轮询');
  assert.ok((env.calls.noteByClip[502] || 0) > activeBefore[502], '另一活跃片段期间仍按节奏轮询');
  assert.ok((env.calls.noteByClip[503] || 0) >= 2, '远端片段应被读到（初读 + 修改后复读）');
});

test('v0.3 大量活跃片段饱和时远端普通片段仍在 2 秒内被轮询（P0-01 复验修复）', () => {
  const clips = [];
  for (let i = 0; i < 60; i++) {
    clips.push(makeClip({
      id: 200 + i, start_time: 0, end_time: 100, end_marker: 100,
      notes: [makeNote({ note_id: i + 1, pitch: 48, start_time: 0.1 })],
    }));
  }
  clips.push(makeClip({
    id: 999, start_time: 500, end_time: 508, end_marker: 8,
    notes: [makeNote({ note_id: 999, pitch: 72, start_time: 0.1 })],
  }));
  const state = {
    tracks: [
      { id: 11, name: 'Piano', midi: 1, clips: [] },
      { id: 21, name: 'LH', midi: 1, clips },
    ],
    mode: 'fresh', readDelayMs: 2, reads: 0, copyOnRead: {},
  };
  const gw = gatewayFor(state);
  let remoteReads = 0;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => {
    if (/arrangement_clips 60$/.test(path)) {
      remoteReads++;
    }
    return origGetNotes(path);
  };
  // 60 个 300ms 活跃片段 + 1 个远端片段；单次读 2ms、预算 1ms，容量不足以喂饱活跃轮询。
  const sync = new ScoreSync(gw, {
    roles: { '21': 'left' }, activePollMs: 300, normalPollMs: 1900,
    metaDebounceMs: 0, budgetMs: 1, maxNotesReadsPerRound: 100,
  });
  const init = sync.sync(1000, { playing: false, currentBeat: 0, budgetMs: 0 });
  assert.equal(init.complete, true);
  assert.equal(sync.version, 1);
  assert.equal(state.reads, 61);
  const remoteBefore = remoteReads;
  let firstRemoteAt = null;
  let now = 1000;
  let activeReadTotal = 0;
  for (let i = 0; i < 500; i++) {
    now += 12;
    const beforeReads = state.reads;
    const r = sync.sync(now, { playing: true, currentBeat: 10, previewBeats: 8, pastBeats: 1 });
    assert.equal(r.complete, true);
    const readNow = state.reads - beforeReads;
    assert.ok(readNow <= 1, '预算 1ms < 单次 2ms 时每轮最多读一个片段');
    activeReadTotal += readNow;
    if (firstRemoteAt === null && remoteReads > remoteBefore) firstRemoteAt = now - 1000;
  }
  assert.notEqual(firstRemoteAt, null, '饱和轮询下远端片段不得饿死');
  assert.ok(firstRemoteAt <= 2000, '远端片段应在普通轮询 2 秒目标内被读到，实际 ' + firstRemoteAt + ' ms');
  assert.ok(remoteReads - remoteBefore >= 2, '6 秒内远端片段应被周期核对（至少 2 次）');
  assert.ok(activeReadTotal >= 450, '活跃片段仍在持续被读取');
});

test('v0.3 停播关窗 8 片段每读 7/26ms：刚读完即编辑仍在 2000ms 内生效，补读心跳降到 5ms（P1-04）', () => {
  for (const readDelayMs of [7, 26]) {
  const clips201 = [];
  const clips202 = [];
  for (let i = 0; i < 4; i++) {
    clips201.push({ id: 510 + i, start_time: 0, end_time: 100, notes: [makeNote({ note_id: i + 1, pitch: 48 + i, start_time: 0.1 })] });
    clips202.push({ id: 520 + i, start_time: 0, end_time: 100, notes: [makeNote({ note_id: i + 1, pitch: 64 + i, start_time: 0.1 })] });
  }
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: clips201 },
      { id: 202, name: 'RH', clips: clips202 },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += readDelayMs; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  for (let i = 0; i < 200 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(1200, 20);
  // 对齐到一次普通轮询刚把最后一个片段（523，批尾）读完；等到该片段被读取。
  for (let guard = 0; guard < 300; guard++) {
    const before = env.calls.noteByClip[523] || 0;
    env.run(20, 20);
    if ((env.calls.noteByClip[523] || 0) > before) break;
  }
  env.tick(1); // 目标片段刚读取完成 1ms 后修改
  assert.equal(ctx.scoreDrainFast, false, '对齐时上一批应已补齐');
  assert.equal(ctx.timerMs, 20, '停播稳定时心跳应为 20ms');
  const readsBefore = Object.assign({}, env.calls.noteByClip);
  const versionBefore = ctx.engine.scoreVersion;
  env.clip(202, 3).notes[0].pitch = 70;
  const started = env.clock.now;
  let elapsed = null;
  // 按当前 metro 间隔驱动；到期轮询按 ScoreSync 回报的最早到期时刻触发。
  for (let i = 0; i < 600; i++) {
    const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
    env.clock.now += step;
    ctx.bang();
    if (ctx.engine.scoreVersion > versionBefore) {
      elapsed = env.clock.now - started;
      break;
    }
  }
  assert.notEqual(elapsed, null, '8 个片段读取完成后应在 5 秒内发布');
  assert.ok(elapsed <= 2000, `停播 8 片段每读 ${readDelayMs}ms 最坏修改应严格 ≤2000ms，实际 ` + elapsed + ' ms');
  assert.equal(ctx.timerMs, 20);
  for (let i = 0; i < 4; i++) {
    assert.ok((env.calls.noteByClip[510 + i] || 0) > (readsBefore[510 + i] || 0), 'LH 全部片段应在新一轮被核对');
    assert.ok((env.calls.noteByClip[520 + i] || 0) > (readsBefore[520 + i] || 0), 'RH 全部片段应在新一轮被核对');
  }
  assert.ok(ctx.engine.index.targets.some((t) => t.pitch === 70), '新谱面应已应用');

  // 同时到期（显式 refresh 强制一次同步）时的预算补读仍应临时降到 5ms，补完恢复 20ms。
  for (const key of ['201', '202']) {
    for (const c of ctx.scoreSync._trackCache.get(key).clips) c.lastSuccessMs = 0;
  }
  env.clip(202, 3).notes[0].pitch = 71;
  const versionBeforeDrain = ctx.engine.scoreVersion;
  env.clock.now += 1;
  ctx.cmd('refresh');
  const drainStarted = env.clock.now;
  let drainElapsed = null;
  let sawFast = false;
  let sawBackToIdle = false;
  for (let i = 0; i < 800; i++) {
    const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
    env.clock.now += step;
    ctx.bang();
    if (ctx.timerMs === 5) sawFast = true;
    if (sawFast && ctx.timerMs === 20) sawBackToIdle = true;
    if (ctx.engine.scoreVersion > versionBeforeDrain) {
      drainElapsed = env.clock.now - drainStarted;
      break;
    }
  }
  assert.notEqual(drainElapsed, null, '同时到期的 8 片段应完成补读');
  assert.ok(drainElapsed <= 2000, `同时到期补读应严格 ≤2000ms，实际 ${drainElapsed} ms`);
  assert.equal(sawFast, true, '普通到期未读完时应降到 5ms 心跳补读');
  assert.equal(sawBackToIdle, true, '补读结束应恢复停播 20ms 心跳');
  assert.equal(ctx.timerMs, 20);
  assert.ok(ctx.engine.index.targets.some((t) => t.pitch === 71), '补读后的新谱面应已应用');
  }
});

test('v0.3 播放中 3 片段各 7ms：远端刚读完即编辑仍在 2000ms 内生效（P1-04）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [
        { id: 501, start_time: 100, end_time: 200, notes: [makeNote({ note_id: 1, pitch: 48, start_time: 100.1 })] },
        { id: 503, start_time: 500, end_time: 508, notes: [makeNote({ note_id: 2, pitch: 52, start_time: 500.1 })] },
      ] },
      { id: 202, name: 'RH', clips: [{ id: 502, start_time: 100, end_time: 200, notes: [makeNote({ note_id: 1, pitch: 64, start_time: 100.1 })] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 7; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  for (let i = 0; i < 200 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(120, 20);
  env.play(100);
  env.run(300, 5);
  // 等到远端片段刚被读取；两活跃片段在此期间按 300ms / 播放 5ms 心跳被公平轮询。
  for (let guard = 0; guard < 1000; guard++) {
    const before = env.calls.noteByClip[503] || 0;
    env.run(5, 5);
    if ((env.calls.noteByClip[503] || 0) > before) break;
  }
  env.tick(1); // 目标片段刚读取完成 1ms 后修改
  assert.equal(ctx.timerMs, 5, '播放心跳应为 5ms');
  const versionBefore = ctx.engine.scoreVersion;
  const started = env.clock.now;
  env.clip(201, 1).notes[0].pitch = 53;
  let elapsed = null;
  for (let i = 0; i < 1000; i++) {
    env.clock.now += 5;
    env.values.current_song_time += 5 * 120 / 60000;
    ctx.bang();
    if (ctx.engine.scoreVersion > versionBefore) {
      elapsed = env.clock.now - started;
      break;
    }
  }
  assert.notEqual(elapsed, null, '远端片段应在 5 秒内被发现');
  assert.ok(elapsed <= 2000, '播放中 3 片段最坏修改应严格 ≤2000ms，实际 ' + elapsed + ' ms');
  assert.ok((env.calls.noteByClip[501] || 0) >= 2 && (env.calls.noteByClip[502] || 0) >= 2, '活跃片段仍被轮询');
  assert.equal(ctx.engine.snapshot.tracks[1].clips[1].notes[0].pitch, 53, '新谱面应已应用到引擎快照');
});

test('v0.3 编辑后 uiHello/refresh/openRequest/retry 不推迟普通轮询，单片段仍严格 ≤2000ms（P1-04 复验）', () => {
  const variants = [
    { mode: 'uiHello', atMs: 100, ack: false },
    { mode: 'uiHello', atMs: 500, ack: false },
    { mode: 'uiHello', atMs: 500, ack: true },
    { mode: 'refresh', atMs: 500, ack: false },
    { mode: 'openRequest', atMs: 100, ack: false },
    { mode: 'openRequest', atMs: 500, ack: false },
    { mode: 'retry', atMs: 100, ack: false },
    { mode: 'retry', atMs: 500, ack: false },
  ];
  for (const v of variants) {
    const env = makeEnv({
      tracks: [
        { id: 101, name: 'Piano', own: true },
        { id: 202, name: 'RH', clips: [{ id: 601, start_time: 0, end_time: 100, notes: [
          makeNote({ note_id: 1, pitch: 60, start_time: 0.1 }),
        ] }] },
      ],
      values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    });
    const ctx = env.context;
    ctx.init();
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    gw.getNotes = (p) => { env.clock.now += 7; return origGetNotes(p); };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '202', role: 'left' }]));
    let roleReady = false;
    for (let i = 0; i < 200; i++) {
      env.run(20, 20);
      const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
      if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)) { roleReady = true; break; }
    }
    assert.equal(roleReady, true, '角色/谱面应先绑定');
    env.run(300, 20);
    for (let guard = 0; guard < 400; guard++) {
      const before = env.calls.noteByClip[601] || 0;
      env.run(20, 20);
      if ((env.calls.noteByClip[601] || 0) > before) break;
    }
    env.tick(1);
    const versionBefore = ctx.engine.scoreVersion;
    env.clip(202, 0).notes[0].pitch = 61;
    const started = env.clock.now;
    let commandDone = false;
    let elapsed = null;
    for (let i = 0; i < 800; i++) {
      const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
      env.clock.now += step;
      ctx.bang();
      if (!commandDone && env.clock.now - started >= v.atMs) {
        commandDone = true;
        if (v.mode === 'uiHello') {
          ctx.cmd('uiHello');
          if (v.ack) env.uiAck();
        } else if (v.mode === 'refresh') {
          ctx.cmd('refresh');
        } else if (v.mode === 'openRequest') {
          ctx.openRequest();
        } else {
          ctx.cmd('retry');
        }
      }
      if (ctx.engine.scoreVersion > versionBefore) {
        elapsed = env.clock.now - started;
        break;
      }
    }
    assert.notEqual(elapsed, null, `${v.mode}@${v.atMs}ms 后仍应在 5 秒内发现编辑`);
    assert.ok(elapsed <= 2000,
      `${v.mode}@${v.atMs}ms(ack=${v.ack}) 不得推迟普通轮询：实际 ${elapsed} ms`);
    assert.ok(ctx.engine.snapshot.tracks[1].clips[0].notes[0].pitch === 61, '新谱面应已应用');
  }
});

test('v0.3 停播关窗片段元数据（裁切/静音/循环）变更严格 ≤2000ms 生效（P1-04 复验）', () => {
  for (const edit of ['end_marker', 'mute', 'looping']) {
    const env = makeEnv({
      tracks: [
        { id: 101, name: 'Piano', own: true },
        { id: 201, name: 'LH', clips: [{ id: 601, start_time: 0, end_time: 100, notes: [
          makeNote({ note_id: 1, pitch: 60, start_time: 0.1 }),
        ] }] },
      ],
      values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    });
    const ctx = env.context;
    ctx.init();
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    gw.getNotes = (p) => { env.clock.now += 7; return origGetNotes(p); };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
    let ready = false;
    for (let i = 0; i < 200; i++) {
      env.run(20, 20);
      const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
      if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)) { ready = true; break; }
    }
    assert.equal(ready, true);
    env.run(300, 20);
    for (let guard = 0; guard < 400; guard++) {
      const before = env.calls.noteByClip[601] || 0;
      env.run(20, 20);
      if ((env.calls.noteByClip[601] || 0) > before) break;
    }
    env.tick(1);
    const versionBefore = ctx.engine.scoreVersion;
    const clip = env.clip(201, 0);
    if (edit === 'end_marker') clip.end_marker = 4;
    else if (edit === 'mute') clip.muted = 1;
    else clip.looping = 1;
    const started = env.clock.now;
    let elapsed = null;
    for (let i = 0; i < 600; i++) {
      const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
      env.clock.now += step;
      ctx.bang();
      if (ctx.engine.scoreVersion > versionBefore) {
        elapsed = env.clock.now - started;
        break;
      }
    }
    assert.notEqual(elapsed, null, `${edit} 元数据变更应在 5 秒内生效`);
    assert.ok(elapsed <= 2000, `${edit} 元数据变更应严格 ≤2000ms，实际 ${elapsed} ms`);
    assert.equal(ctx.scoreSync.options.metaDebounceMs, 0, '停播关窗首次观察到的元数据变化应立即提交');
    assert.equal(ctx.engine.snapshot.tracks[1].clips[0][edit === 'mute' ? 'muted' : edit],
      edit === 'end_marker' ? 4 : 1, '引擎快照应已应用元数据');
  }
});

test('v0.3 播放中编辑后停播：活跃片段与远端片段均严格 ≤2000ms 生效（P1-04 复验）', () => {
  const note = (id, pitch, start) => makeNote({ note_id: id, pitch, start_time: start, duration: 0.2 });
  const measure = (remoteScenario, stopDelayMs) => {
    const clips = remoteScenario ? [
      { id: 501, start_time: 100, end_time: 200, notes: [note(1, 48, 100.1)] },
      { id: 503, start_time: 500, end_time: 508, notes: [note(2, 52, 500.1)] },
    ] : [{ id: 501, start_time: 100, end_time: 200, notes: [note(1, 48, 100.1)] }];
    const env = makeEnv({
      tracks: [
        { id: 101, name: 'Piano', own: true },
        { id: 201, name: 'LH', clips },
      ],
      values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    });
    const ctx = env.context;
    ctx.init();
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    gw.getNotes = (p) => { env.clock.now += 7; return origGetNotes(p); };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
    for (let i = 0; i < 200; i++) {
      env.run(20, 20);
      const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
      if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)) break;
    }
    env.run(120, 20);
    env.play(100);
    env.run(300, 5);
    const targetId = remoteScenario ? 503 : 501;
    for (let guard = 0; guard < 1500; guard++) {
      const before = env.calls.noteByClip[targetId] || 0;
      env.run(5, 5);
      if ((env.calls.noteByClip[targetId] || 0) > before) break;
    }
    env.tick(1);
    const versionBefore = ctx.engine.scoreVersion;
    env.clip(201, remoteScenario ? 1 : 0).notes[0].pitch = 53;
    const started = env.clock.now;
    env.run(stopDelayMs, 5); // 继续播放一段时间后停播
    env.stop();
    let elapsed = null;
    for (let i = 0; i < 600; i++) {
      const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
      env.clock.now += step;
      ctx.bang();
      if (ctx.engine.scoreVersion > versionBefore) {
        elapsed = env.clock.now - started;
        break;
      }
    }
    return { elapsed, applied: ctx.engine.snapshot.tracks[1].clips[remoteScenario ? 1 : 0].notes[0].pitch };
  };
  for (const stopDelayMs of [100, 250, 350]) {
    const r = measure(false, stopDelayMs);
    assert.notEqual(r.elapsed, null, `活跃片段停播@${stopDelayMs}ms 应被发现`);
    assert.ok(r.elapsed <= 2000, `播放中编辑活跃片段、停播@${stopDelayMs}ms 应严格 ≤2000ms，实际 ${r.elapsed} ms`);
    assert.equal(r.applied, 53);
  }
  for (const stopDelayMs of [1400, 1500, 1550]) {
    const r = measure(true, stopDelayMs);
    assert.notEqual(r.elapsed, null, `远端片段停播@${stopDelayMs}ms 应被发现`);
    assert.ok(r.elapsed <= 2000, `播放中编辑远端片段、停播@${stopDelayMs}ms 应严格 ≤2000ms，实际 ${r.elapsed} ms`);
    assert.equal(r.applied, 53);
  }
});

test('v0.3 单片段动态负载：播放心跳5/6ms与7/26/60ms读取、停播60ms均严格 ≤2000ms（P1-04 收尾）', () => {
  const createEnv = () => {
    const env = makeEnv({
      tracks: [
        { id: 101, name: 'Piano', own: true },
        { id: 201, name: 'LH', clips: [{ id: 501, start_time: 500, end_time: 508, notes: [
          makeNote({ note_id: 1, pitch: 60, start_time: 500.1, duration: 0.2 }),
        ] }] },
      ],
      values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    });
    const ctx = env.context;
    ctx.init();
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    let readDelay = 7;
    gw.getNotes = (p) => { env.clock.now += readDelay; return origGetNotes(p); };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
    for (let i = 0; i < 200; i++) {
      env.run(20, 20);
      const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
      if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)) break;
    }
    env.run(200, 20);
    return { env, ctx, setReadDelay: (d) => { readDelay = d; } };
  };
  const waitRead = (env, step) => {
    for (let guard = 0; guard < 2500; guard++) {
      const before = env.calls.noteByClip[501] || 0;
      step();
      if ((env.calls.noteByClip[501] || 0) > before) return;
    }
    assert.fail('未等待到目标片段读取');
  };
  const finish = (env, ctx, versionBefore, started, args) => {
    let elapsed = null;
    for (let i = 0; i < 1200; i++) {
      args.step();
      if (ctx.engine.scoreVersion > versionBefore) {
        elapsed = env.clock.now - started;
        break;
      }
    }
    assert.notEqual(elapsed, null, args.tag + ' 应发现编辑');
    assert.ok(elapsed <= 2000, `${args.tag} 应严格 ≤2000ms，实际 ${elapsed} ms`);
    assert.equal(ctx.engine.snapshot.tracks[1].clips[0].notes[0].pitch, 61, args.tag + ' 应应用新谱面');
  };
  const playingCases = [
    { tag: '播放固定5ms、读7ms', jitter: false, readAfter: 7 },
    { tag: '播放每8拍一次6ms抖动、读7ms', jitter: true, readAfter: 7 },
    { tag: '播放固定5ms、读26ms', jitter: false, readAfter: 26 },
    { tag: '播放固定5ms、读60ms', jitter: false, readAfter: 60 },
  ];
  for (const c of playingCases) {
    const { env, ctx, setReadDelay } = createEnv();
    env.play(100);
    let tickNo = 0;
    const step = () => {
      const dt = c.jitter && tickNo % 8 === 7 ? 6 : 5;
      tickNo++;
      env.clock.now += dt;
      env.values.current_song_time += dt * 120 / 60000;
      ctx.bang();
    };
    for (let elapsed = 0; elapsed < 300;) {
      const before = env.clock.now;
      step();
      elapsed += env.clock.now - before;
    }
    waitRead(env, step);
    env.tick(1);
    const versionBefore = ctx.engine.scoreVersion;
    const started = env.clock.now;
    env.clip(201, 0).notes[0].pitch = 61;
    setReadDelay(c.readAfter);
    finish(env, ctx, versionBefore, started, { tag: c.tag, step });
  }
  const stoppedDriver = [
    { tag: '停播60ms读取（timerMs）', useTimer: true },
    { tag: '停播60ms读取（固定5ms驱动）', useTimer: false },
  ];
  for (const d of stoppedDriver) {
    const { env, ctx, setReadDelay } = createEnv();
    const stoppedStep = () => {
      const dt = d.useTimer && ctx.timerMs > 0 ? ctx.timerMs : 5;
      env.clock.now += dt;
      ctx.bang();
    };
    waitRead(env, stoppedStep);
    env.tick(1);
    const versionBefore = ctx.engine.scoreVersion;
    const started = env.clock.now;
    env.clip(201, 0).notes[0].pitch = 61;
    setReadDelay(60);
    finish(env, ctx, versionBefore, started, { tag: d.tag, step: stoppedStep });
  }
});

test('v0.3 改谱先发布谱面，身份指纹在下一空闲心跳刷新并持久化（P0-02）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 100, notes: [
        makeNote({ note_id: 1, pitch: 48, start_time: 0.1 }),
        makeNote({ note_id: 2, pitch: 52, start_time: 0.5 }),
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 80 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(60, 20);
  const rec = ctx.roleBook.getState().records.find((r) => r.role === 'left');
  assert.ok(rec && rec.fingerprint, '角色绑定记录应带结构指纹');
  const fpBefore = rec.fingerprint;
  const runsBefore = ctx.roleRefreshRuns;

  env.clip(201, 0).notes[0].pitch = 49;
  const versionBefore = ctx.engine.scoreVersion;
  let detected = false;
  for (let i = 0; i < 120; i++) {
    env.tick(20);
    if (ctx.engine.scoreVersion > versionBefore) { detected = true; break; }
  }
  assert.equal(detected, true, '编辑应在轮询周期后发布新谱面');
  assert.equal(ctx.roleRefreshPending, true, '指纹刷新应延后到下一空闲心跳');
  assert.equal(ctx.roleRefreshRuns, runsBefore, '编辑/索引发布同一拍不叠加重指纹计算');
  assert.equal(ctx.roleBook.getState().records.find((r) => r.role === 'left').fingerprint, fpBefore, '本拍记录指纹暂未更新');

  env.tick(20);
  assert.equal(ctx.roleRefreshPending, false);
  assert.equal(ctx.roleRefreshRuns, runsBefore + 1, '下一空闲心跳应完成身份刷新');
  const fpAfter = ctx.roleBook.getState().records.find((r) => r.role === 'left').fingerprint;
  assert.notEqual(fpAfter, fpBefore, '编辑后结构指纹应更新');
  const persistedText = env.persisted();
  const decoded = ctx.SS.decodeState(persistedText.slice(0, 4) === 'YL1.' ? persistedText.slice(4) : persistedText);
  assert.ok(decoded && decoded.records.some((r) => r.role === 'left' && r.fingerprint === fpAfter), '新指纹应写入持久状态');
  // 谱面仍可用：角色保持绑定并作用于新索引
  assert.equal(ctx.engine.scoreVersion, versionBefore + 1);
  assert.equal(ctx.engine.index.targets.find((t) => t.pitch === 49) !== undefined, true);
});

test('v0.3 较重同步把引擎索引重建留到下一心跳（P0-02 分拍发布）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 100, notes: [
        makeNote({ note_id: 1, pitch: 48, start_time: 0.1 }),
        makeNote({ note_id: 2, pitch: 52, start_time: 0.5 }),
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 30; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 80 && ctx.engine.scoreVersion < 2; i++) env.tick(20);
  env.run(60, 20);
  env.play(0);
  env.run(300, 5);
  const syncVersionBefore = ctx.scoreSync.version;
  const engineVersionBefore = ctx.engine.scoreVersion;
  env.clip(201, 0).notes[0].pitch = 49;
  let syncPublished = false;
  for (let i = 0; i < 200; i++) {
    env.tick(5);
    if (ctx.scoreSync.version > syncVersionBefore) { syncPublished = true; break; }
  }
  assert.equal(syncPublished, true, '编辑应被 ScoreSync 发现并发布完整快照');
  assert.equal(ctx.engine.scoreVersion, engineVersionBefore, '同一拍不应叠加索引重建');
  env.tick(5);
  assert.equal(ctx.engine.scoreVersion, engineVersionBefore + 1, '下一拍应用已排队的完整发布');
  assert.ok(ctx.engine.index.targets.some((t) => t.pitch === 49));
});

test('v0.3 编辑后立即关设备：先落定完整发布与身份指纹再停表（P0-02 复验）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 100, notes: [
        makeNote({ note_id: 1, pitch: 48, start_time: 0.1 }),
        makeNote({ note_id: 2, pitch: 52, start_time: 0.5 }),
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 30; return origGetNotes(path); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 100 && ctx.engine.scoreVersion < 2; i++) env.tick(20);
  env.run(60, 20);
  const fpBefore = ctx.roleBook.getState().records.find((r) => r.role === 'left').fingerprint;
  const syncVersionBefore = ctx.scoreSync.version;
  env.clip(201, 0).notes[0].pitch = 49;
  let queued = false;
  for (let i = 0; i < 200; i++) {
    env.tick(20);
    if (ctx.scoreSync.version > syncVersionBefore) { queued = true; break; }
  }
  assert.equal(queued, true);
  assert.equal(ctx.engine.scoreVersion, 2, '完整结果已排队但索引尚未重建');
  assert.ok(ctx.pendingScoreResult, '待发布结果仍在队列');
  ctx.hostClose(); // 不追加下一次心跳，直接模拟设备关闭
  assert.equal(ctx.engine.scoreVersion, 3, '关闭前应落定已排队的完整发布');
  assert.equal(ctx.pendingScoreResult, null);
  assert.equal(ctx.roleRefreshPending, false, '关闭前应完成挂起的身份指纹刷新');
  const fpAfter = ctx.roleBook.getState().records.find((r) => r.role === 'left').fingerprint;
  assert.notEqual(fpAfter, fpBefore);
  const text = env.persisted();
  const decoded = ctx.SS.decodeState(text.slice(0, 4) === 'YL1.' ? text.slice(4) : text);
  assert.ok(decoded && decoded.records.some((r) => r.role === 'left' && r.fingerprint === fpAfter),
    '关闭前刷新后的指纹必须进入持久状态');
});

test('v0.3 持续轮询待办时优先完成挂起的身份指纹刷新（P0-02 复验）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        makeNote({ note_id: 1, pitch: 48, start_time: 0.1 }),
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 80 && ctx.engine.scoreVersion < 1; i++) env.tick(20);
  env.run(60, 20);
  env.play(0);
  env.run(200, 5);
  const runsBefore = ctx.roleRefreshRuns;
  // 人为把谱面轮询置为每个心跳都到期，并挂起一次指纹刷新
  ctx.roleRefreshPending = true;
  ctx.scoreNextBatchAt = 0;
  ctx.lastScoreBatchAt = -1e9;
  ctx.scoreSyncRanThisTick = false;
  env.tick(5);
  assert.equal(ctx.roleRefreshRuns, runsBefore + 1, '应在本拍跳过谱面轮询并完成指纹刷新');
  assert.equal(ctx.roleRefreshPending, false);
});

test('v0.3 导出签名接受原始 note 输入，指纹标志保持旧 truthy 口径（P0-02 复验）', () => {
  const raw = [{ pitch: '60', startTime: 0.5, duration: [1], velocity: '90', mute: 'true' }];
  const norm = scoreSyncNormalizeNotes(raw);
  assert.equal(scoreSyncNotesSig(raw), scoreSyncNotesSig(norm));
  assert.equal(scoreSyncIdentityNotesSig(raw), scoreSyncIdentityNotesSig(norm));
  assert.equal(scoreSyncStateNotesSig(raw), scoreSyncStateNotesSig(norm));
  assert.equal(scoreSyncNotesSig(null), scoreSyncNotesSig([]));
  const SS = require('../src/core/settings-state.js');
  const makeTrack = (flags) => ({
    clips: [{
      is_midi_clip: flags.midi, muted: flags.muted, start_time: 0, end_time: 8,
      start_marker: 0, end_marker: 8, looping: flags.loop, loop_start: 0, loop_end: 8,
      notes: [makeNote({ note_id: 1, pitch: 60, start_time: 0 })],
    }],
  });
  const numeric = makeTrack({ midi: 1, muted: 0, loop: 0 });
  const aliases = makeTrack({ midi: [1], muted: 'false', loop: 'true' });
  assert.equal(SS.fingerprintTrack(aliases), SS.fingerprintTrack(makeTrack({ midi: 1, muted: 0, loop: 1 })),
    '数组/字符串布尔标志应保持旧 truthy 口径');
  assert.notEqual(SS.fingerprintTrack(numeric), SS.fingerprintTrack(aliases));
});

test('v0.3 延迟发布期间先切换调度目标：改音高/静音/删除/改起音与 24/25/26/30ms 边界（P0-03）', () => {
  const edits = [
    { name: '改音高', edit: (n) => { n.pitch = 67; }, expectOn: 67, ticks: 30 },
    { name: '原音符静音', edit: (n) => { n.mute = 1; }, expectOn: null, ticks: 30 },
    { name: '删除原音符', edit: (n, clip) => { clip.notes.splice(0, 1); }, expectOn: null, ticks: 30 },
    { name: '起音后移', edit: (n) => { n.start_time = 0.9; }, expectOn: 60, expectedBeat: 0.9, ticks: 20 },
  ];
  for (const delayMs of [24, 25, 26, 30]) {
    for (const kind of edits) {
      const tag = `${kind.name}/${delayMs}ms`;
      const { env, ctx } = makeDemoEnv(0.8);
      assert.equal(ctx.scoreFollowup, false, tag + ' 前置：同步应已稳定');
      assert.equal(!!ctx.pendingScoreResult, false, tag + ' 前置：不应有挂起发布');
      env.clearBytes();
      env.values.is_playing = 1;
      env.values.current_song_time = 0.7;
      env.run(40, 5); // 0.70 → 0.78
      const clip = env.clip(201, 0);
      kind.edit(clip.notes[0], clip);
      ctx.scoreSync._trackCache.get('201').clips[0].lastSuccessMs = 0;
      const gw = ctx.gateway;
      const origGetNotes = gw.getNotes.bind(gw);
      gw.getNotes = (p) => { env.clock.now += delayMs; return origGetNotes(p); };
      const versionBefore = ctx.engine.scoreVersion;
      ctx.lastScoreBatchAt = env.clock.now - 1000;
      env.run(5, 5); // 拍 0.79 开始同步并完成读取
      if (delayMs >= 25) {
        assert.equal(!!ctx.pendingScoreResult, true, tag + ' 应进入延迟发布');
        assert.equal(ctx.engine.scoreVersion, versionBefore, tag + ' 同步拍不得先叠加重建');
      } else {
        assert.equal(!!ctx.pendingScoreResult, false, tag + ' 24ms 不应延迟');
        assert.ok(ctx.engine.scoreVersion > versionBefore, tag + ' 24ms 应立即发布');
      }
      const observed = [];
      for (let i = 0; i < kind.ticks; i++) {
        env.clock.now += 5;
        env.values.current_song_time += 5 * 120 / 60000;
        const before = env.out[0].length;
        ctx.bang();
        const events = midiEventsFromBytes(env.out[0].slice(before));
        if (events.length) observed.push({ beat: env.values.current_song_time, events });
      }
      const noteOns = observed.filter((o) => o.events.some((e) => e.type === 'on'));
      assert.ok(ctx.engine.scoreVersion > versionBefore, tag + ' 新谱面应已应用');
      assert.equal(!!ctx.pendingScoreResult, false, tag + ' 下一拍应完成发布');
      if (kind.expectOn === null) {
        assert.equal(noteOns.length, 0, tag + ' 不得再发出已失效音符的 Note On，实际 ' + JSON.stringify(noteOns));
      } else {
        assert.equal(noteOns.length, 1, tag + ' 应恰好发出一次 Note On，实际 ' + JSON.stringify(noteOns));
        assert.deepEqual(noteOns[0].events.map((e) => e.pitch), [kind.expectOn], tag + ' 实际 MIDI 音高');
        if (kind.expectedBeat !== undefined) {
          assert.ok(Math.abs(noteOns[0].beat - kind.expectedBeat) < 1e-9,
            tag + ' 应在新的起音拍 ' + kind.expectedBeat + ' 发声，实际 ' + noteOns[0].beat);
        }
      }
      if (kind.name === '改音高') {
        assert.ok(observed.some((o) => o.events.some((e) => e.type === 'off' && e.pitch === 67)),
          tag + ' 新音高应在时值结束后释放');
        assert.ok(!observed.some((o) => o.events.some((e) => e.pitch === 60)), tag + ' 旧音高 60 不得出现在实际 MIDI 输出中');
      }
    }
  }
});

test('v0.3 同步读取跨过起音拍：0.82 拍静音、380ms 读 26ms，410ms 不得发旧 Note On（P0-03）', () => {
  const { env, ctx } = makeDemoEnv(0.82);
  env.clearBytes();
  const startWall = env.clock.now;
  ctx.scoreNextBatchAt = 1e15; // 复现场景：50ms 静音后直到 380ms 才开始同步
  env.values.is_playing = 1;
  env.values.current_song_time = 0;
  env.run(50, 5);
  env.clip(201, 0).notes[0].mute = 1;
  env.run(325, 5); // 到 375ms，期间不读取改后的片段
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (p) => { env.clock.now += 26; return origGetNotes(p); };
  ctx.scoreSync._trackCache.get('201').clips[0].lastSuccessMs = 0;
  ctx.scoreNextBatchAt = 0;
  ctx.lastScoreBatchAt = env.clock.now - 1000;
  const syncVersionBefore = ctx.scoreSync.version;
  const engineVersionBefore = ctx.engine.scoreVersion;
  env.run(5, 5); // 380ms 开始同步，读取 26ms，406ms 取得完整新快照
  assert.equal(env.clock.now - startWall, 406, '读取时序：380ms 开始、406ms 完成');
  assert.ok(ctx.scoreSync.version > syncVersionBefore, '406ms 已取得新谱面快照');
  assert.equal(!!ctx.pendingScoreResult, true, '25ms 以上发布应延后到下一拍');
  assert.equal(ctx.engine.scoreVersion, engineVersionBefore, '同步拍尚未应用新谱面');

  const tickAt = (ms) => {
    env.clock.now = startWall + ms;
    env.values.current_song_time = ms * 120 / 60000;
    const before = env.out[0].length;
    ctx.bang();
    return env.out[0].slice(before);
  };
  const at410 = tickAt(410);
  assert.equal(env.values.current_song_time, 0.82, '410ms 对应第 0.82 拍');
  assert.deepEqual(midiEventsFromBytes(at410), [], '410ms 不得用旧目标发出 Note On 60');
  assert.ok(ctx.engine.scoreVersion > engineVersionBefore, '410ms 拍应完成发布');
  assert.equal(!!ctx.pendingScoreResult, false);
  assert.equal(ctx.engine.index.targets.filter((t) => t.pitch === 60).length, 0, '静音目标应已移除');
  const at415 = tickAt(415);
  assert.deepEqual(midiEventsFromBytes(at415), [], '415ms 不应出现旧音的 Note Off/残留 MIDI');
  assert.deepEqual(env.bytes(), [], '整个场景不得出现任何示范 MIDI 字节');
});

test('v0.3 播放中撤销角色：无挂起与有挂起发布均不得按旧角色触发 MIDI（P1-04 角色回归）', () => {
  // A. 无挂起发布：0.799 拍改角色，0.8 拍不得用旧 left 目标发出 60。
  {
    const { env, ctx } = makeDemoEnv(0.8);
    env.clearBytes();
    env.values.is_playing = 1;
    env.values.current_song_time = 0.7;
    env.run(40, 5); // 0.78 拍
    env.clock.now += 9.5;
    env.values.current_song_time = 0.799;
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'none' }]));
    assert.equal(ctx.engine.index.counts.targets, 0, '撤销角色后应已同步并用新角色重建目标');
    env.clock.now += 0.5;
    env.values.current_song_time = 0.8;
    ctx.bang();
    assert.deepEqual(midiEventsFromBytes(env.out[0]), [], '撤销角色后的 0.8 拍不得发出旧 Note On 60');
  }
  // B. 有挂起发布：旧角色/新音高 67 的完整结果排在 pending，改角色仍不得先触发 67。
  {
    const { env, ctx } = makeDemoEnv(0.8);
    env.clearBytes();
    env.values.is_playing = 1;
    env.values.current_song_time = 0.7;
    env.run(40, 5); // 0.78 拍
    env.clip(201, 0).notes[0].pitch = 67;
    ctx.scoreSync._trackCache.get('201').clips[0].lastSuccessMs = 0;
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    gw.getNotes = (p) => { env.clock.now += 26; return origGetNotes(p); };
    ctx.lastScoreBatchAt = env.clock.now - 1000;
    env.run(5, 5); // 0.79 拍读取完成，进入延迟发布
    assert.equal(!!ctx.pendingScoreResult, true, '前置：旧角色/新音高结果应已挂起');
    assert.equal(ctx.engine.index.counts.targets, 1, '前置：调度目标仍是旧角色 left');
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'none' }]));
    assert.equal(!!ctx.pendingScoreResult, false, '改角色应落定旧挂起结果并立即按新角色同步');
    assert.equal(ctx.engine.index.counts.targets, 0, '调度目标应立即切换到新角色');
    const events = [];
    for (let i = 0; i < 6; i++) {
      env.clock.now += 5;
      env.values.current_song_time += 5 * 120 / 60000;
      const before = env.out[0].length;
      ctx.bang();
      events.push(...midiEventsFromBytes(env.out[0].slice(before)));
    }
    assert.ok(!events.some((e) => e.type === 'on'), '撤销角色后不得发出旧角色 Note On 60/67，实际 ' + JSON.stringify(events));
  }
});

test('v0.3 停播无窗角色相位等待期间开始播放：播放首拍前按新角色同步（P1-04 角色回归）', () => {
  const { env, ctx } = makeDemoEnv(0.8);
  env.clearBytes();
  env.values.current_song_time = 0.799;
  const t = env.clock.now;
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'none' }]));
  assert.ok(ctx.roleSyncNotBefore > t, '前置：停播无窗首次整轨同步应保留 35ms 相位');
  env.values.is_playing = 1;
  env.values.current_song_time = 0.8;
  const events = [];
  for (let i = 0; i < 10; i++) {
    env.clock.now += 5;
    const before = env.out[0].length;
    ctx.bang();
    events.push(...midiEventsFromBytes(env.out[0].slice(before)));
  }
  assert.ok(!events.some((e) => e.type === 'on' && e.pitch === 60),
    '开始播放后不得先按旧角色发出 Note On 60，实际 ' + JSON.stringify(events));
  assert.equal(ctx.engine.index.counts.targets, 0, '播放首拍前调度目标应已切到新角色 none');
});

test('v0.3 角色切到需读取的多片段新轨：旧角色目标被屏蔽，新角色读到后才发声（P0-04 过滤路径）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 0.86, duration: 0.2, velocity: 90 },
      ] }] },
      { id: 202, name: 'RH', clips: [
        { id: 502, start_time: 0, end_time: 4, notes: [
          { note_id: 2, pitch: 64, start_time: 1.1, duration: 0.2, velocity: 90 },
        ] },
        { id: 503, start_time: 4, end_time: 8, notes: [
          { note_id: 3, pitch: 65, start_time: 4.1, duration: 0.2, velocity: 90 },
        ] },
      ] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (p) => { env.clock.now += 7; return origGetNotes(p); };
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'left' }, { key: '202', role: 'none' },
  ]));
  let ready = false;
  for (let i = 0; i < 200; i++) {
    env.run(20, 20);
    if (ctx.engine.index.targets.some((t) => t.pitch === 60 && t.role === 'left')) { ready = true; break; }
  }
  assert.equal(ready, true, '前置：LH 旧角色应已发布可用');
  env.run(120, 20);
  ctx.cmd('set', 'demoOn', 1);
  env.run(40, 10);
  env.clearBytes();
  env.play(0.75);
  env.run(50, 5); // 拍 0.85
  assert.ok(Math.abs(env.values.current_song_time - 0.85) < 1e-9);
  const versionBefore = ctx.engine.scoreVersion;
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'none' }, { key: '202', role: 'left' },
  ]));
  // RH 两片段各读 7ms、单轮预算 6ms，本次角色同步必然 incomplete。
  assert.equal(ctx.engine.scoreVersion, versionBefore, '前置：新角色尚未形成可发布完整快照');
  assert.equal(!!ctx.pendingScoreResult, false, '前置：incomplete 没有挂起发布');
  assert.equal(ctx.engine.autoSuspended, false, '不完整角色切换不得暂停所有自动演奏');
  assert.equal((ctx.engine._roleTargets || ctx.engine.index.targets).length, 0,
    '变化轨道的旧目标应从自动调度中屏蔽');
  assert.deepEqual(Array.from(ctx.engine.index.targets, (t) => t.pitch), [60], '旧索引保留供 UI/判定使用');
  env.run(400, 5); // 到拍 1.65：新角色应读完并恢复
  assert.equal(ctx.engine.autoSuspended, false, '自动演奏始终保持可用');
  assert.equal(ctx.engine._roleTargets, null, '完整新快照发布后应解除调度过滤');
  assert.ok(ctx.engine.index.targets.some((t) => t.pitch === 64 && t.role === 'left'),
    '完成同步后调度目标应为 RH 的 64');
  const events = midiEventsFromBytes(env.out[0]);
  assert.ok(!events.some((e) => e.type === 'on' && e.pitch === 60),
    '角色切换后不得发出旧角色 LH 的 Note On 60，实际 ' + JSON.stringify(events));
  const ons = events.filter((e) => e.type === 'on');
  assert.deepEqual(ons.map((e) => e.pitch), [64], '只应在新角色 RH 的 64 上发声');
});

test('v0.3 P0-04 新增右手角色不打断未变左手长音/后续起音，且不补发过期音符（正常与 incomplete）', () => {
  for (const readDelay of [1, 7]) {
    const tag = readDelay === 7 ? 'incomplete' : '正常同步';
    const { env, ctx } = makeRoleP004Env({
      lhRole: 'left',
      rhRole: 'none',
      readDelay,
      lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 48, start_time: 0.25, duration: 2.0, velocity: 90 },
        { note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2, velocity: 90 },
      ] }],
      rhClips: [
        { id: 502, start_time: 0, end_time: 4, notes: [
          { note_id: 3, pitch: 60, start_time: 0.7, duration: 0.2, velocity: 90 },
          { note_id: 4, pitch: 64, start_time: 1.5, duration: 0.2, velocity: 90 },
        ] },
        { id: 503, start_time: 4, end_time: 8, notes: [
          { note_id: 5, pitch: 65, start_time: 4.1, duration: 0.2, velocity: 90 },
        ] },
      ],
      waitPitches: [48, 52],
    });
    env.clearBytes();
    const tl = makeMidiTimeline(env);
    env.play(0);
    tl.advance(400, 5); // 0.8 拍
    assert.ok(Math.abs(env.values.current_song_time - 0.8) < 1e-9, tag + ' 前置拍位');
    ctx.cmd('applyRoles', JSON.stringify([
      { key: '201', role: 'left' }, { key: '202', role: 'right' },
    ]));
    tl.drain(env.values.current_song_time);
    assert.equal(ctx.engine.autoSuspended, false, tag + ' 不得暂停全部自动演奏');
    assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 48), tag + ' 未变 LH 的 48 应持续活动');
    assert.ok(!tl.events.some((e) => e.type === 'off' && e.pitch === 48), tag + ' 0.8 拍不得释放 LH 48');
    tl.advance(800, 5); // 到 2.4 拍
    assert.ok(ctx.engine.index.targets.some((t) => t.pitch === 64 && t.role === 'right'));
    const ons = tl.events.filter((e) => e.type === 'on').map((e) => e.pitch);
    const off48 = tl.events.find((e) => e.type === 'off' && e.pitch === 48);
    assert.deepEqual(ons, [48, 52, 64], tag + ' 未变声部后续起音与完整就绪后的新角色起音都应发生');
    assert.ok(off48 && off48.beat > 2.2 && off48.beat < 2.3,
      tag + ' LH 48 应在原结束拍 2.25 附近释放，实际 ' + JSON.stringify(off48));
    assert.equal(tl.events.filter((e) => e.type === 'on' && e.pitch === 60).length, 0,
      tag + ' 角色新增前已越过的 RH 60 不得补发');
    assert.ok(!tl.events.some((e) => e.type === 'on' && e.pitch === 65), tag + ' 尚未到达的 65 不应提前发声');
  }
});

test('v0.3 P0-04 读新轨时宿主继续播放：保留原轨区间内起音，新轨不补发读取期间的音', () => {
  for (const delay of [7, 26]) {
    const { env, ctx } = makeRoleP004Env({
      rhRole: 'none',
      lhClips: [{ id: 501, end_time: 8, notes: [
        makeNote({ pitch: 48, start_time: 0.25, duration: 2 }),
        makeNote({ note_id: 2, pitch: 52, start_time: 0.81 }),
      ] }],
      rhClips: [{ id: 502, end_time: 8, notes: [
        makeNote({ pitch: 71, start_time: 0.81 }),
        makeNote({ note_id: 2, pitch: 64, start_time: 1.3 }),
      ] }],
      waitPitches: [48, 52],
      readDelay: delay,
    });
    const tl = makeMidiTimeline(env);
    env.play(0);
    tl.advance(400); // 0.8 拍
    const read = ctx.gateway.getNotes;
    ctx.gateway.getNotes = (path) => {
      const notes = read(path);
      if (path.includes('tracks 2 ')) env.values.current_song_time += delay / 500;
      return notes;
    };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
    assert.equal(!!ctx.pendingScoreResult, delay === 26);
    tl.advance(800);
    assert.deepEqual(tl.events.filter((e) => e.type === 'on').map((e) => e.pitch), [48, 52, 64]);
    assert.ok(tl.events.some((e) => e.type === 'off' && e.pitch === 48 && e.beat >= 2.25 - 1e-9));
  }
});

test('v0.3 P0-04 左手伴弹期间连续修改右手配谱，不打断伴弹或吞掉现场同音', () => {
  const { env, ctx } = makeRoleP004Env({
    rhRole: 'none',
    lhClips: [{ id: 501, end_time: 8, notes: [
      makeNote({ pitch: 48, start_time: 0.25, duration: 2 }),
      makeNote({ note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2 }),
    ] }],
    rhClips: [
      { id: 502, end_time: 4, notes: [makeNote({ pitch: 64, start_time: 1.2 })] },
      { id: 503, start_time: 4, end_time: 8, notes: [makeNote({ pitch: 65 })] },
    ],
    waitPitches: [48, 52],
  });
  ctx.cmd('set', 'demoOn', 0);
  ctx.cmd('set', 'handMode', 'rightOnly');
  ctx.cmd('set', 'accompanyOn', 1);
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(400);
  env.sendMidi([0x90, 48, 110]);
  tl.drain();
  for (const role of ['right', 'none', 'right']) {
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role }]));
    tl.drain();
    tl.advance(10);
  }
  tl.advance(800);
  assert.deepEqual(tl.events.filter((e) => e.type === 'on').map((e) => e.pitch), [48, 48, 52]);
  assert.ok(!tl.events.some((e) => e.type === 'off' && e.pitch === 48));
  assert.equal(ctx.engine.getActiveDemoVoices().length, 0);
  env.sendMidi([0x80, 48, 0]);
  assert.deepEqual(tl.drain().bytes, [0x80, 48, 0]);
});

test('v0.3 P0-04 替换角色只释放被替换声部，未变长音保留，新角色只从后续起音加入', () => {
  const { env, ctx } = makeRoleP004Env({
    lhRole: 'left',
    rhRole: 'right',
    readDelay: 7,
    lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 48, start_time: 0.25, duration: 2.0, velocity: 90 },
      { note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2, velocity: 90 },
    ] }],
    rhClips: [{ id: 502, start_time: 0, end_time: 8, notes: [
      { note_id: 3, pitch: 64, start_time: 0.3, duration: 2.0, velocity: 90 },
      { note_id: 4, pitch: 65, start_time: 1.5, duration: 0.2, velocity: 90 },
    ] }],
    waitPitches: [48, 52, 64, 65],
  });
  env.clearBytes();
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(400, 5); // 0.8 拍
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'left' }, { key: '202', role: 'left' },
  ]));
  const switched = tl.drain(env.values.current_song_time);
  assert.ok(switched.events.some((e) => e.type === 'off' && e.pitch === 64),
    '被替换的 RH 64 应在命令时立即释放');
  assert.ok(!switched.events.some((e) => e.type === 'off' && e.pitch === 48),
    '未变 LH 48 不得被释放');
  assert.equal(ctx.engine.autoSuspended, false);
  assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 48));
  tl.advance(1600, 5); // 到 2.4 拍
  const ons = tl.events.filter((e) => e.type === 'on').map((e) => e.pitch);
  assert.deepEqual(ons, [48, 64, 52, 65], '只应补齐旧角色已发起的 64 与新角色后续 65，不重放旧目标');
  assert.equal(tl.events.filter((e) => e.type === 'on' && e.pitch === 64).length, 1,
    '被替换角色的旧 64 不得重放');
  const off64 = tl.events.find((e) => e.type === 'off' && e.pitch === 64);
  assert.ok(off64 && off64.beat < 0.85, '64 应在切换命令时释放，而非等到原结束拍');
  const off48 = tl.events.find((e) => e.type === 'off' && e.pitch === 48);
  assert.ok(off48 && off48.beat > 2.2 && off48.beat < 2.3, 'LH 48 应持续到原结束拍');
});

test('v0.3 P0-04 撤销一个角色只释放其声部，未变休止/后续起音保持', () => {
  const { env, ctx } = makeRoleP004Env({
    lhRole: 'left',
    rhRole: 'right',
    readDelay: 7,
    lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 48, start_time: 0.25, duration: 2.0, velocity: 90 },
      { note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2, velocity: 90 },
    ] }],
    rhClips: [{ id: 502, start_time: 0, end_time: 8, notes: [
      { note_id: 3, pitch: 64, start_time: 0.3, duration: 2.0, velocity: 90 },
      { note_id: 4, pitch: 65, start_time: 1.5, duration: 0.2, velocity: 90 },
    ] }],
    waitPitches: [48, 52, 64, 65],
  });
  env.clearBytes();
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(400, 5); // 0.8 拍
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'left' }, { key: '202', role: 'none' },
  ]));
  const revoked = tl.drain(env.values.current_song_time);
  assert.ok(revoked.events.some((e) => e.type === 'off' && e.pitch === 64),
    '被撤销的 RH 64 应在命令时立即释放');
  assert.ok(!revoked.events.some((e) => e.type === 'off' && e.pitch === 48),
    '未变 LH 48 不得被释放');
  tl.advance(1600, 5); // 到 2.4 拍
  const ons = tl.events.filter((e) => e.type === 'on').map((e) => e.pitch);
  assert.deepEqual(ons, [48, 64, 52], '被撤销角色的后续 65 不得发声，LH 后续 52 应保留');
  assert.equal(tl.events.filter((e) => e.type === 'on' && e.pitch === 64).length, 1);
  const off48 = tl.events.find((e) => e.type === 'off' && e.pitch === 48);
  assert.ok(off48 && off48.beat > 2.2 && off48.beat < 2.3);
});

test('v0.3 P0-04 新轨接替被撤销右手且同步 incomplete：只释放旧右手，未变左手保持', () => {
  const { env, ctx } = makeRoleP004Env({
    readDelay: 7,
    initialRoles: [
      { key: '201', role: 'left' }, { key: '202', role: 'right' }, { key: '203', role: 'none' },
    ],
    lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 48, start_time: 0.25, duration: 2.0, velocity: 90 },
      { note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2, velocity: 90 },
    ] }],
    rhClips: [{ id: 502, start_time: 0, end_time: 8, notes: [
      { note_id: 3, pitch: 64, start_time: 0.3, duration: 2.0, velocity: 90 },
      { note_id: 4, pitch: 65, start_time: 1.5, duration: 0.2, velocity: 90 },
    ] }],
    extraTrack: { id: 203, name: 'UN', clips: [
      { id: 503, start_time: 0, end_time: 4, notes: [
        { note_id: 5, pitch: 66, start_time: 0.7, duration: 0.2, velocity: 90 },
        { note_id: 6, pitch: 67, start_time: 1.5, duration: 0.2, velocity: 90 },
      ] },
      { id: 504, start_time: 4, end_time: 8, notes: [
        { note_id: 7, pitch: 68, start_time: 4.1, duration: 0.2, velocity: 90 },
      ] },
    ] },
    waitPitches: [48, 52, 64, 65],
  });
  env.clearBytes();
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(400, 5); // 0.8 拍
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'left' }, { key: '202', role: 'none' }, { key: '203', role: 'right' },
  ]));
  const switched = tl.drain(env.values.current_song_time);
  assert.ok(switched.events.some((e) => e.type === 'off' && e.pitch === 64),
    '被替换的旧 RH 64 应立即释放');
  assert.ok(!switched.events.some((e) => e.type === 'off' && e.pitch === 48),
    '未变 LH 48 不应中断');
  assert.equal(ctx.engine.autoSuspended, false);
  assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 48));
  assert.ok(!ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 64));
  tl.advance(1600, 5); // 到 2.4 拍
  const ons = tl.events.filter((e) => e.type === 'on').map((e) => e.pitch);
  assert.deepEqual(ons, [48, 64, 52, 67],
    '旧 RH 的 65 与新轨过期 66 不发声；新轨后续 67 在完整同步后加入');
  const off48 = tl.events.find((e) => e.type === 'off' && e.pitch === 48);
  assert.ok(off48 && off48.beat > 2.2 && off48.beat < 2.3);
});

test('v0.3 P0-04 pending 发布落定时撤销角色：只释放被撤销声部并保留未变长音与后续起音', () => {
  const { env, ctx, setReadDelay } = makeRoleP004Env({
    lhRole: 'left',
    rhRole: 'right',
    readDelay: 7,
    lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 48, start_time: 0.1, duration: 2.0, velocity: 90 },
      { note_id: 2, pitch: 52, start_time: 0.9, duration: 0.2, velocity: 90 },
    ] }],
    rhClips: [{ id: 502, start_time: 0, end_time: 8, notes: [
      { note_id: 3, pitch: 64, start_time: 0.2, duration: 2.0, velocity: 90 },
      { note_id: 4, pitch: 65, start_time: 1.5, duration: 0.2, velocity: 90 },
    ] }],
    waitPitches: [48, 52, 64, 65],
  });
  env.clearBytes();
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(390, 5); // 0.78 拍
  env.clip(201, 0).notes[1].pitch = 53;
  ctx.scoreSync._trackCache.get('201').clips[0].lastSuccessMs = 0;
  setReadDelay(26);
  ctx.lastScoreBatchAt = env.clock.now - 1000;
  ctx.scoreNextBatchAt = 0;
  tl.advance(5, 5); // 0.79 拍读取完成，进入延迟发布
  assert.equal(!!ctx.pendingScoreResult, true, '前置：改谱结果应已挂起');
  assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 48));
  assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 64));
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'left' }, { key: '202', role: 'none' },
  ]));
  const revoked = tl.drain(env.values.current_song_time);
  assert.equal(!!ctx.pendingScoreResult, false, '改角色应落定旧 pending 并按新角色同步');
  assert.ok(revoked.events.some((e) => e.type === 'off' && e.pitch === 64),
    'pending 落定后应只释放被撤销的 RH 64');
  assert.ok(!revoked.events.some((e) => e.type === 'off' && e.pitch === 48),
    '未变 LH 48 不得被释放');
  assert.ok(ctx.engine.getActiveDemoVoices().some((v) => v.pitch === 48));
  tl.advance(810, 5); // 到约 2.4 拍
  const ons = tl.events.filter((e) => e.type === 'on').map((e) => e.pitch);
  assert.deepEqual(ons, [48, 64, 53], '新的 LH 53 与未变 48 保留，旧 52 与撤销 RH 的 65 不发声');
  const off48 = tl.events.find((e) => e.type === 'off' && e.pitch === 48);
  assert.ok(off48 && off48.beat > 2.05 && off48.beat < 2.15);
});

test('v0.3 P0-04 角色撤销与现场同音来源：自动 OFF 不吞现场键，现场 MIDI 字节原样透传', () => {
  const { env, ctx } = makeRoleP004Env({
    lhRole: 'left',
    rhRole: 'right',
    readDelay: 7,
    lhClips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 60, start_time: 0.3, duration: 2.0, velocity: 90 },
    ] }],
    rhClips: [{ id: 502, start_time: 0, end_time: 8, notes: [
      { note_id: 2, pitch: 65, start_time: 0.3, duration: 2.0, velocity: 90 },
    ] }],
    waitPitches: [60, 65],
  });
  env.clearBytes();
  const tl = makeMidiTimeline(env);
  env.play(0);
  tl.advance(250, 5); // 0.5 拍，自动 60/65 已起音
  env.sendMidi([0x90, 60, 100]);
  const liveOn = tl.drain(env.values.current_song_time);
  assert.deepEqual(liveOn.bytes, [0x90, 60, 100], '现场 Note On 应原样透传');
  tl.advance(150, 5); // 0.8 拍
  ctx.cmd('applyRoles', JSON.stringify([
    { key: '201', role: 'none' }, { key: '202', role: 'right' },
  ]));
  const revoked = tl.drain(env.values.current_song_time);
  assert.ok(!revoked.bytes.some((b, i) => i + 2 < revoked.bytes.length
    && (revoked.bytes[i] & 0xf0) === 0x80 && revoked.bytes[i + 1] === 60),
  '现场仍按住同音时，撤销自动声部不得发送 Note Off');
  assert.equal(ctx.engine.autoSuspended, false);
  assert.deepEqual(ctx.engine.getActiveDemoVoices().map((v) => v.pitch), [65]);
  assert.deepEqual(ctx.engine.getLivePitches(), [60]);
  tl.advance(25, 5); // 0.85 拍
  env.sendMidi([0x80, 60, 0]);
  const liveOff = tl.drain(env.values.current_song_time);
  assert.deepEqual(liveOff.bytes, [0x80, 60, 0], '现场 Note Off 应原样透传');
  tl.advance(800, 5); // 到 2.45 拍
  assert.equal(tl.events.filter((e) => e.type === 'on' && e.pitch === 60).length, 2,
    '60 只应有自动起音与现场起音各一次，撤销角色后不得重发');
  const off60s = tl.events.filter((e) => e.type === 'off' && e.pitch === 60);
  assert.equal(off60s.length, 1, '60 只应有现场松开的一次 OFF');
  assert.ok(off60s[0].beat > 0.84 && off60s[0].beat < 0.87);
  const off65 = tl.events.find((e) => e.type === 'off' && e.pitch === 65);
  assert.ok(off65 && off65.beat > 2.25 && off65.beat < 2.35, '未变 RH 65 应持续到原结束拍');
});

// ---------- UI 降级测试（直接驱动 v8ui 源码，假 mgraphics/假时钟） ----------
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'view-model.js'), 'utf8')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'practice-ui.js'), 'utf8');

function makeUiHarness() {
  const state = {
    clock: { now: 100000 },
    fillMs: 0,
    counts: { fill: 0, stroke: 0, text: 0, redraw: 0, hitLine: 0, liveKey: 0 },
    texts: [],
    commands: [],
    color: [0, 0, 0, 1],
    rect: [0, 0, 0, 0],
    fills: [],
    recordFills: false,
  };
  function near(a, b) { return Math.abs(a - b) < 1e-6; }
  const g = {
    size: [1120, 780], autofill: 0, relative_coords: 0, _fs: 12,
    init() {}, select_font_face() {},
    set_font_size(n) { this._fs = n; },
    text_measure(s) { return [String(s).length * this._fs * 0.62, this._fs]; },
    set_source_rgba(r, gg, b, a) { state.color = [r, gg, b, a === undefined ? 1 : a]; },
    set_line_width() {},
    rectangle(x, y, w, h) { state.rect = [x, y, w, h]; },
    fill() {
      state.counts.fill++;
      state.clock.now += state.fillMs;
      const c = state.color, r = state.rect;
      if (state.recordFills) state.fills.push({ color: c.slice(), rect: r.slice() });
      if (near(c[0], 70 / 255) && near(c[1], 1) && near(c[2], 202 / 255) && near(c[3], 1) && r[3] === 2 && r[2] > 400) state.counts.hitLine++;
      if (near(c[0], 145 / 255) && near(c[1], 214 / 255) && near(c[2], 188 / 255) && near(c[3], 1) && r[2] > 20 && r[3] > 20) state.counts.liveKey++;
    },
    stroke() { state.counts.stroke++; state.clock.now += state.fillMs; },
    move_to() {}, line_to() {},
    show_text(s) { state.counts.text++; state.texts.push(String(s)); state.clock.now += state.fillMs * 2; },
    redraw() { state.counts.redraw++; },
  };
  const ui = {
    mgraphics: g,
    outlet: (...args) => state.commands.push(args),
    Date: { now: () => state.clock.now },
    Math, JSON, Number, String, Array, Object, Set, Map, Boolean, RegExp, isFinite, parseFloat, parseInt,
  };
  ui.globalThis = ui;
  vm.createContext(ui);
  vm.runInContext(UI_SRC, ui, { filename: 'v03-ui.js' });
  return { ui, g, state };
}
function makeOccurrences() {
  const list = [];
  let n = 0;
  for (let p = 0; p < 24; p++) {
    const pitch = 55 + (p % 17);
    for (let b = 0; b < 4; b++) {
      const onset = 2 + b * 2 + (p % 3) * 0.25;
      list.push(['t' + (n), 't' + (n), pitch, onset, onset + 0.5, p % 2 ? 'left' : 'right', 90, 0, 0]);
      n++;
    }
  }
  return list;
}
function makeWin(id) {
  return {
    id, version: 1, anchorBeat: 2, previewBeats: 8, loopActive: false, loopInfo: null,
    loopMarkers: [], occurrences: makeOccurrences(),
  };
}
function makeSnap(clockNow, seq, playing) {
  return {
    seq, t: clockNow, beat: 2, bpm: 120, playing: playing === undefined ? 1 : playing, loop: 0, loopStart: 0, loopEnd: 8,
    beatValid: 1, scoreVersion: 1, winId: 1, playingTrackName: 'Piano', handMode: 'both',
    demoOn: 0, demoArmed: 0, accompanyOn: 0, feedbackOn: 1, previewBeats: 8, keyboardSize: 49,
    displayMode: 'hands', hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
    livePitches: [60], sustains: [], onsets: [{ seq: 1, pitch: 60, kind: 'hit', accent: 1, t: clockNow, targetKey: 't1' }],
    feedbackEpoch: 1, hiddenUnsplit: 0, route: { state: 'active', message: '' },
    status: { code: 'ok', text: '', action: '' }, chart: { total: 100, visible: 50 },
    pendingRoles: 0,
  };
}
function uiFrame(h, frame, stepMs, playing) {
  const { ui, state } = h;
  // 模拟宿主在上一帧后间隔 stepMs 发起下一次 redraw（默认 16ms；核心降级时按 20/33ms 送帧）
  state.clock.now += stepMs || 16;
  ui.ylwin(JSON.stringify(makeWin(1)));
  ui.ylsnap(JSON.stringify(makeSnap(state.clock.now, 1, playing)));
  for (const k of Object.keys(state.counts)) if (k !== 'redraw') state.counts[k] = 0;
  ui.paint();
  return frame;
}

test('v0.3 UI 降级与恢复：慢画布 1→2 级，保留键位/时值/判定线/逐键符号/实按，调用数下降并可回到 0 级', () => {
  const h = makeUiHarness();
  const { ui, state } = h;
  // 预热：快帧，不降级、不发 uiPerf 周期消息
  for (let i = 0; i < 10; i++) {
    state.fillMs = 0;
    uiFrame(h, i);
  }
  assert.equal(ui.uiDegradeLevel, 0);
  assert.equal(state.commands.filter((a) => a[2] === 'uiPerf').length, 0, '正常帧不产生周期 uiPerf');
  assert.ok(ui.uiLastView.blocks.length > 30);
  const baseBlocks = ui.uiLastView.blocks.length;
  const baseCalls = state.counts.fill + state.counts.stroke;

  // 阶段 1：中等慢帧（1 级）
  let level1At = -1, level2At = -1, recoverAt = -1;
  let sawPerf = [];
  for (let i = 0; i < 160 && level1At < 0; i++) {
    state.fillMs = 0.007;
    uiFrame(h, i);
    if (ui.uiDegradeLevel === 1) level1At = i;
  }
  assert.ok(level1At >= 0, '连续慢帧应进入 1 级降级');
  uiFrame(h, level1At + 1); // 级别在 paint 末尾判定，下一帧起按新级别绘制
  const calls1 = state.counts.fill + state.counts.stroke;
  // 降级后仍保留：音块（时值高度）、判定线、逐键符号、实按填充
  assert.equal(ui.uiLastView.blocks.length, baseBlocks, '音块数量不得丢失');
  assert.ok(ui.uiLastView.blocks.every((b) => b.h > 0 && b.futureH >= 0), '音块时值几何保留');
  assert.ok(state.counts.hitLine > 0, '判定线仍绘制');
  assert.ok(state.counts.liveKey > 0, '实按填充仍绘制');
  assert.ok(ui.uiLastFeedback.symbols.length > 0, '逐键反馈符号仍存在');
  assert.ok(calls1 < baseCalls, `降级后绘制调用应下降（${calls1} < ${baseCalls}）`);

  // 阶段 2：更慢（2 级）
  for (let i = 0; i < 160 && level2At < 0; i++) {
    state.fillMs = 0.08;
    uiFrame(h, i);
    if (ui.uiDegradeLevel === 2) level2At = i;
  }
  assert.ok(level2At >= 0, '更慢帧应进入 2 级降级');
  uiFrame(h, level2At + 1);
  const calls2 = state.counts.fill + state.counts.stroke;
  assert.ok(calls2 <= calls1, `2 级调用不多于 1 级（${calls2} <= ${calls1}）`);
  assert.equal(ui.uiLastView.blocks.length, baseBlocks, '2 级仍保留全部音块');
  assert.ok(state.counts.hitLine > 0 && state.counts.liveKey > 0, '2 级仍保留判定线与实按');
  assert.ok(ui.uiLastFeedback.symbols.length > 0, '2 级仍保留逐键符号');

  // 阶段 3：恢复正常速度。核心按 1/2 级分别以 20/33ms 送帧；恢复判定必须只依据 paint 耗时，
  // 否则降级本身带来的长间隔会让恢复条件永远不成立（评审发现的恢复闭环问题）。
  for (let i = 0; i < 300 && recoverAt < 0; i++) {
    state.fillMs = 0;
    const step = ui.uiDegradeLevel === 2 ? 33 : (ui.uiDegradeLevel === 1 ? 20 : 13);
    uiFrame(h, i, step);
    if (ui.uiDegradeLevel === 0) recoverAt = i;
  }
  assert.ok(recoverAt >= 0, '核心降帧节奏下连续快帧应恢复 0 级');
  sawPerf = state.commands.filter((a) => a[2] === 'uiPerf').map((a) => a.slice(3));
  assert.ok(sawPerf.some((v) => Number(v[0]) === 1), '应报告 1 级');
  assert.ok(sawPerf.some((v) => Number(v[0]) === 2), '应报告 2 级');
  assert.equal(Number(sawPerf[sawPerf.length - 1][0]), 0, '恢复后应报告 0 级');
  assert.ok(ui.uiPerf.paints >= 20);
  assert.ok(ui.uiPerf.recoveries >= 1);
});


test('v0.3 UI 降级不在停播间隙或外部持续慢帧下误判/振荡（评审回归）', () => {
  // 1) 停播约 200ms（<250ms 重连阈值）后恢复播放：暂停间隔不得进入播放帧间隔 EWMA
  {
    const h = makeUiHarness();
    const { ui, state } = h;
    for (let i = 0; i < 12; i++) { state.fillMs = 0; uiFrame(h, i, 16, 1); }
    assert.equal(ui.uiDegradeLevel, 0);
    // 停播帧：隔 200ms 才绘制一次（停播期间没有周期帧），不产生周期帧间隔证据
    uiFrame(h, 0, 200, 0);
    uiFrame(h, 1, 180, 0);
    // 恢复播放：快帧
    for (let i = 0; i < 12; i++) { state.fillMs = 0; uiFrame(h, i, 16, 1); }
    assert.equal(ui.uiDegradeLevel, 0, '停播 200ms 后恢复播放不应误降级');
    assert.equal(state.commands.filter((a) => a[2] === 'uiPerf').length, 0, '不得发出 uiPerf');
    assert.equal(ui.uiPerf.intervalEwma < 24, true);
  }
  // 2) 外部帧间隔持续 30ms（paint 很快）：应停在 1 级，而不是 0↔1 反复切换
  {
    const h = makeUiHarness();
    const { ui, state } = h;
    for (let i = 0; i < 8; i++) { state.fillMs = 0; uiFrame(h, i, 16, 1); }
    for (let i = 0; i < 200; i++) { state.fillMs = 0; uiFrame(h, i, 30, 1); }
    assert.equal(ui.uiDegradeLevel, 1, '外部 30ms 帧间隔应稳定在 1 级');
    const perfCmds = state.commands.filter((a) => a[2] === 'uiPerf');
    assert.equal(perfCmds.length, 1, '只应有一次 0→1 降级通知，实际 ' + JSON.stringify(perfCmds.map((a) => a.slice(3))));
    assert.equal(ui.uiPerf.recoveries, 0, '外部慢帧未改善时不得尝试恢复');
    assert.ok(ui.uiPerf.intervalEwma > 24);
  }
});

test('v0.3 UI 稳定固定画布耗时不反复降级/恢复（P1-02 回归）', () => {
  const h = makeUiHarness();
  const { ui, state } = h;
  let switches = 0;
  let prev = ui.uiDegradeLevel;
  for (let i = 0; i < 420; i++) {
    state.fillMs = 0.007;
    uiFrame(h, i, 16, 1);
    if (ui.uiDegradeLevel !== prev) {
      switches++;
      prev = ui.uiDegradeLevel;
    }
  }
  assert.equal(ui.uiDegradeLevel, 1, '固定 0.007ms/调用应稳定停在 1 级');
  assert.equal(switches, 1, '420 帧内仅应发生一次 0→1 降级，实际 ' + switches);
  assert.equal(ui.uiPerf.recoveries, 0, '预计回到 0 级仍超过 WARN 时不得反复恢复试探');
  assert.equal(state.commands.filter((a) => a[2] === 'uiPerf').length, 1);
  assert.ok(ui.uiPerf.levelPaintMs[0] > 8.2);
  assert.ok(ui.uiPerf.levelPaintMs[1] > 4.5 && ui.uiPerf.levelPaintMs[1] < 5.6);
  assert.ok(ui.uiPerf.paintFactor[1] > 1.5, '应学到 0/1 档的实际开销倍率');
});

test('v0.3 UI 瞬时卡顿后回到可承受负载应恢复，不永久卡在降级档（P1-02 复验修复）', () => {
  for (const spikeFrames of [4, 6]) {
    const h = makeUiHarness();
    const { ui, state } = h;
    for (let i = 0; i < 30; i++) { state.fillMs = 0.006; uiFrame(h, i, 13, 1); }
    assert.equal(ui.uiDegradeLevel, 0, '稳态 0.006ms/调用应保持在 0 级');
    for (let i = 0; i < spikeFrames; i++) { state.fillMs = 0.03; uiFrame(h, i, 13, 1); }
    assert.ok(ui.uiDegradeLevel > 0, `${spikeFrames} 帧瞬时卡顿应先触发降级`);
    let recovered = false;
    for (let i = 0; i < 1500; i++) {
      state.fillMs = 0.006;
      const step = ui.uiDegradeLevel === 2 ? 33 : (ui.uiDegradeLevel === 1 ? 20 : 13);
      uiFrame(h, i, step, 1);
      if (ui.uiDegradeLevel === 0) { recovered = true; break; }
    }
    assert.equal(recovered, true, `${spikeFrames} 帧瞬时卡顿后应恢复到 0 级，实际 ${ui.uiDegradeLevel}`);
    assert.ok(ui.uiPerf.recoveries >= 1);

    // 恢复后保护窗内再遇到一次新的瞬时尖峰（不是稳态慢负载）：应退避后重试恢复，不能永久卡住。
    const secondSpike = spikeFrames === 4 ? 1 : 2;
    for (let i = 0; i < secondSpike; i++) { state.fillMs = 0.03; uiFrame(h, i, 13, 1); }
    let recoveredAgain = false;
    for (let i = 0; i < 1800; i++) {
      state.fillMs = 0.006;
      const step = ui.uiDegradeLevel === 2 ? 33 : (ui.uiDegradeLevel === 1 ? 20 : 13);
      uiFrame(h, i, step, 1);
      if (ui.uiDegradeLevel === 0) { recoveredAgain = true; break; }
    }
    assert.equal(recoveredAgain, true,
      `恢复后保护窗内再遇 ${secondSpike} 帧瞬时尖峰仍应恢复 0 级，实际 ${ui.uiDegradeLevel}`);
  }
});

test('v0.3 二级降级保留目标键框、左右手刻线、音块标签与导航文字（P1-03 回归）', () => {
  const h = makeUiHarness();
  const { ui, state } = h;
  for (let i = 0; i < 10; i++) { state.fillMs = 0; uiFrame(h, i); }
  for (let i = 0; i < 200 && ui.uiDegradeLevel < 2; i++) {
    state.fillMs = 0.08;
    uiFrame(h, i);
  }
  assert.equal(ui.uiDegradeLevel, 2);
  state.fillMs = 0.08;
  state.fills = [];
  state.texts = [];
  state.recordFills = true;
  uiFrame(h, 300);
  state.recordFills = false;

  const view = ui.uiLastView;
  assert.ok(view && view.blocks.length > 0);
  assert.ok(state.counts.hitLine > 0, '判定线');
  assert.ok(state.counts.liveKey > 0, '实按填充');

  // 左右手刻线：与音块同起止的 2px 侧边填充
  const blk = view.blocks.find((b) => b.sideTick && b.h > 0);
  assert.ok(blk, '应存在带手部刻线的音块');
  const tickX = blk.sideTick === 'left' ? blk.x : blk.x + blk.w - 2;
  const hasTick = state.fills.some((op) => Math.abs(op.rect[0] - tickX) < 1e-6
    && Math.abs(op.rect[1] - blk.y) < 1e-6 && Math.abs(op.rect[2] - 2) < 1e-6
    && Math.abs(op.rect[3] - blk.h) < 1e-6);
  assert.ok(hasTick, '2 级降级仍必须绘制左右手刻线');

  // 目标琴键描边：目标白键上应按角色色绘制内框竖边（2.5px）
  const wk = view.keyboard.whiteKeys.find((k) => view.targetRoles[k.pitch] && view.targetRoles[k.pitch].length);
  assert.ok(wk, '应存在目标白键');
  const role = view.targetRoles[wk.pitch][0];
  const rgb = role === 'left' ? [0x5a / 255, 0xb0 / 255, 1] : [0xf0 / 255, 0xa3 / 255, 0x5a / 255];
  const hasFrame = state.fills.some((op) => Math.abs(op.rect[2] - 2.5) < 1e-6
    && op.rect[0] >= wk.x && op.rect[0] <= wk.x + wk.w
    && Math.abs(op.color[0] - rgb[0]) < 1e-6 && Math.abs(op.color[1] - rgb[1]) < 1e-6
    && Math.abs(op.color[2] - rgb[2]) < 1e-6);
  assert.ok(hasFrame, '2 级降级仍必须绘制目标琴键角色内框');

  // 音块标签（左右手/音名）与导航信息不再在 2 级被整体删掉
  const labeled = view.blocks.find((b) => b.labelVisible);
  assert.ok(labeled, '夹具应存在可见标签的音块');
  assert.ok(state.texts.includes(labeled.label), '2 级降级仍保留音块标签');
  if (view.barLabels.length) {
    assert.ok(state.texts.includes(view.barLabels[0].text), '2 级降级仍保留小节号');
  }
});

test('v0.3 核心按 uiPerf 降低送帧频率并在恢复后回到 13ms；diag 暴露降级与快路径计数', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 80 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 1, velocity: 80 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
  });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 20; i++) env.tick(20);
  assert.equal(ctx.uiFrameIntervalMs(), 13);
  env.play(0);
  env.uiHello();
  env.run(100, 5);
  env.context.cmd('uiAck', env.snap().seq);
  const baseSnapCount = env.messages('ylsnap').length;

  // 1 级：20ms 一帧。uiPerf 到达后允许立刻发一帧（反映新状态），其后的节奏按 20ms。
  ctx.cmd('uiPerf', 1, 9.5, 26);
  assert.equal(ctx.uiFrameIntervalMs(), 20);
  env.run(1, 1);
  assert.equal(env.messages('ylsnap').length, baseSnapCount + 1, 'uiPerf 后立即更新一帧');
  env.context.cmd('uiAck', env.snap().seq);
  const n1 = env.messages('ylsnap').length;
  env.run(18, 1);
  assert.equal(env.messages('ylsnap').length, n1, '20ms 间隔内不应发送下一帧');
  env.run(3, 1);
  assert.equal(env.messages('ylsnap').length, n1 + 1, '20ms 后发送下一帧');
  env.context.cmd('uiAck', env.snap().seq);

  // 2 级：33ms 一帧
  ctx.cmd('uiPerf', 2, 18, 40);
  assert.equal(ctx.uiFrameIntervalMs(), 33);
  env.run(1, 1);
  env.context.cmd('uiAck', env.snap().seq);
  const n2 = env.messages('ylsnap').length;
  env.run(31, 1);
  assert.equal(env.messages('ylsnap').length, n2, '33ms 间隔内不应发送下一帧');
  env.run(3, 1);
  assert.equal(env.messages('ylsnap').length, n2 + 1, '33ms 后发送下一帧');
  env.context.cmd('uiAck', env.snap().seq);

  // 恢复：13ms 一帧
  ctx.cmd('uiPerf', 0, 2.1, 16.2);
  assert.equal(ctx.uiFrameIntervalMs(), 13);
  env.run(1, 1);
  env.context.cmd('uiAck', env.snap().seq);
  const n3 = env.messages('ylsnap').length;
  env.run(11, 1);
  assert.equal(env.messages('ylsnap').length, n3, '13ms 间隔内不应发送下一帧');
  env.run(3, 1);
  assert.equal(env.messages('ylsnap').length, n3 + 1, '恢复后 13ms 发送下一帧');

  // 窗口重建（新 UI 上下文）只发 uiHello 时：核心必须清掉旧窗口遗留的降级限速
  ctx.cmd('uiPerf', 2, 20, 45);
  assert.equal(ctx.uiFrameIntervalMs(), 33);
  ctx.cmd('uiHello');
  assert.equal(ctx.uiFrameIntervalMs(), 13, 'uiHello 必须恢复默认送帧间隔');
  env.context.cmd('uiAck', env.snap().seq);

  // 诊断：降级状态、最近报告与谱面快路径计数
  ctx.cmd('diag', 1);
  env.tick(300);
  const diag = env.diag();
  assert.equal(diag.uiDegrade, 0);
  assert.equal(diag.uiPerfReports, 4);
  assert.equal(diag.uiFrameIntervalMs, 13);
  assert.ok(diag.scoreFastSkips >= 1 || diag.scoreSigBuilds >= 3, '诊断应包含读谱快路径/签名计数');
  // 窗口关闭（租约过期）后不再发帧；重新 hello 可恢复
  env.run(600, 20);
  const n4 = env.messages('ylsnap').length;
  env.run(200, 20);
  assert.equal(env.messages('ylsnap').length, n4, '无 ack 时租约到期停推');
});

test('v0.3 view-model 复用已规范化的出现对象：结果一致、不改变可枚举字段', () => {
  const V = require('../src/core/view-model.js');
  const raw = { id: 'a', visualId: 'a', pitch: 60, onsetBeat: 2, endBeat: 3, role: 'left', velocity: 90, isPreviewCopy: false, roundIndex: 0 };
  const keysBefore = Object.keys(raw).join(',');
  const marked = Object.assign({}, raw);
  Object.defineProperty(marked, '_vmReady', { value: V.VM_READY_TOKEN, enumerable: false });
  assert.equal(Object.keys(marked).join(','), keysBefore, '标记不可枚举，不改变消息/比较结果');
  const input = (occ) => ({
    x: 0, y: 0, width: 1120, height: 732, keyboardSize: 49,
    currentBeat: 1, previewBeats: 8, beatsPerBar: 4,
    occurrences: [occ], loopActive: false, loopMarkers: [], livePitches: [60],
    sustains: [], trails: [], nowMs: 1000, displayMode: 'hands', feedbackOn: true,
  });
  const plain = V.buildPracticeView(input(raw));
  const pre = V.buildPracticeView(input(marked));
  assert.equal(pre.blocks.length, 1);
  assert.deepEqual(
    { x: pre.blocks[0].x, y: pre.blocks[0].y, w: pre.blocks[0].w, h: pre.blocks[0].h, label: pre.blocks[0].label, glyph: pre.blocks[0].glyph, futureH: pre.blocks[0].futureH, passedH: pre.blocks[0].passedH },
    { x: plain.blocks[0].x, y: plain.blocks[0].y, w: plain.blocks[0].w, h: plain.blocks[0].h, label: plain.blocks[0].label, glyph: plain.blocks[0].glyph, futureH: plain.blocks[0].futureH, passedH: plain.blocks[0].passedH }
  );
  assert.equal(pre.keyboard, plain.keyboard, '同一键盘缓存');
  assert.equal(pre.verticals, plain.verticals, '竖向网格线数组按键盘缓存复用');
  // 同音连奏：相邻边界仍各收 1px 形成可见间隙（量化索引实现与旧语义一致）
  const a = { id: 'a', visualId: 'a', pitch: 60, onsetBeat: 1, endBeat: 2, role: 'left', velocity: 90, isPreviewCopy: false, roundIndex: 0 };
  const b = { id: 'b', visualId: 'b', pitch: 60, onsetBeat: 2, endBeat: 3, role: 'left', velocity: 90, isPreviewCopy: false, roundIndex: 0 };
  const soloA = V.buildPracticeView(Object.assign(input(a), {}));
  const pairInput = input(a); pairInput.occurrences = [a, b];
  const pair = V.buildPracticeView(pairInput);
  const soloBInput = input(b); soloBInput.occurrences = [b];
  const soloB = V.buildPracticeView(soloBInput);
  assert.equal(pair.blocks.length, 2);
  assert.ok(soloA.blocks[0].h - pair.blocks[0].h > 0.99 && soloA.blocks[0].h - pair.blocks[0].h < 1.01, '前一个音底部收 1px');
  assert.ok(soloB.blocks[0].h - pair.blocks[1].h > 0.99 && soloB.blocks[0].h - pair.blocks[1].h < 1.01, '后一个音顶部收 1px');
});

test('v0.3 评审回归：对象型 note_id 原地修改仍被检测；伪造 _vmReady 不被信任；跨半格边界保持旧语义', () => {
  // 1) 对象型 note_id（网关复用可变对象）原地修改：快速路径必须放弃并走慢路径
  {
    const idObj = { v: 1 };
    const notesA = [makeNote({ note_id: idObj, pitch: 60 })];
    const { state, sync } = newSync(notesA, [makeNote({ note_id: 3, pitch: 67 })]);
    initialSync(sync);
    assert.equal(sync.version, 1);
    const snapRef = sync.snapshot;
    state.mode = 'fresh';
    idObj.v = 2; // 原地修改；getNotes 返回的 note_id 仍是同一对象
    const r = sync.sync(5000, { playing: false, currentBeat: 0 });
    assert.equal(r.stats.notesFastSkips, 1, '另一个片段未变仍走快路径');
    assert.equal(r.stats.notesSlowReads, 1, '对象型 note_id 必须走慢路径核对');
    assert.equal(r.stats.notesChanged, 1);
    assert.equal(r.changed, false);
    assert.equal(r.stateChanged, true);
    assert.notEqual(sync.snapshot, snapRef);
    assert.equal(sync.version, 1);
  }
  // 2) 任意带 _vmReady:true 的外部对象不得跳过规范化校验
  {
    const V = require('../src/core/view-model.js');
    const bad = { _vmReady: true, id: 'x', visualId: 'x', pitch: 60, onsetBeat: 'bad', endBeat: 2, role: 'left' };
    const view = V.buildPracticeView({
      x: 0, y: 0, width: 1120, height: 732, keyboardSize: 49, currentBeat: 1, previewBeats: 8,
      occurrences: [bad], loopActive: false, loopMarkers: [], livePitches: [], sustains: [], trails: [],
    });
    assert.equal(view.blocks.length, 0, '伪造标记的坏对象必须按原校验拒绝');
    const good = { _vmReady: true, id: 'y', visualId: 'y', pitch: 60, onsetBeat: 1, endBeat: 2, role: 'left' };
    const view2 = V.buildPracticeView({
      x: 0, y: 0, width: 1120, height: 732, keyboardSize: 49, currentBeat: 1, previewBeats: 8,
      occurrences: [good], loopActive: false, loopMarkers: [], livePitches: [], sustains: [], trails: [],
    });
    assert.equal(view2.blocks.length, 1, '未带私有 token 的合法对象仍按正常路径规范化');
  }
  // 3) 量化半格边界：差 <=1e-6 仍视为相邻（与旧逐项扫描一致）
  {
    const V = require('../src/core/view-model.js');
    const a = { id: 'a', visualId: 'a', pitch: 60, onsetBeat: 1, endBeat: 2.00000049, role: 'left', velocity: 90, isPreviewCopy: false, roundIndex: 0 };
    const b = { id: 'b', visualId: 'b', pitch: 60, onsetBeat: 2.00000149, endBeat: 2.50000149, role: 'left', velocity: 90, isPreviewCopy: false, roundIndex: 0 };
    const input = (list) => ({
      x: 0, y: 0, width: 1120, height: 732, keyboardSize: 49, currentBeat: 1, previewBeats: 8, beatsPerBar: 4,
      occurrences: list, loopActive: false, loopMarkers: [], livePitches: [], sustains: [], trails: [], nowMs: 1000,
    });
    const solo = V.buildPracticeView(input([a]));
    const pair = V.buildPracticeView(input([a, b]));
    const delta = solo.blocks[0].h - pair.blocks[0].h;
    assert.ok(delta > 0.99 && delta < 1.01, '半格边界差 9.99e-7 仍应收 1px，实际 ' + delta);
  }
});

test('v0.3 ScoreSync 比较函数随机对拍（确定性种子，原始值 note_id）', () => {
  let seed = 987654321;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const vals = [undefined, null, 0, -0, 1, -1, 60, '60', '60.5', 0.5, 1 / 3, NaN, Infinity, -Infinity,
    true, false, 'true', 'false', [60], [0], '', [], 'abc', [NaN], [-0]];
  const idVals = [0, 1, 2, 60, '60', null, undefined, NaN, 'x', -0, ''];
  const keys = ['note_id', 'id', 'pitch', 'start_time', 'startTime', 'duration', 'velocity', 'mute',
    'muted', 'probability', 'velocity_deviation', 'release_velocity'];
  function genNote(i) {
    const n = {};
    const idMode = rnd();
    if (idMode < 0.5) n.note_id = i;
    else if (idMode < 0.75) n.note_id = pick(idVals);
    if (rnd() < 0.3) n.id = pick(idVals);
    for (const k of ['pitch', 'start_time', 'duration', 'velocity', 'mute', 'probability',
      'velocity_deviation', 'release_velocity', 'startTime', 'muted']) {
      if (rnd() < 0.8) n[k] = pick(vals);
    }
    if (rnd() < 0.05) return pick([null, 0, false, '', undefined]);
    return n;
  }
  let cases = 0;
  for (let t = 0; t < 1500; t++) {
    const len = Math.floor(rnd() * 8);
    const raw = [];
    for (let i = 0; i < len; i++) raw.push(genNote(i));
    const norm = scoreSyncNormalizeNotes(raw);
    assert.equal(scoreSyncNotesUnchanged(raw, norm), true, '相同内容（含新数组）必须判为未变');
    const raw2 = raw.map((n) => (n && typeof n === 'object' ? Object.assign({}, n) : n));
    const idxs = raw2.map((n, i) => (n && typeof n === 'object' ? i : -1)).filter((i) => i >= 0);
    if (idxs.length) {
      const i = pick(idxs);
      const k = pick(keys);
      raw2[i][k] = (k === 'note_id' || k === 'id') ? pick(idVals) : pick(vals);
      const expected = JSON.stringify(scoreSyncNormalizeNotes(raw2)) === JSON.stringify(norm);
      assert.equal(scoreSyncNotesUnchanged(raw2, norm), expected, '单字段变更判定必须与 normalize 结果一致：' + k);
      cases++;
    }
    if (rnd() < 0.3) {
      const raw3 = raw.slice();
      if (raw3.length > 1 && rnd() < 0.5) raw3.reverse();
      else if (rnd() < 0.5) raw3.push(raw3[0]);
      else raw3.pop();
      const expected = JSON.stringify(scoreSyncNormalizeNotes(raw3)) === JSON.stringify(norm);
      assert.equal(scoreSyncNotesUnchanged(raw3, norm), expected, '顺序/长度变更判定一致');
    }
  }
  assert.ok(cases > 800, '随机变更样本数应足够，实际 ' + cases);
});
