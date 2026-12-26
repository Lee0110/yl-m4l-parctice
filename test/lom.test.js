'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readArrangementSnapshot, resolveRole } = require('../src/core/lom-snapshot.js');
const { MaxLomGateway, extractNotesFromValue } = require('../src/core/lom-gateway.js');
const { buildArrangementTargets } = require('../src/core/score.js');

function makeFakeLiveAPI(store, ownPath) {
  const calls = [];
  class FakeAPI {
    constructor(path) {
      calls.push(path);
      this._path = path;
      if (path === 'this_device canonical_parent') {
        const rec = store[ownPath] || {};
        this.id = rec.id || 0;
        this.path = '"' + ownPath + '"';
        this.unquotedpath = ownPath;
        return;
      }
      const rec = store[path] || {};
      this.id = rec.id || 0;
      this.path = '"' + path + '"';
      this.unquotedpath = path;
    }
    get(prop) {
      const rec = store[this.unquotedpath] || {};
      const props = rec.props || {};
      if (!(prop in props)) return 0;
      return Array.isArray(props[prop]) ? props[prop] : [props[prop]];
    }
    getstring(prop) {
      const rec = store[this.unquotedpath] || {};
      return (rec.strings || {})[prop];
    }
    getcount(child) {
      const rec = store[this.unquotedpath] || {};
      return (rec.counts || {})[child] || 0;
    }
    call(fn, ...args) {
      const rec = store[this.unquotedpath] || {};
      if (fn === 'get_notes_extended') {
        if (Array.isArray(rec.notesResult)) return rec.notesResult;
        return JSON.stringify({ notes: rec.notes || [] });
      }
      return undefined;
    }
  }
  return { FakeAPI, calls };
}

test('MaxLomGateway：通过 LiveAPI 读取轨道/片段属性、id、自身轨道路径与音符', () => {
  const store = {
    'live_set': { counts: { tracks: 3 } },
    'live_set tracks 0': {
      id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 1 },
      props: {}, notes: [],
    },
    'live_set tracks 0 arrangement_clips 0': {
      id: 21, props: {
        is_midi_clip: [1], muted: [0], start_time: [4.0], end_time: [12.0],
        start_marker: [0.0], end_marker: [8.0], looping: [0], loop_start: [0.0], loop_end: [8.0],
      },
      notes: [
        { note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90, mute: 0 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 0.5, velocity: 80, mute: 0 },
      ],
    },
  };
  const { FakeAPI, calls } = makeFakeLiveAPI(store, 'live_set tracks 0');
  const gw = new MaxLomGateway(FakeAPI);
  gw.beginRead();
  assert.equal(gw.getCount('live_set tracks 0', 'arrangement_clips'), 1);
  assert.equal(gw.getNumber('live_set tracks 0 arrangement_clips 0', 'start_time'), 4);
  assert.equal(gw.getNumber('live_set tracks 0 arrangement_clips 0', 'is_midi_clip'), 1);
  assert.equal(gw.getString('live_set tracks 0', 'name'), 'Piano');
  assert.equal(gw.getObjectId('live_set tracks 0'), 11);
  assert.equal(gw.getObjectId('live_set tracks 0 arrangement_clips 0'), 21);
  assert.equal(gw.getOwnTrackPath(), 'live_set tracks 0');
  const notes = gw.getNotes('live_set tracks 0 arrangement_clips 0');
  assert.equal(notes.length, 2);
  assert.equal(notes[0].pitch, 60);
  assert.equal(notes[1].duration, 0.5);
  gw.endRead();
  // 同一路径在一个读取周期内只创建一次 LiveAPI
  assert.equal(calls.filter(p => p === 'live_set tracks 0 arrangement_clips 0').length, 1);
});

test('parseNotesResult 兼容 JSON 字符串、对象、notes 数组与 Dict 风格，非法结果抛错', () => {
  const notes = [{ pitch: 60, start_time: 0, duration: 1 }];
  assert.deepEqual(extractNotesFromValue(JSON.stringify({ notes })), notes);
  assert.deepEqual(extractNotesFromValue({ notes }), notes);
  assert.deepEqual(extractNotesFromValue(notes), notes);
  assert.deepEqual(extractNotesFromValue({ get: (k) => (k === 'notes' ? notes : null) }), notes);
  assert.deepEqual(extractNotesFromValue({ notes: [] }), []);
  assert.deepEqual(extractNotesFromValue('{"notes":[]}'), []);
  assert.throws(() => extractNotesFromValue('not-json'), /invalid get_notes_extended JSON/);
  assert.throws(() => extractNotesFromValue(null), /empty get_notes_extended/);
  assert.throws(() => extractNotesFromValue({}), /notes missing in empty object/);
  assert.throws(() => extractNotesFromValue({ get: () => null }), /notes missing/);
});

