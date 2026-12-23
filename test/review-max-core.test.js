'use strict';

// 评审 2026-12-23-01 的 Max 胶水 VM 回归：严格假 Song、LiveAPI 初始化失败/恢复、
// Transport 失效释放、谱面读取失败状态（CR-01/02/03/09/PERF-03）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bundlePath = path.join(__dirname, '..', 'build', 'core.bundle.js');

function makeStore(opts) {
  opts = opts || {};
  const store = {
    'live_set': { id: 1, counts: { tracks: opts.tracks !== undefined ? opts.tracks : 2 } },
  };
  if ((opts.tracks !== undefined ? opts.tracks : 2) >= 2) {
    store['live_set tracks 0'] = { id: 11, strings: { name: 'Piano' }, counts: { arrangement_clips: 0 } };
    store['live_set tracks 1'] = { id: 12, strings: { name: 'LH' }, counts: { arrangement_clips: 1 } };
    store['live_set tracks 1 arrangement_clips 0'] = {
      id: 22,
      props: {
        is_midi_clip: [1], muted: [0], start_time: [0], end_time: [8],
        start_marker: [0], end_marker: [8], looping: [0], loop_start: [0], loop_end: [8],
      },
      notes: opts.notes || [{ note_id: 'a', pitch: 60, start_time: 1, duration: 1, velocity: 90, mute: 0 }],
    };
  }
  return store;
}

function loadHarness(options) {
  options = options || {};
  const posted = [];
  const out0 = [];
  const out1 = [];
  const clock = { now: 1000 };
  const values = Object.assign({
    current_song_time: 0, tempo: 120, is_playing: 0,
    loop: 0, loop_start: 0, loop_length: 4,
  }, options.values || {});
  const flags = {
    failProbe: false, failTempo: false, failTrackCount: false, failNotes: false,
  };
  const store = makeStore(options.store || {});
  const ownPath = 'live_set tracks 0';
  class FakeLiveAPI {
    constructor(cb, p) {
      if (typeof cb === 'string') { p = cb; cb = null; }
      this._path = p || '';
      this._own = this._path === 'this_device canonical_parent';
      this.unquotedpath = this._own ? ownPath : this._path;
      this.path = '"' + this.unquotedpath + '"';
      if (this._own) { this.id = 11; return; }
      const rec = store[this._path] || {};
      this.id = rec.id || 0;
    }
    get(prop) {
      if (this._path === 'live_set') {
        const allowed = ['current_song_time', 'tempo', 'is_playing', 'loop', 'loop_start', 'loop_length'];
        if (allowed.indexOf(prop) < 0) throw new Error('unknown Song property ' + prop);
        if (prop === 'tempo' && flags.failTempo) throw new Error('tempo read failed');
        if (flags.failProbe) throw new Error('probe failed');
        return [values[prop]];
      }
      if (this._own) return [0];
      const rec = store[this._path] || {};
      const props = rec.props || {};
      if (this._path.indexOf('arrangement_clips') >= 0) {
        const allowedClip = ['is_midi_clip', 'muted', 'start_time', 'end_time',
          'start_marker', 'end_marker', 'looping', 'loop_start', 'loop_end'];
        if (allowedClip.indexOf(prop) < 0) throw new Error('unknown Clip property ' + prop);
      }
      if (!(prop in props)) return [0];
      return Array.isArray(props[prop]) ? props[prop] : [props[prop]];
    }
    getstring(prop) {
      if (this._path === 'live_set' || this._own) return '';
      const rec = store[this.unquotedpath] || {};
      return (rec.strings || {})[prop] || '';
    }
    getcount(child) {
      if (this._own) return 0;
      if (this._path === 'live_set') {
        if (child === 'tracks') {
          if (flags.failTrackCount) throw new Error('tracks count failed');
          return store['live_set'].counts.tracks;
        }
        return 0;
      }
      const rec = store[this.unquotedpath] || {};
      return (rec.counts || {})[child] || 0;
    }
    call(fn) {
      if (fn === 'get_notes_extended') {
        if (flags.failNotes) throw new Error('read failed');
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
    Date: { now: () => clock.now },
    Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseFloat, parseInt,
    console,
  };
  if (!options.noLiveAPI) context.LiveAPI = FakeLiveAPI;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(bundlePath, 'utf8'), context, { filename: 'core.bundle.js' });
  function feed(bytes) { for (const b of bytes) context.msg_int(b); }
  return { context, posted, out0, out1, clock, values, flags, store, feed };
}

function lastMsg(out1, selector) {
  for (let i = out1.length - 1; i >= 0; i--) {
    if (out1[i][0] === selector) return out1[i];
  }
  return null;
}

function setupPlay(h, beat, wall) {
  h.values.is_playing = 1;
  h.values.current_song_time = beat;
  h.clock.now = wall;
  h.context.bang();
}

test('CR-01：严格 Song（无 loop_end）下 loop=0/1 均正常轮询，loop_length 算出右边界', () => {
  const h = loadHarness({ values: { loop: 0, loop_start: 4, loop_length: 8 } });
  h.context.init();
  assert.equal(h.context.initialized, true);
  h.clock.now = 1000;
  h.context.bang();
  let snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.loop, 0);
  assert.equal(snap.loopStart, 4);
  assert.equal(snap.loopEnd, 12);
  assert.equal(snap.ticks, 1);
  h.values.loop = 1;
  h.values.is_playing = 1;
  h.values.current_song_time = 1.25;
  h.clock.now += 20;
  h.context.bang();
  snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.loop, 1);
  assert.equal(snap.loopStart, 4);
  assert.equal(snap.loopEnd, 12);
  assert.equal(snap.beat, 1.25);
  assert.ok(snap.totalTicks >= 2);
  assert.ok(snap.songUpdates >= 1);
});

