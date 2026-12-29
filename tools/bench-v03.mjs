#!/usr/bin/env node
'use strict';

/*
 * v0.3 性能基线/对照基准（同一脚本同时支持 v0.2 基线包与候选包）。
 *
 * 只做离线测量，不启动 Live：
 *   1. scoreNotes   —— ScoreSync._readClipNotes：16+16 / 2500+2500 / 25000+25000 音符，
 *                      复用同一数组（reuse）、每轮新数组同内容（fresh）、JSON.parse 新对象（jsonParse）。
 *   2. fullSync     —— 完整 ScoreSync.sync：M（2×25k 长片段 + 14 非参与轨）与
 *                      大量小片段（2 轨×100 片段×10 音符）。
 *   3. heartbeat    —— 真实时钟下 5 ms 心跳驱动核心（含示范调度与 JSON 解析）：相邻采样间隔、
 *                      调度器 gap、读谱耗时、MIDI 输出。
 *   4. uiPaint      —— 假 mgraphics 下真实 ylwin/ylsnap 驱动 UI paint：JS 绘制耗时与调用数。
 *                      可选 canvasUs>0 给每个 fill/stroke/show_text 加合成等待，仅用于验证降级闭环。
 *   5. idle         —— 停播/关窗 10 s 的计数（E1 口径）。
 *
 * 结果写入 JSON（保留原始样本与最大值）。Node 结果不是 Live 真机 CPU/帧率/音频延迟。
 *
 * 用法：
 *   node tools/bench-v03.mjs --label baseline \
 *     --core docs/03-performance-stability/baseline/core.bundle.js \
 *     --ui docs/03-performance-stability/baseline/ui.bundle.js \
 *     --out docs/03-performance-stability/measurements/baseline-v0.2.json
 *   node tools/bench-v03.mjs --label candidate --out .../candidate.json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { makeEnv } = require(path.join(ROOT, 'test', 'helpers', 'max-env.js'));
const { TargetIndex } = require(path.join(ROOT, 'src', 'core', 'target-index.js'));

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const LABEL = arg('label', 'candidate');
const CORE = path.resolve(ROOT, arg('core', 'build/core.bundle.js'));
const UI = path.resolve(ROOT, arg('ui', 'build/ui.bundle.js'));
const OUT = path.resolve(ROOT, arg('out', 'docs/03-performance-stability/measurements/' + LABEL + '.json'));
const MODULE_SRC = path.resolve(ROOT, arg('module-src', LABEL === 'baseline'
  ? 'docs/03-performance-stability/baseline/src-v0.2'
  : 'src'));
const ROUNDS = Number(arg('rounds', '25'));
const WARMUP = Number(arg('warmup', '5'));
const HEARTBEAT_MS = Number(arg('heartbeat-ms', '6000'));
const HEARTBEAT_WARMUP_MS = Number(arg('heartbeat-warmup-ms', '2000'));
const UI_FRAMES = Number(arg('ui-frames', '60'));
const SCORE_BUDGET_MS = Number(arg('score-budget-ms', '6'));
const skip = new Set(String(arg('skip', '')).split(',').filter(Boolean));

function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function round(n, d) { const f = Math.pow(10, d); return Math.round(n * f) / f; }
function sortNum(a) { return a.slice().sort((x, y) => x - y); }
function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}
function summarize(samples, digits = 3) {
  const s = sortNum(samples);
  return {
    n: s.length,
    median: round(s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0, digits),
    p95: round(pct(s, 0.95) || 0, digits),
    p99: round(pct(s, 0.99) || 0, digits),
    max: round(s.length ? s[s.length - 1] : 0, digits),
    min: round(s.length ? s[0] : 0, digits),
    samples: s.map((v) => round(v, digits)),
  };
}
function busyWait(us) {
  const target = performance.now() + us / 1000;
  while (performance.now() < target) { /* spin */ }
}
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// ---------- 数据构造 ----------
function genNotes(count, pitchBase, notesPerBeat) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = {
      note_id: i,
      pitch: pitchBase + (i % 24),
      start_time: i / notesPerBeat,
      duration: 0.125,
      velocity: 80 + (i % 32),
      mute: 0,
    };
  }
  return out;
}
function hostBenchApi() {
  return {
    gen: (count, base, perBeat) => genNotes(count, base, perBeat),
    copy: (arr) => arr.map((n) => ({
      note_id: n.note_id, pitch: n.pitch, start_time: n.start_time, duration: n.duration,
      velocity: n.velocity, mute: n.mute,
    })),
    parse: (str) => JSON.parse(str).notes,
    stringify: (arr) => JSON.stringify({ notes: arr }),
  };
}

// ---------- VM：直接加载 core bundle（ScoreSync 单元基准） ----------
function makeCoreVm() {
  const ctx = {
    Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, isFinite, parseFloat, parseInt, console,
    outlet: () => {}, post: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), ctx, { filename: path.basename(CORE) });
  // 在 VM 内部构造/复制/解析音符，避免跨 realm 属性访问放大耗时（真实 Max 中数据都在同一 VM）。
  ctx.__bench = vm.runInContext(`(function () {
    function gen(count, pitchBase, notesPerBeat) {
      var out = new Array(count);
      for (var i = 0; i < count; i++) {
        out[i] = {
          note_id: i, pitch: pitchBase + (i % 24), start_time: i / notesPerBeat,
          duration: 0.125, velocity: 80 + (i % 32), mute: 0,
        };
      }
      return out;
    }
    function copy(arr) {
      var out = new Array(arr.length);
      for (var i = 0; i < arr.length; i++) {
        var n = arr[i];
        out[i] = {
          note_id: n.note_id, pitch: n.pitch, start_time: n.start_time, duration: n.duration,
          velocity: n.velocity, mute: n.mute, probability: n.probability,
          velocity_deviation: n.velocity_deviation, release_velocity: n.release_velocity,
        };
      }
      return out;
    }
    function parse(str) { return JSON.parse(str).notes; }
    function stringify(arr) { return JSON.stringify({ notes: arr }); }
    return { gen: gen, copy: copy, parse: parse, stringify: stringify };
  })()`, ctx);
  return ctx;
}

function makeNoteGateway(tracks, mode) {
  // tracks: [{key, id, clips:[{id, start, end, notesJson, rawNotes}]}]
  const byId = new Map();
  for (const t of tracks) for (const c of t.clips) byId.set(String(c.id), c);
  let calls = 0;
  let parseMs = 0;
  return {
    getOwnTrackPath: () => 'live_set tracks 0',
    getObjectId(p) {
      let m = /^live_set tracks (\d+)$/.exec(p);
      if (m) return tracks[Number(m[1])] ? tracks[Number(m[1])].id : null;
      m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      if (m) {
        const t = tracks[Number(m[1])];
        return t && t.clips[Number(m[2])] ? t.clips[Number(m[2])].id : null;
      }
      return null;
    },
    getCount(p, child) {
      let m = /^live_set tracks (\d+)$/.exec(p);
      if (p === 'live_set' && child === 'tracks') return tracks.length;
      if (m && child === 'arrangement_clips') return tracks[Number(m[1])].clips.length;
      return 0;
    },
    getNumber(p, prop) {
      let m = /^live_set tracks (\d+)$/.exec(p);
      if (m) {
        const t = tracks[Number(m[1])];
        if (prop === 'has_midi_input') return t.midi === false ? 0 : 1;
        return 0;
      }
      m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      if (m) {
        const c = tracks[Number(m[1])].clips[Number(m[2])];
        if (!c.meta) {
          c.meta = {
            is_midi_clip: 1, muted: 0, start_time: c.start, end_time: c.end,
            start_marker: 0, end_marker: c.end - c.start, looping: 0, loop_start: 0, loop_end: c.end - c.start,
          };
        }
        return c.meta[prop] !== undefined ? c.meta[prop] : 0;
      }
      return 0;
    },
    getString(p, prop) {
      const m = /^live_set tracks (\d+)$/.exec(p);
      if (m && prop === 'name') return tracks[Number(m[1])].name || '';
      return '';
    },
    getNotes(p) {
      const m = /^live_set tracks (\d+) arrangement_clips (\d+)$/.exec(p);
      const c = m ? tracks[Number(m[1])].clips[Number(m[2])] : null;
      calls++;
      if (!c) return [];
      const src = c.rawNotes || c.notes;
      if (mode === 'reuse') return src;
      if (mode === 'fresh') {
        if (c.vmCopy) return c.vmCopy();
        const out = new Array(src.length);
        for (let i = 0; i < src.length; i++) out[i] = Object.assign({}, src[i]);
        return out;
      }
      if (mode === 'jsonParse') {
        const t0 = performance.now();
        const out = c.vmParse ? c.vmParse() : JSON.parse(c.notesJson).notes;
        parseMs += performance.now() - t0;
        return out;
      }
      return src;
    },
    stats() { return { calls, parseMs }; },
  };
}

