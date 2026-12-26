'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  ScoreSync, SCORE_SYNC_DEFAULTS,
  scoreSyncNormalizeNotes, scoreSyncNotesSig, scoreSyncIdentityNotesSig, scoreSyncStateNotesSig,
} = require('../src/core/score-sync.js');
const { buildArrangementTargets } = require('../src/core/score.js');
const { MaxLomGateway } = require('../src/core/lom-gateway.js');

// ---------- 测试夹具：可观测调用次数、可注入失败的只读假网关 ----------

function makeNote(extra) {
  return Object.assign({ note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90, mute: 0 }, extra || {});
}

function makeClip(extra) {
  return Object.assign({
    id: 101, is_midi_clip: 1, muted: 0,
    start_time: 0, end_time: 4, start_marker: 0, end_marker: 4,
    looping: 0, loop_start: 0, loop_end: 4,
    notes: [],
  }, extra || {});
}

function makeTrack(extra) {
  return Object.assign({ id: 11, name: 'Track', midi: 1, clips: [] }, extra || {});
}

function createGateway(state) {
  const calls = {
    getCount: [], getNumber: [], getString: [], getObjectId: [], getNotes: [],
    getOwnTrackPath: 0, total: 0,
  };

  function failWith(failure, context) {
    if (!failure) return null;
    if (typeof failure === 'function') {
      failure = failure(context);
    } else if (!(failure instanceof Error) && typeof failure === 'object' && typeof context === 'string') {
      failure = Object.prototype.hasOwnProperty.call(failure, context) ? failure[context] : null;
    }
    if (!failure) return null;
    return failure instanceof Error ? failure : new Error(String(failure));
  }

  return {
    calls,
    state,
    getCount(p, child) {
      calls.getCount.push(p + ' :: ' + child);
      calls.total++;
      const f = failWith(state.failCount, { path: p, child });
      if (f) throw f;
      if (p === 'live_set' && child === 'tracks') return state.tracks.length;
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm && child === 'arrangement_clips') {
        const t = state.tracks[+tm[1]];
        return t ? t.clips.length : 0;
      }
      return 0;
    },
    getString(p, prop) {
      calls.getString.push(p + ' :: ' + prop);
      calls.total++;
      const f = failWith(state.failString, { path: p, prop });
      if (f) throw f;
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm && prop === 'name') {
        const t = state.tracks[+tm[1]];
        if (!t) return '';
        return typeof t.name === 'function' ? t.name() : t.name;
      }
      return '';
    },
    getNumber(p, prop) {
      calls.getNumber.push(p + ' :: ' + prop);
      calls.total++;
      const f = failWith(state.failNumber, { path: p, prop });
      if (f) throw f;
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm) {
        const t = state.tracks[+tm[1]] || {};
        if (prop === 'has_midi_input') return t.midi === undefined ? 1 : t.midi;
        return 0;
      }
      const cm = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      if (cm) {
        const t = state.tracks[+cm[1]] || {};
        const c = (t.clips || [])[+cm[2]];
        if (!c) return 0;
        const v = c[prop];
        return typeof v === 'function' ? v() : (v === undefined ? 0 : v);
      }
      return 0;
    },
    getObjectId(p) {
      calls.getObjectId.push(p);
      calls.total++;
      const tm = /^live_set tracks (\d+)$/.exec(p);
      if (tm) {
        const t = state.tracks[+tm[1]];
        return t ? (t.id === undefined ? null : t.id) : null;
      }
      const cm = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      if (cm) {
        const t = state.tracks[+cm[1]];
        const c = t && t.clips[+cm[2]];
        return c ? (c.id === undefined ? null : c.id) : null;
      }
      return null;
    },
    getOwnTrackPath() {
      calls.getOwnTrackPath++;
      calls.total++;
      return typeof state.ownPath === 'function' ? state.ownPath() : (state.ownPath || '');
    },
    getNotes(clipPath) {
      calls.getNotes.push(clipPath);
      calls.total++;
      const f = failWith(state.failNotes, clipPath);
      if (f) throw f;
      const cm = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(clipPath);
      if (!cm) throw new Error('unknown clip path ' + clipPath);
      const t = state.tracks[+cm[1]];
      const c = t && t.clips[+cm[2]];
      if (!c) throw new Error('missing clip ' + clipPath);
      if (Object.prototype.hasOwnProperty.call(c, 'rawNotes')) return c.rawNotes;
      return c.notes || [];
    },
  };
}

// 夹具类测试默认显式预算 24，避免自适应分批干扰；预算/轮询语义另有专测。
function fixtureSync(gw, options) {
  return new ScoreSync(gw, Object.assign({ maxNotesReadsPerRound: 24 }, options || {}));
}

function targetsOf(r) {
  if (!r || !r.snapshot) return [];
  return buildArrangementTargets(r.snapshot).targets;
}

function pitchesOf(r) {
  return targetsOf(r).map(t => t.pitch);
}

function targetTriples(r) {
  return targetsOf(r).map(t => [t.pitch, t.onsetBeat, t.role]);
}

function assertNoPublish(r) {
  assert.equal(r.changed, false);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, false);
}

// 0 轨 Piano（弹奏轨）、1 轨 LH（2 个 clip）、2 轨 RH、3 轨 Drums（音频轨）
function makeDemoState() {
  return {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({
        id: 11, name: 'Piano',
        clips: [makeClip({
          id: 201, notes: [makeNote({ note_id: 1, pitch: 72, start_time: 1, duration: 1 })],
        })],
      }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 202, start_time: 0, end_time: 4, end_marker: 4,
            notes: [
              makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 }),
              makeNote({ note_id: 2, pitch: 52, start_time: 2, duration: 1 }),
            ],
          }),
          makeClip({
            id: 203, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 3, pitch: 55, start_time: 0, duration: 2 })],
          }),
        ],
      }),
      makeTrack({
        id: 13, name: 'RH',
        clips: [makeClip({
          id: 204, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 4, pitch: 72, start_time: 1, duration: 1 })],
        })],
      }),
      makeTrack({
        id: 14, name: 'Drums', midi: 0,
        clips: [makeClip({ id: 205, is_midi_clip: 0, notes: [] })],
      }),
    ],
  };
}

function makeSixClipState() {
  const clips = [];
  for (let i = 0; i < 6; i++) {
    clips.push(makeClip({
      id: 22 + i, start_time: i, end_time: i + 1, start_marker: 0, end_marker: 1,
      notes: [makeNote({ note_id: i + 1, pitch: 60 + i, start_time: 0, duration: 0.5 })],
    }));
  }
  return {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({ id: 12, name: 'LH', clips: clips }),
    ],
  };
}

function makeManyClipState(clipCount, trackCount, rolesFn) {
  const tracks = [makeTrack({ id: 11, name: 'Piano', clips: [] })];
  const roles = {};
  const per = Math.ceil(clipCount / trackCount);
  let remaining = clipCount;
  let cid = 1000;
  let ci = 0;
  const roleNames = ['left', 'right', 'unsplit'];
  for (let ti = 0; ti < trackCount && remaining > 0; ti++) {
    const id = 12 + ti;
    const n = Math.min(per, remaining);
    const clips = [];
    for (let j = 0; j < n; j++) {
      clips.push(makeClip({
        id: ++cid, start_time: ci, end_time: ci + 1, start_marker: 0, end_marker: 1,
        notes: [makeNote({
          note_id: 1, pitch: 60 + (ci % 12), start_time: 0, duration: 0.5, velocity: 80,
        })],
      }));
      ci++;
    }
    tracks.push(makeTrack({ id: id, name: 'T' + ti, clips: clips }));
    roles[String(id)] = rolesFn ? rolesFn(ti) : roleNames[ti % 3];
    remaining -= n;
  }
  return { ownPath: 'live_set tracks 0', tracks: tracks, roles: roles };
}

// ---------- 基础发布 / 无改动 / E1 / 轮询 ----------

test('初始同步：无 index 字段，发布完整快照与四类签名标志；非参与轨/弹奏轨不枚举 clips', () => {
  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const r = sync.sync(1000, { playing: false });

  assert.deepEqual(Object.keys(r).sort(), [
    'busies', 'changed', 'complete', 'identityChanged', 'readErrors', 'snapshot',
    'stateChanged', 'stats', 'trackSnapshots', 'tracks', 'tracksChanged', 'version',
  ]);
  assert.equal('index' in r, false);
  assert.equal(sync.index, undefined);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.busies, []);
  assert.deepEqual(r.readErrors, []);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [52, 2, 'left'], [55, 4, 'left']]);

  // 只对参与了角色（track 1）的未静音 MIDI clip 调用 notes；每个活动轨 clips 数量只读一次
  assert.deepEqual(gw.calls.getNotes, [
    'live_set tracks 1 arrangement_clips 0',
    'live_set tracks 1 arrangement_clips 1',
  ]);
  const clipCountCalls = gw.calls.getCount.filter(c => c.endsWith(' :: arrangement_clips'));
  assert.deepEqual(clipCountCalls, ['live_set tracks 1 :: arrangement_clips']);
  assert.ok(gw.calls.getString.includes('live_set tracks 3 :: name'));
  assert.ok(!gw.calls.getCount.some(c => c.startsWith('live_set tracks 0 :: arrangement_clips')));
  assert.ok(!gw.calls.getCount.some(c => c.startsWith('live_set tracks 2 :: arrangement_clips')));
  assert.ok(!gw.calls.getCount.some(c => c.startsWith('live_set tracks 3 :: arrangement_clips')));

  // tracks 清单仅 MIDI 轨（音频轨被过滤）
  assert.deepEqual(r.tracks.map(t => t.key), ['11', '12', '13']);
  const lh = r.tracks.find(t => t.key === '12');
  assert.deepEqual({
    key: lh.key, index: lh.index, name: lh.name, role: lh.role, effectiveRole: lh.effectiveRole,
    pending: lh.pending, missing: lh.missing, isPlayingTrack: lh.isPlayingTrack,
    clips: lh.clips, midiClips: lh.midiClips, hasMidiInput: lh.hasMidiInput,
  }, {
    key: '12', index: 1, name: 'LH', role: 'left', effectiveRole: 'left',
    pending: false, missing: false, isPlayingTrack: false,
    clips: 2, midiClips: 2, hasMidiInput: true,
  });
  const piano = r.tracks.find(t => t.key === '11');
  assert.equal(piano.isPlayingTrack, true);
  assert.equal(piano.role, 'none');
  assert.equal(piano.clips, 0);
  assert.equal(piano.midiClips, 0);

  // 快照与规范化 notes（交给 score.js 建索引仍兼容）
  assert.equal(r.snapshot.complete, true);
  assert.deepEqual(r.snapshot.readErrors, []);
  assert.equal(r.snapshot.tracks.length, 4);
  assert.equal(r.snapshot.tracks[1].role, 'left');
  assert.equal(r.snapshot.tracks[1].clips[0].notes.length, 2);
  assert.equal(r.snapshot.tracks[1].clips[0].notes[0].velocity, 90);
  assert.equal(r.snapshot.tracks[1].clips[0].notes[0].mute, 0);
  assert.equal(r.snapshot.tracks[1].clips[0].notes[0].probability, 1);
  assert.deepEqual(r.snapshot.tracks[0].clips, []);
  assert.deepEqual(r.snapshot.tracks[3].clips, []);
  assert.equal(r.snapshot.tracks[3].role, 'none');

  assert.equal(r.trackSnapshots['12'].clips.length, 2);
  assert.equal(r.trackSnapshots['12'].clips[1].notes[0].pitch, 55);
  assert.equal(sync.getTrackSnapshot('12'), r.trackSnapshots['12']);
  assert.equal(sync.getTrackSnapshot('nope'), null);

  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.forcedReads, 2);
  assert.equal(r.stats.notesChanged, 2);
  assert.equal(r.stats.publishes, 1);
  assert.equal(r.stats.statePublishes, 1);
  assert.equal(r.stats.clipsEligible, 2);
  assert.equal(r.stats.batchCompleted, true);
  assert.equal(r.stats.cumulative.publishes, 1);
  assert.equal(r.stats.cumulative.statePublishes, 1);
});