test('CR-02：LiveAPI 不存在时 MIDI 仍逐字节转发；探测失败后恢复不重复起音、保留按住键', () => {
  const h0 = loadHarness({ noLiveAPI: true, store: { tracks: 0 } });
  h0.context.init();
  const raw = [0x90, 60, 100, 0xB0, 64, 127, 0xE0, 0x00, 0x40, 0x80, 60, 0];
  h0.feed(raw);
  assert.deepEqual(h0.out0, raw);

  const h = loadHarness();
  h.flags.failProbe = true;
  h.context.init();
  assert.equal(h.context.initialized, false);
  h.feed([0x90, 60, 100, 0xB0, 64, 127]);
  assert.deepEqual(h.out0, [0x90, 60, 100, 0xB0, 64, 127]); // 探测失败期间不吞
  h.flags.failProbe = false;
  h.context.init();
  assert.equal(h.context.initialized, true);
  assert.equal(h.out0.length, 6); // 恢复时不重复发 Note On
  assert.deepEqual(h.context.engine.getLivePitches(), [60]);
  h.out0.length = 0;
  h.feed([0x80, 60, 0]);
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  assert.equal(h.context.engine.stats.liveNoteOn, 1);
  assert.equal(h.context.engine.stats.liveNoteOff, 1);
});

test('CR-03：Transport 读取失败释放活动示范且只释放一次；现场按住不被截断；恢复不追补', () => {
  const h = loadHarness();
  h.context.init();
  h.context.cmd('role', '12', 'left');
  h.context.cmd('set', 'demoOn', 1);
  h.clock.now = 1000; h.context.bang(); // stop at 0
  h.values.is_playing = 1; h.values.current_song_time = 0; h.clock.now = 1010; h.context.bang();
  h.values.current_song_time = 1.01; h.clock.now = 1010 + 1.01 * 500; h.context.bang();
  assert.deepEqual(h.out0, [0x90, 60, 90]);
  assert.equal(h.context.engine.getActiveDemoVoices().length, 1);
  // tempo 读取失败
  h.out0.length = 0;
  h.flags.failTempo = true;
  h.clock.now += 5;
  h.context.bang();
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  assert.equal(h.context.engine.getActiveDemoVoices().length, 0);
  // 连续失败不重复释放
  h.clock.now += 5;
  h.context.bang();
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  // 恢复：跳到 5.0 拍，不追补 1.0 与失联期间的起音；后续 6.0 新起音仍可触发
  h.flags.failTempo = false;
  setupPlay(h, 5.0, h.clock.now + 10);
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  // 注入一个 6.0 新目标并推进
  h.store['live_set tracks 1 arrangement_clips 0'].notes.push({ note_id: 'b', pitch: 62, start_time: 6, duration: 0.5, velocity: 88, mute: 0 });
  h.clock.now += 250; // 触发谱面刷新
  h.values.current_song_time = 6.01;
  h.clock.now += (6.01 - 5.0) * 500;
  h.context.bang();
  assert.deepEqual(h.out0.slice(3), [0x90, 62, 88]);
});

