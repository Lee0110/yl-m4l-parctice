'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TargetIndex, buildTargetIndex } = require('../src/core/target-index.js');

const EPS = 1e-9;

function tgt(id, onset, end, pitch, role, velocity) {
  return {
    id: id,
    onsetBeat: onset,
    endBeat: end,
    pitch: pitch === undefined ? 60 : pitch,
    role: role === undefined ? 'left' : role,
    velocity: velocity === undefined ? 90 : velocity,
  };
}

function ids(list) {
  return list.map(function (t) { return t.id; });
}

function visualIds(result) {
  return result.occurrences.map(function (o) { return o.visualId; });
}

function roundIds(result) {
  return result.occurrences.map(function (o) { return [o.visualId, o.roundIndex]; });
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function idCompare(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function bruteOverlaps(all, start, end) {
  const marked = [];
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (t.onsetBeat < end && t.endBeat > start) marked.push({ t: t, i: i });
  }
  marked.sort(function (a, b) {
    return a.t.onsetBeat - b.t.onsetBeat
      || a.t.pitch - b.t.pitch
      || idCompare(a.t.id, b.t.id)
      || a.i - b.i;
  });
  return marked.map(function (m) { return m.t; });
}

function brutePitchRange(all, pitch, min, max) {
  const picked = [];
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (t.pitch === pitch && t.onsetBeat >= min && t.onsetBeat <= max) picked.push({ t: t, i: i });
  }
  picked.sort(function (a, b) {
    return a.t.onsetBeat - b.t.onsetBeat
      || a.t.pitch - b.t.pitch
      || idCompare(a.t.id, b.t.id)
      || a.i - b.i;
  });
  return picked.map(function (m) { return m.t; });
}

/*
 * 独立参考实现：按 PRD2 的可见性/循环口径枚举全部目标，仅用于随机与性能对拍。
 * 与实现共享同样公开的边界容差，不共享索引或剪枝代码。
 * 上一轮副本（r<0）沿用旧版“遍历循环区每个目标 × 负轮”的直接枚举，便于核对优化后结果。
 * pastBeatsOpt 缺省/非法为 0（与 queryDisplay 的 options.pastBeats 一致）。
 */
function bruteDisplay(all, cb, pb, loop, pastBeatsOpt) {
  const pastBeats = (isFinite(Number(pastBeatsOpt)) && Number(pastBeatsOpt) > 0) ? Number(pastBeatsOpt) : 0;
  const windowStart = cb - pastBeats;
  const previewEnd = cb + pb;
  const active = !!(loop && loop.enabled && loop.end - loop.start > EPS
    && cb >= loop.start - EPS && cb < loop.end - EPS);
  const out = [];
  function push(t, r, onset, end, baseEnd) {
    out.push({
      id: t.id,
      visualId: r === 0 ? t.id : String(t.id) + '@r' + r,
      pitch: t.pitch, role: t.role, velocity: t.velocity,
      onsetBeat: onset, endBeat: end,
      isPreviewCopy: r !== 0, roundIndex: r,
      baseOnsetBeat: t.onsetBeat, baseEndBeat: baseEnd,
    });
  }
  if (!active) {
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t.onsetBeat < previewEnd && t.endBeat > windowStart) {
        push(t, 0, t.onsetBeat, t.endBeat, t.endBeat);
      }
    }
  } else {
    const len = loop.end - loop.start;
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t.onsetBeat < loop.start - EPS || t.onsetBeat >= loop.end - EPS) continue;
      const baseEnd = Math.min(t.endBeat, loop.end);
      if (!(baseEnd > t.onsetBeat + EPS)) continue;
      // 当前轮
      if (t.onsetBeat < previewEnd - EPS && baseEnd > windowStart + EPS) {
        push(t, 0, t.onsetBeat, baseEnd, baseEnd);
      }
      // 未来轮（正向）
      if (previewEnd > loop.end + EPS) {
        for (let r = 1; r < 256; r++) {
          const onset = t.onsetBeat + r * len;
          if (onset >= previewEnd - EPS) break;
          const end = baseEnd + r * len;
          if (!(end > windowStart + EPS)) continue;
          push(t, r, onset, end, baseEnd);
        }
      }
      // 经过区的上一轮副本（负向，旧版线性枚举口径）
      if (pastBeats > 0) {
        const pastRoundLimit = Math.min(256, Math.ceil(pastBeats / len) + 1);
        for (let pr = -1; pr >= -pastRoundLimit; pr--) {
          const end = baseEnd + pr * len;
          if (end <= windowStart + EPS) break;
          const onset = t.onsetBeat + pr * len;
          if (onset >= previewEnd - EPS) continue;
          push(t, pr, onset, end, baseEnd);
        }
      }
    }
  }
  out.sort(function (a, b) {
    return a.onsetBeat - b.onsetBeat
      || a.pitch - b.pitch
      || idCompare(a.id, b.id)
      || a.roundIndex - b.roundIndex;
  });
  return out;
}

function bruteMarkers(cb, pb, loop) {
  const out = [];
  if (!(loop && loop.enabled && loop.end - loop.start > EPS
    && cb >= loop.start - EPS && cb < loop.end - EPS)) return out;
  const len = loop.end - loop.start;
  for (let k = 0; k < 256; k++) {
    const boundary = loop.end + k * len;
    if (boundary > cb + pb + EPS) break;
    if (boundary >= cb - EPS) out.push({ beat: boundary, round: k, nextBeat: loop.start + k * len });
  }
  return out;
}

test('构造：稳定排序、返回原目标引用、不改输入；非法项跳过；工厂与空索引可用', () => {
  const b = tgt('b', 2, 3, 64, 'right', 80);
  const a = tgt('a', 2, 3, 60, 'left', 70);
  const c = tgt('c', 1, 2, 60, 'unsplit', 100);
  const input = [b, a, c, null, { id: 'bad', onsetBeat: 'x', endBeat: 2, pitch: 60 }, { id: 'bad2', onsetBeat: 1, endBeat: Infinity, pitch: 60 }];
  const before = JSON.stringify(input.slice(0, 3));
  const idx = new TargetIndex(input);

  assert.equal(idx.count, 3);
  assert.equal(idx.skipped, 3);
  assert.deepEqual(ids(idx.targets), ['c', 'a', 'b']); // onset，再 pitch，再 id
  assert.ok(idx.targets[0] === c && idx.targets[1] === a && idx.targets[2] === b);
  assert.deepEqual(ids(input.slice(0, 3)), ['b', 'a', 'c']); // 输入数组顺序未被改写
  assert.equal(JSON.stringify(input.slice(0, 3)), before); // 目标对象未被改写
  assert.deepEqual(Object.keys(c), ['id', 'onsetBeat', 'endBeat', 'pitch', 'role', 'velocity']);

  const noNew = TargetIndex([c]);
  assert.ok(noNew instanceof TargetIndex);
  assert.deepEqual(ids(noNew.targets), ['c']);
  const built = buildTargetIndex([a, b]);
  assert.ok(built instanceof TargetIndex);
  assert.deepEqual(ids(built.targets), ['a', 'b']);
  assert.equal(buildTargetIndex([a, b]).getById('b'), b);
  assert.equal(built.getById('missing'), null);

  const empty = new TargetIndex();
  assert.equal(empty.count, 0);
  assert.equal(new TargetIndex(null).count, 0);
  assert.deepEqual(empty.queryOverlaps(0, 10), []);
  assert.deepEqual(empty.queryPitchRange(60, 0, 10), []);
  assert.equal(empty.lowerBound(0), 0);
  const emptyView = empty.queryDisplay(0, 8, null);
  assert.deepEqual(emptyView.occurrences, []);
  assert.equal(emptyView.loopActive, false);
  assert.equal(emptyView.loopInfo, null);
  assert.deepEqual(emptyView.loopMarkers, []);
  assert.equal(emptyView.truncated, false);

  // 同 onset/pitch/id：保持输入相对顺序（稳定）
  const s1 = tgt('dup', 5, 6, 60, 'left', 80);
  const s2 = tgt('dup', 5, 6, 60, 'right', 70);
  const s3 = tgt('dup', 5, 6, 60, 'unsplit', 60);
  const tie = new TargetIndex([s3, s1, s2]);
  assert.deepEqual(tie.targets.map(function (t) { return t.role; }), ['unsplit', 'left', 'right']);
  assert.deepEqual(tie.queryOverlaps(0, 10).map(function (t) { return t.role; }), ['unsplit', 'left', 'right']);
});