test('无改动：不重读 notes、不重建/不发布，返回同一快照/清单引用', () => {
  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const first = sync.sync(1000, { playing: false });
  assert.equal(first.version, 1);
  const notesBefore = gw.calls.getNotes.length;

  let last = first;
  for (let t = 1100; t <= 2800; t += 100) {
    last = sync.sync(t, { playing: false, currentBeat: 1 });
    assert.equal(last.complete, true);
    assertNoPublish(last);
    assert.equal(last.version, 1);
    assert.equal(last.index, undefined);
    assert.equal(last.snapshot, first.snapshot);
    assert.equal(last.tracks, first.tracks);
    assert.equal(last.trackSnapshots, first.trackSnapshots);
    assert.equal(last.stats.notesReads, 0);
    assert.equal(last.stats.publishes, 0);
    assert.equal(last.stats.statePublishes, 0);
  }
  assert.equal(gw.calls.getNotes.length, notesBefore);

  // 到达 1900ms 后核对一次；内容未变 → 不发布状态
  const polled = sync.sync(2900, { playing: false, currentBeat: 1 });
  assert.equal(gw.calls.getNotes.length, notesBefore + 2);
  assert.equal(polled.complete, true);
  assertNoPublish(polled);
  assert.equal(polled.version, 1);
  assert.equal(polled.snapshot, first.snapshot);
  assert.equal(polled.stats.notesReads, 2);
  assert.equal(polled.stats.pollReads, 2);
  assert.equal(polled.stats.publishes, 0);
  assert.equal(polled.stats.statePublishes, 0);
});

test('E1 / P02：两轨一片段一音符停播 10s 每 5ms 调用 → notes 核对恰 5 次、零发布、版本不变', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 21, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 1, pitch: 60, start_time: 1, duration: 1 })],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = new ScoreSync(gw, { roles: { '12': 'left' } });

  const warm = sync.sync(0, { playing: false, currentBeat: 1 });
  assert.equal(warm.version, 1);
  assert.equal(warm.changed, true);
  assert.equal(gw.calls.getNotes.length, 1);
  const baselineSnapshot = warm.snapshot;
  const baselineTracks = warm.tracks;
  let notesChecks = 0;
  let publishes = 0;

  // 停播 10 秒、每 5ms 调用一次；即使传 currentBeat 也不得启用 300ms 活跃节奏
  for (let t = 5; t <= 10000; t += 5) {
    const r = sync.sync(t, { playing: false, currentBeat: 1, previewBeats: 8 });
    assert.equal(r.complete, true);
    assert.equal(r.version, 1);
    assert.equal(r.snapshot, baselineSnapshot);
    assert.equal(r.tracks, baselineTracks);
    assert.deepEqual(r.busies, []);
    assertNoPublish(r);
    notesChecks += r.stats.notesReads;
    publishes += r.stats.publishes;
    assert.equal(r.stats.statePublishes, 0);
  }
  // 1900ms 普通轮询：1900/3800/5700/7600/9500 共 5 次（P02 ≤5，P07 最坏 ≤2s）
  assert.equal(notesChecks, 5);
  assert.equal(gw.calls.getNotes.length, 1 + 5);
  assert.equal(publishes, 0);
  assert.equal(sync.version, 1);
  assert.equal(sync.snapshot, baselineSnapshot);
  assert.equal(sync.counters.publishes, 1);
  assert.equal(sync.counters.statePublishes, 1);
  // 普通轮询不建立/不遗留强制批次；只有初始加载那一个批次
  assert.equal(sync.counters.batchesStarted, 1);
  assert.equal(sync.counters.batchesCompleted, 1);
});

test('轮询节奏：播放中可见片段 300ms 优先，普通片段 ~1900ms；停播降回 1900ms', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 100, end_time: 104, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 50, start_time: 0, duration: 1 })],
          }),
        ],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const env = { playing: true, currentBeat: 0.5, previewBeats: 4, pastBeats: 2 };
  const first = sync.sync(0, env);
  assert.equal(first.version, 1);
  assert.equal(gw.calls.getNotes.length, 2);

  state.tracks[1].clips[0].notes[0].pitch = 49;
  state.tracks[1].clips[1].notes[0].pitch = 51;

  let mark = gw.calls.getNotes.length;
  let r = sync.sync(299, env);
  assert.equal(gw.calls.getNotes.length, mark); // 可见片段未到 300ms
  r = sync.sync(300, env);
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.deepEqual(pitchesOf(r), [49, 50]); // 远片段尚未核对，仍旧值

  // 停播：即使传入相同 currentBeat，也不走 300ms；两片段下一轮都按 1900ms
  mark = gw.calls.getNotes.length;
  r = sync.sync(600, { playing: false, currentBeat: 0.5, previewBeats: 4, pastBeats: 2 });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 2);

  // 1900ms：远片段到期（lastSuccess 0）；可见片段 lastSuccess 300 未到期
  r = sync.sync(1900, { playing: false, currentBeat: 0.5, previewBeats: 4, pastBeats: 2 });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 1']);
  assert.equal(r.changed, true);
  assert.equal(r.version, 3);
  assert.deepEqual(pitchesOf(r), [49, 51]);

  // 2200ms：可见片段也按普通 1900ms 周期核对（内容未变，不发布）
  mark = gw.calls.getNotes.length;
  r = sync.sync(2200, { playing: false, currentBeat: 0.5, previewBeats: 4, pastBeats: 2 });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 3);
});

test('notes 同数量修改/静音/撤销/力度变化均被轮询发现并升版本；无变化不发布', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 22, start_time: 0, end_time: 4, end_marker: 4,
          notes: [
            makeNote({ note_id: 1, pitch: 60, start_time: 0, duration: 1 }),
            makeNote({ note_id: 2, pitch: 64, start_time: 2, duration: 1 }),
          ],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  let r = sync.sync(0, { playing: false });
  assert.equal(r.version, 1);
  assert.deepEqual(pitchesOf(r), [60, 64]);
  const notes = state.tracks[1].clips[0].notes;

  notes[0].pitch = 62;
  r = sync.sync(1000, { playing: false });
  assertNoPublish(r);
  r = sync.sync(1900, { playing: false });
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(pitchesOf(r), [62, 64]);
  assert.equal(r.stats.notesChanged, 1);
  assert.equal(r.stats.notesReads, 1);

  notes[1].mute = 1;
  r = sync.sync(3800, { playing: false });
  assert.equal(r.changed, true);
  assert.equal(r.version, 3);
  assert.deepEqual(pitchesOf(r), [62]);
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').clips[0].notes[1].mute, 1);

  notes[0].pitch = 60;
  notes[1].mute = 0;
  r = sync.sync(5700, { playing: false });
  assert.equal(r.changed, true);
  assert.equal(r.version, 4);
  assert.deepEqual(pitchesOf(r), [60, 64]);

  notes[0].velocity = 55;
  r = sync.sync(7600, { playing: false });
  assert.equal(r.changed, true);
  assert.equal(r.version, 5);
  assert.equal(targetsOf(r)[0].velocity, 55);

  assert.equal(notes.length, 2);
  assert.equal(gw.calls.getNotes.length, 5);

  r = sync.sync(9500, { playing: false });
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 5);
});

// ---------- 元数据 300ms 去抖 / 即时加载 / 路径只更新 ----------

