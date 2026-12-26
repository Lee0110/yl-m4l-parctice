#!/usr/bin/env node
'use strict';

/*
 * PRD2 H 负载离线代理基准（不启动 Live / 不测量真实帧时间或 CPU）。
 * 50,000 目标、每拍 40 个短音，16 拍预览约 640 个可见块；验证窗口查询只触碰视窗附近目标。
 * 用法：node tools/bench.mjs
 */
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const path = require('node:path');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TargetIndex } = require(path.join(root, 'src', 'core', 'target-index.js'));
const { Judge } = require(path.join(root, 'src', 'core', 'judge.js'));

const TOTAL = 50000;
const PER_BEAT = 40;
const targetList = [];
for (let i = 0; i < TOTAL; i++) {
  const onset = i / PER_BEAT;
  targetList.push({
    id: 'h/' + i, pitch: 36 + (i % 49), role: 'left', velocity: 90,
    onsetBeat: onset, endBeat: onset + 0.02,
  });
}
const mem = process.memoryUsage().heapUsed;
const t0 = performance.now();
const index = new TargetIndex(targetList);
const buildMs = performance.now() - t0;

function bench(label, fn, n) {
  n = n || 200;
  const t = performance.now();
  let result = null;
  for (let i = 0; i < n; i++) result = fn(i);
  const totalMs = performance.now() - t;
  return { label, n, totalMs: round(totalMs, 2), avgMs: round(totalMs / n, 4), result };
}
function round(n, d) { const f = Math.pow(10, d); return Math.round(n * f) / f; }

index.resetStats();
const display = bench('display-16beat-past5', () => index.queryDisplay(500.5, 16, { enabled: false }, { pastBeats: 5 }), 100);
const displayStats = Object.assign({}, index.stats);
index.resetStats();
const loopDisplay = bench('display-loop-4beats-preview16-past5', () => index.queryDisplay(500.5, 16, { enabled: true, start: 500, end: 504 }, { pastBeats: 5 }), 50);
const loopStats = Object.assign({}, index.stats);
index.resetStats();
const pitchQuery = bench('judge-pitch-window', () => {
  return index.queryPitchRange(60, 500.5 - 1, 500.5 + 1);
}, 1000);
const pitchStats = Object.assign({}, index.stats);
const occ = display.result.occurrences;
const loopOcc = loopDisplay.result.occurrences;
const judgeCandidates = pitchQuery.result;

// Judge 单次评估（给定窗口候选）时间
const judge = new Judge();
const jt = performance.now();
for (let i = 0; i < 10000; i++) {
  judge.reset();
  judge.evaluate({
    pitch: 60, liveBeat: 500.5, bpm: 120, hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
    targets: judgeCandidates, playing: true,
  });
}
const judgeMs = performance.now() - jt;

console.log(JSON.stringify({
  note: '离线合成基准；只反映 Node VM 的窗口查询/判定工作量，不是 Live 的 CPU、GPU 或帧时间。',
  totalTargets: TOTAL,
  targetsPerBeat: PER_BEAT,
  indexBuildMs: round(buildMs, 2),
  heapDeltaMB: round((process.memoryUsage().heapUsed - mem) / 1048576, 2),
  display16: {
    avgMs: display.avgMs, totalMs: display.totalMs, samples: display.n,
    occurrences: occ.length,
    targetsScanned: displayStats.targetsScanned,
    treeNodesVisited: displayStats.treeNodesVisited,
    truncated: display.result.truncated,
  },
  displayLoop: {
    avgMs: loopDisplay.avgMs, occurrences: loopOcc.length,
    targetsScanned: loopStats.targetsScanned,
    treeNodesVisited: loopStats.treeNodesVisited,
    truncated: loopDisplay.result.truncated,
  },
  judgeQuery: {
    avgMs: pitchQuery.avgMs, samples: pitchQuery.n, candidates: judgeCandidates.length,
    targetsScanned: pitchStats.targetsScanned, treeNodesVisited: pitchStats.treeNodesVisited,
  },
  judgeEvaluate: {
    avgMs: round(judgeMs / 10000, 5), samples: 10000, candidatesPerEval: judgeCandidates.length,
  },
}, null, 2));
