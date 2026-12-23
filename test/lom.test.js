'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readArrangementSnapshot } = require('../src/core/lom-snapshot.js');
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

test('extractNotesFromValue 兼容 JSON 字符串、对象、notes 数组与 Dict 风格', () => {
  const notes = [{ pitch: 60, start_time: 0, duration: 1 }];
  assert.deepEqual(extractNotesFromValue(JSON.stringify({ notes })), notes);
  assert.deepEqual(extractNotesFromValue({ notes }), notes);
  assert.deepEqual(extractNotesFromValue(notes), notes);
  assert.deepEqual(extractNotesFromValue({ get: (k) => (k === 'notes' ? notes : null) }), notes);
  assert.deepEqual(extractNotesFromValue('not-json'), []);
  assert.deepEqual(extractNotesFromValue(null), []);
  assert.deepEqual(extractNotesFromValue({ notes: [] }), []);
});

test('MaxLomGateway：get_notes_extended 抛错或返回非法内容时不崩溃并返回空', () => {
  class BadAPI {
    constructor() { this.id = 1; this.unquotedpath = 'x'; }
    call() { throw new Error('boom'); }
  }
  const gw = new MaxLomGateway(BadAPI);
  assert.deepEqual(gw.getNotes('clip'), []);
  assert.match(gw.lastError, /boom/);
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
  const snap = readArrangementSnapshot(gw, { LH: 'left', RH: 'right', Piano: 'none' });
  gw.endRead();
  assert.deepEqual(snap.readErrors, []);
  assert.equal(snap.tracks.length, 3);
  const t0 = snap.tracks[0];
  assert.equal(t0.name, 'Piano');
  assert.equal(t0.role, 'none');
  assert.equal(t0.isPlayingTrack, true);
  assert.equal(t0.clips.length, 1);
  assert.equal(t0.clips[0].key, '21');
  assert.equal(t0.clips[0].muted, 1);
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
  const roles = { LH: 'left', RH: 'right', Piano: 'none' };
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
  assert.equal(snap2.tracks[1].role, 'unsplit');
});