test('lowerBound：第一个 onset >= 给定值；精确命中、重复起音、无穷与 NaN', () => {
  const idx = new TargetIndex([
    tgt('e1', 4, 5), tgt('e2', 4, 6), tgt('f', 5, 6), tgt('g', 7, 8),
  ]);
  assert.equal(idx.lowerBound(4), 0);
  assert.equal(idx.lowerBound(4.5), 2);
  assert.equal(idx.lowerBound(5), 2);
  assert.equal(idx.lowerBound(7), 3);
  assert.equal(idx.lowerBound(8), 4);
  assert.equal(idx.lowerBound(-Infinity), 0);
  assert.equal(idx.lowerBound(Infinity), 4);
  assert.equal(idx.lowerBound(NaN), 0);
  idx.resetStats();
  idx.lowerBound(4);
  assert.equal(idx.stats.lowerBoundCalls, 1);
});

test('queryOverlaps：严格 overlap 边界、跨入长音、稳定排序、返回原引用', () => {
  const longIn = tgt('longIn', 1, 12, 67, 'left', 60);
  const earlyEnd = tgt('earlyEnd', 2, 4, 60);
  const endAt = tgt('endAt', 3, 8, 64);
  const startAt = tgt('startAt', 4, 5, 62);
  const nested = tgt('nested', 5, 6, 60);
  const late = tgt('late', 9, 10, 60);
  const far = tgt('far', 8, 9, 67);
  const zero = tgt('zero', 8, 8, 60);
  const input = [nested, far, longIn, zero, late, startAt, endAt, earlyEnd];
  const idx = new TargetIndex(input);

  idx.resetStats();
  const res = idx.queryOverlaps(4, 8);
  assert.deepEqual(ids(res), ['longIn', 'endAt', 'startAt', 'nested']);
  assert.ok(res[0] === longIn && res[1] === endAt && res[2] === startAt && res[3] === nested);
  assert.equal(idx.stats.overlapQueries, 1);
  assert.equal(idx.stats.targetsScanned, 4); // 只检查真正交叠的 4 个目标
  assert.ok(idx.stats.treeNodesVisited > 0 && idx.stats.treeNodesVisited < 50);

  // 恰好结束在 start / 恰好起音在 end：不算重叠
  assert.deepEqual(ids(idx.queryOverlaps(4, 8)).indexOf('earlyEnd'), -1);
  assert.deepEqual(ids(idx.queryOverlaps(4, 8)).indexOf('far'), -1);
  assert.deepEqual(ids(idx.queryOverlaps(4, 8)).indexOf('zero'), -1);
  // 与查询窗重合的窗口：包含跨入长音，以及落在窗内、起音在窗口右边界前的零时值目标
  assert.deepEqual(ids(idx.queryOverlaps(1, 12)),
    ['longIn', 'earlyEnd', 'endAt', 'startAt', 'nested', 'zero', 'far', 'late']);
  // 空/倒置/非法窗口
  assert.deepEqual(idx.queryOverlaps(8, 4), []);
  assert.deepEqual(idx.queryOverlaps(4, 4), []);
  assert.deepEqual(idx.queryOverlaps(NaN, 8), []);
  assert.deepEqual(idx.queryOverlaps(4, NaN), []);
  assert.deepEqual(idx.queryOverlaps(-Infinity, 8), []);
  assert.deepEqual(idx.queryOverlaps(0, Infinity), []);

  // 未排序输入：按 onset、pitch、id 排序
  const p1 = tgt('z', 4, 5, 60);
  const p2 = tgt('a', 4, 5, 64);
  const p3 = tgt('b', 4, 5, 60);
  const sorted = new TargetIndex([p1, p2, p3]);
  assert.deepEqual(ids(sorted.targets), ['b', 'z', 'a']);
  assert.deepEqual(ids(sorted.queryOverlaps(0, 10)), ['b', 'z', 'a']);
});

test('queryPitchRange：同音高、两端含端点、稳定排序、只读目标音高桶', () => {
  const p60d = tgt('p60d', 5, 6, 60);
  const p60a = tgt('p60a', 1, 2, 60);
  const p60b = tgt('p60b', 3, 4, 60);
  const p60c = tgt('p60c', 3, 4, 60);
  const p64 = tgt('p64', 3, 4, 64);
  const p60e = tgt('p60e', 7, 8, 60);
  const idx = new TargetIndex([p60d, p64, p60a, p60c, p60b, p60e]);

  idx.resetStats();
  const mid = idx.queryPitchRange(60, 3, 5);
  assert.deepEqual(ids(mid), ['p60b', 'p60c', 'p60d']); // 含 3 与 5；1 与 7 在外
  assert.ok(mid[0] === p60b && mid[2] === p60d);
  assert.equal(idx.stats.pitchQueries, 1);
  assert.equal(idx.stats.targetsScanned, 3); // 未扫描其它音高
  assert.equal(idx.stats.treeNodesVisited, 0); // 音高桶二分，不走区间树

  assert.deepEqual(ids(idx.queryPitchRange(60, 3, 3)), ['p60b', 'p60c']); // min == max 仍含端点
  assert.deepEqual(ids(idx.queryPitchRange(60, 5, 5)), ['p60d']);
  assert.deepEqual(ids(idx.queryPitchRange(60, -Infinity, Infinity)), ['p60a', 'p60b', 'p60c', 'p60d', 'p60e']);
  assert.deepEqual(ids(idx.queryPitchRange('60', 3, 5)), ['p60b', 'p60c', 'p60d']);
  assert.deepEqual(idx.queryPitchRange(61, 0, 10), []);
  assert.deepEqual(ids(idx.queryPitchRange(64, 3, 3)), ['p64']);
  assert.deepEqual(idx.queryPitchRange(60, 5, 3), []);
  assert.deepEqual(idx.queryPitchRange(60, NaN, 5), []);
  assert.deepEqual(idx.queryPitchRange(NaN, 0, 10), []);
  // 非整数音高作为独立键；不把其它音高混进来
  assert.deepEqual(idx.queryPitchRange(60.5, 0, 10), []);
});