test('MaxLomGateway：get_notes_extended 抛错或返回非法内容时抛错并记录失败', () => {
  class BadAPI {
    constructor() { this.id = 1; this.unquotedpath = 'x'; }
    call() { throw new Error('boom'); }
  }
  const gw = new MaxLomGateway(BadAPI);
  assert.throws(() => gw.getNotes('clip'), /get_notes_extended failed: boom/);
  assert.match(gw.lastError, /boom/);
  class InvalidAPI {
    constructor() { this.id = 1; this.unquotedpath = 'x'; }
    call() { return 'not-json'; }
  }
  const gw2 = new MaxLomGateway(InvalidAPI);
  assert.throws(() => gw2.getNotes('clip'), /parse notes failed/);
  assert.match(gw2.lastError, /parse notes failed/);
});

test('readArrangementSnapshot：读取所有轨道与 Arrangement clips，标记弹奏轨，应用角色映射', () => {
  const store = {
    'live_set': { counts: { tracks: 3 } },
    'live_set tracks 0': {
      id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 1 },
      props: { has_midi_input: [1] }, notes: [],
    },
    'live_set tracks 0 arrangement_clips 0': {
      id: 21, props: {
        is_midi_clip: [1], muted: [1], start_time: [0], end_time: [4],
        start_marker: [0], end_marker: [4], looping: [0], loop_start: [0], loop_end: [4],
      },
      notes: [{ note_id: 1, pitch: 60, start_time: 0, duration: 1 }],
    },
    'live_set tracks 1': {
      id: 12, strings: { name: 'LH' }, counts: { arrangement_clips: 2 },
      props: {}, notes: [],
    },
    'live_set tracks 1 arrangement_clips 0': {
      id: 22, props: {
        is_midi_clip: [1], muted: [0], start_time: [0], end_time: [8],
        start_marker: [0], end_marker: [8], looping: [1], loop_start: [2], loop_end: [6],
      },
      notes: [
        { note_id: 7, pitch: 48, start_time: 0, duration: 1, velocity: 70, mute: 0 },
        { note_id: 8, pitch: 50, start_time: 2, duration: 0.5, velocity: 90, mute: 1 },
      ],
    },
    'live_set tracks 1 arrangement_clips 1': {
      id: 23, props: {
        is_midi_clip: [0], muted: [0], start_time: [8], end_time: [12],
        start_marker: [0], end_marker: [4], looping: [0], loop_start: [0], loop_end: [4],
      },
      notes: [],
    },
    'live_set tracks 2': {
      id: 13, strings: { name: 'RH' }, counts: { arrangement_clips: 0 }, props: {}, notes: [],
    },
  };
  const { FakeAPI } = makeFakeLiveAPI(store, 'live_set tracks 0');
  const gw = new MaxLomGateway(FakeAPI);
  gw.beginRead();
  const snap = readArrangementSnapshot(gw, { '12': 'left', '13': 'right', '11': 'none' });
  gw.endRead();
  assert.deepEqual(snap.readErrors, []);
  assert.equal(snap.tracks.length, 3);
  const t0 = snap.tracks[0];
  assert.equal(t0.name, 'Piano');
  assert.equal(t0.role, 'none');
  assert.equal(t0.isPlayingTrack, true);
  // PERF-01：未参与轨道不枚举 clips / 不读取音符
  assert.equal(t0.clips.length, 0);
  const t1 = snap.tracks[1];
  assert.equal(t1.role, 'left');
  assert.equal(t1.isPlayingTrack, false);
  assert.equal(t1.clips.length, 2);
  assert.equal(t1.clips[0].is_midi_clip, 1);
  assert.equal(t1.clips[0].looping, 1);
  assert.equal(t1.clips[0].loop_start, 2);
  assert.equal(t1.clips[0].notes.length, 2);
  assert.equal(t1.clips[0].notes[0].pitch, 48);
  assert.equal(t1.clips[0].notes[1].mute, 1);
  assert.equal(t1.clips[1].is_midi_clip, 0);
  assert.deepEqual(t1.clips[1].notes, []);
  assert.equal(snap.tracks[2].role, 'right');

  // 与 score 连接：只有 LH 的未静音音符成为目标（mute clip 的 Piano 和 muted note 被过滤）
  const roles = { '12': 'left', '13': 'right', '11': 'none' };
  // 用同一次快照内容构造（gateway 已 endRead，重新读取）
  gw.beginRead();
  const snap2 = readArrangementSnapshot(gw, roles);
  gw.endRead();
  const idx = buildArrangementTargets(snap2);
  assert.equal(snap2.tracks[0].isPlayingTrack, true);
  assert.equal(idx.targets.length, 1); // LH 的 48@0；50 静音；Piano clip 静音
  assert.equal(idx.targets[0].pitch, 48);
  assert.equal(idx.targets[0].id, '12/22/7/0');
});