test('CR-03：现场与示范同音时 Transport 失联只释放示范来源，现场长按保留', () => {
  const h = loadHarness();
  h.context.init();
  h.context.cmd('role', '12', 'left');
  h.context.cmd('set', 'demoOn', 1);
  h.clock.now = 1000; h.context.bang();
  h.values.is_playing = 1; h.values.current_song_time = 1.01; h.clock.now = 1010 + 1.01 * 500; h.context.bang();
  assert.deepEqual(h.out0, [0x90, 60, 90]);
  h.out0.length = 0;
  h.feed([0x90, 60, 100]); // 现场同音按住
  assert.deepEqual(h.out0, [0x90, 60, 100]);
  h.out0.length = 0;
  h.flags.failTempo = true;
  h.clock.now += 5;
  h.context.bang(); // 示范释放被现场按住保护 → 不发 Off
  assert.deepEqual(h.out0, []);
  assert.equal(h.context.engine.getActiveDemoVoices().length, 0);
  assert.deepEqual(h.context.engine.getLivePitches(), [60]);
  h.feed([0x80, 60, 0]); // 现场松开时原样转发
  assert.deepEqual(h.out0, [0x80, 60, 0]);
});

test('CR-09：短暂读谱失败保留上次显示并提示；持续失败暂停自动演奏；恢复后同步合法清空', () => {
  const h = loadHarness();
  h.context.init();
  h.context.cmd('role', '12', 'left');
  h.context.cmd('set', 'demoOn', 1);
  h.clock.now = 1000; h.context.bang(); // stop
  h.values.is_playing = 1; h.values.current_song_time = 1.01; h.clock.now = 1010 + 1.01 * 500; h.context.bang();
  assert.deepEqual(h.out0, [0x90, 60, 90]);
  assert.equal(h.context.engine.visibleTargets.length, 1);
  // 读音符失败（部分失败）
  h.out0.length = 0;
  h.flags.failNotes = true;
  const failStart = h.clock.now + 250;
  h.clock.now = failStart;
  h.context.bang();
  let snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'snapshot_error');
  assert.match(snap.statusText, /arrangement_clips 0/);
  assert.equal(snap.targets, 1); // 保留上次有效索引/显示
  assert.equal(snap.autoSuspended, 0);
  assert.equal(h.context.engine.getActiveDemoVoices().length, 1); // 宽限期内仍可响
  assert.deepEqual(h.out0, []);
  // 超过宽限期仍失败 → 释放示范并暂停自动演奏
  h.clock.now = failStart + 1050;
  h.context.bang();
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  assert.equal(h.context.engine.getActiveDemoVoices().length, 0);
  assert.equal(h.context.engine.autoSuspended, true);
  snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'snapshot_suspended');
  assert.equal(snap.targets, 1); // 仍保留上次有效显示
  // 继续失败不重复释放、不触发旧目标
  h.clock.now += 250;
  h.values.current_song_time += 0.5;
  h.context.bang();
  assert.deepEqual(h.out0, [0x80, 60, 0]);
  // 恢复：合法新谱面（新目标 62@3）正常刷新，自动演奏恢复
  h.flags.failNotes = false;
  h.store['live_set tracks 1 arrangement_clips 0'].notes = [
    { note_id: 'new', pitch: 62, start_time: 3, duration: 1, velocity: 70, mute: 0 },
  ];
  h.clock.now += 260;
  h.values.current_song_time = 2.0;
  h.context.bang();
  snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'no_input');
  assert.equal(snap.autoSuspended, 0);
  assert.equal(snap.visibleTargets, 1);
  const chart = JSON.parse(lastMsg(h.out1, 'ylchart')[1]);
  assert.deepEqual(chart.targets, [[62, 3, 4, 'left']]);
  // 推进到 3.01 新目标触发
  h.out0.length = 0;
  h.values.current_song_time = 3.01;
  h.clock.now += (3.01 - 2.0) * 500;
  h.context.bang();
  assert.deepEqual(h.out0, [0x90, 62, 70]);
  // 合法清空谱面（notes=[]）可同步为空
  h.store['live_set tracks 1 arrangement_clips 0'].notes = [];
  h.clock.now += 260;
  h.context.bang();
  snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'no_targets');
  assert.equal(snap.visibleTargets, 0);
  assert.equal(h.context.engine.visibleTargets.length, 0);
  const emptyChart = JSON.parse(lastMsg(h.out1, 'ylchart')[1]);
  assert.deepEqual(emptyChart.targets, []);
});