test('queryDisplay 非循环：窗口 [currentBeat, currentBeat+previewBeats)、跨入长音、字段完整', () => {
  const tEnded = tgt('ended', 2, 4, 60);
  const tLong = tgt('activeLong', 2, 10, 64, 'right', 70);
  const tStart = tgt('atStart', 4, 5, 67, 'left', 80);
  const tIn = tgt('in', 5, 7, 62);
  const tFuture = tgt('future', 6, 8, 60);
  const tEnd = tgt('atEnd', 11, 12, 60);
  const tStartEnd = tgt('startsAtEnd', 12, 13, 60);
  const tFar = tgt('far', 13, 14, 60);
  const idx = new TargetIndex([tFar, tStartEnd, tEnd, tFuture, tIn, tStart, tLong, tEnded]);

  const res = idx.queryDisplay(4, 8, null);
  assert.equal(res.loopActive, false);
  assert.equal(res.loopInfo, null);
  assert.deepEqual(res.loopMarkers, []);
  assert.equal(res.truncated, false);
  assert.deepEqual(visualIds(res), ['activeLong', 'atStart', 'in', 'future', 'atEnd']);

  const longOcc = res.occurrences[0];
  const required = ['id', 'visualId', 'pitch', 'role', 'velocity', 'onsetBeat', 'endBeat',
    'isPreviewCopy', 'roundIndex', 'baseOnsetBeat', 'baseEndBeat'];
  for (const key of required) assert.ok(Object.prototype.hasOwnProperty.call(longOcc, key), '缺少字段 ' + key);
  assert.equal(longOcc.id, 'activeLong');
  assert.equal(longOcc.visualId, 'activeLong');
  assert.equal(longOcc.pitch, 64);
  assert.equal(longOcc.role, 'right');
  assert.equal(longOcc.velocity, 70);
  assert.equal(longOcc.onsetBeat, 2); // 跨入长音保留原始起音，由 UI 裁剪经过段
  assert.equal(longOcc.endBeat, 10);
  assert.equal(longOcc.isPreviewCopy, false);
  assert.equal(longOcc.roundIndex, 0);
  assert.equal(longOcc.baseOnsetBeat, 2);
  assert.equal(longOcc.baseEndBeat, 10);
  for (const occ of res.occurrences) {
    assert.equal(occ.isPreviewCopy, false);
    assert.equal(occ.roundIndex, 0);
  }

  // 预览 4 拍：[4, 8)，恰好结束/起音在窗口外的不显示
  assert.deepEqual(visualIds(idx.queryDisplay(4, 4, null)), ['activeLong', 'atStart', 'in', 'future']);
  // 恰好起音在 currentBeat 与恰好结束在 previewEnd 均包含；end==currentBeat 不含
  assert.deepEqual(ids(idx.queryDisplay(4, 8, null).occurrences), ['activeLong', 'atStart', 'in', 'future', 'atEnd']);
  assert.ok(visualIds(idx.queryDisplay(4, 8, null)).indexOf('ended') < 0);

  // 循环关闭或未给 loop：与普通窗口一致
  const off = idx.queryDisplay(4, 8, { enabled: false, start: 4, end: 8 });
  assert.equal(off.loopActive, false);
  assert.deepEqual(visualIds(off), visualIds(res));

  // 非法 currentBeat 返回空；previewBeats 非法按默认 8 拍
  const badBeat = idx.queryDisplay(NaN, 8, null);
  assert.deepEqual(badBeat.occurrences, []);
  assert.equal(badBeat.loopActive, false);
  assert.deepEqual(visualIds(idx.queryDisplay(4, 0, null)), visualIds(res));
  assert.deepEqual(visualIds(idx.queryDisplay(4, -3, null)), visualIds(res));
  assert.deepEqual(visualIds(idx.queryDisplay(4, NaN, null)), visualIds(res));

  // 返回的是出现快照：改写它不影响索引/目标；重复查询结果一致
  res.occurrences[0].onsetBeat = -999;
  res.occurrences[0].pitch = 0;
  const again = idx.queryDisplay(4, 8, null);
  assert.equal(again.occurrences[0].onsetBeat, 2);
  assert.equal(again.occurrences[0].pitch, 64);
  assert.equal(tLong.onsetBeat, 2);
  assert.equal(tLong.pitch, 64);

  idx.resetStats();
  idx.queryDisplay(4, 8, null);
  assert.equal(idx.stats.displayQueries, 1);
  assert.equal(idx.stats.occurrencesReturned, 5);
  assert.equal(idx.stats.targetsScanned, 5);
});

test('queryDisplay 循环：当前轮、跨右边界裁断、多轮平移、折返线、顺序稳定', () => {
  const A = tgt('A', 5, 6, 60, 'left', 80);
  const B = tgt('B', 7, 9, 64, 'right', 70); // 跨 loopEnd=8 → 基准结束 8
  const C = tgt('C', 2, 3, 67); // 循环前且已结束
  const D = tgt('D', 8, 9, 69); // 恰好起音在 loopEnd → 不在本循环
  const E = tgt('E', 4, 5, 72, 'unsplit', 60); // 恰好起音在 loopStart
  const F = tgt('F', 4.25, 4.5, 76); // 当前 4.5 时恰好结束
  const G = tgt('G', 3.5, 4.5, 48); // 循环前起音、跨入循环
  const H = tgt('H', 3, 10, 50); // 循环前起音、穿过整个循环
  const idx = new TargetIndex([H, G, F, E, D, C, B, A]);
  const loop = { enabled: true, start: 4, end: 8 };

  const r = idx.queryDisplay(4.5, 8, loop); // previewEnd = 12.5
  assert.equal(r.loopActive, true);
  assert.deepEqual(r.loopInfo, { start: 4, end: 8, length: 4 });
  assert.equal(r.truncated, false);
  assert.deepEqual(visualIds(r), [
    'E', 'A', 'B', // 当前轮（F 在 4.5 已结束，G/H 循环前，C/D 不在内容内）
    'E@r1', 'F@r1', 'A@r1', 'B@r1', // 第二轮
    'E@r2', 'F@r2', // 第三轮仅落到 previewEnd 之前的开头
  ]);
  assert.deepEqual(roundIds(r), [
    ['E', 0], ['A', 0], ['B', 0],
    ['E@r1', 1], ['F@r1', 1], ['A@r1', 1], ['B@r1', 1],
    ['E@r2', 2], ['F@r2', 2],
  ]);
  const byVisual = {};
  for (const occ of r.occurrences) byVisual[occ.visualId] = occ;

  // 当前轮：真实目标，非副本
  assert.equal(byVisual.A.isPreviewCopy, false);
  assert.equal(byVisual.A.roundIndex, 0);
  assert.equal(byVisual.A.onsetBeat, 5);
  assert.equal(byVisual.A.endBeat, 6);
  assert.equal(byVisual.A.baseOnsetBeat, 5);
  assert.equal(byVisual.A.baseEndBeat, 6);
  assert.equal(byVisual.A.pitch, 60);
  assert.equal(byVisual.A.role, 'left');
  assert.equal(byVisual.A.velocity, 80);
  // 跨右边界被裁断
  assert.equal(byVisual.B.onsetBeat, 7);
  assert.equal(byVisual.B.endBeat, 8);
  assert.equal(byVisual.B.baseEndBeat, 8);
  // 未来轮次：平移、带身份、副本标记、并同样裁断
  assert.equal(byVisual['A@r1'].id, 'A');
  assert.equal(byVisual['A@r1'].isPreviewCopy, true);
  assert.equal(byVisual['A@r1'].roundIndex, 1);
  assert.equal(byVisual['A@r1'].onsetBeat, 9);
  assert.equal(byVisual['A@r1'].endBeat, 10);
  assert.equal(byVisual['A@r1'].baseOnsetBeat, 5);
  assert.equal(byVisual['A@r1'].baseEndBeat, 6);
  assert.equal(byVisual['B@r1'].onsetBeat, 11);
  assert.equal(byVisual['B@r1'].endBeat, 12);
  assert.equal(byVisual['B@r1'].baseEndBeat, 8);
  assert.equal(byVisual['E@r2'].onsetBeat, 12);
  assert.equal(byVisual['E@r2'].endBeat, 13);
  assert.equal(byVisual['F@r2'].onsetBeat, 12.25);
  assert.equal(byVisual['F@r2'].endBeat, 12.5);
  assert.equal(byVisual['F@r2'].baseOnsetBeat, 4.25);
  assert.equal(byVisual['F@r2'].baseEndBeat, 4.5);
  assert.equal(byVisual['F@r2'].pitch, 76);

  // 循环前已起音的长音不凭空出现/续上；loop 外内容不进入
  for (const absent of ['C', 'D', 'G', 'H', 'F', 'A@r2', 'B@r2', 'E@r3']) {
    assert.equal(byVisual[absent], undefined, '不应出现 ' + absent);
  }
  assert.deepEqual(r.loopMarkers, [
    { beat: 8, round: 0, nextBeat: 4 },
    { beat: 12, round: 1, nextBeat: 8 },
  ]);

  // 折返后（当前拍回到 4.0）：不保留循环前长音的假尾音；当前轮目标完整、副本照常
  const wrapped = idx.queryDisplay(4.0, 8, loop);
  assert.deepEqual(visualIds(wrapped), [
    'E', 'F', 'A', 'B',
    'E@r1', 'F@r1', 'A@r1', 'B@r1',
  ]);
  assert.equal(visualIds(wrapped).indexOf('G'), -1);
  assert.equal(visualIds(wrapped).indexOf('H'), -1);

  // 查询是纯的：不修改目标或索引，可重复
  assert.equal(A.onsetBeat, 5);
  assert.equal(A.endBeat, 6);
  assert.equal(B.endBeat, 9);
  assert.equal(idx.count, 8);
  assert.deepEqual(visualIds(idx.queryDisplay(4.5, 8, loop)), visualIds(r));
  assert.deepEqual(roundIds(idx.queryDisplay(4.5, 8, loop)), roundIds(r));

  // 跨右边界但起点在循环外、与循环无 onset 交集的目标：即使当前在循环内也不渲染
  assert.equal(byVisual.G, undefined);
  assert.equal(byVisual.H, undefined);
});

