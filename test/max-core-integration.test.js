'use strict';

// 在 Node vm 中模拟一个最小 Live Set（两条轨 + 一个 LH 谱面 clip），
// 端到端验证 max-core 的 LOM 快照 → 角色 → 示范 → 现场判定 → UI 快照。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bundlePath = path.join(__dirname, '..', 'build', 'core.bundle.js');

function loadIntegrationCore() {
  const posted = [];
  const out0 = [];
  const out1 = [];
  const clock = { now: 1000 };
  const values = {
    current_song_time: 0, tempo: 120, is_playing: 0,
    loop: 0, loop_start: 0, loop_length: 4,
  };
  const ownPath = 'live_set tracks 0';
  const store = {
    'live_set': { id: 1, counts: { tracks: 2 } },
    'live_set tracks 0': { id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 0 } },
    'live_set tracks 1': { id: 12, strings: { name: 'LH' }, counts: { arrangement_clips: 1 } },
    'live_set tracks 1 arrangement_clips 0': {
      id: 21,
      props: {
        is_midi_clip: [1], muted: [0], start_time: [0], end_time: [4],
        start_marker: [0], end_marker: [4], looping: [0], loop_start: [0], loop_end: [4],
      },
      notes: [{ note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90, mute: 0 }],
    },
  };
  class FakeLiveAPI {
    constructor(cb, p) {
      if (typeof cb === 'string') { p = cb; cb = null; }
      this._path = p || '';
      this.unquotedpath = this._path;
      this.path = '"' + this._path + '"';
      if (this._path === 'this_device canonical_parent') {
        this._own = true;
        this.id = 11;
        return;
      }
      const rec = store[this._path] || {};
      this.id = rec.id || 0;
    }
    get(prop) {
      if (this._own) return [0];
      if (this._path === 'live_set') return [values[prop]];
      const rec = store[this._path] || {};
      return (rec.props || {})[prop] || [0];
    }
    getstring(prop) {
      const rec = store[this._path] || {};
      return (rec.strings || {})[prop] || '';
    }
    getcount(child) {
      if (this._own) return 0;
      const rec = store[this._path] || {};
      return (rec.counts || {})[child] || 0;
    }
    call(fn) {
      if (fn === 'get_notes_extended') {
        const rec = store[this._path] || {};
        return JSON.stringify({ notes: rec.notes || [] });
      }
      return undefined;
    }
  }
  const context = {
    post: (s) => posted.push(String(s)),
    outlet: (index, ...args) => {
      if (index === 0) out0.push(...args);
      else if (index === 1) out1.push(args);
    },
    LiveAPI: FakeLiveAPI,
    Date: { now: () => clock.now },
    Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseFloat, parseInt,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(bundlePath, 'utf8'), context, { filename: 'core.bundle.js' });
  return { context, posted, out0, out1, clock, values, store };
}

test('max-core 集成：LOM 快照→角色→示范触发→现场命中→UI 诊断字段', () => {
  const { context, out0, out1, clock, values } = loadIntegrationCore();
  context.init();
  assert.equal(context.engine.index.targets.length, 0); // 未配置角色
  context.cmd('role', '12', 'left');
  assert.equal(context.engine.index.targets.length, 1);
  assert.equal(context.engine.getStatus().code, 'no_input');
  context.cmd('set', 'demoOn', 1);
  assert.equal(context.engine.settings.demoOn, true);

  // 停止在 0 拍
  clock.now = 1000; context.bang();
  // 开始播放：0 拍 → 1.01 拍（120 BPM = 500ms/拍）
  values.is_playing = 1; values.current_song_time = 0; clock.now = 1010; context.bang();
  values.current_song_time = 1.01; clock.now = 1010 + 1.01 * 500; context.bang();
  assert.ok(out0.includes(0x90) && out0.includes(60) && out0.includes(90), 'demo Note On sent');
  assert.equal(context.engine.getActiveDemoVoices().length, 1);
  assert.equal(context.engine.stats.demoOn, 1);

  // 现场在同拍按下 60：现场原样转发；偏差 0.01 拍=5ms 命中
  const before = out0.length;
  for (const b of [0x90, 60, 100]) context.msg_int(b);
  assert.deepEqual(out0.slice(before), [0x90, 60, 100]);
  assert.equal(context.engine.lastJudgment.kind, 'hit');
  assert.equal(context.engine.stats.hits, 1);
  assert.deepEqual(context.engine.getLivePitches(), [60]);
  assert.equal(context.engine.getStatus().code, 'ok');

  // 下一轮 bang 推送 UI 快照：含 M1 字段与 M0 字段
  clock.now += 20;
  context.bang();
  const snapMsg = out1[out1.length - 1];
  assert.equal(snapMsg[0], 'ylsnap');
  const snap = JSON.parse(snapMsg[1]);
  assert.equal(snap.targets, 1);
  assert.equal(snap.visibleTargets, 1);
  assert.equal(snap.demoActive, 1);
  assert.equal(snap.demoOn, 1);
  assert.equal(snap.handMode, 'both');
  assert.equal(snap.lastKind, 'hit');
  assert.equal(snap.statusCode, 'ok');
  assert.deepEqual(snap.livePitches, [60]);
  assert.equal(snap.noteOn, 1);
  assert.equal(snap.snapshotCount >= 1, true);
  assert.equal(snap.tracks.length, 2);
  assert.equal(snap.tracks[0].isPlayingTrack, 1);
  assert.equal(snap.tracks[1].role, 'left');
  assert.equal(snap.tracks[1].midiClips, 1);
});

test('max-core 集成：改角色后目标消失，下一次示范轮询释放活动音', () => {
  const { context, out0, clock, values } = loadIntegrationCore();
  context.init();
  context.setrole('12', 'left');
  context.engine.setSettings({ demoOn: true });
  clock.now = 1000; context.bang();
  values.is_playing = 1; values.current_song_time = 0; clock.now = 1010; context.bang();
  values.current_song_time = 1.01; clock.now = 1010 + 1.01 * 500; context.bang();
  assert.equal(context.engine.getActiveDemoVoices().length, 1);
  // 把 LH 角色改回不参与：快照重建后目标为 0，下一次轮询释放示范音
  context.setrole('12', 'none');
  assert.equal(context.engine.index.targets.length, 0);
  const before = out0.length;
  clock.now += 20; // 仍在 1.01 拍附近，不前进
  values.current_song_time = 1.02; context.bang();
  assert.deepEqual(out0.slice(before), [0x80, 60, 0]);
  assert.equal(context.engine.getActiveDemoVoices().length, 0);
});