function makeFullGateway(trackDefs, mode) {
  // trackDefs: [{id,name,midi,clips:[{id,start,end,notes:[raw],json}]}]
  const tracks = trackDefs.map((t, idx) => ({
    id: t.id, name: t.name || ('Track ' + (idx + 1)), midi: t.midi !== false,
    clips: (t.clips || []).map((c) => ({
      id: c.id,
      meta: {
        is_midi_clip: 1, muted: 0, start_time: c.start, end_time: c.end,
        start_marker: 0, end_marker: c.end - c.start, looping: 0, loop_start: 0, loop_end: c.end - c.start,
      },
      rawNotes: c.notes,
      notesJson: JSON.stringify({ notes: c.notes }),
      vmCopy: c.vmCopy,
      vmParse: c.vmParse,
    })),
  }));
  const gw = makeNoteGateway(tracks, mode);
  return gw;
}

// ---------- 1. ScoreSync._readClipNotes ----------
function benchScoreNotes(ctx) {
  const ScoreSync = ctx.ScoreSync;
  const result = {};
  const variants = [
    ['16+16', 16], ['2500+2500', 2500], ['25000+25000', 25000],
  ];
  for (const [label, n] of variants) {
    result[label] = {};
    for (const mode of ['reuse', 'fresh', 'jsonParse']) {
      const tracks = [{
        id: 101, name: 'Piano', midi: false, clips: [],
      }, {
        id: 201, name: 'LH', clips: [{
          id: 501, start: 0, end: n / 4 + 1,
          notes: ctx.__bench.gen(n, 40, 4),
        }],
      }, {
        id: 202, name: 'RH', clips: [{
          id: 502, start: 0, end: n / 4 + 1,
          notes: ctx.__bench.gen(n, 64, 4),
        }],
      }];
      for (const t of tracks) {
        for (const c of t.clips) {
          const raw = c.notes;
          c.notesJson = ctx.__bench.stringify(raw);
          c.vmCopy = () => ctx.__bench.copy(raw);
          c.vmParse = () => ctx.__bench.parse(c.notesJson);
        }
      }
      // fresh/jsonParse 模式每轮由 gateway 重新构造对象；reuse 复用同一数组。
      const gw = makeNoteGateway(tracks.map((t) => ({ ...t })), mode === 'reuse' ? 'reuse' : mode);
      // tracks[0] 是弹奏轨（own = 'live_set tracks 0'），roles 绑定 201/202。
      const sync = new ScoreSync(gw, { roles: { '201': 'left', '202': 'right' }, maxNotesReadsPerRound: 2 });
      // 初始化读取两片段（强制）
      let res = null;
      for (let i = 0; i < 10; i++) {
        res = sync.sync(1000 + i * 10, { playing: false, currentBeat: 0 });
        if (res.complete) break;
      }
      const track = sync._trackCache.get('201');
      const clipA = track.clips[0];
      const clipB = sync._trackCache.get('202').clips[0];
      const initialNotesChanged = sync.counters.notesChanged;
      const stats = () => ({ notesReads: 0, forcedReads: 0, pollReads: 0, notesChanged: 0, notesMs: 0, slowestNotesReadMs: 0 });
      const taskA = { clip: clipA, track, forced: false };
      const taskB = { clip: clipB, track: sync._trackCache.get('202'), forced: false };
      let now = 5000;
      let warmChanged = 0;
      for (let w = 0; w < WARMUP; w++) {
        const cs = stats(); now += 1000;
        sync._readClipNotes(taskA, now, cs);
        sync._readClipNotes(taskB, now, cs);
        warmChanged += cs.notesChanged;
      }
      gw.stats().calls = 0; gw.stats().parseMs = 0;
      const samples = [];
      let roundChanged = 0;
      let readNotes = 0;
      for (let r = 0; r < ROUNDS; r++) {
        const cs = stats(); now += 1000;
        const t0 = performance.now();
        sync._readClipNotes(taskA, now, cs);
        sync._readClipNotes(taskB, now, cs);
        samples.push(performance.now() - t0);
        roundChanged += cs.notesChanged;
        readNotes += 2;
      }
      const gs = gw.stats();
      result[label][mode] = {
        perRoundMs: summarize(samples, 3),
        warmupChanged: warmChanged,
        measuredRounds: ROUNDS,
        changedInMeasuredRounds: roundChanged,
        readsInMeasuredRounds: readNotes,
        initialNotesChanged,
        gatewayParseMsTotal: round(gs.parseMs, 3),
        gatewayParseMsPerRound: round(gs.parseMs / ROUNDS, 3),
      };
    }
  }
  // 真实编辑必须仍被发现：改 25000+25000 中第二个片段一个音高
  {
    const n = 25000;
    const tracks = [
      { id: 101, name: 'Piano', midi: false, clips: [] },
      { id: 201, name: 'LH', clips: [{ id: 501, start: 0, end: n / 4 + 1, notes: ctx.__bench.gen(n, 40, 4) }] },
      { id: 202, name: 'RH', clips: [{ id: 502, start: 0, end: n / 4 + 1, notes: ctx.__bench.gen(n, 64, 4) }] },
    ];
    for (const t of tracks) {
      for (const c of t.clips) {
        const raw = c.notes;
        c.notesJson = ctx.__bench.stringify(raw);
        c.vmCopy = () => ctx.__bench.copy(raw);
        c.vmParse = () => ctx.__bench.parse(c.notesJson);
      }
    }
    const gw = makeNoteGateway(tracks, 'fresh');
    const sync = new ctx.ScoreSync(gw, { roles: { '201': 'left', '202': 'right' }, maxNotesReadsPerRound: 2 });
    for (let i = 0; i < 10; i++) {
      const r = sync.sync(1000 + i * 10, { playing: false, currentBeat: 0 });
      if (r.complete) break;
    }
    const tA = sync._trackCache.get('201');
    const tB = sync._trackCache.get('202');
    const before = sync.counters.notesChanged;
    tracks[2].clips[0].notes[123].pitch = 99;
    const cs = { notesReads: 0, forcedReads: 0, pollReads: 0, notesChanged: 0, notesMs: 0, slowestNotesReadMs: 0 };
    const t0 = performance.now();
    sync._readClipNotes({ clip: tA.clips[0], track: tA, forced: false }, 6000, cs);
    sync._readClipNotes({ clip: tB.clips[0], track: tB, forced: false }, 6000, cs);
    const ms = performance.now() - t0;
    result.editDetection = {
      noteCountPerClip: n,
      changedInEditRound: cs.notesChanged,
      changedBefore: before,
      roundMs: round(ms, 3),
      detected: cs.notesChanged === 1,
    };
  }
  return result;
}