test('queryDisplay 循环：carry 只保留调用方确认仍在持续的循环前尾音，不复制、不串轮', () => {
  const A = tgt('A', 5, 6, 60);
  const E = tgt('E', 4, 5, 72);
  const F = tgt('F', 4.25, 4.5, 76);
  const B = tgt('B', 7, 9, 64);
  const G = tgt('G', 3.5, 4.5, 48); // 循环前 0.5 拍，当前 4.2 仍在持续
  const H = tgt('H', 3, 10, 50); // 循环前长音，穿过整个循环
  const Z = tgt('Z', 2, 4.1, 52); // 循环前起音，但当前 4.2 已结束
  const idx = new TargetIndex([Z, H, G, B, F, A, E]);
  const baseLoop = { enabled: true, start: 4, end: 8 };

  // 不传 carry：G/H/Z 不显示
  const none = idx.queryDisplay(4.2, 8, baseLoop);
  for (const occ of none.occurrences) {
    assert.equal(occ.id.indexOf('G'), -1);
    assert.notEqual(occ.id, 'H');
    assert.notEqual(occ.id, 'Z');
  }

  const loopCarry = { enabled: true, start: 4, end: 8, carry: ['G', 'H', 'Z', 'E', 'A', 'missing', 'G'] };
  const res = idx.queryDisplay(4.2, 8, loopCarry); // previewEnd = 12.2
  assert.equal(res.loopActive, true);
  assert.deepEqual(visualIds(res), [
    'H', 'G', // 循环前真实尾音（按原始起音排序）
    'E', 'F', 'A', 'B', // 当前轮
    'E@r1', 'F@r1', 'A@r1', 'B@r1', // 第二轮
    'E@r2', // 第三轮开头刚好落入预览
  ]);
  const byVisual = {};
  for (const occ of res.occurrences) byVisual[occ.visualId] = occ;

  // H：原始起音 3，但尾音裁到 loopEnd=8；仅当前轮，不生成 H@r1/H@r2
  assert.equal(byVisual.H.isPreviewCopy, false);
  assert.equal(byVisual.H.roundIndex, 0);
  assert.equal(byVisual.H.onsetBeat, 3);
  assert.equal(byVisual.H.endBeat, 8);
  assert.equal(byVisual.H.baseOnsetBeat, 3);
  assert.equal(byVisual.H.baseEndBeat, 8);
  // G：在当前拍仍在持续，结束于 4.5
  assert.equal(byVisual.G.onsetBeat, 3.5);
  assert.equal(byVisual.G.endBeat, 4.5);
  assert.equal(byVisual.G.baseEndBeat, 4.5);
  assert.equal(byVisual.G.isPreviewCopy, false);
  // Z 已结束、in-loop 的 E/A 不因 carry 重复、未知 id 忽略
  assert.equal(byVisual.Z, undefined);
  assert.equal(byVisual['G@r1'], undefined);
  assert.equal(byVisual['H@r1'], undefined);
  assert.equal(res.occurrences.filter(function (o) { return o.id === 'E'; }).length, 3);
  assert.equal(res.occurrences.filter(function (o) { return o.id === 'A'; }).length, 2);

  // 对象映射形态也可用
  const mapped = idx.queryDisplay(4.2, 8, { enabled: true, start: 4, end: 8, carry: { H: true } });
  assert.equal(mapped.occurrences[0].id, 'H');
  assert.equal(mapped.occurrences[0].visualId, 'H');
  assert.equal(visualIds(mapped).indexOf('G'), -1);

  // 下一次循环折返后（调度器已释放循环前音）不传 carry：真实尾音立即消失，不补画
  const afterWrap = idx.queryDisplay(4.2, 8, baseLoop);
  assert.equal(visualIds(afterWrap).indexOf('H'), -1);
  assert.equal(visualIds(afterWrap).indexOf('G'), -1);
  // 即使 carry 仍错误地列出已结束/已越界目标，也只按“当前仍持续”的尾音保留
  const staleCarry = idx.queryDisplay(6.0, 8, { enabled: true, start: 4, end: 8, carry: ['G', 'Z'] });
  assert.equal(visualIds(staleCarry).indexOf('G'), -1);
  assert.equal(visualIds(staleCarry).indexOf('Z'), -1);
});

test('queryDisplay 循环：左闭右开激活边界、循环外回退普通窗口、transport 形状兼容', () => {
  const idx = new TargetIndex([
    tgt('start', 4, 4.5, 60),
    tgt('nearEnd', 7.75, 8.5, 64),
    tgt('end', 8, 8.5, 62),
    tgt('pre', 3, 6, 67),
  ]);
  const loop = { enabled: true, start: 4, end: 8 };

  // currentBeat == loopStart：激活；end 在右边界不计入
  const atStart = idx.queryDisplay(4, 4, loop);
  assert.equal(atStart.loopActive, true);
  assert.deepEqual(visualIds(atStart), ['start', 'nearEnd']);
  assert.deepEqual(atStart.loopMarkers, [{ beat: 8, round: 0, nextBeat: 4 }]);
  assert.equal(atStart.occurrences[1].endBeat, 8); // nearEnd 8.5 被右边界裁断
  assert.equal(atStart.occurrences[1].baseEndBeat, 8);
  assert.equal(visualIds(atStart).indexOf('end'), -1);
  assert.equal(visualIds(atStart).indexOf('pre'), -1);

  // currentBeat == loopEnd：按 [loopStart, loopEnd) 不激活，回退普通窗口（无副本、无折返线）
  const atEnd = idx.queryDisplay(8, 4, loop);
  assert.equal(atEnd.loopActive, false);
  assert.equal(atEnd.loopInfo, null);
  assert.deepEqual(atEnd.loopMarkers, []);
  assert.deepEqual(visualIds(atEnd), ['nearEnd', 'end']);
  for (const occ of atEnd.occurrences) {
    assert.equal(occ.isPreviewCopy, false);
    assert.equal(occ.roundIndex, 0);
  }

  // 播放头在 loopStart 之前：不激活
  const before = idx.queryDisplay(3.99, 4, loop);
  assert.equal(before.loopActive, false);
  assert.deepEqual(visualIds(before), ['pre', 'start', 'nearEnd']);

  // 关闭 / 非法区间(空、反向、缺字段)：不激活
  const off = idx.queryDisplay(4.5, 8, { enabled: false, start: 4, end: 8 });
  const plain = idx.queryDisplay(4.5, 8, null);
  assert.equal(off.loopActive, false);
  assert.deepEqual(visualIds(off), visualIds(plain));
  assert.equal(idx.queryDisplay(4.5, 8, { enabled: true, start: 8, end: 8 }).loopActive, false);
  assert.equal(idx.queryDisplay(4.5, 8, { enabled: true, start: 8, end: 4 }).loopActive, false);
  assert.equal(idx.queryDisplay(4.5, 8, { enabled: true, start: NaN, end: 8 }).loopActive, false);

  // transport 形状 {loop, loopStart, loopEnd} 与 {enabled, start, end} 等价
  const a = idx.queryDisplay(4.5, 8, { enabled: true, start: 4, end: 8 });
  const b = idx.queryDisplay(4.5, 8, { loop: true, loopStart: 4, loopEnd: 8 });
  assert.deepEqual(b, a);
  assert.equal(b.loopActive, true);

  // 循环激活但预览窗完全在循环内部：没有副本也没有折返线
  const inside = new TargetIndex([tgt('n', 5, 5.2, 60)]).queryDisplay(4.5, 2, loop);
  assert.equal(inside.loopActive, true);
  assert.deepEqual(visualIds(inside), ['n']);
  assert.equal(inside.occurrences[0].isPreviewCopy, false);
  assert.deepEqual(inside.loopMarkers, []);
  const noneInside = new TargetIndex([tgt('n', 4, 4.2, 60)]).queryDisplay(4.5, 3, loop);
  assert.equal(noneInside.loopActive, true);
  assert.deepEqual(noneInside.occurrences, []);
  assert.deepEqual(noneInside.loopMarkers, []);
});