test('300ms 去抖：连续拖动 start/end/loop 不读音符、不发布；稳定 300ms 后才提交并只重读受影响片段', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 50, start_time: 0, duration: 1 })],
          }),
        ],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const first = sync.sync(0, { playing: false });
  assert.equal(first.version, 1);
  assert.deepEqual(targetTriples(first), [[48, 0, 'left'], [50, 4, 'left']]);
  assert.equal(gw.calls.getNotes.length, 2);
  assert.equal(SCORE_SYNC_DEFAULTS.metaDebounceMs, 300);

  // 连续改 A：每次变化都重置稳定计时
  state.tracks[1].clips[0].start_time = 1;
  let r = sync.sync(100, { playing: false });
  assert.equal(gw.calls.getNotes.length, 2);
  assertNoPublish(r);
  assert.equal(r.snapshot, first.snapshot);
  assert.equal(r.snapshot.tracks[1].clips[0].start_time, 0); // 快照仍是已提交 meta

  state.tracks[1].clips[0].end_time = 5;
  r = sync.sync(200, { playing: false });
  assert.equal(gw.calls.getNotes.length, 2);
  assertNoPublish(r);
  assert.equal(r.snapshot, first.snapshot);

  state.tracks[1].clips[0].looping = 1;
  r = sync.sync(350, { playing: false });
  assert.equal(gw.calls.getNotes.length, 2);
  assertNoPublish(r);

  // 最后一次变化在 350：600(250ms)/649(299ms) 仍不提交
  r = sync.sync(600, { playing: false });
  assert.equal(gw.calls.getNotes.length, 2);
  assertNoPublish(r);
  assert.equal(r.snapshot.tracks[1].clips[0].start_time, 0);
  r = sync.sync(649, { playing: false });
  assert.equal(gw.calls.getNotes.length, 2);
  assertNoPublish(r);

  // 650：稳定满 300ms → 提交 meta、标 needsRead、立即只重读 A
  const mark = gw.calls.getNotes.length;
  r = sync.sync(650, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.busies, []);
  const aSnap = r.snapshot.tracks[1].clips[0];
  assert.equal(aSnap.start_time, 1);
  assert.equal(aSnap.end_time, 5);
  assert.equal(aSnap.looping, 1);
  assert.equal(r.snapshot.tracks[1].clips[1].start_time, 4); // B 未受影响
  assert.deepEqual(targetTriples(r), [[48, 1, 'left'], [50, 4, 'left']]);
  assert.equal(gw.calls.getNotes.length, 3);
});

test('去抖边界：撤回不读不发；去抖期间其他变化发布保留旧 meta；稳定后读失败保留旧版本，恢复一起发布', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 50, start_time: 0, duration: 1 })],
          }),
        ],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' }, metaDebounceMs: 200 });
  const first = sync.sync(0, { playing: false });
  assert.equal(first.version, 1);
  const notesCalls = gw.calls.getNotes.length;

  // 撤回：待定值回到已提交值 → 清 pending，不读不发
  state.tracks[1].clips[0].start_time = 1;
  let r = sync.sync(50, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls);
  assertNoPublish(r);
  state.tracks[1].clips[0].start_time = 0;
  r = sync.sync(100, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls);
  assertNoPublish(r);
  r = sync.sync(500, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls);
  assertNoPublish(r);

  // 未稳定 meta 不进入发布：A 待定期间改名 LH → 只发布轨名/清单，A 仍显示旧 meta，版本不变
  state.tracks[1].clips[0].start_time = 1;
  r = sync.sync(600, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls);
  assertNoPublish(r);
  state.tracks[1].name = 'Left';
  r = sync.sync(650, { playing: false });
  const v650 = r;
  assert.equal(gw.calls.getNotes.length, notesCalls);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, true);
  assert.equal(r.tracks.find(t => t.key === '12').name, 'Left');
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').name, 'Left');
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').clips[0].start_time, 0);

  // 850（距最后一次观察 600 已 250ms ≥ 200）提交 A meta 并重读；读取失败保留旧版本/旧快照
  state.failNotes = { 'live_set tracks 1 arrangement_clips 0': 'debounced read failed' };
  r = sync.sync(850, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls + 1);
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, v650.snapshot);
  assert.equal(r.tracks, v650.tracks);
  assert.equal(r.readErrors.length, 1);
  assert.equal(r.readErrors[0].scope, 'notes');
  assert.equal(r.readErrors[0].clipKey, '22');
  assert.match(r.readErrors[0].error, /debounced read failed/);
  assert.deepEqual(r.busies, ['22']);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [50, 4, 'left']]);

  // 退避中不重试，仍不发布
  r = sync.sync(855, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls + 1);
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.readErrors.length, 1);
  assert.deepEqual(r.busies, ['22']);

  // 1150 恢复：只重读 A；一次发布新 meta + 新状态，score 变化 → version 2
  delete state.failNotes;
  r = sync.sync(1150, { playing: false });
  assert.equal(gw.calls.getNotes.length, notesCalls + 2);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false); // 轨名已在 650 发布
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.readErrors, []);
  assert.deepEqual(r.busies, []);
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').clips[0].start_time, 1);
  assert.deepEqual(targetTriples(r), [[48, 1, 'left'], [50, 4, 'left']]);
  assert.equal(r.stats.cumulative.batchesFailed, 1);
});

test('新建片段与新参与轨片段立即读；只改片段索引/路径不重读 notes', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 50, start_time: 0, duration: 1 })],
          }),
        ],
      }),
      makeTrack({
        id: 13, name: 'RH',
        clips: [makeClip({
          id: 24, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 3, pitch: 72, start_time: 0, duration: 1 })],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  let r = sync.sync(0, { playing: false });
  assert.equal(r.version, 1);
  assert.deepEqual(pitchesOf(r), [48, 50]);
  assert.equal(gw.calls.getNotes.length, 2);

  // 在 LH 开头插入新片段：新建立即读（不等 300ms）；原 A/B 只改索引/路径，不重读
  state.tracks[1].clips.unshift(makeClip({
    id: 25, start_time: 8, end_time: 12, start_marker: 0, end_marker: 4,
    notes: [makeNote({ note_id: 4, pitch: 52, start_time: 0, duration: 1 })],
  }));
  let mark = gw.calls.getNotes.length;
  r = sync.sync(10, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.snapshot.tracks[1].clips.map(c => c.key), ['25', '22', '23']);
  assert.equal(r.tracks.find(t => t.key === '12').clips, 3);
  assert.deepEqual(pitchesOf(r), [48, 50, 52]);
  assert.equal(gw.calls.getNotes.length, 3);

  // 新参与轨 RH：片段立即读，不等去抖
  sync.setRoles({ '12': 'left', '13': 'right' });
  mark = gw.calls.getNotes.length;
  r = sync.sync(20, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 2 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 3);
  assert.equal(r.tracksChanged, true);
  assert.deepEqual(pitchesOf(r), [48, 72, 50, 52]);
  assert.equal(gw.calls.getNotes.length, 4);

  // 只重排 LH 片段顺序（A,B,N）：键/元数据不变，只更新索引/路径，不重读 notes
  const clips = state.tracks[1].clips;
  state.tracks[1].clips = [clips[1], clips[2], clips[0]];
  mark = gw.calls.getNotes.length;
  r = sync.sync(30, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 3);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.snapshot.tracks[1].clips.map(c => c.key), ['22', '23', '25']);
  assert.deepEqual(pitchesOf(r), [48, 72, 50, 52]); // RH 已参与，另含 72
});

// ---------- 读取失败 / 元数据错误 / 强制预算 ----------

test('notes 读取失败：保留旧版本/快照，失败批次不发布；退避后恢复一次发布完整新版本', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 60, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 64, start_time: 0, duration: 1 })],
          }),
        ],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const v1 = sync.sync(0, { playing: false });
  assert.equal(v1.version, 1);
  assert.deepEqual(pitchesOf(v1), [60, 64]);
  const oldSnapshot = v1.snapshot;
  const oldTracks = v1.tracks;

  state.tracks[1].clips[0].notes[0].pitch = 61;
  state.tracks[1].clips[1].notes[0].pitch = 65;
  state.failNotes = { 'live_set tracks 1 arrangement_clips 1': 'notes explode' };
  let mark = gw.calls.getNotes.length;
  let r = sync.sync(1900, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), [
    'live_set tracks 1 arrangement_clips 0',
    'live_set tracks 1 arrangement_clips 1',
  ]);
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, oldSnapshot);
  assert.equal(r.tracks, oldTracks);
  assert.deepEqual(pitchesOf(r), [60, 64]); // 旧谱仍生效
  assert.equal(r.readErrors.length, 1);
  const e = r.readErrors[0];
  assert.equal(e.path, 'live_set tracks 1 arrangement_clips 1');
  assert.equal(e.scope, 'notes');
  assert.equal(e.trackIndex, 1);
  assert.equal(e.trackKey, '12');
  assert.equal(e.trackName, 'LH');
  assert.equal(e.clipIndex, 1);
  assert.equal(e.clipKey, '23');
  assert.match(e.error, /notes explode/);
  assert.deepEqual(r.busies, ['23']);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.notesFailed, 1);
  assert.equal(r.stats.notesChanged, 1);
  assert.equal(r.stats.batchFailed, true);
  assert.equal(r.stats.cumulative.batchesFailed, 1);

  // 退避窗口：不重试、不发布，错误/待强制键持续可见
  mark = gw.calls.getNotes.length;
  r = sync.sync(1905, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, oldSnapshot);
  assert.equal(r.readErrors.length, 1);
  assert.equal(r.readErrors[0].clipKey, '23');
  assert.deepEqual(r.busies, ['23']);
  assert.equal(r.stats.notesReads, 0);

  // 恢复：只重读失败片段 B；A 的成功读取已缓存；两处变化一起发布 v2
  delete state.failNotes;
  r = sync.sync(2200, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 1 arrangement_clips 1']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.readErrors, []);
  assert.deepEqual(r.busies, []);
  assert.deepEqual(pitchesOf(r), [61, 65]);
  assert.notEqual(r.snapshot, oldSnapshot);
  assert.equal(r.stats.notesReads, 1);
  assert.equal(r.stats.publishes, 1);
  assert.equal(gw.calls.getNotes.length, 5);
});

test('首次读取失败保留 version 0 空状态；非数组/网关抛错均为读取失败；恢复发布 v1', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 22, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  state.tracks[1].clips[0].rawNotes = 'not-an-array';
  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 0);
  assert.equal(r.snapshot, null);
  assert.deepEqual(r.tracks, []);
  assert.deepEqual(r.trackSnapshots, {});
  assert.equal(r.readErrors.length, 1);
  assert.equal(r.readErrors[0].scope, 'notes');
  assert.equal(r.readErrors[0].clipKey, '22');
  assert.match(r.readErrors[0].error, /non-array/);
  assert.deepEqual(r.busies, ['22']);

  delete state.tracks[1].clips[0].rawNotes;
  state.failNotes = { 'live_set tracks 1 arrangement_clips 0': new Error('transport dead') };
  r = sync.sync(300, { playing: false });
  assert.equal(r.complete, false);
  assert.equal(r.version, 0);
  assert.equal(r.snapshot, null);
  assert.match(r.readErrors[0].error, /transport dead/);

  delete state.failNotes;
  r = sync.sync(600, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(pitchesOf(r), [48]);
  assert.deepEqual(r.readErrors, []);
});

