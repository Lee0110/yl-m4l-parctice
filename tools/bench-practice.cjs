'use strict';

// 用法 node tools/bench-practice.cjs [包含两个 bundle 的目录]
// 120 BPM、6 秒、5 ms 心跳。不会打开 Live、连接端口或向真实设备发送消息。
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { makeEnv } = require('../test/helpers/max-env.js');
const root = path.resolve(process.argv[2] || 'build');
const bundlePath = path.join(root, 'core.bundle.js');
const uiPath = path.join(root, 'ui.bundle.js');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const notes = Array.from({ length: 25000 }, (_, i) => ({
  note_id: i + 1, pitch: 48 + i % 24, duration: 0.2, start_time: i / 12, velocity: 80, mute: 0,
}));
const raw = Buffer.from(JSON.stringify({ notes }));

function stats(samples) {
  samples.sort((x, y) => x - y);
  const at = q => +samples[Math.ceil(samples.length * q) - 1].toFixed(3);
  return { p50: at(0.5), p99: at(0.99), max: at(1) };
}

function connectUi(clock) {
  const counts = { paint: 0, fillStroke: 0, labels: 0, blocks: 0 };
  const g = {
    size: [1120, 780], init() {}, redraw() {}, new_path() {}, rectangle() {}, ellipse() {},
    move_to() {}, line_to() {}, set_source_rgba() {}, set_line_width() {}, select_font_face() {},
    set_font_size(n) { this.fs = n; },
    text_measure(s) { return [String(s).length * this.fs * 0.62, this.fs]; },
    show_text() { counts.labels++; },
    fill() { counts.fillStroke++; },
    stroke() { counts.fillStroke++; },
  };
  const ui = { mgraphics: g, Date: { now: () => clock.now }, outlet() {}, Math, Array, Object, JSON, Number, String };
  vm.runInNewContext(fs.readFileSync(uiPath, 'utf8'), ui);
  return { counts, receive(messages) {
    for (const [op, json] of messages) {
      if (op === 'ylwin') ui.ylwin(json);
      if (op === 'ylsnap') {
        ui.ylsnap(json);
        ui.paint();
        counts.paint++;
        counts.blocks += ui.uiLastView.blocks.length;
      }
    }
  } };
}

function exercise(demo) {
  const e = makeEnv({ bundlePath, tracks: [{ id: 101, own: true }, { id: 201, clips: [{ id: 501, end: 2500 }] }] });
  const c = e.context;
  const ui = connectUi(e.clock);
  let calls = 0, parsed = 0;
  // 每次创建新字符串，计入复制时间。无需在假宿主里重复序列化。
  e.FakeLiveAPI.prototype.call = function () { calls++; return raw.toString(); };
  c.JSON = Object.assign(Object.create(JSON), { parse(str) {
    if (typeof str === 'string' && str.length === raw.length) parsed++;
    return JSON.parse(str);
  } });
  c.init();
  c.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  e.run(500, 20);
  if (demo) c.cmd('set', 'demoOn', 1);
  e.play(1);
  e.uiHello();
  const ticks = [], paints = [];
  let windows = 0, windowBytes = 0;
  function step(ms) {
    e.clock.now += 5;
    e.values.current_song_time += 0.01;
    const start = performance.now();
    c.bang();
    // 直接走旧的 JS 入口以便前后同条件核对，不把直通硬件延迟算进结果。
    if (ms % 50 === 0) e.sendMidi([145,60,96,145,64,84,145,67,90,129,60,0,129,64,0,129,67,0]);
    ticks.push(performance.now() - start);
    if (e.out[1].length) {
      const t = performance.now();
      ui.receive(e.out[1]);
      paints.push(performance.now() - t);
      for (const [op, json] of e.out[1]) {
        if (op === 'ylwin') { windows++; windowBytes += Buffer.byteLength(json); }
      }
      e.out[1].length = 0;
      c.uiAck(c.uiSeq);
    }
  }
  for (let ms = 5; ms <= 500; ms += 5) step(ms);
  ticks.length = paints.length = 0;
  calls = parsed = windows = windowBytes = 0;
  for (const key of Object.keys(ui.counts)) ui.counts[key] = 0;
  e.clearBytes();
  for (let ms = 5; ms <= 6000; ms += 5) step(ms);
  return { demo, reads: calls, parsed, windows, windowBytes, ...ui.counts, tickMs: stats(ticks),
    uiMessageAndPaintMs: stats(paints), liveOns: e.bytes().filter(b => b === 145).length,
    liveOffs: e.bytes().filter(b => b === 129).length };
}

console.log(JSON.stringify({ node: process.version, core: sha(bundlePath), ui: sha(uiPath),
  results: [exercise(false), exercise(true)] }, null, 2));