// ---------- 2. 完整同步 ----------
function makeLongTracks(nPerClip) {
  const defs = [
    { id: 101, name: 'Piano', midi: false, clips: [] },
    { id: 201, name: 'LH', clips: [{ id: 501, start: 0, end: nPerClip / 4 + 1, notes: genNotes(nPerClip, 40, 4) }] },
    { id: 202, name: 'RH', clips: [{ id: 502, start: 0, end: nPerClip / 4 + 1, notes: genNotes(nPerClip, 64, 4) }] },
  ];
  for (let i = 0; i < 14; i++) {
    defs.push({ id: 300 + i, name: 'Other ' + i, midi: false, clips: [] });
  }
  return defs;
}
function makeSmallClipTracks() {
  const defs = [
    { id: 101, name: 'Piano', midi: false, clips: [] },
    { id: 201, name: 'LH', clips: [] },
    { id: 202, name: 'RH', clips: [] },
  ];
  for (let t = 1; t <= 2; t++) {
    for (let c = 0; c < 100; c++) {
      const notes = genNotes(10, t === 1 ? 40 : 64, 4).map((n, i) => Object.assign({}, n, { start_time: c * 4 + i / 4 }));
      defs[t].clips.push({ id: 5000 + t * 100 + c, start: c * 4, end: c * 4 + 4, notes });
    }
  }
  for (let i = 0; i < 14; i++) defs.push({ id: 300 + i, name: 'Other ' + i, midi: false, clips: [] });
  return defs;
}
function benchFullSync(ctx) {
  const out = {};
  const scenarios = [
    ['M-2x25k', makeLongTracks(25000), 24],
    ['small-2x100clips', makeSmallClipTracks(), 24],
  ];
  for (const [name, defs, rounds] of scenarios) {
    for (const mode of ['fresh', 'jsonParse']) {
      // 在 VM 内生成/解析音符，避免跨 realm 开销。
      const localDefs = defs.map((t) => ({
        ...t,
        clips: (t.clips || []).map((c) => {
          const raw = ctx.__bench.gen(c.notes.length, 0, 1);
          for (let i = 0; i < c.notes.length; i++) {
            raw[i].pitch = c.notes[i].pitch;
            raw[i].start_time = c.notes[i].start_time;
            raw[i].duration = c.notes[i].duration;
            raw[i].velocity = c.notes[i].velocity;
            raw[i].mute = c.notes[i].mute;
          }
          const json = ctx.__bench.stringify(raw);
          return { id: c.id, start: c.start, end: c.end, notes: raw, vmCopy: () => ctx.__bench.copy(raw), vmParse: () => ctx.__bench.parse(json) };
        }),
      }));
      const gw = makeFullGateway(localDefs, mode);
      const sync = new ctx.ScoreSync(gw, {
        roles: { '201': 'left', '202': 'right' }, activePollMs: 300, normalPollMs: 1900,
        retryMs: 300, metaDebounceMs: 300, previewBeats: 8, pastBeats: 1,
      });
      let now = 1000;
      let warm = 0;
      let res = null;
      // 初始强制读取，直到完整发布
      for (let i = 0; i < 40 && warm < 200; i++) {
        res = sync.sync(now, { playing: false, currentBeat: 0, budgetMs: SCORE_BUDGET_MS });
        warm++;
        if (res.complete && sync.version > 0) break;
      }
      const c0 = JSON.parse(JSON.stringify(sync.counters));
      const samples = [];
      let notesReads = 0;
      let metaReads = 0;
      let broadcasts = 0;
      let publishes = 0;
      let completeCount = 0;
      let budgetExhaustedRounds = 0;
      let lastPendingPolls = 0;
      let versionStart = sync.version;
      for (let r = 0; r < rounds; r++) {
        now += 180;
        const beat = 100 + (r + 1) * 0.36;
        const t0 = performance.now();
        const rr = sync.sync(now, {
          playing: true, currentBeat: beat, previewBeats: 8, pastBeats: 1,
          callIntervalMs: 180, budgetMs: SCORE_BUDGET_MS,
        });
        samples.push(performance.now() - t0);
        notesReads += rr.stats.notesReads;
        metaReads += rr.stats.metaReads;
        publishes += rr.stats.publishes || 0;
        if (rr.stats.budgetExhausted) budgetExhaustedRounds++;
        lastPendingPolls = rr.stats.pollsPending || 0;
        if (rr.stateChanged) broadcasts++;
        if (rr.complete) completeCount++;
      }
      const c1 = sync.counters;
      out[name + '|' + mode] = {
        scoreBudgetMs: SCORE_BUDGET_MS,
        perSyncMs: summarize(samples, 3),
        warmupSyncs: warm,
        steadyRounds: rounds,
        steadyNotesReads: notesReads,
        steadyMetaReads: metaReads,
        steadyPublishes: publishes,
        steadyBudgetExhaustedRounds: budgetExhaustedRounds,
        finalPollsPending: lastPendingPolls,
        steadyStateBroadcasts: broadcasts,
        completeRounds: completeCount,
        versionStart,
        versionEnd: sync.version,
        countersDelta: {
          notesReads: c1.notesReads - c0.notesReads,
          notesChanged: c1.notesChanged - c0.notesChanged,
          publishes: c1.publishes - c0.publishes,
          statePublishes: c1.statePublishes - c0.statePublishes,
          metaReads: c1.metaReads - c0.metaReads,
        },
      };
    }
  }
  return out;
}

// ---------- 3. 心跳（真实时钟） ----------
function makeHeartbeatEnv(bundlePath, opts) {
  // v0.2/新版都用同一测试环境；notes 预先生成后由 makeEnv 规范化。
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 6400, notes: genNotes(opts.notesPerClip, 40, 4) }] },
      { id: 202, name: 'RH', clips: [{ id: 502, start_time: 0, end_time: 6400, notes: genNotes(opts.notesPerClip, 64, 4) }] },
      ...Array.from({ length: 14 }, (_, i) => ({ id: 300 + i, name: 'Other ' + i, midi: false })),
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    bundlePath,
  });
  // 宿主返回的 JSON 字符串缓存：真实 Live 不会为每次读取重新序列化，但边界解析仍在。
  const jsonCache = new Map();
  const proto = env.context.LiveAPI.prototype;
  const origCall = proto.call;
  proto.call = function (fn) {
    if (fn !== 'get_notes_extended') return origCall.apply(this, arguments);
    const cl = this._clip();
    if (!cl) return origCall.apply(this, arguments);
    if (!jsonCache.has(cl.id)) jsonCache.set(cl.id, origCall.call(this, fn));
    return jsonCache.get(cl.id);
  };
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  // 等待首次完整同步与索引构建（假时钟推进）
  for (let i = 0; i < 60 && env.context.engine.scoreVersion < 1; i++) env.tick(20);
  for (let i = 0; i < 10; i++) env.tick(20);
  return env;
}

function benchHeartbeat(bundlePath) {
  const env = makeHeartbeatEnv(bundlePath, { notesPerClip: 25000 });
  const ctx = env.context;
  const result = { setup: {} };
  result.setup.indexTargets = ctx.engine.index.counts ? ctx.engine.index.counts.targets : 0;
  result.setup.scoreVersion = ctx.engine.scoreVersion;
  result.setup.initialMaxScoreMs = ctx.scoreStats.maxMs;
  result.setup.initialNotesReads = env.noteCalls;
  ctx.cmd('set', 'demoOn', 1);
  env.play(0);
  env.values.current_song_time = 100;
  // 真实流逝时钟：在单次 bang 执行期间 Date.now 也必须前进，预算才可能生效。
  // 基准从 setup 的模拟时钟末端接续，避免 transport/lease 被人为跳变。
  const realBase = env.clock.now;
  const perfBase = performance.now();
  ctx.Date.now = () => realBase + (performance.now() - perfBase);
  env.clock.now = realBase;

  const tickSamples = [];
  const syncSamples = [];
  const tickRecords = [];
  const syncRecords = [];
  const bangRecords = [];
  const origTick = ctx.engine.tick;
  let tickCount = 0;
  ctx.engine.tick = function (tr) {
    const a = performance.now();
    const r = origTick.call(this, tr);
    tickSamples.push(performance.now() - a);
    tickRecords.push({ t: a - start, v: performance.now() - a });
    tickCount++;
    return r;
  };
  let syncCalls = 0;
  const origPublish = ctx.publishScoreNow;
  ctx.publishScoreNow = function (now) {
    const a = performance.now();
    const r = origPublish.call(this, now);
    syncSamples.push(performance.now() - a);
    syncRecords.push({ t: a - start, v: performance.now() - a });
    syncCalls++;
    return r;
  };
  const origMaybe = ctx.maybeSyncScores;
  let maybeCalls = 0;
  ctx.maybeSyncScores = function (now) { maybeCalls++; return origMaybe.call(this, now); };

  const bytesBefore = env.out[0].length;
  const start = performance.now();
  let steadySchedulerGaps = 0;
  const gapsBeforeLoop = ctx.engine.scheduler.stats.gaps || 0;
  let nextDue = 0;
  let lastBangClock = null;
  let maxBeat = env.values.current_song_time;
  while (true) {
    const el = performance.now() - start;
    if (el >= HEARTBEAT_MS) break;
    const wait = nextDue - (performance.now() - start);
    if (wait > 1.5) sleepSync(wait - 0.8);
    while (performance.now() - start < nextDue) { /* spin */ }
    const wall = performance.now();
    const elapsed = wall - start;
    if (lastBangClock !== null) {
      const dt = elapsed - lastBangClock;
      env.clock.now = realBase + elapsed;
      if (env.values.is_playing) {
        const adv = dt * env.values.tempo / 60000;
        env.values.current_song_time += adv;
        if (env.values.current_song_time > maxBeat) maxBeat = env.values.current_song_time;
      }
      bangRecords.push({ t: elapsed, dt });
    }
    lastBangClock = elapsed;
    env.clock.now = realBase + elapsed;
    const gapsBeforeBang = ctx.engine.scheduler.stats.gaps || 0;
    ctx.bang();
    if (elapsed >= HEARTBEAT_WARMUP_MS) {
      steadySchedulerGaps += (ctx.engine.scheduler.stats.gaps || 0) - gapsBeforeBang;
    }
    nextDue += 5;
    if (nextDue < performance.now() - start) nextDue = performance.now() - start; // 跳过错过的 tick 相位
  }
  const bytes = env.out[0].slice(bytesBefore);
  let noteOns = 0;
  let noteOffs = 0;
  for (let i = 0; i + 2 < bytes.length; i += 3) {
    const st = bytes[i] & 0xf0;
    if (st === 0x90 && bytes[i + 2] > 0) noteOns++;
    else if (st === 0x80 || (st === 0x90 && bytes[i + 2] === 0)) noteOffs++;
  }
  const steadyBangs = bangRecords.filter((r) => r.t >= HEARTBEAT_WARMUP_MS).map((r) => r.dt);
  const steadySyncs = syncRecords.filter((r) => r.t >= HEARTBEAT_WARMUP_MS).map((r) => r.v);
  const steadyTicks = tickRecords.filter((r) => r.t >= HEARTBEAT_WARMUP_MS).map((r) => r.v);
  result.durationMs = HEARTBEAT_MS;
  result.warmupMs = HEARTBEAT_WARMUP_MS;
  result.bangIntervalMs = summarize(steadyBangs, 3);
  result.bangIntervalsOver100ms = steadyBangs.filter((v) => v > 100).length;
  result.bangIntervalsOver50ms = steadyBangs.filter((v) => v > 50).length;
  result.bangCount = bangRecords.length + 1;
  result.steadyBangCount = steadyBangs.length;
  result.engineTicks = tickCount;
  result.engineTickMs = summarize(steadyTicks, 4);
  result.syncCalls = syncCalls;
  result.syncMs = summarize(steadySyncs, 3);
  result.syncCallsTotal = syncSamples.length;
  result.allBangIntervalsOver100ms = bangRecords.filter((r) => r.dt > 100).length;
  result.allSyncMs = summarize(syncSamples, 3);
  result.heartbeatMaybeSyncCalls = maybeCalls;
  result.schedulerGaps = steadySchedulerGaps;
  result.schedulerGapsAll = (ctx.engine.scheduler.stats.gaps || 0) - gapsBeforeLoop;
  result.noteOnsEmitted = noteOns;
  result.noteOffsEmitted = noteOffs;
  result.midiBytes = bytes.length;
  result.songBeatsAdvance = round(maxBeat - 100, 3);
  result.transportReads = ctx.transportReads;
  result.scoreStats = JSON.parse(JSON.stringify(ctx.scoreStats));
  result.uiFramesSent = ctx.diagStats.uiFrames;
  return result;
}