test('CR-09：轨道计数整体失败会记录 live_set/tracks，恢复后正常刷新', () => {
  const h = loadHarness();
  h.context.init();
  h.context.cmd('role', '12', 'left');
  assert.equal(h.context.engine.visibleTargets.length, 1);
  h.flags.failTrackCount = true;
  h.clock.now += 260;
  h.context.bang();
  let snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'snapshot_error');
  assert.match(snap.statusText, /tracks @ live_set/);
  assert.equal(snap.targets, 1); // 保留上次有效显示
  h.flags.failTrackCount = false;
  h.clock.now += 260;
  h.context.bang();
  snap = JSON.parse(lastMsg(h.out1, 'ylsnap')[1]);
  assert.equal(snap.statusCode, 'no_input'); // snapshot error cleared; no live input yet
  assert.equal(snap.targets, 1);
});

test('PERF-03：目标清单只在变化时发 ylchart，逐帧 ylsnap 不再携带完整目标数组', () => {
  const h = loadHarness();
  h.context.init();
  h.context.cmd('role', '12', 'left');
  h.clock.now = 1000;
  h.context.bang();
  const chartsAfterInit = h.out1.filter(m => m[0] === 'ylchart').length;
  assert.ok(chartsAfterInit >= 1);
  h.out1.length = 0;
  h.values.is_playing = 1; h.values.current_song_time = 0.5; h.clock.now = 1010; h.context.bang();
  h.values.current_song_time = 0.6; h.clock.now = 1060; h.context.bang();
  assert.equal(h.out1.filter(m => m[0] === 'ylchart').length, 0); // 状态帧无 ylchart
  const snaps = h.out1.filter(m => m[0] === 'ylsnap');
  assert.ok(snaps.length >= 1);
  const snap = JSON.parse(snaps[snaps.length - 1][1]);
  assert.equal('targetList' in snap, false);
  assert.equal(typeof snap.chartGen, 'number');
  // 切换手部模式改变可见目标 → 发送新 ylchart
  h.context.cmd('set', 'handMode', 'leftOnly');
  h.values.current_song_time = 0.7; h.clock.now += 20; h.context.bang();
  assert.equal(h.out1.filter(m => m[0] === 'ylchart').length, 1);
});

test('M0 diag：长时间停播后首次起播的 songAvg/songMax 不混入停播时长', () => {
  const h = loadHarness();
  h.context.init();
  h.context.bang(); // 停在 0
  h.clock.now += 239000;
  h.context.bang(); // 停播期间刷新基准并输出诊断
  h.values.is_playing = 1;
  h.clock.now += 10;
  h.context.bang();
  h.values.current_song_time = 0.05;
  h.clock.now += 10;
  h.context.bang();
  const last = h.posted[h.posted.length - 1];
  assert.match(last, /\[YL\] diag /);
  const avg = /songAvg=([\d.]+)/.exec(last);
  const max = /songMax=([\d.]+)/.exec(last);
  assert.ok(avg && Number(avg[1]) < 100, last);
  assert.ok(max && Number(max[1]) < 100, last);
});