test('元数据读取失败：返回 readErrors、保留旧版本与旧快照；恢复后不误发布', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 22, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const v1 = sync.sync(0, { playing: false });
  assert.equal(v1.version, 1);
  const oldSnapshot = v1.snapshot;
  const oldTracks = v1.tracks;
  const notesBefore = gw.calls.getNotes.length;

  state.failCount = (ctx) => (ctx.path === 'live_set tracks 1' && ctx.child === 'arrangement_clips') ? 'clip count failed' : null;
  let r = sync.sync(10, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, oldSnapshot);
  assert.equal(r.tracks, oldTracks);
  assert.equal(r.readErrors.length, 1);
  assert.equal(r.readErrors[0].scope, 'arrangement_clips');
  assert.equal(r.readErrors[0].trackKey, '12');
  assert.match(r.readErrors[0].error, /clip count failed/);
  assert.equal(gw.calls.getNotes.length, notesBefore);
  assert.equal(r.stats.batchFailed, false); // 无进行中的 notes 批次

  state.failCount = (ctx) => (ctx.path === 'live_set' && ctx.child === 'tracks') ? 'track count failed' : null;
  r = sync.sync(20, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.readErrors.length, 1);
  assert.equal(r.readErrors[0].scope, 'tracks');
  assert.equal(r.readErrors[0].path, 'live_set');
  assert.match(r.readErrors[0].error, /track count failed/);

  delete state.failCount;
  r = sync.sync(30, { playing: false });
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, oldSnapshot);
  assert.equal(r.tracks, oldTracks);
  assert.deepEqual(r.readErrors, []);
});

test('显式预算覆盖：强制读取分批不发布半成品；普通轮询仅按预算读部分但 complete 且不发布空变化', () => {
  const state = makeSixClipState();
  const gw = createGateway(state);
  const sync = new ScoreSync(gw, { roles: { '12': 'left' }, maxNotesReadsPerRound: 2 });

  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 0);
  assert.equal(r.snapshot, null);
  assert.equal(r.stats.budget, 2);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.forcedReads, 2);
  assert.equal(r.stats.clipsPending, 4);
  assert.deepEqual(r.busies, ['24', '25', '26', '27']);
  assert.equal(r.stats.batchId, 1);

  r = sync.sync(5, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 0);
  assert.equal(r.stats.notesReads, 2);
  assert.deepEqual(r.busies, ['26', '27']);
  assert.equal(r.stats.clipsPending, 2);

  r = sync.sync(10, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.batchCompleted, true);
  assert.deepEqual(r.busies, []);
  assert.equal(targetsOf(r).length, 6);
  assert.deepEqual(pitchesOf(r), [60, 61, 62, 63, 64, 65]);
  assert.equal(gw.calls.getNotes.length, 6);

  // 活跃轮询：6 片段在 310ms 全部到期，但每轮只读 2 个；未读普通到期不挡 complete
  const env = { playing: true, currentBeat: 1, previewBeats: 8 };
  r = sync.sync(310, env);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.pollReads, 2);
  assert.equal(r.stats.pollsPending, 4);
  assert.deepEqual(r.busies, []);
  r = sync.sync(315, env);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.stats.pollsPending, 2);
  r = sync.sync(320, env);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.stats.pollsPending, 0);
  assert.equal(r.stats.notesReads, 2);
  assert.equal(r.version, 1);
  assert.equal(gw.calls.getNotes.length, 12);
});

test('普通轮询到期不挡发布：读到部分到期片段产生的变化立即发布，其余普通到期留待下一轮', () => {
  const cfg = makeManyClipState(5, 1);
  const gw = createGateway(cfg);
  const sync = new ScoreSync(gw, { roles: cfg.roles }); // 自适应预算
  const t0 = sync.sync(0, { playing: false, callIntervalMs: 300 });
  assert.equal(t0.version, 1);
  assert.equal(t0.stats.budget, 5); // 每 300ms 调用一次：窗口内 1 次调用 → 可读全部 5 个
  assert.equal(gw.calls.getNotes.length, 5);
  assert.deepEqual(pitchesOf(t0), [60, 61, 62, 63, 64]);

  for (const c of cfg.tracks[1].clips) c.notes[0].pitch += 1;

  // 1900ms、每 5ms 节奏提示 → 自适应预算 2；只读前 2 个到期片段但已产生变化 → 发布 v2
  const env = { playing: false, callIntervalMs: 5 };
  let r = sync.sync(1900, env);
  assert.equal(r.complete, true);
  assert.equal(r.busies.length, 0);
  assert.equal(r.stats.budget, 2);
  assert.equal(r.stats.pollReads, 2);
  assert.equal(r.stats.pollsPending, 3);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(pitchesOf(r), [61, 62, 62, 63, 64]); // 后 3 个未读仍为旧值
  assert.equal(gw.calls.getNotes.length, 7);

  r = sync.sync(1905, env);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 3);
  assert.equal(r.stats.pollsPending, 1);
  assert.deepEqual(pitchesOf(r), [61, 62, 63, 64, 64]);

  r = sync.sync(1910, env);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 4);
  assert.equal(r.stats.pollsPending, 0);
  assert.deepEqual(r.busies, []);
  assert.deepEqual(pitchesOf(r), [61, 62, 63, 64, 65]);
  assert.equal(gw.calls.getNotes.length, 10);

  // 后续无变化轮询不发布
  r = sync.sync(3850, env);
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 4);
});

// ---------- 自适应预算 / 大数据量 / 过期批次 ----------

test('自适应预算 2–24：按参与片段数与调用节奏计算，支持显式覆盖', () => {
  assert.equal(SCORE_SYNC_DEFAULTS.maxNotesReadsPerRound, null);

  // 下界：1 个片段、5ms 节奏 → 预算钳到最小 2
  let cfg = makeManyClipState(1, 1);
  let gw = createGateway(cfg);
  let sync = new ScoreSync(gw, { roles: cfg.roles });
  let r = sync.sync(0, { playing: false, callIntervalMs: 5 });
  assert.equal(r.stats.budget, 2);
  assert.equal(r.stats.cadenceMs, 5);
  assert.equal(r.stats.forcedReads, 1);
  assert.equal(r.complete, true);
  assert.equal(r.version, 1);

  // 中段：24 个片段、100ms 节奏 → 300/100=3 次/窗口 → ceil(24/3)=8
  cfg = makeManyClipState(24, 2);
  gw = createGateway(cfg);
  sync = new ScoreSync(gw, { roles: cfg.roles });
  r = sync.sync(0, { playing: false, callIntervalMs: 100 });
  assert.equal(r.stats.budget, 8);
  assert.equal(r.stats.forcedReads, 8);
  assert.equal(gw.calls.getNotes.length, 8);
  assert.equal(r.complete, false);
  assert.equal(r.stats.clipsPending, 16);
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.version, 0);

  // 上界：100 个片段、1000ms 节奏（窗口内最多 1 次调用）→ 钳到最大 24
  cfg = makeManyClipState(100, 4);
  gw = createGateway(cfg);
  sync = new ScoreSync(gw, { roles: cfg.roles });
  r = sync.sync(0, { playing: false, callIntervalMs: 1000 });
  assert.equal(r.stats.budget, 24);
  assert.equal(r.stats.cadenceMs, 1000);
  assert.equal(r.stats.forcedReads, 24);
  assert.equal(gw.calls.getNotes.length, 24);
  assert.equal(r.complete, false);
  assert.equal(r.stats.clipsPending, 76);

  // 未给提示时用最近 sync 间隔滑动估计：首次缺省 16ms，第二次间隔 100ms
  cfg = makeManyClipState(24, 2);
  gw = createGateway(cfg);
  sync = new ScoreSync(gw, { roles: cfg.roles });
  r = sync.sync(0, { playing: false });
  assert.equal(r.stats.cadenceMs, 16);
  assert.equal(r.stats.budget, 2);
  assert.equal(r.stats.forcedReads, 2);
  assert.equal(r.complete, false);
  r = sync.sync(100, { playing: false });
  assert.equal(r.stats.cadenceMs, 100);
  assert.equal(r.stats.budget, 8);
  assert.equal(r.stats.forcedReads, 8);
  assert.equal(r.stats.clipsPending, 14);
  // EWMA: 100*0.5+10*0.5=55ms → 300/55=5.45 → ceil(24/5.45)=5
  r = sync.sync(110, { playing: false });
  assert.equal(r.stats.cadenceMs, 55);
  assert.equal(r.stats.budget, 5);
  assert.equal(r.stats.forcedReads, 5);
  assert.equal(r.stats.clipsPending, 9);

  // 显式覆盖：1/2 按原值使用（不走自适应）
  cfg = makeManyClipState(24, 2);
  gw = createGateway(cfg);
  sync = new ScoreSync(gw, { roles: cfg.roles, maxNotesReadsPerRound: 1 });
  r = sync.sync(0, { playing: false, callIntervalMs: 100 });
  assert.equal(r.stats.budget, 1);
  assert.equal(r.stats.forcedReads, 1);
  assert.equal(r.stats.cadenceMs, 0);

  cfg = makeManyClipState(24, 2);
  gw = createGateway(cfg);
  sync = new ScoreSync(gw, { roles: cfg.roles, maxNotesReadsPerRound: 2 });
  r = sync.sync(0, { playing: false, callIntervalMs: 100 });
  assert.equal(r.stats.budget, 2);
  assert.equal(r.stats.forcedReads, 2);
});