// ---------- 3b. 真实改谱心跳（P0-02） ----------
function benchEditPath(bundlePath) {
  const env = makeEnv({
    tracks: makeLongTracks(25000).map((t) => ({
      ...t,
      clips: (t.clips || []).map((c) => ({
        ...c,
        notes: c.notes.map((n) => ({ ...n })),
      })),
    })),
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    bundlePath,
  });
  const ctx = env.context;
  const realBase = env.clock.now;
  const perfBase = performance.now();
  ctx.Date.now = () => realBase + (performance.now() - perfBase);
  let nextDue = performance.now();
  let beat = 0;
  let lastBeatPerf = performance.now();
  const perfT0 = perfBase;
  function tickOnce(rec) {
    const wait = nextDue - performance.now();
    if (wait > 1.5) sleepSync(wait - 0.8);
    while (performance.now() < nextDue) { /* spin */ }
    const now = performance.now();
    if (env.values.is_playing) {
      beat += (now - lastBeatPerf) * env.values.tempo / 60000;
      env.values.current_song_time = beat;
    }
    lastBeatPerf = now;
    env.clock.now = realBase + (now - perfT0);
    const t = performance.now();
    ctx.bang();
    const dt = performance.now() - t;
    if (rec) {
      rec.bangMs.push(round(dt, 3));
      if (dt > rec.maxBangMs) rec.maxBangMs = dt;
      if (dt > 20) rec.slowBangCount++;
    }
    nextDue += 5;
    if (nextDue < performance.now()) nextDue = performance.now();
  }
  function pumpFor(ms, stop) {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      if (stop && stop()) return true;
      tickOnce(null);
    }
    return false;
  }
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  pumpFor(3000, () => ctx.engine.scoreVersion >= 1);
  pumpFor(300);
  let lastPublishMs = 0;
  const origPublish = ctx.publishScoreNow;
  ctx.publishScoreNow = function () {
    const a = performance.now();
    const r = origPublish.apply(this, arguments);
    lastPublishMs = performance.now() - a;
    return r;
  };
  let lastReconcileMs = 0;
  if (ctx.roleBook && typeof ctx.roleBook.reconcile === 'function') {
    const origReconcile = ctx.roleBook.reconcile;
    ctx.roleBook.reconcile = function () {
      const a = performance.now();
      const r = origReconcile.apply(this, arguments);
      lastReconcileMs = performance.now() - a;
      return r;
    };
  }
  ctx.cmd('set', 'demoOn', 1);
  env.play(0);
  beat = 100;
  lastBeatPerf = performance.now();
  env.values.current_song_time = 100;
  pumpFor(1000);

  const result = {
    notesPerClip: 25000,
    setupTargets: ctx.engine.index.counts ? ctx.engine.index.counts.targets : 0,
    setupScoreVersion: ctx.engine.scoreVersion,
    trials: [],
  };
  for (let trial = 0; trial < 3; trial++) {
    const clip = env.clip(trial % 2 === 0 ? '201' : '202', 0);
    const note = clip.notes[trial % 3];
    note.pitch = (note.pitch % 24 < 23 ? note.pitch + 1 : note.pitch - 1);
    const rec = {
      target: (trial % 2 === 0 ? '201' : '202') + '/0',
      bangMs: [], maxBangMs: 0, slowBangCount: 0,
      detected: false, detectMs: null, publishMs: null,
      roleRefreshRunsDelta: null, roleRefreshMs: null, gapDelta: null,
    };
    const gapBefore = ctx.engine.scheduler.stats.gaps || 0;
    const versionBefore = ctx.engine.scoreVersion;
    const runsBefore = ctx.roleRefreshRuns;
    const editAt = performance.now();
    let detectWall = null;
    let broke = false;
    while (performance.now() - editAt < 1500) {
      tickOnce(rec);
      if (!rec.detected && ctx.engine.scoreVersion > versionBefore) {
        rec.detected = true;
        detectWall = performance.now();
        rec.detectMs = round(detectWall - editAt, 3);
        rec.publishMs = round(lastPublishMs, 3);
      }
      if (rec.detected) {
        if (runsBefore === undefined) { broke = true; break; }
        if ((ctx.roleRefreshRuns || 0) > runsBefore) {
          rec.roleRefreshMs = round(lastReconcileMs, 3);
          broke = true;
          break;
        }
        if (performance.now() - detectWall > 200) break;
      }
    }
    if (!broke && performance.now() - editAt >= 1500) {
      // 超时也记录
    }
    rec.roleRefreshRunsDelta = runsBefore === undefined ? null : (ctx.roleRefreshRuns || 0) - runsBefore;
    rec.gapDelta = (ctx.engine.scheduler.stats.gaps || 0) - gapBefore;
    rec.scoreVersionDelta = ctx.engine.scoreVersion - versionBefore;
    rec.maxBangMs = round(rec.maxBangMs, 3);
    result.trials.push(rec);
    pumpFor(350);
  }
  result.mode = ctx.roleRefreshRuns === undefined ? 'immediate' : 'deferred-fingerprint';
  result.allTrialsDetected = result.trials.every((t) => t.detected);
  result.totalGapDelta = result.trials.reduce((n, t) => n + (t.gapDelta || 0), 0);
  result.maxBangMs = round(Math.max(...result.trials.map((t) => t.maxBangMs)), 3);
  return result;
}