test('readArrangementSnapshot：弹奏轨被误设角色时由 score 报告问题；角色可用函数/索引解析', () => {
  const store = {
    'live_set': { counts: { tracks: 2 } },
    'live_set tracks 0': { id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 0 }, props: {}, notes: [] },
    'live_set tracks 1': { id: 12, strings: { name: 'LH' }, counts: { arrangement_clips: 0 }, props: {}, notes: [] },
  };
  const { FakeAPI } = makeFakeLiveAPI(store, 'live_set tracks 0');
  const gw = new MaxLomGateway(FakeAPI);
  gw.beginRead();
  const snap = readArrangementSnapshot(gw, (info) => info.index === 0 ? 'left' : 'right');
  gw.endRead();
  assert.equal(snap.tracks[0].role, 'left');
  assert.equal(snap.tracks[0].isPlayingTrack, true);
  const idx = buildArrangementTargets(snap);
  assert.equal(idx.issues[0].type, 'playing_track_role');

  // 角色映射以索引为键也可用
  gw.beginRead();
  const snap2 = readArrangementSnapshot(gw, { '0': 'none', '1': 'unsplit' });
  gw.endRead();
  // CR-06：对象映射只按唯一对象 ID，索引键不再回退匹配
  assert.equal(snap2.tracks[1].role, 'none');
  gw.beginRead();
  const snap3 = readArrangementSnapshot(gw, { '12': 'unsplit' });
  gw.endRead();
  assert.equal(snap3.tracks[1].role, 'unsplit');
});

test('CR-06：角色映射只认对象 ID，不在名称/索引间碰撞或回退', () => {
  assert.equal(resolveRole({ '12': 'left' }, { key: '12', name: 'Drums', index: 5 }), 'left');
  assert.equal(resolveRole({ '12': 'left' }, { key: '13', name: '12', index: 12 }), 'none');
  assert.equal(resolveRole({ '3': 'left' }, { key: '4', name: '3', index: 3 }), 'none');
  assert.equal(resolveRole({ LH: 'left' }, { key: '12', name: 'LH', index: 1 }), 'none');
});

test('CR-06：重排/重名仍按对象 ID 绑定；对象身份丢失时不静默换轨', () => {
  function snapWith(trackDefs, roles) {
    const gw = {
      getOwnTrackPath: () => 'live_set tracks 9',
      getCount(path, child) { return path === 'live_set' ? trackDefs.length : 0; },
      getObjectId(path) {
        const m = /^live_set tracks (\d+)$/.exec(path);
        return m ? trackDefs[+m[1]].id : null;
      },
      getString(path) {
        const m = /^live_set tracks (\d+)$/.exec(path);
        return m ? trackDefs[+m[1]].name : '';
      },
      getNumber() { return 0; },
      getNotes() { return []; },
    };
    return readArrangementSnapshot(gw, roles);
  }
  // 原 LH（id 102）重排到索引 0 并改名：仍为 left
  let snap = snapWith([{ id: 102, name: '左手改名' }, { id: 103, name: '102' }], { '102': 'left' });
  assert.equal(snap.tracks[0].role, 'left');
  // 另一轨名称恰为 "102" 但 ID 103：不误绑
  assert.equal(snap.tracks[1].role, 'none');
  // 原 id 102 的对象身份丢失：仅旧 ID 映射不会命中，也不会套到名称相同的轨
  const snapLost = snapWith([{ id: null, name: 'LH' }, { id: 103, name: 'LH' }], { '102': 'left' });
  assert.equal(snapLost.tracks[0].role, 'none');
  assert.equal(snapLost.tracks[1].role, 'none');
});