test('queryDisplay 循环：预览边界严格、多轮展开、短循环默认不截断、maxRounds 上限标记 truncated', () => {
  const loop = { enabled: true, start: 4, end: 8 };
  const exact = new TargetIndex([tgt('n', 4, 4.2, 60)]);

  // previewEnd == loopEnd：无未来轮次；折返线在预览上沿仍标记
  const p4 = exact.queryDisplay(4, 4, loop);
  assert.deepEqual(visualIds(p4), ['n']);
  assert.deepEqual(p4.loopMarkers, [{ beat: 8, round: 0, nextBeat: 4 }]);

  // previewEnd = 8.2：下一轮首音 8 可见；再下一轮 12 不可见
  const p42 = exact.queryDisplay(4, 4.2, loop);
  assert.deepEqual(visualIds(p42), ['n', 'n@r1']);

  // previewEnd == 12：起音恰在 previewEnd 的 r2 不显示
  const p8 = exact.queryDisplay(4, 8, loop);
  assert.deepEqual(visualIds(p8), ['n', 'n@r1']);
  assert.deepEqual(p8.loopMarkers, [
    { beat: 8, round: 0, nextBeat: 4 },
    { beat: 12, round: 1, nextBeat: 8 },
  ]);

  // 预览稍多：r2 起音 12 < 12.01 可见
  const p801 = exact.queryDisplay(4, 8.01, loop);
  assert.deepEqual(visualIds(p801), ['n', 'n@r1', 'n@r2']);
  assert.equal(p801.occurrences[2].onsetBeat, 12);
  assert.equal(p801.occurrences[2].endBeat, 12.2);

  // 短循环 0.5 拍 + 16 拍预览：32 轮全部展开，默认上限不触发
  const short = new TargetIndex([tgt('x', 0.1, 0.2, 60)]);
  const many = short.queryDisplay(0, 16, { enabled: true, start: 0, end: 0.5 });
  assert.equal(many.loopActive, true);
  assert.equal(many.truncated, false);
  assert.equal(many.occurrences.length, 32);
  assert.equal(many.occurrences[0].visualId, 'x');
  assert.equal(many.occurrences[0].isPreviewCopy, false);
  assert.equal(many.occurrences[1].visualId, 'x@r1');
  assert.equal(many.occurrences[1].isPreviewCopy, true);
  assert.equal(many.occurrences[31].visualId, 'x@r31');
  assert.equal(many.occurrences[31].roundIndex, 31);
  assert.equal(many.occurrences[31].onsetBeat, 15.6);
  assert.equal(many.occurrences[31].endBeat, 15.7);
  assert.equal(many.occurrences[31].baseEndBeat, 0.2);
  assert.equal(many.loopMarkers.length, 32);
  assert.equal(many.loopMarkers[0].beat, 0.5);
  assert.equal(many.loopMarkers[31].beat, 16);

  // 可配置上限：只展开 r0..r2，并明确标记截断
  const capped = new TargetIndex([tgt('x', 0.1, 0.2, 60)], { maxRounds: 3 });
  const rc = capped.queryDisplay(0, 8, { enabled: true, start: 0, end: 1 });
  assert.deepEqual(rc.occurrences.map(function (o) { return o.roundIndex; }), [0, 1, 2]);
  assert.deepEqual(rc.loopMarkers.map(function (m) { return m.beat; }), [1, 2, 3]);
  assert.equal(rc.truncated, true);

  // 上限足够时同一数据不标截断
  const roomy = new TargetIndex([tgt('x', 0.1, 0.2, 60)], { maxRounds: 10 });
  const rr = roomy.queryDisplay(0, 8, { enabled: true, start: 0, end: 1 });
  assert.equal(rr.occurrences.length, 8); // r0..r7（r8 onset 8.1 越界）
  assert.equal(rr.truncated, false);
});

test('queryDisplay 经过区：pastBeats 前移窗口左界，循环左边界前补上一轮 r<0 视觉副本', () => {
  const A = tgt('A', 5, 6, 60);       // 当前轮 + 未来轮
  const B = tgt('B', 4, 4.5, 62);     // 起音接近 loopStart，无负轮副本
  const C = tgt('C', 7.5, 8.5, 64);   // 跨 loopEnd：baseEnd=8，副本 3.5..4.0
  const D = tgt('D', 7.25, 7.5, 65);  // 副本 3.25..3.5（窗口左界 3.0 之后）
  const E = tgt('E', 5, 5.25, 66);    // 副本 1.0..1.25，远在窗口外
  const F = tgt('F', 3, 3.5, 67);     // 循环前起音，不是循环内容，不应补副本
  const G = tgt('G', 8, 8.5, 68);     // 起音恰在 loopEnd，不属于本循环
  const H = tgt('H', 7.75, 20, 69);   // 跨 loopEnd 长音：裁到 8，副本 3.75..4.0
  const I = tgt('I', 6.75, 7, 70);    // 副本 2.75..3.0 恰结束在窗口左界：不补副本
  const J = tgt('J', 3.25, 4.25, 71); // 循环前起音并跨入 loopStart：不是 r<0 副本
  const all = [I, H, G, F, E, D, C, B, A, J];
  const idx = new TargetIndex(all);
  const loop = { enabled: true, start: 4, end: 8 };
  const res = idx.queryDisplay(4.25, 8, loop, { pastBeats: 1.25 }); // windowStart=3.0, previewEnd=12.25

  assert.equal(res.loopActive, true);
  assert.deepEqual(visualIds(res), [
    'D@r-1', 'C@r-1', 'H@r-1', // 上一轮视觉副本（经过区跨越循环左边界）
    'B', 'A', 'E', 'I', 'D', 'C', 'H', // 当前轮
    'B@r1', 'A@r1', 'E@r1', 'I@r1', 'D@r1', 'C@r1', 'H@r1', 'B@r2', // 未来轮
  ]);
  const byVisual = {};
  for (const occ of res.occurrences) byVisual[occ.visualId] = occ;

  // 负轮副本身份、字段与基准信息（跨右边界仍裁到 loopEnd）
  assert.deepEqual(byVisual['D@r-1'], {
    id: 'D', visualId: 'D@r-1', pitch: 65, role: 'left', velocity: 90,
    onsetBeat: 3.25, endBeat: 3.5, isPreviewCopy: true, roundIndex: -1,
    baseOnsetBeat: 7.25, baseEndBeat: 7.5,
  });
  assert.deepEqual(byVisual['C@r-1'], {
    id: 'C', visualId: 'C@r-1', pitch: 64, role: 'left', velocity: 90,
    onsetBeat: 3.5, endBeat: 4, isPreviewCopy: true, roundIndex: -1,
    baseOnsetBeat: 7.5, baseEndBeat: 8,
  });
  assert.deepEqual(byVisual['H@r-1'], {
    id: 'H', visualId: 'H@r-1', pitch: 69, role: 'left', velocity: 90,
    onsetBeat: 3.75, endBeat: 4, isPreviewCopy: true, roundIndex: -1,
    baseOnsetBeat: 7.75, baseEndBeat: 8,
  });
  // 正轮/当前轮字段不被负轮改动
  assert.deepEqual(byVisual.B, {
    id: 'B', visualId: 'B', pitch: 62, role: 'left', velocity: 90,
    onsetBeat: 4, endBeat: 4.5, isPreviewCopy: false, roundIndex: 0,
    baseOnsetBeat: 4, baseEndBeat: 4.5,
  });
  assert.equal(byVisual['B@r1'].isPreviewCopy, true);
  assert.equal(byVisual['B@r1'].roundIndex, 1);
  assert.equal(byVisual['B@r2'].onsetBeat, 12);
  assert.equal(byVisual['B@r2'].endBeat, 12.5);

  // 负轮只来自循环内容且必须真正与窗口相交：不补窗口外的副本、不补循环外起音
  for (const absent of ['I@r-1', 'E@r-1', 'B@r-1', 'A@r-1', 'F@r-1', 'J@r-1', 'G', 'G@r-1', 'I@r-2']) {
    assert.equal(byVisual[absent], undefined, '不应出现 ' + absent);
  }
  assert.equal(byVisual.F, undefined);
  assert.equal(byVisual.J, undefined);
  assert.equal(byVisual.I.onsetBeat, 6.75); // I 只有当前轮出现，无 2.75..3.0 的负轮副本

  // 对拍独立参考（r<0 线性枚举口径）与 transport 形状
  assert.deepEqual(res.occurrences, bruteDisplay(all, 4.25, 8, loop, 1.25));
  assert.deepEqual(idx.queryDisplay(4.25, 8, { loop: true, loopStart: 4, loopEnd: 8 }, { pastBeats: 1.25 }), res);

  // 统计：三个负轮副本的叶检查计入 targetsScanned（14 基准叶检查 + 3）
  idx.resetStats();
  idx.queryDisplay(4.25, 8, loop);
  const scansWithoutPast = idx.stats.targetsScanned;
  idx.resetStats();
  idx.queryDisplay(4.25, 8, loop, { pastBeats: 1.25 });
  assert.equal(idx.stats.displayQueries, 1);
  assert.equal(idx.stats.targetsScanned, scansWithoutPast + 3);
  assert.equal(idx.stats.occurrencesReturned, res.occurrences.length);

  // 查询是纯的：目标/索引未被修改，重复查询一致
  assert.equal(A.endBeat, 6);
  assert.equal(C.endBeat, 8.5);
  assert.equal(idx.count, 10);
  assert.deepEqual(idx.queryDisplay(4.25, 8, loop, { pastBeats: 1.25 }), res);
});