test('20+ 片段多轨默认自适应完整发布：30 片段 3 轨有限轮收敛，首次完整发 v1', () => {
  const cfg = makeManyClipState(30, 3); // LH/RH/unsplit 各 10 个片段
  const gw = createGateway(cfg);
  const sync = new ScoreSync(gw, { roles: cfg.roles }); // 默认自适应
  let r = null;
  let rounds = 0;
  for (let t = 0; t <= 400; t += 5) {
    r = sync.sync(t, { playing: false });
    rounds++;
    if (r.complete) break;
    assert.equal(r.changed, false);
    assert.equal(r.version, 0);
    assert.equal(r.snapshot, null);
    assert.deepEqual(r.tracks, []);
    assert.deepEqual(r.trackSnapshots, {});
    assert.equal(r.stats.publishes, 0);
    assert.equal(r.stats.statePublishes, 0);
    assert.ok(r.stats.budget >= 2 && r.stats.budget <= 24, 'budget in 2..24: ' + r.stats.budget);
    assert.ok(r.busies.length > 0);
  }
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.ok(rounds <= 20, 'rounds=' + rounds);
  assert.equal(gw.calls.getNotes.length, 30);
  assert.equal(new Set(gw.calls.getNotes).size, 30);
  assert.equal(r.stats.notesReads, 2); // 默认 5ms 节奏下预算 2，最后一轮读剩余 2 个
  assert.equal(r.stats.clipsPending, 0);
  assert.equal(r.stats.batchCompleted, true);
  assert.deepEqual(r.busies, []);
  const targets = targetsOf(r);
  assert.equal(targets.length, 30);
  assert.deepEqual(Array.from(new Set(targets.map(t => t.role))).sort(), ['left', 'right', 'unsplit']);
  assert.equal(r.tracks.length, 4); // Piano（弹奏轨）+ 3 条参与 MIDI 轨
  assert.equal(r.tracks.find(t => t.key === '11').isPlayingTrack, true);
  assert.equal(r.tracks.find(t => t.key === '11').clips, 0);
  r = sync.sync(405, { playing: false });
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 1);
});

test('过期批次作废：强制分批中的角色/元数据变化使旧批次失效，不发布中间版本', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 60, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 64, start_time: 0, duration: 1 })],
          }),
        ],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = new ScoreSync(gw, {
    roles: { '12': 'left' }, maxNotesReadsPerRound: 1, metaDebounceMs: 0,
  });

  // 初始加载跨两轮；第一轮读 A 后角色 left→right，旧批次作废
  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 0);
  assert.equal(r.snapshot, null);
  assert.deepEqual(r.busies, ['23']);
  assert.equal(r.stats.batchId, 1);
  assert.equal(r.stats.batchStale, false);
  assert.equal(gw.calls.getNotes.length, 1);

  sync.setRoles({ '12': 'right' });
  r = sync.sync(5, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.stats.batchStale, true);
  assert.equal(r.stats.batchCompleted, true);
  assert.equal(r.stats.cumulative.batchesStale, 1);
  assert.deepEqual(targetsOf(r).map(t => [t.pitch, t.role]), [[60, 'right'], [64, 'right']]);
  assert.equal(gw.calls.getNotes.length, 2);
  const publishedV1 = r.snapshot;

  // 元数据改动（去抖 0）强制待读 A/B；预算 1 读 A 后 B 未读 → 不发布
  state.tracks[1].clips[0].start_time = 1;
  state.tracks[1].clips[1].start_time = 5;
  r = sync.sync(100, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, publishedV1);
  assert.deepEqual(r.busies, ['23']);
  assert.equal(r.stats.notesReads, 1);
  assert.equal(gw.calls.getNotes.length, 3);

  // 批次未完成时再改 B.end_time → 旧批次作废；只读 B 后一次发布包含 A/B 的 v2
  state.tracks[1].clips[1].end_time = 9;
  r = sync.sync(115, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.stats.batchStale, true);
  assert.equal(r.stats.batchCompleted, true);
  assert.equal(r.stats.cumulative.batchesStale, 2);
  assert.equal(r.stats.notesReads, 1);
  assert.equal(gw.calls.getNotes.length, 4);
  assert.deepEqual(r.busies, []);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.snapshot.tracks[1].clips[0].start_time, 1);
  assert.equal(r.snapshot.tracks[1].clips[1].start_time, 5);
  assert.equal(r.snapshot.tracks[1].clips[1].end_time, 9);
  assert.deepEqual(targetsOf(r).map(t => [t.pitch, t.onsetBeat, t.role]), [[60, 1, 'right'], [64, 5, 'right']]);
});

// ---------- 角色 / 空谱 / 统计与打包兼容 ----------

test('角色变化只加载新增活动角色；pending/missing 暂停参与；角色状态变化只更新 identity/tracks 不升版本', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [
          makeClip({
            id: 22, start_time: 0, end_time: 4, end_marker: 4,
            notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
          }),
          makeClip({
            id: 23, start_time: 4, end_time: 8, end_marker: 4,
            notes: [makeNote({ note_id: 2, pitch: 52, start_time: 0, duration: 1 })],
          }),
        ],
      }),
      makeTrack({
        id: 13, name: 'RH',
        clips: [makeClip({
          id: 24, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 3, pitch: 72, start_time: 0, duration: 1 })],
        })],
      }),
      makeTrack({
        id: 14, name: 'UN',
        clips: [makeClip({
          id: 25, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 4, pitch: 60, start_time: 0, duration: 1 })],
        })],
      }),
      makeTrack({ id: 15, name: 'Drums', midi: 0, clips: [] }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left', '13': 'none', '14': 'none' } });
  const getNotes = () => gw.calls.getNotes;

  let r = sync.sync(0, { playing: false });
  assert.deepEqual(getNotes(), ['live_set tracks 1 arrangement_clips 0', 'live_set tracks 1 arrangement_clips 1']);
  assert.equal(r.version, 1);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [52, 4, 'left']]);

  // 新增 RH：只加载 RH，不重读 LH
  let mark = getNotes().length;
  sync.setRoles({ '12': 'left', '13': 'right', '14': 'none' });
  r = sync.sync(10, { playing: false });
  assert.deepEqual(getNotes().slice(mark), ['live_set tracks 2 arrangement_clips 0']);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, true);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [72, 0, 'right'], [52, 4, 'left']]);

  // 移除 RH、新增 UN：只加载 UN
  mark = getNotes().length;
  sync.setRoles({ '12': 'left', '13': 'none', '14': 'unsplit' });
  r = sync.sync(20, { playing: false });
  assert.deepEqual(getNotes().slice(mark), ['live_set tracks 3 arrangement_clips 0']);
  assert.equal(r.version, 3);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [60, 0, 'unsplit'], [52, 4, 'left']]);
  assert.equal(r.tracks.find(t => t.key === '13').clips, 0);
  assert.equal(r.tracks.find(t => t.key === '13').midiClips, 0);
  assert.equal(r.tracks.find(t => t.key === '14').clips, 1);
  assert.equal(r.tracks.find(t => t.key === '14').midiClips, 1);
  assert.deepEqual(r.snapshot.tracks.find(t => t.key === '13').clips, []);
  assert.equal(r.snapshot.tracks.find(t => t.key === '13').role, 'none');

  // 移除 UN；LH left→right 不重读 notes，score 角色变化 → version 4
  mark = getNotes().length;
  sync.setRoles({ '12': 'right', '13': 'none', '14': 'none' });
  r = sync.sync(30, { playing: false });
  assert.equal(getNotes().length, mark);
  assert.equal(r.changed, true);
  assert.equal(r.version, 4);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.ok(targetsOf(r).every(t => t.role === 'right'));
  assert.equal(targetsOf(r).length, 2);

  // pending：LH 暂停参与，不读音符；目标消失 → version 5
  mark = getNotes().length;
  sync.setRoles({ '12': { role: 'left', status: 'pending' }, '13': 'none', '14': 'none' });
  r = sync.sync(40, { playing: false });
  assert.equal(getNotes().length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 5);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(targetsOf(r).length, 0);
  const lhPending = r.tracks.find(t => t.key === '12');
  assert.equal(lhPending.role, 'left');
  assert.equal(lhPending.effectiveRole, 'none');
  assert.equal(lhPending.pending, true);
  assert.equal(lhPending.missing, false);
  assert.equal(lhPending.roleStatus, 'pending');
  assert.equal(lhPending.clips, 0);
  assert.equal(lhPending.midiClips, 0);
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').role, 'none');
  assert.deepEqual(r.snapshot.tracks.find(t => t.key === '12').clips, []);

  // pending→missing：两态都无目标，score 语义未变 → 不升版本/不清 engine；只更新 identity/tracks/state
  mark = getNotes().length;
  sync.setRoles({ '12': { role: 'left', missing: true }, '13': 'none', '14': 'none' });
  r = sync.sync(50, { playing: false });
  assert.equal(getNotes().length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 5);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);
  const lhMissing = r.tracks.find(t => t.key === '12');
  assert.equal(lhMissing.missing, true);
  assert.equal(lhMissing.pending, false);
  assert.equal(lhMissing.role, 'left');
  assert.equal(lhMissing.effectiveRole, 'none');
  assert.equal(lhMissing.roleStatus, 'missing');
  assert.equal(targetsOf(r).length, 0);

  // 恢复 ready：重新加载 LH 2 个片段 → version 6
  mark = getNotes().length;
  sync.setRoles({ '12': 'left', '13': 'none', '14': 'none' });
  r = sync.sync(60, { playing: false });
  assert.deepEqual(getNotes().slice(mark), ['live_set tracks 1 arrangement_clips 0', 'live_set tracks 1 arrangement_clips 1']);
  assert.equal(r.changed, true);
  assert.equal(r.version, 6);
  assert.equal(targetsOf(r).length, 2);

  // 函数角色表（按 track.key）：只加载 RH → version 7
  mark = getNotes().length;
  sync.setRoles(function (info) {
    if (info.key === '13') return 'right';
    return 'none';
  });
  r = sync.sync(70, { playing: false });
  assert.deepEqual(getNotes().slice(mark), ['live_set tracks 2 arrangement_clips 0']);
  assert.equal(r.changed, true);
  assert.equal(r.version, 7);
  assert.deepEqual(targetTriples(r), [[72, 0, 'right']]);

  // 全程不枚举音频轨（track 4）与弹奏轨（track 0）的 clips
  assert.ok(!gw.calls.getCount.some(c => c.startsWith('live_set tracks 4 :: arrangement_clips')));
  assert.ok(!gw.calls.getCount.some(c => c.startsWith('live_set tracks 0 :: arrangement_clips')));
});

