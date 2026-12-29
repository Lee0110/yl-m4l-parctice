'use strict';

// node --expose-gc tools/bench-loop.cjs [本项目的设备或 bundle 目录] [圈数] [循环拍数] [预览拍数]
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { makeLoopEnv } = require('../test/helpers/loop-env');
const dir = path.resolve(process.argv[2] || 'build');
const laps = Number(process.argv[3] || 32);
const beats = Number(process.argv[4] || 4);
const preview = Number(process.argv[5] || 8);

// 直接读取本项目构建的设备，复测旧版时无需替换当前 build。
function readSources(input) {
  if (!input.endsWith('.amxd')) {
    return { coreSource: fs.readFileSync(path.join(input, 'core.bundle.js'), 'utf8'),
      uiSource: fs.readFileSync(path.join(input, 'ui.bundle.js'), 'utf8') };
  }
  const data = fs.readFileSync(input);
  for (let i = 0; i + 8 <= data.length;) {
    const size = data.readUInt32LE(i + 4);
    if (data.toString('ascii', i, i + 4) === 'ptch') {
      const { patcher } = JSON.parse(data.toString('utf8', i + 8, i + 8 + size - 1));
      const core = patcher.boxes.find(({ box }) => box.textfile).box;
      const win = patcher.boxes.find(({ box }) => box.text === 'p 练琴窗').box.patcher;
      const ui = win.boxes.find(({ box }) => box.maxclass === 'v8ui').box;
      return { coreSource: core.textfile.text, uiSource: ui.textfile.text };
    }
    i += 8 + size;
  }
  throw new Error('缺少 ptch 数据');
}

const sha = src => crypto.createHash('sha256').update(src).digest('hex');
const sources = readSources(dir);
const { e, c, ui, store, paint, count } = makeLoopEnv({ ...sources, beats, preview, demo: true });
const report = { node: process.version, core: sha(sources.coreSource), ui: sha(sources.uiSource),
  beats, preview, bpm: 120, laps, perLap: [] };
const metrics = samples => {
  samples.sort((a,b) => a - b);
  return [0.5,0.99,1].map(q => +samples[Math.ceil(q * samples.length) - 1].toFixed(3));
};
let totalText = 0, totalStrings = 0, bufferBytes = 0;
const steps = Math.round(beats * 100);
for (let lap = 1; lap <= laps; lap++) {
  const tick = [], frame = [];
  const before = c.engine.visibleIndex.stats.displayQueries;
  const meta = c.scoreSync.counters.metaReads;
  const reads = e.noteCalls;
  let hitMax = 0, trailsMax = 0, windowMax = 0;
  for (const k of Object.keys(count)) count[k] = 0;
  e.clearBytes();
  for (let i = 0; i < steps; i++) {
    e.clock.now += 5;
    e.values.current_song_time = i / 100;
    const start = performance.now();
    c.bang();
    const pitch = 48 + Math.floor(i / 25) * 2 % 24;
    if (i % 25 === 0) e.sendMidi([145, pitch, 91]);
    if (i % 25 === 16) e.sendMidi([129, pitch, 0]);
    tick.push(performance.now() - start);
    hitMax = Math.max(hitMax, c.engine.judge.hitIds.size);
    if (e.out[1].length) {
      for (const [op, text] of e.out[1]) {
        if (op === 'ylframe') bufferBytes += Buffer.byteLength(store.get(text));
        if (op === 'ylwin' || op === 'ylsnap') {
          totalText += Buffer.byteLength(text);
          totalStrings++;
        }
      }
      const t = performance.now();
      paint();
      frame.push(performance.now() - t);
      trailsMax = Math.max(trailsMax, ui.uiTrails.length);
      windowMax = Math.max(windowMax, ui.winData.occurrences.length);
    }
  }
  const row = { lap, tick: metrics(tick), frame: metrics(frame), ...count,
    windows: c.engine.visibleIndex.stats.displayQueries - before,
    reads: e.noteCalls - reads, metaReads: c.scoreSync.counters.metaReads - meta, hitMax, trailsMax, windowMax,
    liveOn: e.out[0].filter(b => b === 145).length, liveOff: e.out[0].filter(b => b === 129).length,
    demoOn: e.out[0].filter(b => b === 144).length, totalText, totalStrings, bufferBytes, slots: store.size };
  if (global.gc && (lap === 1 || lap % 8 === 0)) {
    global.gc();
    row.heapKiB = Math.round(process.memoryUsage().heapUsed / 1024);
  }
  report.perLap.push(row);
}
report.wraps = c.engine.scheduler.stats.wraps;
report.gaps = c.engine.scheduler.stats.gaps || 0;
console.log(JSON.stringify(report, null, 2));