test('queryDisplay 经过区：仅 windowStart < loopStart-EPS 才补上一轮，轮数由跨界宽度/len 决定', () => {
  const early = tgt('early', 4.25, 4.5, 60);
  const mid = tgt('mid', 4.5, 4.75, 62);
  const late = tgt('late', 4.75, 5, 64);
  const all = [late, early, mid];
  const idx = new TargetIndex(all);
  const loop = { enabled: true, start: 4, end: 5 }; // len = 1
  const pb = 2; // previewEnd = 6.25

  // cb=4.25, pastBeats=2.5 → windowStart=1.75，跨界 2.25 拍 → 3 个负轮（r=-1,-2,-3）
  const p25 = idx.queryDisplay(4.25, pb, loop, { pastBeats: 2.5 });
  assert.deepEqual(visualIds(p25), [
    'late@r-3',
    'early@r-2', 'mid@r-2', 'late@r-2',
    'early@r-1', 'mid@r-1', 'late@r-1',
    'early', 'mid', 'late',
    'early@r1', 'mid@r1', 'late@r1',
  ]);
  assert.equal(p25.occurrences.filter(function (o) { return o.roundIndex < 0; }).length, 7);
  assert.equal(p25.occurrences[0].roundIndex, -3);
  assert.equal(p25.occurrences[0].isPreviewCopy, true);
  assert.equal(p25.occurrences[0].onsetBeat, 1.75);
  assert.equal(p25.occurrences[0].endBeat, 2);
  assert.equal(p25.occurrences[0].baseOnsetBeat, 4.75);
  assert.equal(p25.occurrences[0].baseEndBeat, 5);
  assert.deepEqual(p25.occurrences, bruteDisplay(all, 4.25, pb, loop, 2.5));

  // 跨界 1.25 拍 → 2 个负轮；更早的 r=-3（end <= windowStart）不出现
  const p15 = idx.queryDisplay(4.25, pb, loop, { pastBeats: 1.5 });
  assert.deepEqual(visualIds(p15), [
    'late@r-2',
    'early@r-1', 'mid@r-1', 'late@r-1',
    'early', 'mid', 'late',
    'early@r1', 'mid@r1', 'late@r1',
  ]);
  assert.ok(p15.occurrences.every(function (o) { return o.roundIndex >= -2; }));
  assert.deepEqual(p15.occurrences, bruteDisplay(all, 4.25, pb, loop, 1.5));

  // 跨界 0.25 拍 → 仅 r=-1；且只有真正与窗口相交的 late 副本
  const p05 = idx.queryDisplay(4.25, pb, loop, { pastBeats: 0.5 });
  assert.deepEqual(visualIds(p05), ['late@r-1', 'early', 'mid', 'late', 'early@r1', 'mid@r1', 'late@r1']);
  assert.deepEqual(p05.occurrences, bruteDisplay(all, 4.25, pb, loop, 0.5));

  // windowStart == loopStart：不跨界，即使 pastBeats>0 也不补负轮
  const noCross = idx.queryDisplay(4.25, pb, loop, { pastBeats: 0.25 });
  assert.deepEqual(visualIds(noCross), ['early', 'mid', 'late', 'early@r1', 'mid@r1', 'late@r1']);
  assert.ok(noCross.occurrences.every(function (o) { return o.roundIndex >= 0; }));
  assert.deepEqual(noCross.occurrences, bruteDisplay(all, 4.25, pb, loop, 0.25));

  // pastBeats 缺省、0、负值、NaN 等价：窗口左界就是 currentBeat
  const base = idx.queryDisplay(4.25, pb, loop);
  assert.deepEqual(visualIds(base), ['early', 'mid', 'late', 'early@r1', 'mid@r1', 'late@r1']);
  for (const opt of [undefined, {}, { pastBeats: 0 }, { pastBeats: -2 }, { pastBeats: NaN }]) {
    assert.deepEqual(idx.queryDisplay(4.25, pb, loop, opt), base);
  }

  // 当前拍恰在 loopStart 且窗口伸到其左侧：负轮只从窗口内的尾段开始
  const atStart = idx.queryDisplay(4, pb, loop, { pastBeats: 0.5 }); // windowStart=3.5
  assert.deepEqual(visualIds(atStart), [
    'mid@r-1', 'late@r-1',
    'early', 'mid', 'late',
    'early@r1', 'mid@r1', 'late@r1',
  ]);
  assert.deepEqual(atStart.occurrences, bruteDisplay(all, 4, pb, loop, 0.5));

  // transport 形状与 enabled 形状一致
  assert.deepEqual(
    idx.queryDisplay(4.25, pb, { loop: true, loopStart: 4, loopEnd: 5 }, { pastBeats: 0.5 }).occurrences,
    p05.occurrences
  );

  // 循环不激活（无循环 / 循环关闭）时 pastBeats 只前移普通窗口左界，不产生负轮副本
  const inactive = idx.queryDisplay(6.0, 1, null, { pastBeats: 2.5 });
  assert.equal(inactive.loopActive, false);
  assert.ok(inactive.occurrences.every(function (o) { return o.roundIndex === 0 && o.isPreviewCopy === false; }));
  assert.deepEqual(ids(inactive.occurrences), ['early', 'mid', 'late']);
  assert.deepEqual(inactive.occurrences, bruteDisplay(all, 6.0, 1, null, 2.5));

  // 非循环经过区：刚过线的短音保留，早于窗口左界的不保留
  const plainAll = [tgt('ended', 2, 3.4, 60), tgt('just', 2, 3.6, 62), tgt('long', 1, 10, 64)];
  const plain = new TargetIndex(plainAll);
  assert.deepEqual(ids(plain.queryDisplay(5, 4, null).occurrences), ['long']);
  const withPast = plain.queryDisplay(5, 4, null, { pastBeats: 1.5 }); // windowStart=3.5
  assert.deepEqual(ids(withPast.occurrences), ['long', 'just']);
  assert.deepEqual(withPast.occurrences, bruteDisplay(plainAll, 5, 4, null, 1.5));
  for (const opt of [{ pastBeats: -2 }, { pastBeats: NaN }]) {
    assert.deepEqual(ids(plain.queryDisplay(5, 4, null, opt).occurrences), ['long']);
  }
});