test('合法空谱：无片段、空 notes、零轨、全部角色 none 均可发布；稳定后不重复发布', () => {
  let state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({ id: 12, name: 'LH', clips: [] }),
    ],
  };
  let gw = createGateway(state);
  let sync = fixtureSync(gw, { roles: { '12': 'left' } });
  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(targetsOf(r), []);
  assert.deepEqual(r.snapshot.tracks[1].clips, []);
  assert.equal(r.tracks.find(t => t.key === '12').clips, 0);
  assert.equal(gw.calls.getNotes.length, 0);
  let again = sync.sync(1000, { playing: false });
  assert.equal(again.complete, true);
  assertNoPublish(again);
  assert.equal(again.version, 1);
  assert.equal(again.snapshot, r.snapshot);

  // 合法 MIDI clip，notes 为空数组
  state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({ id: 12, name: 'LH', clips: [makeClip({ id: 22, notes: [] })] }),
    ],
  };
  gw = createGateway(state);
  sync = fixtureSync(gw, { roles: { '12': 'left' } });
  r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(gw.calls.getNotes.length, 1);
  assert.equal(r.snapshot.tracks[1].clips[0].notes.length, 0);
  assert.deepEqual(targetsOf(r), []);

  // 零轨（空 Set）
  state = { ownPath: '', tracks: [] };
  gw = createGateway(state);
  sync = fixtureSync(gw, { roles: {} });
  r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.deepEqual(r.snapshot.tracks, []);
  assert.deepEqual(r.tracks, []);
  assert.deepEqual(targetsOf(r), []);

  // 有 clip 但全部角色 none：不读音符，合法空谱发布 v1
  state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({ id: 12, name: 'LH', clips: [makeClip({ id: 22, notes: [makeNote()] })] }),
    ],
  };
  gw = createGateway(state);
  sync = fixtureSync(gw, { roles: {} });
  r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.deepEqual(targetsOf(r), []);
  assert.equal(gw.calls.getNotes.length, 0);
});

test('P07 可核查字段与默认选项：stats 字段齐全、累计计数一致、选项下界钳制', () => {
  assert.equal(SCORE_SYNC_DEFAULTS.activePollMs, 300);
  assert.ok(SCORE_SYNC_DEFAULTS.normalPollMs <= 2000);
  assert.ok(SCORE_SYNC_DEFAULTS.normalPollMs + 5 <= 2000);
  assert.equal(SCORE_SYNC_DEFAULTS.retryMs, 300);
  assert.equal(SCORE_SYNC_DEFAULTS.metaDebounceMs, 300);
  assert.equal(SCORE_SYNC_DEFAULTS.maxNotesReadsPerRound, null);

  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const r = sync.sync(1000, { playing: false });
  for (const k of ['metaReads', 'notesReads', 'notesFailed', 'notesChanged', 'forcedReads', 'pollReads',
    'clipsEligible', 'clipsPending', 'pollsPending', 'budget', 'cadenceMs',
    'publishes', 'statePublishes', 'metaMs', 'notesMs', 'slowestNotesReadMs', 'durationMs',
    'batchId', 'batchMs', 'batchCompleted', 'batchFailed', 'batchStale', 'candidatesConsumed', 'cumulative']) {
    assert.ok(k in r.stats, 'stats 缺少 ' + k);
  }
  assert.equal(r.stats.budget, 24); // 夹具显式覆盖
  assert.equal(r.stats.cadenceMs, 0);
  assert.equal(r.stats.cumulative.notesReads, 2);
  assert.equal(r.stats.cumulative.statePublishes, 1);
  assert.equal(r.stats.cumulative.metaReads, gw.calls.total - gw.calls.getNotes.length);
  assert.equal(r.stats.batchCompleted, true);
  assert.equal(typeof r.stats.durationMs, 'number');
  assert.ok(r.stats.durationMs >= 0);
  assert.ok(r.stats.metaReads > 0);
  assert.ok(r.stats.notesMs >= 0);

  const tight = new ScoreSync(gw, {
    roles: { '12': 'left' }, maxNotesReadsPerRound: 0, normalPollMs: 10,
    activePollMs: 0, retryMs: -5, metaDebounceMs: -1,
  });
  assert.equal(tight.options.maxNotesReadsPerRound, 1);
  assert.equal(tight.options.normalPollMs, 10);
  assert.equal(tight.options.activePollMs, 1);
  assert.equal(tight.options.retryMs, 0);
  assert.equal(tight.options.metaDebounceMs, 0);
  assert.equal(new ScoreSync(gw, { maxNotesReadsPerRound: 'abc' }).options.maxNotesReadsPerRound, null);
  assert.equal(new ScoreSync(gw, { maxNotesReadsPerRound: null }).options.maxNotesReadsPerRound, null);
});

test('Max v8 打包兼容：score-sync 独立载入（无 module/require/score.js）即可运行；snapshot 仍可交给 score.js', () => {
  const root = path.join(__dirname, '..');
  const src = fs.readFileSync(path.join(root, 'src/core/score-sync.js'), 'utf8');
  assert.ok(!/require\s*\(/.test(src), '模块不应包含 require()');
  assert.ok(!/buildArrangementTargets\s*\(/.test(src), '模块不应调用 buildArrangementTargets');
  assert.ok(!/NODE_DEPS/.test(src), '不再需要 NODE_DEPS 占位');

  const context = {};
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'score-sync-standalone-sim.js' });
  assert.equal(typeof context.ScoreSync, 'function');
  assert.equal(typeof context.SCORE_SYNC_DEFAULTS, 'object');
  assert.equal(typeof context.scoreSyncIdentityNotesSig, 'function');
  assert.equal(typeof context.scoreSyncNotesSig, 'function');

  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = new context.ScoreSync(gw, { roles: { '12': 'left' }, maxNotesReadsPerRound: 24 });
  const r = sync.sync(1000, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal('index' in r, false);
  assert.equal(Array.isArray(r.readErrors), true);
  assert.equal(typeof r.snapshot, 'object');
  assert.equal(r.snapshot.tracks.length, 4);
  // vm 跨 realm 的 snapshot 仍可由宿主 score.js 构建目标
  const targets = buildArrangementTargets(r.snapshot).targets;
  assert.deepEqual(targets.map(t => [t.pitch, t.onsetBeat, t.role]), [[48, 0, 'left'], [52, 2, 'left'], [55, 4, 'left']]);
  assert.equal(context.scoreSyncNormalizeNotes([{ pitch: 60, start_time: 0, duration: 1 }]).length, 1);
});

test('与 MaxLomGateway 兼容：beginRead/endRead 包裹 sync；读取失败保留旧快照', () => {
  const ownPath = 'live_set tracks 0';
  const store = {
    'live_set': { counts: { tracks: 3 } },
    'live_set tracks 0': {
      id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 0 },
      props: { has_midi_input: [1] },
    },
    'live_set tracks 1': {
      id: 12, strings: { name: 'LH' }, counts: { arrangement_clips: 1 },
      props: { has_midi_input: [1] },
    },
    'live_set tracks 1 arrangement_clips 0': {
      id: 21,
      props: {
        is_midi_clip: [1], muted: [0], start_time: [0], end_time: [4],
        start_marker: [0], end_marker: [4], looping: [0], loop_start: [0], loop_end: [4],
      },
      notes: [{ note_id: 1, pitch: 48, start_time: 0, duration: 1, velocity: 80, mute: 0 }],
    },
    'live_set tracks 2': {
      id: 13, strings: { name: 'Audio' }, counts: { arrangement_clips: 0 },
      props: { has_midi_input: [0] },
    },
  };

  class FakeLiveAPI {
    constructor(p) {
      this._path = p;
      if (p === 'this_device canonical_parent') {
        this.id = store[ownPath].id;
        this.unquotedpath = ownPath;
        this.path = '"' + ownPath + '"';
        return;
      }
      const rec = store[p] || {};
      this.id = rec.id || 0;
      this.unquotedpath = p;
      this.path = '"' + p + '"';
    }
    get(prop) {
      if (this._path === 'this_device canonical_parent') return [0];
      const rec = store[this._path] || {};
      const ps = rec.props || {};
      if (!(prop in ps)) return [0];
      return Array.isArray(ps[prop]) ? ps[prop] : [ps[prop]];
    }
    getstring(prop) {
      if (this._path === 'this_device canonical_parent') return '';
      const rec = store[this._path] || {};
      return (rec.strings || {})[prop];
    }
    getcount(child) {
      if (this._path === 'this_device canonical_parent') return 0;
      const rec = store[this._path] || {};
      return (rec.counts || {})[child] || 0;
    }
    call(fn) {
      if (fn === 'get_notes_extended') {
        const rec = store[this._path] || {};
        if (rec.notesResult !== undefined) return rec.notesResult;
        return JSON.stringify({ notes: rec.notes || [] });
      }
      return undefined;
    }
  }

  const gw = new MaxLomGateway(FakeLiveAPI);
  const sync = new ScoreSync(gw, { roles: { '12': 'left' }, maxNotesReadsPerRound: 24 });

  gw.beginRead();
  const r = sync.sync(0, { playing: false });
  gw.endRead();
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left']]);
  assert.equal(gw.notesCalls, 1);
  assert.deepEqual(r.tracks.map(t => [t.key, t.name]), [['11', 'Piano'], ['12', 'LH']]);

  gw.beginRead();
  const r2 = sync.sync(100, { playing: false });
  gw.endRead();
  assert.equal(r2.changed, false);
  assert.equal(r2.complete, true);
  assert.equal(r2.snapshot, r.snapshot);
  assert.equal(gw.notesCalls, 1);

  store['live_set tracks 1 arrangement_clips 0'].notesResult = 'not-json';
  gw.beginRead();
  const r3 = sync.sync(1900, { playing: false });
  gw.endRead();
  assert.equal(r3.complete, false);
  assertNoPublish(r3);
  assert.equal(r3.version, 1);
  assert.equal(r3.snapshot, r.snapshot);
  assert.equal(r3.readErrors.length, 1);
  assert.equal(r3.readErrors[0].scope, 'notes');
  assert.equal(r3.readErrors[0].trackKey, '12');
  assert.match(r3.readErrors[0].error, /parse notes failed/);
});

