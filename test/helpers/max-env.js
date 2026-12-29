'use strict';

/*
 * Node VM 测试用的假 Max/Live 环境（PRD2 v0.2）。
 * 仅测试用；假 gateway/假 Dict 不声称等同真实 Live/Max 的线程、时间或 DOM 行为。
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const defaultBundlePath = path.join(__dirname, '..', '..', 'build', 'core.bundle.js');

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function normalizeTracks(tracks) {
  return (tracks || []).map((t, ti) => {
    const nt = Object.assign({
      id: 101 + ti, name: 'Track ' + (ti + 1), midi: true, own: false, clips: [],
    }, clone(t));
    nt.clips = (nt.clips || []).map((c, ci) => {
      const end = c.end_time !== undefined ? c.end_time : (c.end || 8);
      const start = c.start_time !== undefined ? c.start_time : (c.start || 0);
      const nc = Object.assign({
        id: 1001 + ti * 100 + ci,
        is_midi_clip: 1, muted: 0, start_time: start, end_time: end,
        start_marker: 0, end_marker: end - start, looping: 0,
        loop_start: 0, loop_end: end - start,
      }, c);
      nc.notes = (c.notes || []).map((n, ni) => Object.assign({
        note_id: ni + 1, pitch: 60, start_time: 0, duration: 1,
        velocity: 90, mute: 0, probability: 1, velocity_deviation: 0, release_velocity: 64,
      }, n));
      return nc;
    });
    return nt;
  });
}

function makeEnv(options) {
  options = options || {};
  const clock = { now: options.startNow !== undefined ? options.startNow : 100000 };
  const env = {
    clock,
    tracks: normalizeTracks(options.tracks || []),
    values: Object.assign({
      current_song_time: 0, tempo: 120, is_playing: 0,
      loop: 0, loop_start: 0, loop_length: 4,
    }, options.values || {}),
    out: [[], [], [], [], []],
    posted: [],
    noteCalls: 0,
    getCalls: 0,
    failProps: {},
    failCounts: {},
    failNotes: {},
    calls: { noteByClip: {} },
  };
  const setId = options.setId !== undefined ? options.setId : 1;
  const dicts = options.dicts || new Map();

  class FakeDict {
    constructor(name) {
      this._name = String(name === undefined ? '' : name);
      if (!dicts.has(this._name)) dicts.set(this._name, new Map());
      this._map = dicts.get(this._name);
    }
    get(key) {
      const v = this._map.get(String(key));
      return v === undefined ? null : v;
    }
    set(key, value) {
      this._map.set(String(key), typeof value === 'string' ? value : JSON.stringify(value));
      return value;
    }
    remove(key) { this._map.delete(String(key)); }
    clear() { this._map.clear(); }
  }

  function ownTrack() { return env.tracks.find(t => t.own) || env.tracks[0] || null; }
  function trackIndexByPath(p) {
    const m = /^live_set tracks (\d+)$/.exec(p);
    return m ? Number(m[1]) : -1;
  }
  function clipIndexByPath(p) {
    const m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
    return m ? { ti: Number(m[1]), ci: Number(m[2]) } : null;
  }
  function trackById(id) { return env.tracks.find(t => String(t.id) === String(id)) || null; }

  class FakeLiveAPI {
    constructor(cb, p) {
      if (typeof cb === 'string' && p === undefined) { p = cb; cb = null; }
      this._callback = cb || null;
      this._requestedPath = String(p || '');
      this._own = this._requestedPath === 'this_device canonical_parent';
      if (this._own) {
        const own = ownTrack();
        this.unquotedpath = own ? ('live_set tracks ' + env.tracks.indexOf(own)) : '';
        this.path = '"' + this.unquotedpath + '"';
        this.id = own ? own.id : 0;
      } else {
        this.unquotedpath = this._requestedPath;
        this.path = '"' + this._requestedPath + '"';
        if (this._requestedPath === 'live_set') this.id = setId;
        else if (clipIndexByPath(this._requestedPath)) {
          const ci = clipIndexByPath(this._requestedPath);
          const tr = env.tracks[ci.ti]; const cl = tr && tr.clips[ci.ci];
          this.id = cl ? cl.id : 0;
        } else if (trackIndexByPath(this._requestedPath) >= 0) {
          const tr = env.tracks[trackIndexByPath(this._requestedPath)];
          this.id = tr ? tr.id : 0;
        } else this.id = 0;
      }
    }
    _track() { return env.tracks[trackIndexByPath(this.unquotedpath)]; }
    _clip() { const c = clipIndexByPath(this.unquotedpath); if (!c) return null; const tr = env.tracks[c.ti]; return tr ? tr.clips[c.ci] : null; }
    _maybeFail(key) {
      if (env.failProps[key] > 0) { env.failProps[key]--; throw new Error('injected get failure ' + key); }
    }
    get(prop) {
      env.getCalls++;
      if (this._own) return [0];
      if (this.unquotedpath === 'live_set') {
        this._maybeFail('live_set:' + prop);
        return [env.values[prop]];
      }
      if (clipIndexByPath(this.unquotedpath)) {
        const cl = this._clip();
        this._maybeFail((cl ? cl.id : '?') + ':' + prop);
        return [cl ? cl[prop] : 0];
      }
      const tr = this._track();
      if (tr) {
        this._maybeFail('track:' + tr.id + ':' + prop);
        if (prop === 'has_midi_input') return [tr.midi === false ? 0 : 1];
        if (prop === 'name') return [tr.name];
        return [tr[prop] !== undefined ? tr[prop] : 0];
      }
      return [0];
    }
    getstring(prop) {
      if (this.unquotedpath === 'live_set') return env.values[prop] || '';
      const tr = this._track();
      return tr ? String(tr[prop] !== undefined ? tr[prop] : '') : '';
    }
    getcount(child) {
      if (this._own) return 0;
      if (this.unquotedpath === 'live_set' && child === 'tracks') {
        if (env.failCounts['live_set/tracks'] > 0) { env.failCounts['live_set/tracks']--; throw new Error('injected tracks failure'); }
        return env.tracks.length;
      }
      const tr = this._track();
      if (tr && child === 'arrangement_clips') {
        if (env.failCounts['track:' + tr.id] > 0) { env.failCounts['track:' + tr.id]--; throw new Error('injected clips failure'); }
        return tr.clips.length;
      }
      return 0;
    }
    call(fn) {
      if (fn !== 'get_notes_extended') return undefined;
      const cl = this._clip();
      if (!cl) return JSON.stringify({ notes: [] });
      env.noteCalls++;
      env.calls.noteByClip[cl.id] = (env.calls.noteByClip[cl.id] || 0) + 1;
      if (env.failNotes[cl.id] > 0) { env.failNotes[cl.id]--; throw new Error('injected notes failure ' + cl.id); }
      return JSON.stringify({ notes: cl.notes.map(n => ({
        note_id: n.note_id, pitch: n.pitch, start_time: n.start_time, duration: n.duration,
        velocity: n.velocity, mute: n.mute, probability: n.probability,
        velocity_deviation: n.velocity_deviation, release_velocity: n.release_velocity,
      })) });
    }
  }
  env.FakeDict = FakeDict;
  env.FakeLiveAPI = FakeLiveAPI;
  env.dicts = dicts;

  const context = {
    post: (s) => env.posted.push(String(s)),
    outlet: (index, ...args) => {
      if (index === 0) env.out[0].push(...args);
      else env.out[index].push(args);
    },
    LiveAPI: FakeLiveAPI,
    Dict: FakeDict,
    Date: { now: () => clock.now },
    Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseFloat, parseInt, console,
  };
  context.globalThis = context;
  vm.createContext(context);
  // bundlePath 可选：性能对照基准用同一假环境加载 v0.2 基线包或候选包。
  const srcBundle = options.bundlePath || defaultBundlePath;
  vm.runInContext(options.bundleSource || fs.readFileSync(srcBundle, 'utf8'), context, { filename: path.basename(srcBundle) });
  env.context = context;

  env.track = (id) => trackById(id);
  env.trackByIndex = (i) => env.tracks[i];
  env.clip = (trackId, clipIndex) => { const tr = trackById(trackId); return tr ? tr.clips[clipIndex || 0] : null; };
  env.messages = (sel) => env.out[1].filter(m => m[0] === sel).map(m => {
    try { return JSON.parse(m[1]); } catch (e) { return m[1]; }
  });
  env.last = (sel) => { const a = env.messages(sel); return a.length ? a[a.length - 1] : null; };
  env.snap = () => env.last('ylsnap');
  env.win = () => env.last('ylwin');
  env.tracksPayload = () => env.last('yltracks');
  env.diag = () => env.last('yldiag');
  env.device = () => env.out[4].map(a => a.join(' '));
  env.timer = () => env.out[2].map(a => a.join(' '));
  env.persisted = () => {
    const a = env.out[3];
    return a.length ? a[a.length - 1][0] : '';
  };
  env.set = (prop, val) => { if (typeof prop === 'object') Object.assign(env.values, prop); else env.values[prop] = val; };
  env.noteReads = () => env.noteCalls;
  env.bytes = () => env.out[0].slice();
  env.clearBytes = () => { env.out[0].length = 0; };
  env.tick = (deltaMs) => {
    if (deltaMs) clock.now += deltaMs;
    context.bang();
  };
  env.play = (beat, tempo) => {
    env.values.is_playing = 1;
    if (beat !== undefined) env.values.current_song_time = beat;
    if (tempo !== undefined) env.values.tempo = tempo;
  };
  env.stop = () => { env.values.is_playing = 0; };
  env.seek = (beat) => { env.values.current_song_time = beat; };
  env.uiHello = () => { context.cmd('uiHello'); };
  env.uiAck = () => { const s = env.snap(); if (s) context.cmd('uiAck', s.seq); };
  env.sendMidi = (bytes) => { for (const b of bytes) context.msg_int(b); };
  /*
   * 推进真实时间：按 stepMs 调用 bang，并让 transport.current_song_time 以 BPM 推进；
   * 每帧从 UI 收 acks（若 withUi）。默认不自动调用 UI hello。
   */
  env.run = (ms, stepMs, hooks) => {
    hooks = hooks || {};
    const step = stepMs || 5;
    let elapsed = 0;
    while (elapsed < ms - 1e-9) {
      const dt = Math.min(step, ms - elapsed);
      clock.now += dt;
      elapsed += dt;
      if (env.values.is_playing) env.values.current_song_time += dt * env.values.tempo / 60000;
      if (hooks.before) hooks.before(elapsed);
      context.bang();
      if (hooks.after) hooks.after(elapsed);
    }
  };
  env.driveUi = (ms, stepMs, hooks) => {
    hooks = hooks || {};
    env.uiHello();
    env.run(ms, stepMs || 16, hooks);
    env.uiAck();
  };
  env.restoreIn = (overrides) => {
    const state = env.persisted();
    const next = makeEnv(Object.assign({}, options, overrides || {}));
    if (state) next.context.ylState(state);
    return next;
  };
  return env;
}

module.exports = { makeEnv, normalizeTracks };