test('queryDisplay 经过区随机对拍：pastBeats 与循环/非循环组合与独立参考一致', () => {
  const rand = mulberry32(0x5eed2024);
  const pitches = [36, 48, 60, 60, 64, 67, 72, 84];
  const roles = ['left', 'right', 'unsplit'];
  const all = [];
  for (let i = 0; i < 220; i++) {
    const onset = Math.floor(rand() * 80) * 0.25;
    const dur = (1 + Math.floor(rand() * 20)) * 0.25;
    all.push(tgt('p' + i, onset, onset + dur, pitches[Math.floor(rand() * pitches.length)],
      roles[i % 3], 40 + Math.floor(rand() * 80)));
  }
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = all[i]; all[i] = all[j]; all[j] = tmp;
  }
  const idx = new TargetIndex(all);
  const previews = [4, 8, 16];
  const pasts = [0, 0.05, 0.25, 0.5, 1.25, 2.5, 4.0, 8.5];
  let negativeSeen = 0;
  let crossingQueries = 0;

  for (let q = 0; q < 260; q++) {
    const ls = Math.floor(rand() * 20) * 0.5;
    const ll = (1 + Math.floor(rand() * 8)) * 0.5;
    const le = ls + ll;
    // 多数查询让 currentBeat 贴近 loopStart，以覆盖窗口跨界；其余任意位置覆盖不跨界/非激活
    const cb = q % 3 === 0
      ? Math.floor(rand() * 100) * 0.25 - 1
      : ls + Math.floor(rand() * 5) * 0.25;
    const pb = previews[Math.floor(rand() * previews.length)];
    const past = pasts[Math.floor(rand() * pasts.length)];
    let argLoop = null;
    let oracleLoop = null;
    const kind = Math.floor(rand() * 5);
    if (kind <= 2) {
      oracleLoop = { enabled: true, start: ls, end: le };
      argLoop = oracleLoop;
    } else if (kind === 3) {
      oracleLoop = { enabled: true, start: ls, end: le };
      argLoop = { loop: true, loopStart: ls, loopEnd: le };
    } else {
      oracleLoop = { enabled: false, start: ls, end: le };
      argLoop = oracleLoop;
    }
    const opts = past === 0 ? undefined : { pastBeats: past };
    const got = idx.queryDisplay(cb, pb, argLoop, opts);
    const wantOcc = bruteDisplay(all, cb, pb, oracleLoop, past);
    assert.deepEqual(got.occurrences, wantOcc,
      'q=' + q + ' cb=' + cb + ' pb=' + pb + ' loop=' + JSON.stringify(argLoop) + ' past=' + past);
    const active = !!(oracleLoop.enabled && cb >= ls - EPS && cb < le - EPS);
    assert.equal(got.loopActive, active);
    assert.deepEqual(got.loopInfo, active ? { start: ls, end: le, length: ll } : null);
    assert.deepEqual(got.loopMarkers, active ? bruteMarkers(cb, pb, oracleLoop) : []);
    const neg = wantOcc.filter(function (o) { return o.roundIndex < 0; }).length;
    if (neg > 0) {
      negativeSeen += neg;
      crossingQueries++;
      assert.ok(cb - past < ls - EPS, '有负轮副本时窗口必须跨过 loopStart');
    }
  }
  assert.ok(negativeSeen > 50, '应覆盖足够多的负轮副本，实际 ' + negativeSeen);
  assert.ok(crossingQueries > 20, '应覆盖足够多的跨界查询，实际 ' + crossingQueries);
});

test('queryDisplay 随机对拍：与独立参考实现的可见出现、轮次、字段、顺序一致', () => {
  const rand = mulberry32(20241224);
  const pitches = [36, 48, 60, 60, 64, 67, 72, 84];
  const roles = ['left', 'right', 'unsplit'];
  const all = [];
  for (let i = 0; i < 180; i++) {
    const onset = Math.floor(rand() * 80) * 0.25; // 0..19.75，二进制可精确表示
    const dur = (1 + Math.floor(rand() * 20)) * 0.25; // 0.25..5 拍
    all.push(tgt('r' + i, onset, onset + dur, pitches[Math.floor(rand() * pitches.length)],
      roles[i % 3], 40 + Math.floor(rand() * 80)));
  }
  // 打乱输入顺序，验证索引仍稳定排序
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = all[i]; all[i] = all[j]; all[j] = tmp;
  }
  const idx = new TargetIndex(all);

  const overlaps = [0.25, 1, 4, 12];
  for (let q = 0; q < 60; q++) {
    const start = Math.floor(rand() * 84) * 0.25 - 1; // -1..19.75
    const len = overlaps[Math.floor(rand() * overlaps.length)];
    const got = idx.queryOverlaps(start, start + len);
    const want = bruteOverlaps(all, start, start + len);
    assert.deepEqual(ids(got), ids(want));
    // 返回原目标引用，保持稳定顺序
    for (let k = 0; k < got.length; k++) assert.ok(got[k] === want[k]);
  }

  for (let q = 0; q < 60; q++) {
    const pitch = pitches[Math.floor(rand() * pitches.length)];
    const min = Math.floor(rand() * 84) * 0.25 - 1;
    const max = min + Math.floor(rand() * 40) * 0.25;
    const got = idx.queryPitchRange(pitch, min, max);
    const want = brutePitchRange(all, pitch, min, max);
    assert.deepEqual(ids(got), ids(want));
  }

  const previews = [4, 8, 16];
  for (let q = 0; q < 120; q++) {
    const cb = Math.floor(rand() * 100) * 0.25 - 1; // -1..23.75
    const pb = previews[Math.floor(rand() * previews.length)];
    const ls = Math.floor(rand() * 20) * 0.5;
    const ll = (1 + Math.floor(rand() * 6)) * 0.5;
    let argLoop = null; // 传给被测实现（含 transport 形状）
    let loop = null; // 归一化后的 {enabled,start,end}，供参考实现使用
    const kind = Math.floor(rand() * 4);
    if (kind === 1) {
      loop = { enabled: true, start: ls, end: ls + ll };
      argLoop = loop;
    } else if (kind === 2) {
      loop = { enabled: false, start: ls, end: ls + ll };
      argLoop = loop;
    } else if (kind === 3) {
      loop = { enabled: true, start: ls, end: ls + ll };
      argLoop = { loop: true, loopStart: ls, loopEnd: ls + ll };
    }
    const got = idx.queryDisplay(cb, pb, argLoop);
    const active = !!(loop && loop.enabled && loop.end - loop.start > EPS
      && cb >= loop.start - EPS && cb < loop.end - EPS);
    const wantOcc = bruteDisplay(all, cb, pb, active ? loop : null);
    assert.deepEqual(got.occurrences, wantOcc, 'seed query ' + q + ' cb=' + cb + ' pb=' + pb + ' loop=' + JSON.stringify(argLoop));
    assert.equal(got.loopActive, active);
    assert.deepEqual(got.loopInfo, active ? { start: loop.start, end: loop.end, length: loop.end - loop.start } : null);
    assert.deepEqual(got.loopMarkers, active ? bruteMarkers(cb, pb, loop) : []);
    assert.equal(got.truncated, false);
  }
});