test('兼容旧假网关：has_midi_input 全为 0 时默认视为候选 MIDI 轨；可显式关闭', () => {
  const state = makeDemoState();
  for (const t of state.tracks) t.midi = 0;
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  const r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.version, 1);
  assert.deepEqual(pitchesOf(r), [48, 52, 55]);
  assert.deepEqual(r.tracks.map(t => t.name), ['Piano', 'LH', 'RH', 'Drums']);

  const gw2 = createGateway(state);
  const strict = new ScoreSync(gw2, {
    roles: { '12': 'left' }, assumeAllMidiWhenNoneReported: false, maxNotesReadsPerRound: 24,
  });
  const r2 = strict.sync(0, { playing: false });
  assert.equal(r2.complete, true);
  assert.equal(r2.version, 1);
  assert.deepEqual(targetsOf(r2), []);
  assert.equal(gw2.calls.getNotes.length, 0);
  assert.deepEqual(r2.tracks, []);
  assert.deepEqual(r2.snapshot.tracks.map(t => [t.key, t.role, t.clips.length]), [
    ['11', 'none', 0], ['12', 'none', 0], ['13', 'none', 0], ['14', 'none', 0],
  ]);
});

// ---------- 候选扫描 ----------

test('一次性候选扫描：按 key 读未绑定 MIDI 轨供指纹核对；完整发布后自动清空，不自动重加', () => {
  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: {}, maxNotesReadsPerRound: 8 });
  sync.setCandidateKeys(['12', '13', '11', '14']); // 含弹奏轨 11 与音频轨 14：忽略
  let r = sync.sync(0, { playing: false });
  assert.deepEqual(gw.calls.getNotes, [
    'live_set tracks 1 arrangement_clips 0',
    'live_set tracks 1 arrangement_clips 1',
    'live_set tracks 2 arrangement_clips 0',
  ]);
  const clipCountCalls = gw.calls.getCount.filter(c => c.endsWith(' :: arrangement_clips'));
  assert.deepEqual(clipCountCalls, [
    'live_set tracks 1 :: arrangement_clips',
    'live_set tracks 2 :: arrangement_clips',
  ]);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true); // 首次发布
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(targetsOf(r), []); // 候选轨 role 仍 none，不进 engine 分数
  assert.deepEqual(r.snapshot.tracks.map(t => [t.key, t.role, t.clips.length]), [
    ['11', 'none', 0], ['12', 'none', 2], ['13', 'none', 1], ['14', 'none', 0],
  ]);
  assert.equal(r.trackSnapshots['12'].clips[0].notes[0].pitch, 48);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 72);
  assert.equal(r.trackSnapshots['11'].clips.length, 0);
  assert.equal(r.tracks.find(t => t.key === '12').clips, 2);
  assert.equal(r.tracks.find(t => t.key === '12').midiClips, 2);
  assert.equal(r.tracks.find(t => t.key === '13').midiClips, 1);
  assert.equal(r.stats.candidatesConsumed, 4);

  // 身份层按 key 绑定角色：复用候选缓存，不重读 notes；score 出现目标 → version 2
  sync.setRoles({ '12': 'left', '13': 'right' });
  let mark = gw.calls.getNotes.length;
  r = sync.sync(5, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [72, 1, 'right'], [52, 2, 'left'], [55, 4, 'left']]);
  assert.equal(r.trackSnapshots['12'].clips[0].notes.length, 2);
  assert.equal(r.stats.candidatesConsumed, 0);

  // 请求已消费：不自动重加，下一轮普通同步不读未参与轨
  mark = gw.calls.getNotes.length;
  r = sync.sync(6, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assertNoPublish(r);
  assert.equal(r.version, 2);

  // 情形 B：候选轨未被绑定角色 → 下一轮冻结保留候选证据；不发布、不升版本、不自动重加
  const state2 = makeDemoState();
  const gw2 = createGateway(state2);
  const sync2 = fixtureSync(gw2, { roles: {}, maxNotesReadsPerRound: 8 });
  sync2.setCandidateKeys('13');
  let a = sync2.sync(0, { playing: false });
  assert.equal(a.version, 1);
  assert.equal(a.changed, true);
  assert.equal(a.stats.candidatesConsumed, 1);
  assert.deepEqual(gw2.calls.getNotes, ['live_set tracks 2 arrangement_clips 0']);
  assert.equal(a.trackSnapshots['13'].clips.length, 1);
  assert.equal(a.tracks.find(t => t.key === '13').clips, 1);
  const snap2 = a.snapshot;
  const tracks2 = a.tracks;
  const ts2 = a.trackSnapshots;
  a = sync2.sync(5, { playing: false });
  assert.equal(gw2.calls.getNotes.length, 1);
  assert.equal(a.complete, true);
  assertNoPublish(a);
  assert.equal(a.version, 1);
  assert.equal(a.snapshot, snap2);
  assert.equal(a.tracks, tracks2);
  assert.equal(a.trackSnapshots, ts2);
  assert.equal(a.trackSnapshots['13'].clips.length, 1);
  assert.equal(a.trackSnapshots['13'].clips[0].notes[0].pitch, 72);
  assert.equal(a.tracks.find(t => t.key === '13').clips, 1);
  assert.equal(a.tracks.find(t => t.key === '13').midiClips, 1);
  assert.deepEqual(targetsOf(a), []);
  // 冻结后不轮询：即便超过 1900ms 也不读音符、不发布
  a = sync2.sync(4000, { playing: false });
  assert.equal(gw2.calls.getNotes.length, 1);
  assertNoPublish(a);
  assert.equal(a.version, 1);
  assert.equal(a.snapshot, snap2);
  assert.equal(a.trackSnapshots['13'].clips.length, 1);
});

test('候选扫描读取失败：不消费一次性请求，重试完整成功后才发布并清空', () => {
  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: {}, maxNotesReadsPerRound: 1 });
  sync.setCandidateKeys(['12']);
  state.failNotes = { 'live_set tracks 1 arrangement_clips 0': 'candidate boom' };
  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.version, 0);
  assert.equal(r.stats.candidatesConsumed, 0);
  assert.equal(gw.calls.getNotes.length, 1);
  assert.equal(r.readErrors.length, 1);
  assert.match(r.readErrors[0].error, /candidate boom/);
  // 失败片段 + 尚未尝试的候选片段都仍属强制待读
  assert.deepEqual(r.busies, ['202', '203']);

  delete state.failNotes;
  r = sync.sync(300, { playing: false });
  assert.equal(r.complete, false);
  assertNoPublish(r);
  assert.equal(r.stats.candidatesConsumed, 0);
  assert.equal(gw.calls.getNotes.length, 2);
  assert.deepEqual(r.busies, ['203']);
  assert.deepEqual(r.readErrors, []);

  r = sync.sync(305, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.stats.candidatesConsumed, 1);
  assert.equal(r.trackSnapshots['12'].clips.length, 2);
  assert.equal(r.trackSnapshots['12'].clips[0].notes[0].pitch, 48);
  assert.equal(r.trackSnapshots['12'].clips[1].notes[0].pitch, 55);
  assert.equal(gw.calls.getNotes.length, 3);

  // 请求已清空：未绑定角色则冻结保留候选证据，无额外发布、不升版本
  const snapC = r.snapshot;
  const tracksC = r.tracks;
  const tsC = r.trackSnapshots;
  r = sync.sync(306, { playing: false });
  assert.equal(r.complete, true);
  assertNoPublish(r);
  assert.equal(r.version, 1);
  assert.equal(r.snapshot, snapC);
  assert.equal(r.tracks, tracksC);
  assert.equal(r.trackSnapshots, tsC);
  assert.equal(r.trackSnapshots['12'].clips.length, 2);
  assert.equal(r.tracks.find(t => t.key === '12').clips, 2);
  assert.equal(gw.calls.getNotes.length, 3);
  r = sync.sync(5000, { playing: false });
  assertNoPublish(r);
  assert.equal(r.snapshot, snapC);
  assert.equal(r.trackSnapshots['12'].clips.length, 2);
  assert.equal(gw.calls.getNotes.length, 3);
});

test('候选证据冻结：清键后多次 sync 不发布且保留 trackSnapshots 证据；重新 setCandidateKeys 强制重读', () => {
  const state = makeDemoState();
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: {}, maxNotesReadsPerRound: 8 });
  sync.setCandidateKeys(['12', '13']);
  let r = sync.sync(0, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 1);
  assert.equal(r.stats.candidatesConsumed, 2);
  assert.equal(gw.calls.getNotes.length, 3);
  const snap = r.snapshot;
  const tracks = r.tracks;
  const trackSnapshots = r.trackSnapshots;
  assert.equal(r.trackSnapshots['12'].clips.length, 2);
  assert.equal(r.trackSnapshots['13'].clips.length, 1);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 72);

  // 候选键自动清空后多次普通同步（含超过两种轮询周期的时刻）：冻结、不读、不发布
  for (const t of [5, 1000, 2500, 5000, 8000]) {
    r = sync.sync(t, { playing: false });
    assert.equal(r.complete, true);
    assertNoPublish(r);
    assert.equal(r.version, 1);
    assert.equal(r.snapshot, snap);
    assert.equal(r.tracks, tracks);
    assert.equal(r.trackSnapshots, trackSnapshots);
    assert.equal(r.trackSnapshots['12'].clips.length, 2);
    assert.equal(r.trackSnapshots['12'].clips[0].notes[0].pitch, 48);
    assert.equal(r.trackSnapshots['13'].clips.length, 1);
    assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 72);
    assert.equal(r.tracks.find(t => t.key === '12').midiClips, 2);
    assert.equal(r.tracks.find(t => t.key === '13').midiClips, 1);
    assert.deepEqual(targetsOf(r), []);
  }
  assert.equal(gw.calls.getNotes.length, 3);

  // 重新 setCandidateKeys 明确刷新：缓存 eligible 片段立即强制重读，不等 1900ms
  state.tracks[2].clips[0].notes[0].pitch = 73;
  sync.setCandidateKeys(['13']);
  let mark = gw.calls.getNotes.length;
  r = sync.sync(8005, { playing: false });
  assert.deepEqual(gw.calls.getNotes.slice(mark), ['live_set tracks 2 arrangement_clips 0']);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.stats.candidatesConsumed, 1);
  assert.equal(r.stats.notesReads, 1);
  assert.equal(r.stats.forcedReads, 1);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 73);
  assert.equal(r.trackSnapshots['12'].clips.length, 2); // 其它冻结候选证据仍在
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);
  const snap2 = r.snapshot;
  const ts2 = r.trackSnapshots;

  // 再次清键后重新冻结：无新发布、证据仍含更新后的 73
  r = sync.sync(8010, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark + 1);
  assertNoPublish(r);
  assert.equal(r.snapshot, snap2);
  assert.equal(r.trackSnapshots, ts2);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 73);

  // 后续将 LH 绑定角色：直接复用冻结证据，不重读 LH；RH 证据继续冻结供 reconcile
  sync.setRoles({ '12': 'left' });
  r = sync.sync(8020, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark + 1);
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left'], [52, 2, 'left'], [55, 4, 'left']]);
  assert.equal(r.trackSnapshots['13'].clips.length, 1);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 73);
});