test('PERF-01：未参与轨道、静音片段、非 MIDI 片段不调用 get_notes_extended，只读活动轨的未静音 MIDI 片段', () => {
  const notesCalls = [];
  const notes = [{ note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90, mute: 0 }];
  const tracks = [
    { id: 101, name: 'Piano', clips: [{ id: 201, midi: 1, muted: 0 }] },
    { id: 102, name: 'LH', clips: [{ id: 202, midi: 1, muted: 0 }, { id: 203, midi: 1, muted: 1 }] },
    { id: 103, name: 'RH', clips: [{ id: 204, midi: 0, muted: 0 }] },
    { id: 104, name: 'Drums', clips: [{ id: 205, midi: 1, muted: 0 }] },
    { id: 105, name: 'UN', clips: [{ id: 206, midi: 1, muted: 0 }] },
  ];
  const gw = {
    getOwnTrackPath: () => 'live_set tracks 0',
    getCount(path, child) {
      if (path === 'live_set' && child === 'tracks') return 5;
      const m = /^live_set tracks (\d+)$/.exec(path);
      if (m && child === 'arrangement_clips') return tracks[+m[1]].clips.length;
      throw new Error('unexpected getCount ' + path + ' ' + child);
    },
    getObjectId(path) {
      let m = /^live_set tracks (\d+)$/.exec(path);
      if (m) return tracks[+m[1]].id;
      m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(path);
      if (m) return tracks[+m[1]].clips[+m[2]].id;
      return null;
    },
    getString(path, prop) {
      const m = /^live_set tracks (\d+)$/.exec(path);
      if (m && prop === 'name') return tracks[+m[1]].name;
      return '';
    },
    getNumber(path, prop) {
      let m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(path);
      if (m) {
        const c = tracks[+m[1]].clips[+m[2]];
        if (prop === 'is_midi_clip') return c.midi;
        if (prop === 'muted') return c.muted;
        if (prop === 'start_time') return 0;
        if (prop === 'end_time') return 4;
        if (prop === 'start_marker') return 0;
        if (prop === 'end_marker') return 4;
        return 0;
      }
      return 0;
    },
    getNotes(path) {
      notesCalls.push(path);
      return notes;
    },
  };
  const snap = readArrangementSnapshot(gw, { '102': 'left', '103': 'right', '105': 'unsplit' });
  assert.equal(snap.complete, true);
  assert.deepEqual(notesCalls, [
    'live_set tracks 1 arrangement_clips 0',
    'live_set tracks 4 arrangement_clips 0',
  ]);
  assert.equal(snap.counts.notesReads, 2);
  assert.equal(snap.counts.skippedInactiveTracks, 2); // Piano、Drums 不枚举片段/音符
  assert.equal(snap.tracks[0].clips.length, 0);
  assert.equal(snap.tracks[3].clips.length, 0);
  assert.equal(snap.tracks[2].clips[0].notes.length, 0); // 音频片段
  assert.equal(snap.tracks[1].clips[1].notes.length, 0); // 静音片段
});

test('CR-09：音符读取失败记录出错片段的路径与轨道/片段信息，complete=false', () => {
  const gw = {
    getOwnTrackPath: () => 'live_set tracks 0',
    getCount(path, child) {
      if (path === 'live_set') return 1;
      return 1;
    },
    getObjectId(path) {
      if (path === 'live_set tracks 0') return 11;
      if (path === 'live_set tracks 0 arrangement_clips 0') return 21;
      return null;
    },
    getString() { return 'LH'; },
    getNumber(path, prop) {
      if (prop === 'is_midi_clip') return 1;
      if (prop === 'start_time') return 0;
      if (prop === 'end_time') return 4;
      if (prop === 'end_marker') return 4;
      return 0;
    },
    getNotes() { throw new Error('boom notes'); },
  };
  const snap = readArrangementSnapshot(gw, { '11': 'left' });
  assert.equal(snap.complete, false);
  assert.equal(snap.readErrors.length, 1);
  const err = snap.readErrors[0];
  assert.equal(err.path, 'live_set tracks 0 arrangement_clips 0');
  assert.equal(err.scope, 'notes');
  assert.equal(err.trackKey, '11');
  assert.equal(err.clipKey, '21');
  assert.equal(err.trackName, 'LH');
  assert.match(err.error, /boom notes/);
});

test('PRD2 评审：MaxLomGateway 的元数据读取不再把空数组/非数值/缺失伪装成 0 或空串', () => {
  class EmptyAPI { getcount() { return []; } get() { return []; } getstring() { return []; } }
  const g1 = new MaxLomGateway(EmptyAPI);
  assert.throws(() => g1.getCount('live_set', 'tracks'), /empty LiveAPI result/);
  assert.throws(() => g1.getNumber('live_set tracks 0', 'start_time'), /empty LiveAPI result/);
  assert.throws(() => g1.getString('live_set tracks 0', 'name'), /empty LiveAPI result/);
  class MissingAPI { getcount() { return undefined; } get() { return [undefined]; } getstring() { return undefined; } }
  const g2 = new MaxLomGateway(MissingAPI);
  assert.throws(() => g2.getCount('live_set', 'tracks'), /missing LiveAPI value/);
  assert.throws(() => g2.getNumber('live_set tracks 0', 'start_time'), /missing LiveAPI value/);
  assert.throws(() => g2.getString('live_set tracks 0', 'name'), /missing LiveAPI string/);
  class BadAPI { getcount() { return ['lots']; } get() { return ['not-a-number']; } getstring() { return ['ok']; } }
  const g3 = new MaxLomGateway(BadAPI);
  assert.throws(() => g3.getCount('live_set', 'tracks'), /non-numeric/);
  assert.throws(() => g3.getNumber('live_set tracks 0', 'start_time'), /non-numeric/);
  assert.equal(g3.getString('live_set tracks 0', 'name'), 'ok');
});