test('queryDisplay 经过区性能：循环区 20,000 目标、pastBeats 小时只扫描窗口附近，统计计入且不随循环区线性增长', () => {
  function denseLoop(loopLength, spacing) {
    const count = Math.round(loopLength / spacing);
    const arr = new Array(count);
    for (let i = 0; i < count; i++) {
      const onset = 1000 + i * spacing;
      arr[i] = tgt('n' + i, onset, onset + 0.04, 36 + (i % 49), i % 2 ? 'right' : 'left', 80);
    }
    return arr;
  }
  const longAll = denseLoop(200, 0.01); // 20,000 个目标，循环长 200 拍
  const shortAll = denseLoop(20, 0.01); // 2,000 个目标，循环长 20 拍（本地密度与窗口相同）
  assert.equal(longAll.length, 20000);
  assert.equal(shortAll.length, 2000);
  const longIdx = new TargetIndex(longAll);
  const shortIdx = new TargetIndex(shortAll);
  const longLoop = { enabled: true, start: 1000, end: 1200 };
  const shortLoop = { enabled: true, start: 1000, end: 1020 };
  const cb = 1000.1;
  const pb = 1; // previewEnd=1001.1，避免未来轮干扰
  const past = 0.25; // windowStart=999.85 < loopStart=1000，跨界 0.15 拍 → 1 个负轮

  longIdx.resetStats();
  const longRes = longIdx.queryDisplay(cb, pb, longLoop, { pastBeats: past });
  const longStats = Object.assign({}, longIdx.stats);
  shortIdx.resetStats();
  const shortRes = shortIdx.queryDisplay(cb, pb, shortLoop, { pastBeats: past });
  const shortStats = Object.assign({}, shortIdx.stats);

  function countsByRound(result) {
    const m = {};
    for (const o of result.occurrences) m[o.roundIndex] = (m[o.roundIndex] || 0) + 1;
    return m;
  }
  const negLong = longRes.occurrences.filter(function (o) { return o.roundIndex < 0; });
  assert.equal(longRes.occurrences.length, 128);
  assert.deepEqual(countsByRound(longRes), { '-1': 18, '0': 110 });
  assert.deepEqual(countsByRound(shortRes), { '-1': 18, '0': 110 });
  assert.equal(negLong.length, 18);

  // 上一轮副本的叶检查计入 targetsScanned；本负载总扫描 128，而不是循环区 20,000
  assert.equal(longStats.displayQueries, 1);
  assert.equal(longStats.occurrencesReturned, 128);
  assert.equal(longStats.targetsScanned, 128);
  assert.equal(longStats.targetsScanned, longRes.occurrences.length);
  assert.ok(longStats.treeNodesVisited > 0 && longStats.treeNodesVisited < 400,
    'treeNodesVisited=' + longStats.treeNodesVisited);
  assert.ok(longStats.targetsScanned < longAll.length / 20);

  // 循环区扩大 10 倍（2k → 20k）但本地窗口相同：扫描数与各轮出现数不随循环区增长
  assert.equal(shortStats.targetsScanned, longStats.targetsScanned);
  assert.equal(shortStats.occurrencesReturned, longStats.occurrencesReturned);
  assert.ok(shortStats.treeNodesVisited > 0 && shortStats.treeNodesVisited < 400,
    'treeNodesVisited=' + shortStats.treeNodesVisited);

  // 与独立 brute-force（旧版线性负轮口径）逐字段对拍
  assert.deepEqual(longRes.occurrences, bruteDisplay(longAll, cb, pb, longLoop, past));
  assert.deepEqual(shortRes.occurrences, bruteDisplay(shortAll, cb, pb, shortLoop, past));

  // 负轮副本来自循环末尾的 18 个目标，字段与裁断正确
  assert.equal(negLong[0].visualId, 'n19982@r-1');
  assert.equal(negLong[0].id, 'n19982');
  assert.equal(negLong[0].roundIndex, -1);
  assert.equal(negLong[0].isPreviewCopy, true);
  assert.ok(Math.abs(negLong[0].baseOnsetBeat - 1199.82) < 1e-9);
  assert.ok(Math.abs(negLong[0].onsetBeat - 999.82) < 1e-9);
  assert.ok(Math.abs(negLong[0].endBeat - 999.86) < 1e-9);
  assert.equal(negLong[17].visualId, 'n19999@r-1');
  assert.ok(Math.abs(negLong[17].baseOnsetBeat - 1199.99) < 1e-9);
  assert.equal(negLong[17].baseEndBeat, 1200); // 跨 loopEnd 的长音先裁断
  assert.equal(negLong[17].endBeat, 1000);
  // 只来自窗口平移真正覆盖到的尾部目标，而不是整个循环区
  for (const occ of negLong) {
    const baseIdx = Number(occ.id.slice(1));
    assert.ok(baseIdx >= 1982 && baseIdx <= 19999, occ.id);
  }

  // windowStart=1000.05 不低于 loopStart-EPS：无需补上一轮，也无额外扫描
  longIdx.resetStats();
  const noCross = longIdx.queryDisplay(cb, pb, longLoop, { pastBeats: 0.05 });
  const noCrossStats = Object.assign({}, longIdx.stats);
  assert.equal(noCross.occurrences.length, 108);
  assert.ok(noCross.occurrences.every(function (o) { return o.roundIndex === 0; }));
  assert.equal(noCrossStats.targetsScanned, 108);
  assert.equal(noCrossStats.targetsScanned, noCross.occurrences.length);
  assert.deepEqual(noCross.occurrences, bruteDisplay(longAll, cb, pb, longLoop, 0.05));

  // 循环中部目标不参与负轮扫描：把中部删空（只保留窗口附近与循环末尾）结果不变
  const trimmedAll = longAll.filter(function (t) {
    const i = Number(t.id.slice(1));
    return i <= 120 || i >= 1980;
  });
  const trimmedIdx = new TargetIndex(trimmedAll);
  trimmedIdx.resetStats();
  const trimmedRes = trimmedIdx.queryDisplay(cb, pb, longLoop, { pastBeats: past });
  assert.deepEqual(trimmedRes.occurrences, longRes.occurrences);
  assert.equal(trimmedIdx.stats.targetsScanned, longStats.targetsScanned);
});

test('性能行为：50,000 目标时可见查询/重叠/音高查询只访问局部，结果与参考一致', () => {
  const N = 50000;
  const all = new Array(N);
  for (let i = 0; i < N; i++) {
    const onset = i * 0.25;
    all[i] = tgt('n' + i, onset, onset + 0.2, 36 + (i % 49), i % 2 ? 'right' : 'left', 80);
  }
  // 少量跨窗长音（起音在 900/950，分别结束于 1010/1005）与循环内跨界长音（1002→1010）
  all[3600].endBeat = 1010;
  all[3800].endBeat = 1005;
  all[4008].endBeat = 1010;
  const idx = new TargetIndex(all);
  assert.equal(idx.count, N);
  assert.equal(idx.targets.length, N);

  // 1) 直接重叠查询：窗口内 32 个短音 + 2 个从窗口前跨入的长音
  idx.resetStats();
  const ov = idx.queryOverlaps(1000, 1008);
  assert.equal(ov.length, 34);
  assert.deepEqual(ids(ov.slice(0, 3)), ['n3600', 'n3800', 'n4000']);
  assert.equal(ov[33].id, 'n4031');
  assert.equal(idx.stats.overlapQueries, 1);
  assert.equal(idx.stats.targetsScanned, 34); // 仅 34 次叶检查，而非 50,000
  assert.ok(idx.stats.treeNodesVisited < 1000, 'treeNodesVisited=' + idx.stats.treeNodesVisited);
  assert.ok(idx.stats.targetsScanned < N / 1000);

  // 2) 非循环可见窗口：结果同重叠集合，仍只访问局部
  idx.resetStats();
  const plain = idx.queryDisplay(1000, 8, { enabled: false });
  assert.deepEqual(ids(plain.occurrences), ids(ov));
  assert.equal(idx.stats.occurrencesReturned, 34);
  assert.equal(idx.stats.targetsScanned, 34);
  assert.ok(idx.stats.treeNodesVisited < 1000, 'treeNodesVisited=' + idx.stats.treeNodesVisited);

  // 3) 循环可见窗口：16 拍预览、4 拍循环，64 个出现；只扫描循环内 16 个基准目标
  idx.resetStats();
  const loop = { enabled: true, start: 1000, end: 1004 };
  const loopRes = idx.queryDisplay(1000.5, 16, loop);
  const expectedLoop = bruteDisplay(all, 1000.5, 16, loop);
  assert.equal(loopRes.loopActive, true);
  assert.equal(loopRes.occurrences.length, 64);
  assert.deepEqual(ids(loopRes.occurrences), ids(expectedLoop));
  assert.deepEqual(loopRes.occurrences, expectedLoop);
  assert.equal(idx.stats.targetsScanned, 30); // 当前轮 14 个叶检查 + 未来轮 16 个基准候选
  assert.ok(idx.stats.treeNodesVisited < 1000, 'treeNodesVisited=' + idx.stats.treeNodesVisited);
  assert.ok(idx.stats.targetsScanned < loopRes.occurrences.length);
  assert.deepEqual(loopRes.loopMarkers.map(function (m) { return m.beat; }), [1004, 1008, 1012, 1016]);

  // 4) 末尾窗口（长前缀）：最大结束拍剪枝仍只访问窗口附近
  idx.resetStats();
  const tail = idx.queryOverlaps(12490, 12498);
  assert.equal(tail.length, 32);
  assert.equal(tail[0].id, 'n49960');
  assert.equal(tail[31].id, 'n49991');
  assert.equal(idx.stats.targetsScanned, 32);
  assert.ok(idx.stats.treeNodesVisited < 1000, 'treeNodesVisited=' + idx.stats.treeNodesVisited);

  // 5) 音高范围查询：只二分该音高桶，检查数量等于返回数量
  idx.resetStats();
  const pr = idx.queryPitchRange(60, 2000, 2010);
  const wantPr = brutePitchRange(all, 60, 2000, 2010);
  assert.ok(wantPr.length > 0);
  assert.deepEqual(ids(pr), ids(wantPr));
  assert.equal(idx.stats.pitchQueries, 1);
  assert.equal(idx.stats.targetsScanned, pr.length);
  assert.equal(idx.stats.treeNodesVisited, 0);
  assert.deepEqual(idx.queryPitchRange(35, 0, 20000), []); // 该负载只有 36–84
  assert.equal(idx.stats.targetsScanned, pr.length);

  // 6) 扫描计数有界是行为断言，不依赖机器绝对耗时；索引不改变目标
  assert.equal(all[3600].onsetBeat, 900);
  assert.equal(idx.targets[3600], all[3600]);
});