// ---------- 签名隔离 ----------

test('签名隔离：改名/重排不升版本；候选轨 notes 编辑只更新 identity/state，不升版本', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 22, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 1, pitch: 48, start_time: 0, duration: 1 })],
        })],
      }),
      makeTrack({
        id: 13, name: 'RH',
        clips: [makeClip({
          id: 24, start_time: 0, end_time: 4, end_marker: 4,
          notes: [makeNote({ note_id: 2, pitch: 72, start_time: 0, duration: 1 })],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  let r = sync.sync(0, { playing: false });
  assert.equal(r.version, 1);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left']]);
  assert.equal(gw.calls.getNotes.length, 1);

  // 改名（active 与弹奏轨）：score 不变 → 不升版本；tracks/state 更新；identity 不含轨名
  state.tracks[0].name = 'Piano Renamed';
  state.tracks[1].name = 'Left';
  let mark = gw.calls.getNotes.length;
  r = sync.sync(10, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, true);
  assert.equal(r.snapshot.tracks.find(t => t.key === '11').name, 'Piano Renamed');
  assert.equal(r.snapshot.tracks.find(t => t.key === '12').name, 'Left');
  assert.equal(r.tracks.find(t => t.key === '12').name, 'Left');
  assert.equal(targetsOf(r)[0].trackName, 'Left');
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);

  // 轨重排（Piano 与 LH 互换，弹奏轨路径随动）：不重读 notes、不升版本；tracks/state 更新
  const piano = state.tracks[0];
  state.tracks[0] = state.tracks[1];
  state.tracks[1] = piano;
  state.ownPath = 'live_set tracks 1';
  mark = gw.calls.getNotes.length;
  r = sync.sync(20, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(r.tracks.map(t => [t.key, t.index, t.name]), [
    ['12', 0, 'Left'], ['11', 1, 'Piano Renamed'], ['13', 2, 'RH'],
  ]);
  assert.deepEqual(r.snapshot.tracks.map(t => t.key), ['12', '11', '13']);
  assert.equal(targetsOf(r)[0].trackIndex, 0);
  assert.equal(targetsOf(r)[0].trackName, 'Left');
  assert.equal(gw.calls.getNotes.length, 1);

  // 候选扫描 RH：只更新 identity/state/tracks，不升版本
  sync.setCandidateKeys(['13']);
  r = sync.sync(30, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, true); // RH clips 0→1
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.deepEqual(gw.calls.getNotes, ['live_set tracks 1 arrangement_clips 0', 'live_set tracks 2 arrangement_clips 0']);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 72);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left']]);

  // 模拟外部在 complete 后继续把未决候选重新交给模块
  const retainedSnap = r.snapshot;
  mark = gw.calls.getNotes.length;
  r = sync.sync(1000, { playing: false });
  assert.equal(gw.calls.getNotes.length, mark);
  assertNoPublish(r);
  assert.equal(r.snapshot, retainedSnap);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 72);

  sync.setCandidateKeys(['13']);
  state.tracks[2].clips[0].notes[0].pitch = 73;
  r = sync.sync(1005, { playing: false }); // 重新请求 → 强制重读，不等 1900ms
  assert.equal(gw.calls.getNotes.length, mark + 1);
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 73);
  assert.deepEqual(targetTriples(r), [[48, 0, 'left']]); // 候选轨仍不进 score
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);
  // 再次清键后冻结稳定
  r = sync.sync(1010, { playing: false });
  assertNoPublish(r);
  assert.equal(gw.calls.getNotes.length, mark + 1);
  assert.equal(r.trackSnapshots['13'].clips[0].notes[0].pitch, 73);
});

test('签名隔离：active 片段只改 probability/velocity_deviation/release_velocity 或 note_id 不升版本；velocity 才升', () => {
  const state = {
    ownPath: 'live_set tracks 0',
    tracks: [
      makeTrack({ id: 11, name: 'Piano', clips: [] }),
      makeTrack({
        id: 12, name: 'LH',
        clips: [makeClip({
          id: 22, start_time: 0, end_time: 4, end_marker: 4,
          notes: [
            makeNote({ note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90 }),
            makeNote({ note_id: 2, pitch: 64, start_time: 2, duration: 1, velocity: 90 }),
          ],
        })],
      }),
    ],
  };
  const gw = createGateway(state);
  const sync = fixtureSync(gw, { roles: { '12': 'left' } });
  let r = sync.sync(0, { playing: false });
  assert.equal(r.version, 1);
  assert.deepEqual(pitchesOf(r), [60, 64]);
  const notes = state.tracks[1].clips[0].notes;

  // 只改 identity 专属字段：轮询读到后更新 snapshot/trackSnapshots，但不升版本、changed=false
  notes[0].probability = 0.5;
  notes[1].velocity_deviation = 0.25;
  notes[0].release_velocity = 32;
  r = sync.sync(1900, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 1);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);
  const snapNotes = r.snapshot.tracks[1].clips[0].notes;
  assert.equal(snapNotes[0].probability, 0.5);
  assert.equal(snapNotes[1].velocity_deviation, 0.25);
  assert.equal(snapNotes[0].release_velocity, 32);
  assert.deepEqual(pitchesOf(r), [60, 64]);
  assert.equal(targetsOf(r)[0].velocity, 90);

  // score 字段 velocity 变化：轮询读到后升版本
  notes[0].velocity = 55;
  r = sync.sync(3800, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, true);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, true);
  assert.equal(r.stateChanged, true);
  assert.equal(targetsOf(r)[0].velocity, 55);

  // 只改 note_id：不进 score/identity 签名，只刷新 snapshot 状态
  notes[0].note_id = 99;
  r = sync.sync(5700, { playing: false });
  assert.equal(r.complete, true);
  assert.equal(r.changed, false);
  assert.equal(r.version, 2);
  assert.equal(r.tracksChanged, false);
  assert.equal(r.identityChanged, false);
  assert.equal(r.stateChanged, true);
  assert.equal(r.snapshot.tracks[1].clips[0].notes[0].note_id, 99);
  assert.equal(r.stats.publishes, 0);
  assert.equal(r.stats.statePublishes, 1);
  assert.equal(gw.calls.getNotes.length, 4);
});

test('notes 签名拆分：score 仅 pitch/start/duration/velocity/mute；identity 不含 note_id、含 probability 等', () => {
  const base = [
    makeNote({ note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90, mute: 0 }),
    makeNote({ note_id: 2, pitch: 64, start_time: 2, duration: 1, velocity: 90, mute: 0 }),
  ];
  const a = scoreSyncNormalizeNotes(base);

  // note_id / probability / velocity_deviation / release_velocity：score 签名不变
  const metaOnly = scoreSyncNormalizeNotes([
    Object.assign({}, base[0], { note_id: 99, probability: 0.4, velocity_deviation: 0.3, release_velocity: 20 }),
    Object.assign({}, base[1], { note_id: 77, probability: 0.9 }),
  ]);
  assert.equal(scoreSyncNotesSig(a), scoreSyncNotesSig(metaOnly));
  assert.notEqual(scoreSyncIdentityNotesSig(a), scoreSyncIdentityNotesSig(metaOnly));
  assert.notEqual(scoreSyncStateNotesSig(a), scoreSyncStateNotesSig(metaOnly));

  // identity 与顺序无关、与 note_id 无关
  const reordered = scoreSyncNormalizeNotes([
    Object.assign({}, base[1], { note_id: 50 }),
    Object.assign({}, base[0], { note_id: 51 }),
  ]);
  assert.equal(scoreSyncNotesSig(a), scoreSyncNotesSig(reordered));
  assert.equal(scoreSyncIdentityNotesSig(a), scoreSyncIdentityNotesSig(reordered));
  assert.notEqual(scoreSyncStateNotesSig(a), scoreSyncStateNotesSig(reordered));

  // score 字段变化：两个签名都变化
  const scoreChanged = scoreSyncNormalizeNotes([
    Object.assign({}, base[0], { velocity: 91 }),
    base[1],
  ]);
  assert.notEqual(scoreSyncNotesSig(a), scoreSyncNotesSig(scoreChanged));
  assert.notEqual(scoreSyncIdentityNotesSig(a), scoreSyncIdentityNotesSig(scoreChanged));

  // identity 专属字段分别变化都影响 identity；mute 影响 score
  const prob = scoreSyncNormalizeNotes([Object.assign({}, base[0], { probability: 0.2 }), base[1]]);
  const dev = scoreSyncNormalizeNotes([Object.assign({}, base[0], { velocity_deviation: -0.2 }), base[1]]);
  const rel = scoreSyncNormalizeNotes([Object.assign({}, base[0], { release_velocity: 10 }), base[1]]);
  for (const variant of [prob, dev, rel]) {
    assert.equal(scoreSyncNotesSig(a), scoreSyncNotesSig(variant));
    assert.notEqual(scoreSyncIdentityNotesSig(a), scoreSyncIdentityNotesSig(variant));
  }
  const muted = scoreSyncNormalizeNotes([Object.assign({}, base[0], { mute: 1 }), base[1]]);
  assert.notEqual(scoreSyncNotesSig(a), scoreSyncNotesSig(muted));

  // 规范化字段与 lom-snapshot 一致
  assert.deepEqual(scoreSyncNormalizeNotes([
    { id: 7, pitch: '60', startTime: 1.5, duration: 2, muted: true, velocity: 120 },
  ]), [{
    note_id: 7, pitch: 60, start_time: 1.5, duration: 2, velocity: 120, mute: 1,
    probability: 1, velocity_deviation: 0, release_velocity: 64,
  }]);
  assert.throws(() => scoreSyncNormalizeNotes(null), /non-array/);
});