// ---------- 3c. 临近演奏音符编辑（P0-03）：假时钟精确控制读取耗时，记录实际 MIDI ----------
function midiEventsFromBytes(bytes) {
  const out = [];
  for (let i = 0; i + 2 < bytes.length; i += 3) {
    const type = bytes[i] & 0xf0;
    const pitch = bytes[i + 1];
    const velocity = bytes[i + 2];
    if (type === 0x90 && velocity > 0) out.push({ type: 'on', pitch, velocity });
    else if (type === 0x80 || (type === 0x90 && velocity === 0)) out.push({ type: 'off', pitch });
  }
  return out;
}

function makeUpcomingEnv(bundlePath, onsetBeat) {
  const env = makeEnv({
    bundlePath,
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

function upcomingEditKind(name, apply, expected) {
  return { name, apply, expected };
}

function runUpcomingEditCase(bundlePath, delayMs, kind) {
  const { env, ctx } = makeUpcomingEnv(bundlePath, 0.8);
  env.clearBytes();
  env.values.is_playing = 1;
  env.values.current_song_time = 0.7;
  env.run(40, 5); // 0.70 → 0.78
  const clip = env.clip(201, 0);
  kind.apply(clip.notes[0], clip);
  const cache = ctx.scoreSync && ctx.scoreSync._trackCache && ctx.scoreSync._trackCache.get('201');
  if (cache && cache.clips[0]) cache.clips[0].lastSuccessMs = 0;
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += delayMs; return origGetNotes(path); };
  const versionBefore = ctx.engine.scoreVersion;
  ctx.lastScoreBatchAt = env.clock.now - 1000;
  env.run(5, 5); // 0.79 拍开始同步并完成读取
  const versionAfterSync = ctx.engine.scoreVersion;
  const deferred = !!ctx.pendingScoreResult && versionAfterSync === versionBefore;
  const events = [];
  const ticks = kind.name === 'onset' ? 20 : 30;
  for (let i = 0; i < ticks; i++) {
    env.clock.now += 5;
    env.values.current_song_time += 5 * 120 / 60000;
    const before = env.out[0].length;
    ctx.bang();
    const evs = midiEventsFromBytes(env.out[0].slice(before));
    if (evs.length) events.push({ beat: round(env.values.current_song_time, 4), events: evs });
  }
  const noteOnEvents = [];
  for (const e of events) {
    for (const ev of e.events) if (ev.type === 'on') noteOnEvents.push({ pitch: ev.pitch, velocity: ev.velocity, beat: e.beat });
  }
  let correct = ctx.engine.scoreVersion > versionBefore;
  if (kind.expected === null) {
    correct = correct && noteOnEvents.length === 0;
  } else {
    correct = correct && noteOnEvents.length === 1 && noteOnEvents[0].pitch === kind.expected;
    if (kind.expectedBeat !== undefined) correct = correct && Math.abs(noteOnEvents[0].beat - kind.expectedBeat) < 1e-9;
    if (kind.name === 'pitch') {
      correct = correct && events.some((e) => e.events.some((ev) => ev.type === 'off' && ev.pitch === 67));
      correct = correct && !events.some((e) => e.events.some((ev) => ev.pitch === 60));
    }
  }
  return {
    edit: kind.name,
    readDelayMs: delayMs,
    deferred,
    detected: ctx.engine.scoreVersion > versionBefore,
    engineVersionBefore: versionBefore,
    engineVersionAfterSync: versionAfterSync,
    engineVersionAfter: ctx.engine.scoreVersion,
    midiNoteOns: noteOnEvents,
    midiNoteOffs: events.flatMap((e) => e.events.filter((ev) => ev.type === 'off').map((ev) => ({ pitch: ev.pitch, beat: e.beat }))),
    midiEvents: events,
    correct,
  };
}

function runCrossingOnsetMuteCase(bundlePath) {
  const { env, ctx } = makeUpcomingEnv(bundlePath, 0.82);
  env.clearBytes();
  const startWall = env.clock.now;
  ctx.scoreNextBatchAt = 1e15; // 50ms 静音后直到 380ms 才开始同步
  if ('scoreFollowup' in ctx) ctx.scoreFollowup = false;
  env.values.is_playing = 1;
  env.values.current_song_time = 0;
  env.run(50, 5);
  env.clip(201, 0).notes[0].mute = 1;
  env.run(325, 5);
  const gw = ctx.gateway;
  const origGetNotes = gw.getNotes.bind(gw);
  gw.getNotes = (path) => { env.clock.now += 26; return origGetNotes(path); };
  const cache = ctx.scoreSync && ctx.scoreSync._trackCache && ctx.scoreSync._trackCache.get('201');
  if (cache && cache.clips[0]) cache.clips[0].lastSuccessMs = 0;
  const syncVersionBefore = ctx.scoreSync.version;
  const engineVersionBefore = ctx.engine.scoreVersion;
  ctx.scoreNextBatchAt = 0;
  ctx.lastScoreBatchAt = env.clock.now - 1000;
  env.run(5, 5); // 380ms 开始同步，读取 26ms，406ms 取得完整新快照
  const after380 = {
    wallMs: round(env.clock.now - startWall, 3),
    scoreSyncVersionAdvanced: ctx.scoreSync.version > syncVersionBefore,
    deferred: !!ctx.pendingScoreResult && ctx.engine.scoreVersion === engineVersionBefore,
  };
  const tickAt = (ms) => {
    env.clock.now = startWall + ms;
    env.values.current_song_time = ms * 120 / 60000;
    env.clearBytes();
    ctx.bang();
    return midiEventsFromBytes(env.bytes());
  };
  const at410 = tickAt(410);
  const at415 = tickAt(415);
  const events = [
    ...at410.map((e) => ({ wallMs: 410, ...e })),
    ...at415.map((e) => ({ wallMs: 415, ...e })),
  ];
  const noteOnAt410 = at410.some((e) => e.type === 'on' && e.pitch === 60);
  return {
    scenario: '0.82 拍起音、50ms 静音、380ms 开始同步、读取 26ms、410ms/415ms 心跳',
    after380,
    midiAt410ms: at410,
    midiAt415ms: at415,
    midiEvents: events,
    correct: !noteOnAt410 && events.length === 0,
  };
}

function benchUpcomingEdit(bundlePath) {
  const kinds = [
    upcomingEditKind('pitch', (n) => { n.pitch = 67; }, 67),
    upcomingEditKind('mute', (n) => { n.mute = 1; }, null),
    upcomingEditKind('delete', (n, clip) => { clip.notes.splice(0, 1); }, null),
    Object.assign(upcomingEditKind('onset', (n) => { n.start_time = 0.9; }, 60), { expectedBeat: 0.9 }),
  ];
  const result = {
    clock: 'fake (Date.now advances by simulated read delay / 5ms heartbeat; byte output is real core outlet stream)',
    scene: '120 BPM，示范开，原 MIDI 60 在 0.8 拍起音；0.78 拍编辑，0.79 拍开始同步',
    cases: [],
    crossingOnsetMute: null,
  };
  for (const delayMs of [24, 25, 26, 30]) {
    for (const kind of kinds) {
      result.cases.push(runUpcomingEditCase(bundlePath, delayMs, kind));
    }
  }
  result.crossingOnsetMute = runCrossingOnsetMuteCase(bundlePath);
  result.allCasesCorrect = result.cases.every((c) => c.correct) && result.crossingOnsetMute.correct;
  return result;
}

// ---------- 3d. 最坏轮询延迟（P1-04）：假时钟 5/20ms 心跳口径 ----------
function runStopped8Polling(bundlePath, readDelayMs) {
  const clips201 = [];
  const clips202 = [];
  for (let i = 0; i < 4; i++) {
    clips201.push({ id: 510 + i, start_time: 0, end_time: 100, notes: [{ note_id: i + 1, pitch: 48 + i, start_time: 0.1, duration: 0.2, velocity: 90, mute: 0 }] });
    clips202.push({ id: 520 + i, start_time: 0, end_time: 100, notes: [{ note_id: i + 1, pitch: 64 + i, start_time: 0.1, duration: 0.2, velocity: 90, mute: 0 }] });
  }
  const env = makeEnv({
    bundlePath,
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
  gw.getNotes = (p) => { env.clock.now += readDelayMs; return origGetNotes(p); };
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
  let ready = false;
  for (let i = 0; i < 200; i++) {
    env.run(20, 20);
    const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
    if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)
        && tracks.some((t) => t.role === 'right' && (t.clips || []).length > 0)) { ready = true; break; }
  }
  env.run(300, 20);
  for (let guard = 0; guard < 400; guard++) {
    const before = env.calls.noteByClip[523] || 0;
    env.run(20, 20);
    if ((env.calls.noteByClip[523] || 0) > before) break;
  }
  env.tick(1);
  const readsBefore = Object.assign({}, env.calls.noteByClip);
  const v0 = ctx.engine.scoreVersion;
  env.clip(202, 3).notes[0].pitch = 70;
  const started = env.clock.now;
  let elapsed = null;
  let sawFast = false;
  let sawRestored = false;
  for (let i = 0; i < 800; i++) {
    const step = ctx.timerMs > 0 ? ctx.timerMs : 20;
    env.clock.now += step;
    ctx.bang();
    if (ctx.timerMs === 5) sawFast = true;
    if (sawFast && ctx.timerMs === 20) sawRestored = true;
    if (ctx.engine.scoreVersion > v0) { elapsed = env.clock.now - started; break; }
  }
  let allReread = true;
  for (const id of [510, 511, 512, 513, 520, 521, 522, 523]) {
    if ((env.calls.noteByClip[id] || 0) <= (readsBefore[id] || 0)) allReread = false;
  }
  return {
    scene: `两条轨道共 8 片段，每个读取 ${readDelayMs}ms，停播关窗，目标（批尾片段 523）刚读完 1ms 后编辑`,
    ready,
    elapsedMs: elapsed === null ? null : round(elapsed, 3),
    within2000: elapsed !== null && elapsed <= 2000,
    saw5msDrainHeartbeat: sawFast,
    restored20msIdleHeartbeat: sawRestored,
    allEightClipsReread: allReread,
    timerMsAfter: ctx.timerMs,
    noteReadsAfterEdit: Object.fromEntries([510, 511, 512, 513, 520, 521, 522, 523].map((id) => [id, env.calls.noteByClip[id] || 0])),
  };
}

function runSingleClipDynamic(bundlePath, opts) {
  const env = makeEnv({
    bundlePath,
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 500, end_time: 508, notes: [
        { note_id: 1, pitch: 60, start_time: 500.1, duration: 0.2, velocity: 90, mute: 0 },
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
  let tickNo = 0;
  const step = () => {
    let dt;
    if (opts.playing) dt = opts.jitter && tickNo % 8 === 7 ? 6 : 5;
    else dt = opts.fixed5 ? 5 : (ctx.timerMs > 0 ? ctx.timerMs : 20);
    tickNo++;
    env.clock.now += dt;
    if (opts.playing) env.values.current_song_time += dt * 120 / 60000;
    ctx.bang();
  };
  if (opts.playing) {
    env.play(100);
    for (let elapsed = 0; elapsed < 300;) {
      const before = env.clock.now;
      step();
      elapsed += env.clock.now - before;
    }
  }
  let readFound = false;
  for (let guard = 0; guard < 2500; guard++) {
    const before = env.calls.noteByClip[501] || 0;
    step();
    if ((env.calls.noteByClip[501] || 0) > before) { readFound = true; break; }
  }
  if (!readFound) {
    return {
      scene: opts.label, readAfterMs: opts.readAfter, within2000: false, elapsedMs: null,
      applied: false, readFound: false,
    };
  }
  env.tick(1);
  const versionBefore = ctx.engine.scoreVersion;
  const started = env.clock.now;
  env.clip(201, 0).notes[0].pitch = 61;
  readDelay = opts.readAfter;
  let elapsed = null;
  for (let i = 0; i < 1200; i++) {
    step();
    if (ctx.engine.scoreVersion > versionBefore) {
      elapsed = env.clock.now - started;
      break;
    }
  }
  return {
    scene: opts.label,
    readAfterMs: opts.readAfter,
    jitter: !!opts.jitter,
    driver: opts.playing ? (opts.jitter ? '5ms + every 8th 6ms' : '5ms') : (opts.fixed5 ? 'fixed 5ms' : 'ctx.timerMs'),
    elapsedMs: elapsed === null ? null : round(elapsed, 3),
    within2000: elapsed !== null && elapsed <= 2000,
    applied: ctx.engine.snapshot.tracks[1].clips[0].notes[0].pitch === 61,
    readFound: true,
  };
}

function benchPollingWorst(bundlePath) {
  const result = {
    clock: 'fake (readDelay=7/26ms, 5ms play / 20ms idle metro simulated; byte/engine clock is not Live)',
    targetMs: 2000,
  };
  const baseValues = () => ({ is_playing: 0, current_song_time: 0, tempo: 120 });
  result.stopped8 = runStopped8Polling(bundlePath, 7);
  result.stopped8Read26 = runStopped8Polling(bundlePath, 26);
  {
    const note = (pitch, start) => ({ note_id: 1, pitch, start_time: start, duration: 0.2, velocity: 90, mute: 0 });
    const env = makeEnv({
      bundlePath,
      tracks: [
        { id: 101, name: 'Piano', own: true },
        { id: 201, name: 'LH', clips: [
          { id: 501, start_time: 100, end_time: 200, notes: [note(48, 100.1)] },
          { id: 503, start_time: 500, end_time: 508, notes: [note(52, 500.1)] },
        ] },
        { id: 202, name: 'RH', clips: [{ id: 502, start_time: 100, end_time: 200, notes: [note(64, 100.1)] }] },
      ],
      values: baseValues(),
    });
    const ctx = env.context;
    ctx.init();
    const gw = ctx.gateway;
    const origGetNotes = gw.getNotes.bind(gw);
    gw.getNotes = (p) => { env.clock.now += 7; return origGetNotes(p); };
    ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }, { key: '202', role: 'right' }]));
    let ready = false;
    for (let i = 0; i < 200; i++) {
      env.run(20, 20);
      const tracks = ctx.scoreSync && ctx.scoreSync.snapshot && ctx.scoreSync.snapshot.tracks;
      if (tracks && tracks.some((t) => t.role === 'left' && (t.clips || []).length > 0)
          && tracks.some((t) => t.role === 'right' && (t.clips || []).length > 0)) { ready = true; break; }
    }
    env.run(120, 20);
    env.play(100);
    env.run(300, 5);
    for (let guard = 0; guard < 1000; guard++) {
      const before = env.calls.noteByClip[503] || 0;
      env.run(5, 5);
      if ((env.calls.noteByClip[503] || 0) > before) break;
    }
    env.tick(1);
    const activeBefore = { 501: env.calls.noteByClip[501] || 0, 502: env.calls.noteByClip[502] || 0 };
    const v0 = ctx.engine.scoreVersion;
    const started = env.clock.now;
    env.clip(201, 1).notes[0].pitch = 53;
    let elapsed = null;
    for (let i = 0; i < 1000; i++) {
      env.clock.now += 5;
      env.values.current_song_time += 5 * 120 / 60000;
      ctx.bang();
      if (ctx.engine.scoreVersion > v0) { elapsed = env.clock.now - started; break; }
    }
    result.playing3 = {
      scene: '播放中两条轨道共 3 片段（2 活跃 + 1 远端），每个 7ms，远端刚读完 1ms 后编辑',
      ready,
      elapsedMs: elapsed === null ? null : round(elapsed, 3),
      within2000: elapsed !== null && elapsed <= 2000,
      activeClipReadsStillAdvance: (env.calls.noteByClip[501] || 0) > activeBefore[501] && (env.calls.noteByClip[502] || 0) > activeBefore[502],
      activeReadsAfterEdit: { 501: env.calls.noteByClip[501] || 0, 502: env.calls.noteByClip[502] || 0 },
    };
  }
  result.bothWithin2000 = !!(result.stopped8.within2000 && result.playing3.within2000);
  result.allReadDelayCasesWithin2000 = !!(result.bothWithin2000 && result.stopped8Read26.within2000);
  result.singleClipDynamic = [
    runSingleClipDynamic(bundlePath, { playing: true, jitter: false, readAfter: 7, label: '播放中固定5ms心跳，读取7ms' }),
    runSingleClipDynamic(bundlePath, { playing: true, jitter: true, readAfter: 7, label: '播放中每8次心跳一次6ms抖动，读取7ms' }),
    runSingleClipDynamic(bundlePath, { playing: true, jitter: false, readAfter: 26, label: '播放中固定5ms心跳，读取26ms' }),
    runSingleClipDynamic(bundlePath, { playing: true, jitter: false, readAfter: 60, label: '播放中固定5ms心跳，读取60ms' }),
    runSingleClipDynamic(bundlePath, { playing: false, fixed5: false, readAfter: 60, label: '停播关窗，ctx.timerMs 驱动，读取60ms' }),
    runSingleClipDynamic(bundlePath, { playing: false, fixed5: true, readAfter: 60, label: '停播关窗，固定5ms驱动，读取60ms' }),
  ];
  result.singleClipDynamicAllWithin2000 = result.singleClipDynamic.every((c) => c.within2000);
  return result;
}

// ---------- 4. UI 绘制 ----------
function makeGraphics(size, costUs) {
  const counts = { fill: 0, stroke: 0, text: 0, measure: 0, path: 0, round: 0, redraw: 0 };
  const g = {
    size: size.slice(), autofill: 0, relative_coords: 0, texts: [], _fs: 12,
    sleep(us) { if (costUs > 0) busyWait(us); },
    init() {},
    select_font_face() {},
    set_font_size(n) { this._fs = n; },
    text_measure(s) { counts.measure++; this.sleep(costUs * 0.5); return [String(s).length * this._fs * 0.62, this._fs]; },
    set_source_rgba() {},
    set_line_width() {},
    rectangle() { counts.path++; },
    fill() { counts.fill++; this.sleep(costUs); },
    stroke() { counts.stroke++; this.sleep(costUs); },
    move_to() { counts.path++; },
    line_to() { counts.path++; },
    show_text(s) { counts.text++; this.texts.push(String(s)); this.sleep(costUs * 2); },
    redraw() { counts.redraw++; },
    resetCounts() { for (const k of Object.keys(counts)) counts[k] = 0; },
    counts,
  };
  return g;
}
function connectUi(uiBundlePath, size, costUs) {
  // 纯 UI 回放：帧内容由固定序列预先生成，基线与候选看到完全相同的 ylwin/ylsnap。
  const g = makeGraphics(size, costUs);
  const out = [];
  const clock = { now: 100000 };
  let inPaint = false;
  let realBase = 0;
  const ui = {
    mgraphics: g,
    outlet: (...args) => out.push(args),
    // paint 期间 Date.now 按真实耗时推进（mgraphics 绘制返回耗时口径）；帧间由回放器推进 16ms。
    Date: { now: () => clock.now + (inPaint ? performance.now() - realBase : 0) },
    Math, JSON, Number, String, Array, Object, Set, Map, Boolean, RegExp, isFinite, parseFloat, parseInt, console,
  };
  ui.globalThis = ui;
  vm.createContext(ui);
  vm.runInContext(fs.readFileSync(uiBundlePath, 'utf8'), ui, { filename: path.basename(uiBundlePath) });
  return {
    ui, g, out, clock,
    beginPaint() { realBase = performance.now(); inPaint = true; },
    endPaint() { const dt = performance.now() - realBase; inPaint = false; clock.now += dt; return dt; },
  };
}

function round5(v) { return Math.round(v * 1e5) / 1e5; }

function buildReplayFrames(sc, count) {
  // 与核心 buildWindow 同口径：anchor = floor(beat*4)/4；preview+2；pastBeats = preview*0.25+0.25。
  const targets = [];
  for (let t = 0; t < 2; t++) {
    const base = t === 0 ? 40 : 64;
    for (let i = 0; i < sc.notesPerClip; i++) {
      const onset = i / sc.notesPerBeat;
      targets.push({
        id: 'h' + t + '/' + i, pitch: base + (i % 24), role: t === 0 ? 'left' : 'right',
        velocity: 90, onsetBeat: onset, endBeat: onset + 0.125,
      });
    }
  }
  const index = new TargetIndex(targets);
  const preview = sc.previewBeats + 2;
  const past = sc.previewBeats * 0.25 + 0.25;
  const frames = [];
  let clock = 100000;
  for (let f = 0; f < count; f++) {
    const beat = 100 + f * 0.032;
    const anchor = Math.floor(beat * 4 + 1e-9) / 4;
    const disp = index.queryDisplay(anchor, preview, { enabled: false }, { pastBeats: past });
    const occ = disp.occurrences.map((o) => [
      o.id, o.visualId, o.pitch, round5(o.onsetBeat), round5(o.endBeat), o.role,
      o.velocity, o.isPreviewCopy ? 1 : 0, o.roundIndex, round5(o.baseOnsetBeat), round5(o.baseEndBeat),
    ]);
    const win = {
      id: f + 1, version: 1, anchorBeat: round5(anchor), throughBeat: round5(anchor + preview),
      previewBeats: sc.previewBeats, loopActive: false, loopInfo: null, loopMarkers: [], truncated: false, occurrences: occ,
    };
    const snap = {
      seq: f + 1, t: clock, beat: round5(anchor), bpm: 120, playing: 1, loop: 0, loopStart: 0, loopEnd: 0,
      beatValid: 1, scoreVersion: 1, winId: f + 1, playingTrackName: 'Piano', handMode: 'both',
      demoOn: 0, demoArmed: 0, accompanyOn: 0, feedbackOn: 1, previewBeats: sc.previewBeats, keyboardSize: 49,
      displayMode: 'hands', hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
      livePitches: f % 2 ? [60, 64] : [60], sustains: [], onsets: [], feedbackEpoch: 1, hiddenUnsplit: 0,
      route: { state: 'active', message: '' }, status: { code: 'ok', text: '', action: '' },
      chart: { total: sc.notesPerClip * 2, visible: occ.length }, pendingRoles: 0,
    };
    clock += 16;
    frames.push({ win: JSON.stringify(win), snap: JSON.stringify(snap), blocks: occ.length });
  }
  return frames;
}

function benchUiPaint(bundlePath, uiBundlePath) {
  const out = {};
  const scenarios = [
    { name: 'M-8beat', notesPerBeat: 4, previewBeats: 8, notesPerClip: 25000 },
    { name: 'H-16beat', notesPerBeat: 20, previewBeats: 16, notesPerClip: 25000 },
  ];
  const sizes = [[760, 520], [1120, 780], [1400, 900]];
  for (const sc of scenarios) {
    for (const size of sizes) {
      const key = `${sc.name}|${size[0]}x${size[1]}`;
      out[key] = runUiScenario(uiBundlePath, sc, size, 0);
    }
  }
  // 合成慢画布对照：每次 fill/stroke/show_text 增加 8µs 等待，仅用于验证降级闭环是否存在。
  out['H-16beat|1120x780|canvas8us'] = runUiScenario(uiBundlePath, scenarios[1], [1120, 780], 8);
  return out;
}

function runUiScenario(uiBundlePath, sc, size, costUs) {
  const WARM = 15;
  const frames = buildReplayFrames(sc, WARM + UI_FRAMES);
  const h = connectUi(uiBundlePath, size, costUs);
  h.ui.onresize && h.ui.onresize();
  const samples = [];
  let callsTotal = 0;
  let textCalls = 0;
  let measureCalls = 0;
  let blocksLast = 0;
  let degradeMax = 0;
  let degradeFirst = null;
  let degradeSwitches = 0;
  let degradePrev = 0;
  let firstFrameBlocks = 0;
  for (let f = 0; f < frames.length; f++) {
    // 帧间先推进 16ms（上一帧 endPaint 已把真实绘制耗时并入模拟时钟）。
    if (f > 0) h.clock.now += 16;
    h.ui.ylwin(frames[f].win);
    h.ui.ylsnap(frames[f].snap);
    h.g.resetCounts();
    h.beginPaint();
    const t0 = performance.now();
    h.ui.paint();
    const dt = performance.now() - t0;
    h.endPaint();
    const dgNow = typeof h.ui.uiDegradeLevel === 'number' ? h.ui.uiDegradeLevel : 0;
    if (dgNow !== degradePrev) { degradeSwitches++; degradePrev = dgNow; }
    if (f === 0) firstFrameBlocks = frames[f].blocks;
    if (f < WARM) continue;
    samples.push(dt);
    callsTotal += h.g.counts.fill + h.g.counts.stroke;
    textCalls += h.g.counts.text;
    measureCalls += h.g.counts.measure;
    blocksLast = h.ui.uiLastView ? h.ui.uiLastView.blocks.length : 0;
    const dg = typeof h.ui.uiDegradeLevel === 'number' ? h.ui.uiDegradeLevel : 0;
    if (dg > degradeMax) degradeMax = dg;
    if (degradeFirst === null && dg > 0) degradeFirst = f - WARM + 1;
  }
  return {
    frames: UI_FRAMES,
    visibleBlocksFirst: firstFrameBlocks,
    visibleBlocksLast: blocksLast,
    paintMs: summarize(samples, 3),
    drawCallsPerFrame: UI_FRAMES ? round(callsTotal / UI_FRAMES, 1) : 0,
    textCallsPerFrame: UI_FRAMES ? round(textCalls / UI_FRAMES, 1) : 0,
    textMeasurePerFrame: UI_FRAMES ? round(measureCalls / UI_FRAMES, 1) : 0,
    degradeLevelMax: degradeMax,
    degradeFirstFrame: degradeFirst,
    degradeLevelFinal: degradePrev,
    degradeSwitches: degradeSwitches,
    degradeRecoveries: h.ui.uiPerf ? h.ui.uiPerf.recoveries : 0,
    canvasCostUs: costUs,
  };
}

// ---------- 5. 停播/关窗空闲（E1） ----------
function benchIdle(bundlePath) {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 201, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 80 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 1, velocity: 80 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, tempo: 120 },
    bundlePath,
  });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  for (let i = 0; i < 20; i++) env.tick(20);
  env.clearBytes();
  const before = {
    transportReads: ctx.transportReads, noteCalls: env.noteCalls,
    ylwin: env.messages('ylwin').length, ylsnap: env.messages('ylsnap').length,
    publishes: ctx.scoreSync ? ctx.scoreSync.counters.publishes : 0,
    statePublishes: ctx.scoreSync ? ctx.scoreSync.counters.statePublishes : 0,
  };
  env.clearBytes();
  env.out[1].length = 0;
  env.run(10000, 5);
  return {
    window: 'never opened (no ack lease)',
    transportReads: ctx.transportReads - before.transportReads,
    noteReads: env.noteCalls - before.noteCalls,
    ylwinMessages: env.messages('ylwin').length,
    ylsnapMessages: env.messages('ylsnap').length,
    publishes: ctx.scoreSync ? ctx.scoreSync.counters.publishes - before.publishes : 0,
    statePublishes: ctx.scoreSync ? ctx.scoreSync.counters.statePublishes - before.statePublishes : 0,
    scoreVersion: ctx.engine.scoreVersion,
    scoreStats: JSON.parse(JSON.stringify(ctx.scoreStats)),
  };
}

// ---------- run ----------
const startedAt = new Date().toISOString();
const result = {
  label: LABEL,
  generatedAt: startedAt,
  environment: {
    node: process.version, platform: process.platform, arch: process.arch,
    osRelease: os.release(), cpu: (os.cpus()[0] || {}).model || 'unknown',
    coreBundle: path.relative(ROOT, CORE), coreSha256: sha256(CORE),
    uiBundle: path.relative(ROOT, UI), uiSha256: sha256(UI),
  },
  parameters: {
    rounds: ROUNDS, warmup: WARMUP, heartbeatMs: HEARTBEAT_MS, uiFrames: UI_FRAMES,
    scoreBudgetMs: SCORE_BUDGET_MS,
  },
  note: '离线 Node 假 Live/Max/mgraphics 测量；不是 Live CPU、GPU、真实帧率或音频延迟。',
};

if (!skip.has('notes')) {
  const ctx = makeCoreVm();
  result.scoreNotes = benchScoreNotes(ctx);
}
if (!skip.has('notes-module')) {
  // 与交接文档 102 ms 口径一致的模块级测量：直接 require src/core/score-sync.js（Node 同 realm）。
  const syncModule = require(path.join(MODULE_SRC, 'core', 'score-sync.js'));
  result.scoreNotesModule = benchScoreNotes({ ScoreSync: syncModule.ScoreSync, __bench: hostBenchApi() });
  result.scoreNotesModuleSource = path.relative(ROOT, path.join(MODULE_SRC, 'core', 'score-sync.js'));
}
if (!skip.has('sync')) {
  const ctx = makeCoreVm();
  result.fullSync = benchFullSync(ctx);
}
if (!skip.has('heartbeat')) {
  result.heartbeat = benchHeartbeat(CORE);
}
if (!skip.has('edit')) {
  result.editPath = benchEditPath(CORE);
}
if (!skip.has('upcoming')) {
  result.upcomingEdit = benchUpcomingEdit(CORE);
}
if (!skip.has('polling')) {
  result.pollingWorst = benchPollingWorst(CORE);
}
if (!skip.has('ui')) {
  result.uiPaint = benchUiPaint(CORE, UI);
}
if (!skip.has('idle')) {
  result.idle = benchIdle(CORE);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log('wrote ' + path.relative(ROOT, OUT));
const pick = (o) => o ? { median: o.median, p95: o.p95, max: o.max } : null;
if (result.scoreNotes) {
  for (const k of Object.keys(result.scoreNotes)) {
    if (k === 'editDetection') { console.log('notes editDetection', JSON.stringify(result.scoreNotes[k])); continue; }
    for (const m of Object.keys(result.scoreNotes[k])) {
      const r = result.scoreNotes[k][m];
      console.log(`notes ${k} ${m}: median=${pick(r.perRoundMs).median}ms p95=${pick(r.perRoundMs).p95}ms max=${pick(r.perRoundMs).max}ms changed=${r.changedInMeasuredRounds}`);
    }
  }
}
if (result.fullSync) {
  for (const k of Object.keys(result.fullSync)) {
    const r = result.fullSync[k];
    console.log(`sync ${k}: median=${pick(r.perSyncMs).median}ms p95=${pick(r.perSyncMs).p95}ms max=${pick(r.perSyncMs).max}ms notesReads=${r.steadyNotesReads} metaReads=${r.steadyMetaReads} publishes=${r.steadyPublishes}`);
  }
}
if (result.heartbeat) {
  const h = result.heartbeat;
  console.log(`heartbeat: interval median=${h.bangIntervalMs.median} p95=${h.bangIntervalMs.p95} p99=${h.bangIntervalMs.p99} max=${h.bangIntervalMs.max} >50ms=${h.bangIntervalsOver50ms} >100ms=${h.bangIntervalsOver100ms} gaps=${h.schedulerGaps} syncs=${h.syncCalls} syncMax=${h.syncMs.max}ms noteOns=${h.noteOnsEmitted}`);
}
if (result.editPath) {
  const e = result.editPath;
  console.log(`editPath (${e.mode}): detected=${e.allTrialsDetected} maxBang=${e.maxBangMs}ms gaps=${e.totalGapDelta} trials=` +
    e.trials.map((t) => `${t.maxBangMs}ms/sync${t.publishMs}ms/role${t.roleRefreshMs}ms`).join(', '));
}
if (result.upcomingEdit) {
  const u = result.upcomingEdit;
  const wrong = u.cases.filter((c) => !c.correct);
  console.log(`upcomingEdit: allCasesCorrect=${u.allCasesCorrect} cases=${u.cases.length} wrong=${wrong.length}` +
    (wrong.length ? ' wrongCases=' + wrong.slice(0, 4).map((c) => `${c.edit}/${c.readDelayMs}ms:${c.midiNoteOns.map((n) => n.pitch).join('+') || 'none'}`).join(', ') : ''));
  console.log(`upcomingEdit crossingOnsetMute: correct=${u.crossingOnsetMute.correct} at410=${u.crossingOnsetMute.midiAt410ms.map((e) => e.type + ':' + e.pitch).join('+') || 'none'} at415=${u.crossingOnsetMute.midiAt415ms.map((e) => e.type + ':' + e.pitch).join('+') || 'none'}`);
}
if (result.pollingWorst) {
  const p = result.pollingWorst;
  console.log(`pollingWorst: stopped8=${p.stopped8.elapsedMs}ms/${p.stopped8.within2000} stopped8Read26=${p.stopped8Read26.elapsedMs}ms/${p.stopped8Read26.within2000} playing3=${p.playing3.elapsedMs}ms/${p.playing3.within2000} bothWithin2000=${p.bothWithin2000}`);
  if (p.singleClipDynamic) {
    console.log('pollingWorst singleClipDynamic: ' + p.singleClipDynamic.map((c) => `${c.readAfterMs}ms${c.jitter ? '+jit' : ''}/${c.driver}: ${c.elapsedMs}ms ${c.within2000}`).join(' | '));
  }
}
if (result.uiPaint) {
  for (const k of Object.keys(result.uiPaint)) {
    const r = result.uiPaint[k];
    console.log(`ui ${k}: blocks=${r.visibleBlocksLast} median=${pick(r.paintMs).median}ms p95=${pick(r.paintMs).p95}ms max=${pick(r.paintMs).max}ms fillStroke=${r.drawCallsPerFrame} text=${r.textCallsPerFrame} degrade=${r.degradeLevelMax}`);
  }
}
if (result.idle) console.log('idle', JSON.stringify(result.idle));
