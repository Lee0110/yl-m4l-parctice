'use strict';

// 视图模型纯函数单测：直接读取 src/core/view-model.js，不依赖构建产物。
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/core/view-model.js');

const TOP = V.VM_TOP_BAR_HEIGHT;

function approx(actual, expected, eps, msg) {
  assert.ok(Math.abs(actual - expected) <= (eps === undefined ? 1e-6 : eps),
    (msg || 'approx') + ': ' + actual + ' vs ' + expected);
}

function viewOf(overrides) {
  return V.buildPracticeView(Object.assign({
    x: 0, y: TOP, width: 1120, height: 780 - TOP,
    currentBeat: 4, previewBeats: 8, occurrences: [],
    livePitches: [], sustains: [], trails: [], nowMs: 2000,
    loopActive: false, loopMarkers: [],
  }, overrides || {}));
}

test('49 键 C2–C6 几何：29 白 + 20 黑，真实键中心，黑键落在白键边界', () => {
  const kb = V.buildKeyboardLayout(0, 500, 980, 140);
  assert.equal(kb.totalWhites, 29);
  assert.equal(kb.totalBlacks, 20);
  assert.equal(Object.keys(kb.keysByPitch).length, 49);
  assert.equal(kb.keysByPitch[36].name, 'C2');
  assert.equal(kb.keysByPitch[36].black, false);
  assert.equal(kb.keysByPitch[36].x, 0);
  assert.equal(kb.keysByPitch[37].black, true);
  assert.equal(kb.keysByPitch[60].name, 'C4');
  assert.equal(kb.keysByPitch[84].name, 'C6');
  approx(kb.keysByPitch[84].x, kb.unit * 28);
  // 白键中心在每列中点
  for (const wk of kb.whiteKeys) {
    approx(wk.centerX, wk.x + wk.w / 2);
    approx(wk.centerX, (wk.whiteIndex + 0.5) * kb.unit);
  }
  // 黑键中心落在相邻白键交界（第 whiteIndex 条白键分界）
  for (const bk of kb.blackKeys) {
    approx(bk.centerX, bk.whiteIndex * kb.unit);
    approx(bk.centerX, bk.x + bk.w / 2);
    assert.ok(bk.h < kb.keysByPitch[36].h);
    assert.ok(Math.abs(bk.w - kb.unit * 0.62) < 1e-9);
  }
  approx(kb.keysByPitch[37].centerX, kb.unit);
  assert.equal(kb.keysByPitch[41].name, 'F2');
  assert.equal(kb.keysByPitch[42].black, true);
  assert.equal(V.noteName(60), 'C4');
  assert.equal(V.noteName(35), 'B1');
  assert.equal(V.noteName(85), 'C#6');
  assert.equal(V.roleGlyph('left'), 'L');
  assert.equal(V.roleGlyph('right'), 'R');
  assert.equal(V.roleGlyph('unsplit'), '');
  assert.equal(V.isBlackKey(61), true);
  assert.equal(V.isBlackKey(60), false);
});

test('同一窗口切换 49/61/88 键，覆盖完整音域且保持横向键位、纵向时值和缓存正确', () => {
  const allPitches = Array.from({ length: 128 }, (_, pitch) => pitch);
  const occurrences = allPitches.map(pitch => ({ pitch, role: 'right', onsetBeat: 4, endBeat: 5 }));
  const onsets = allPitches.map(pitch => ({ pitch, kind: 'hit', t: 1900 }));
  const trails = occurrences.map(o => ({ ...o, endedAt: 1900 }));
  const baseline = viewOf({ occurrences });
  let previous;
  for (const [size, low, high, whites, blacks, first, last] of [
    [49, 36, 84, 29, 20, 'C2', 'C6'],
    [61, 36, 96, 36, 25, 'C2', 'C7'],
    [88, 21, 108, 52, 36, 'A0', 'C8'],
    [49, 36, 84, 29, 20, 'C2', 'C6'],
  ]) {
    const v = viewOf({ keyboardSize: size, occurrences, livePitches: allPitches, sustains: occurrences, trails });
    const kb = v.keyboard;
    assert.notEqual(kb, previous);
    assert.equal(kb, viewOf({ keyboardSize: size }).keyboard);
    previous = kb;
    assert.deepEqual([kb.keyboardSize, kb.lowKey, kb.highKey, kb.totalWhites, kb.totalBlacks],
      [size, low, high, whites, blacks]);
    assert.equal(kb.keysByPitch[low].name, first);
    assert.equal(kb.keysByPitch[high].name, last);
    approx(kb.keysByPitch[low].x, 0);
    approx(kb.keysByPitch[high].x + kb.unit, 1120);
    for (const black of kb.blackKeys) {
      approx(black.centerX, kb.keysByPitch[black.pitch - 1].x + kb.unit);
      approx(black.centerX, kb.keysByPitch[black.pitch + 1].x);
    }
    assert.equal(v.verticals.length, whites);
    assert.deepEqual(v.outOfRangeHints.map(h => [h.pitch, h.extra]), [[low - 1, low - 1], [high + 1, 126 - high]]);
    const expected = allPitches.slice(low, high + 1);
    assert.deepEqual(v.livePitches, expected);
    assert.deepEqual(Object.keys(v.targetRoles).map(Number), expected);
    const fb = V.vmComputeFeedback(onsets, trails, 2000, size);
    for (const items of [v.blocks, v.sustainBeams, v.trailBeams, fb.symbols, fb.trails]) {
      assert.deepEqual(items.map(item => item.pitch), expected);
    }
    for (const [i, block] of v.blocks.entries()) {
      const center = kb.keysByPitch[block.pitch].centerX;
      approx(block.x + block.w / 2, center);
      approx(v.sustainBeams[i].x, center);
      approx(v.trailBeams[i].x, center);
      approx(block.y, baseline.blocks[0].y);
      approx(block.h, baseline.blocks[0].h);
    }
  }
  for (const keyboardSize of [undefined, null, -1, 76, NaN]) {
    assert.equal(viewOf({ keyboardSize }).keyboard, previous);
    assert.equal(V.vmComputeFeedback(onsets, [], 2000, keyboardSize).symbols.length, 49);
  }
});

test('演奏区几何：键盘随内容高按 14% 缩放，判定线在瀑布 80%，每拍高度=线上高度/预览拍数', () => {
  const cases = [
    { W: 760, H: 520, kb: 66 },
    { W: 1120, H: 780, kb: 102 },
    { W: 1400, H: 900, kb: 119 },
    { W: 2560, H: 1440, kb: 195 },
  ];
  for (const c of cases) {
    const ch = c.H - TOP;
    const v = viewOf({ width: c.W, height: ch });
    assert.equal(v.keyboardHeight, c.kb, c.W + 'x' + c.H + ' keyboard height');
    assert.equal(v.keyboardHeight, Math.round(ch * 0.14));
    assert.equal(v.keyboardY, TOP + ch - c.kb);
    approx(v.judgementY, TOP + (v.keyboardY - TOP) * 0.8);
    approx(v.waterfall.pixelsPerBeat, (v.judgementY - TOP) / 8);
    approx(v.waterfall.passedHeight, (v.keyboardY - TOP) * 0.2);
    assert.equal(v.waterfall.top, TOP);
    assert.equal(v.keyboard.totalWhites, 29);
    assert.equal(v.keyboard.totalBlacks, 20);
  }
});

test('音块几何：下沿=起音、上沿=结束；长音分未来/经过两段；过去音只画经过区且无标签无键框', () => {
  const v = viewOf({
    currentBeat: 5,
    occurrences: [
      { id: 'future', role: 'left', pitch: 60, onsetBeat: 6, endBeat: 8 },
      { id: 'long', role: 'right', pitch: 61, onsetBeat: 2, endBeat: 10 },
      { id: 'past', role: 'left', pitch: 64, onsetBeat: 3.2, endBeat: 4.2 },
      { id: 'offHigh', role: 'right', pitch: 85, onsetBeat: 6, endBeat: 7 },
      { id: 'offLow', role: 'left', pitch: 35, onsetBeat: 6, endBeat: 7 },
    ],
    livePitches: [61],
  });
  const ppb = v.waterfall.pixelsPerBeat;
  const byId = {};
  for (const b of v.blocks) byId[b.id] = b;
  assert.equal(v.blocks.length, 3);

  const future = byId.future;
  approx(future.y + future.h, v.judgementY - (6 - 5) * ppb);
  approx(future.y, v.judgementY - (8 - 5) * ppb);
  approx(future.futureH, future.h);
  assert.equal(future.passedH, 0);
  assert.equal(future.passedOnly, false);
  assert.equal(future.glyph, 'L');
  approx(future.centerX, v.keyboard.keysByPitch[60].centerX);
  approx(future.x + future.w / 2, v.keyboard.keysByPitch[60].centerX);

  const long = byId.long;
  assert.equal(long.keyBlack, true);
  approx(long.centerX, v.keyboard.keysByPitch[61].centerX);
  approx(long.futureY, v.judgementY - (10 - 5) * ppb);
  approx(long.futureH, (10 - 5) * ppb); // 上沿到判定线
  approx(long.passedY, v.judgementY);
  // 起音在 3 拍前，已落到键盘上沿以下：经过区部分被裁到键盘上沿
  assert.equal(long.clippedBottom, true);
  approx(long.passedH, v.keyboardY - v.judgementY);
  approx(long.y + long.h, v.keyboardY);
  assert.equal(long.passedOnly, false);
  assert.equal(long.labelVisible, true);
  assert.ok(long.labelY <= v.judgementY);

  const past = byId.past;
  assert.equal(past.passedOnly, true);
  assert.equal(past.label, '');
  assert.equal(past.labelVisible, false);
  assert.equal(past.futureH, 0);
  approx(past.passedY, v.judgementY - (4.2 - 5) * ppb);
  approx(past.passedH, (4.2 - 3.2) * ppb);

  // 越界目标：不画音块，只给最近音名与额外数量
  assert.equal(v.outOfRangeBelow.length, 1);
  assert.equal(v.outOfRangeBelow[0].name, 'B1');
  assert.equal(v.outOfRangeAbove.length, 1);
  assert.equal(v.outOfRangeAbove[0].name, 'C#6');

  // 实按 + 目标角色
  assert.equal(v.liveSet[61], true);
  assert.equal(v.liveSet[60], undefined);
  assert.deepEqual(v.targetRoles[60], ['left']);
  assert.deepEqual(v.targetRoles[61], ['right']);
  // 过去音与越界音不留键框
  assert.deepEqual(v.targetRoles[64] || [], []);
  assert.deepEqual(v.targetRoles[85] || [], []);
});

test('音块标签与紧凑模式：左右手刻线、音名模式、极短音简化、同音连奏间隙、黑白键文字装不下隐藏', () => {
  const occurrences = [
    { id: 'L', role: 'left', pitch: 60, onsetBeat: 6, endBeat: 7 },
    { id: 'R', role: 'right', pitch: 62, onsetBeat: 6, endBeat: 7 },
    { id: 'U', role: 'unsplit', pitch: 64, onsetBeat: 6, endBeat: 7 },
    { id: 'tiny', role: 'left', pitch: 65, onsetBeat: 6, endBeat: 6.02 },
    { id: 'sharp', role: 'left', pitch: 61, onsetBeat: 6, endBeat: 7 },
  ];
  const hands = viewOf({ currentBeat: 5, occurrences });
  const hb = {};
  for (const b of hands.blocks) hb[b.id] = b;
  assert.equal(hb.L.glyph, 'L');
  assert.equal(hb.L.labelVisible, true);
  assert.equal(hb.L.label, 'L');
  assert.equal(hb.L.sideTick, 'left');
  assert.equal(hb.R.label, 'R');
  assert.equal(hb.R.sideTick, 'right');
  assert.equal(hb.U.label, '');
  assert.equal(hb.U.labelVisible, false);
  assert.equal(hb.U.sideTick, '');
  assert.equal(hb.tiny.compact, true);
  assert.equal(hb.tiny.labelVisible, false);
  assert.equal(hb.tiny.sideTick, 'left');
  assert.equal(hb.sharp.keyBlack, true);
  assert.equal(hb.sharp.sideTick, 'left');

  const notes = viewOf({ currentBeat: 5, occurrences, displayMode: 'notes' });
  const nb = {};
  for (const b of notes.blocks) nb[b.id] = b;
  assert.equal(nb.L.label, 'C4');
  assert.equal(nb.R.label, 'D4');
  assert.equal(nb.U.label, 'E4');
  assert.equal(nb.U.labelVisible, true);
  assert.equal(nb.sharp.role, 'left');
  assert.equal(nb.sharp.sideTick, 'left');
  assert.equal(nb.tiny.labelVisible, false); // 紧凑不可见

  // 默认 1120 宽：黑键 C#4 音名仍可显示（装得下）
  assert.equal(nb.sharp.label, 'C#4');
  assert.equal(nb.sharp.labelVisible, true);

  // 同一起音的和弦下沿齐平；同音连奏留可见间隙
  const chord = viewOf({
    currentBeat: 5,
    occurrences: [
      { id: 'a', role: 'left', pitch: 60, onsetBeat: 6, endBeat: 7 },
      { id: 'b', role: 'right', pitch: 64, onsetBeat: 6, endBeat: 8 },
      { id: 'c1', role: 'left', pitch: 67, onsetBeat: 6, endBeat: 6.5 },
      { id: 'c2', role: 'left', pitch: 67, onsetBeat: 6.6, endBeat: 7 },
      { id: 'c3', role: 'left', pitch: 69, onsetBeat: 6, endBeat: 6.5 },
      { id: 'c4', role: 'left', pitch: 69, onsetBeat: 6.5, endBeat: 7 }, // 紧邻连奏（end==下一个 onset）
    ],
  });
  const cb = {};
  for (const b of chord.blocks) cb[b.id] = b;
  approx(cb.a.y + cb.a.h, cb.b.y + cb.b.h);
  assert.ok(cb.c1.y > cb.c2.y + cb.c2.h, '同音连奏两次起音之间应有间隙');
  assert.equal(cb.c1.visualId, 'c1');
  assert.equal(cb.c2.visualId, 'c2');
  // 边界相接的同音连奏仍保留约 2px 可见间隙（上下各收 1px），不粘连成一条长音
  approx(cb.c3.y - (cb.c4.y + cb.c4.h), 2, 1e-6, '相邻同音之间应有 2px 渲染间隙');
});

test('目标键框：当前与预览窗口内才描框；左右同键双角色有序；跨入的长音保留；预览外排除', () => {
  const v = viewOf({
    currentBeat: 5, previewBeats: 8,
    occurrences: [
      { id: 'both', role: 'right', pitch: 60, onsetBeat: 6, endBeat: 7 },
      { id: 'both2', role: 'left', pitch: 60, onsetBeat: 8, endBeat: 9 },
      { id: 'uns', role: 'unsplit', pitch: 62, onsetBeat: 6, endBeat: 7 },
      { id: 'mix', role: 'right', pitch: 62, onsetBeat: 6.5, endBeat: 7.5 },
      { id: 'long', role: 'left', pitch: 64, onsetBeat: 1, endBeat: 6 },
      { id: 'ended', role: 'left', pitch: 65, onsetBeat: 1, endBeat: 2 },
      { id: 'beyond', role: 'left', pitch: 67, onsetBeat: 13, endBeat: 14 },
    ],
  });
  assert.deepEqual(v.targetRoles[60], ['left', 'right']);
  assert.deepEqual(v.targetRoles[62], ['right', 'unsplit']);
  assert.deepEqual(v.targetRoles[64], ['left']);
  assert.equal(v.targetRoles[65], undefined);
  assert.equal(v.targetRoles[67], undefined);
});

test('网格：可信拍线覆盖经过区与预览区；每 4 拍小节线与小节号；竖线含八度线', () => {
  const v = viewOf({ currentBeat: 5.5, previewBeats: 8, beatsPerBar: 4 });
  assert.ok(v.beats.length > 0);
  for (const b of v.beats) {
    assert.ok(Number.isInteger(b.beat), '拍线为整数拍');
    assert.ok(b.y >= v.waterfall.top - 1e-6 && b.y <= v.keyboardY + 1e-6);
  }
  const at6 = v.beats.find(b => b.beat === 6);
  const at8 = v.beats.find(b => b.beat === 8);
  const at4 = v.beats.find(b => b.beat === 4);
  assert.ok(at6 && at8 && at4);
  assert.equal(at6.isBar, false);
  assert.equal(at8.isBar, true);
  assert.equal(at4.isBar, true);
  const labels = {};
  for (const l of v.barLabels) labels[l.beat] = l.text;
  assert.equal(labels[8], '3');
  assert.equal(labels[4], '2');
  approx(at6.y, v.judgementY - 0.5 * v.waterfall.pixelsPerBeat);
  assert.equal(v.verticals.length, 29);
  assert.equal(v.verticals.filter(x => x.octave).length, 5); // C2..C6
});

test('循环标记：紫色折返线落位；后续轮次降低明度且只铺一次字；过密不铺字', () => {
  const v = viewOf({
    currentBeat: 5.5, previewBeats: 8,
    loopMarkers: [
      { beat: 8, nextBeat: 4, round: 0 },
      { beat: 12, nextBeat: 8, round: 1 },
      { beat: 20, nextBeat: 16, round: 3 },
    ],
  });
  assert.equal(v.loopMarkers.length, 2);
  approx(v.loopMarkers[0].y, v.judgementY - 2.5 * v.waterfall.pixelsPerBeat);
  assert.equal(v.loopMarkers[0].dim, false);
  assert.equal(v.loopMarkers[0].showLabel, true);
  assert.equal(v.loopMarkers[1].dim, true);
  assert.equal(v.loopMarkers[1].showLabel, false);

  // 密集折返（>4 个可见边界）不反复铺字
  const dense = viewOf({
    currentBeat: 5.5, previewBeats: 16,
    loopMarkers: [
      { beat: 6.5, round: 1 }, { beat: 7, round: 2 }, { beat: 7.5, round: 3 },
      { beat: 8, round: 4 }, { beat: 8.5, round: 5 },
    ],
  });
  assert.equal(dense.loopMarkers.length, 5);
  assert.equal(dense.loopMarkers.some(m => m.showLabel), false);
});

test('越界提示：每端只给最近越界音名和额外数量；窗口外不给', () => {
  const v = viewOf({
    currentBeat: 5,
    occurrences: [
      { id: 'l1', role: 'left', pitch: 35, onsetBeat: 6, endBeat: 7 },
      { id: 'l2', role: 'left', pitch: 34, onsetBeat: 6, endBeat: 7 },
      { id: 'l3', role: 'left', pitch: 30, onsetBeat: 7, endBeat: 8 },
      { id: 'h1', role: 'right', pitch: 85, onsetBeat: 6, endBeat: 7 },
      { id: 'h2', role: 'right', pitch: 90, onsetBeat: 6, endBeat: 7 },
      { id: 'hout', role: 'right', pitch: 95, onsetBeat: 15, endBeat: 16 },
    ],
  });
  assert.equal(v.blocks.length, 0);
  assert.equal(v.outOfRangeBelow.length, 1);
  assert.equal(v.outOfRangeBelow[0].pitch, 35);
  assert.equal(v.outOfRangeBelow[0].name, 'B1');
  assert.equal(v.outOfRangeBelow[0].extra, 2);
  assert.equal(v.outOfRangeAbove.length, 1);
  assert.equal(v.outOfRangeAbove[0].pitch, 85);
  assert.equal(v.outOfRangeAbove[0].name, 'C#6');
  assert.equal(v.outOfRangeAbove[0].extra, 1);
  assert.equal(v.outOfRangeHints.length, 2);
});

test('持续重合与余光：按 occurrence 身份匹配，不串下一个同音；520ms 渐隐；反馈关闭清光效', () => {
  const occurrences = [
    { id: 'tA', role: 'left', pitch: 60, onsetBeat: 2, endBeat: 6 },
    { id: 'tB', role: 'left', pitch: 60, onsetBeat: 7, endBeat: 8 },
    { id: 'tC', role: 'right', pitch: 64, onsetBeat: 4, endBeat: 9 },
    // 循环副本：视觉 id 为 base@r1，sustain 的 targetId 仍是 base id
    { id: 'tD', visualId: 'tD@r1', role: 'right', pitch: 67, onsetBeat: 11, endBeat: 13, isPreviewCopy: true, roundIndex: 1 },
  ];
  const sustains = [
    { key: 'sA', targetId: 'tA', pitch: 60, role: 'left', onsetBeat: 2, endBeat: 6 },
    { key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 },
    { key: 'sD', targetId: 'tD', pitch: 67, role: 'right', onsetBeat: 11, endBeat: 13 },
  ];
  const trails = [
    { key: 'sA', targetId: 'tA', pitch: 60, role: 'left', onsetBeat: 2, endBeat: 6, endedAt: 1000 },
    // 同音但身份不同的记录（不应命中 B）
    { key: 'sX', targetId: 'tX', pitch: 60, role: 'left', onsetBeat: 7, endBeat: 8, endedAt: 1000 },
  ];
  const v = viewOf({ currentBeat: 5, occurrences, sustains, trails, nowMs: 1300 });
  const bb = {};
  for (const b of v.blocks) bb[b.id] = b;
  assert.equal(v.sustainBeams.length, 3);
  const beam60 = v.sustainBeams.find(x => x.key === 'sA');
  approx(beam60.x, v.keyboard.keysByPitch[60].centerX);
  assert.equal(beam60.top, v.judgementY);
  assert.equal(beam60.bottom, v.keyboardY);
  assert.equal(bb.tA.sustain, true);
  assert.equal(bb.tB.sustain, false);
  assert.equal(bb.tC.sustain, true);
  assert.equal(bb.tD.sustain, true); // 视觉 id 副本按 base id 匹配
  assert.equal(bb.tD.sustainKey, 'sD');
  // 仍有权威 sustain 时以 sustain 为准；同音下一目标 tB 不会被余光点亮
  assert.equal(bb.tA.trailAlpha, 0);
  assert.equal(bb.tB.trailAlpha, 0);
  assert.equal(v.trailBeams.length, 2);
  const trailA = v.trailBeams.find(x => x.key === 'sA');
  assert.ok(trailA);

  // 松开 sA 后：余光只跟随 tA（alpha=1-300/520），tB 不亮
  const expectAlpha = 1 - 300 / 520;
  const released = viewOf({
    currentBeat: 5, occurrences,
    sustains: [sustains[1], sustains[2]], trails, nowMs: 1300,
  });
  const rb = {};
  for (const b of released.blocks) rb[b.id] = b;
  assert.equal(rb.tA.sustain, false);
  approx(rb.tA.trailAlpha, expectAlpha);
  assert.equal(rb.tB.trailAlpha, 0);
  assert.equal(rb.tB.sustain, false);
  assert.equal(rb.tA.sustainKey, '');
  assert.equal(rb.tA.trailKey, 'sA');
  // 身份不同的 sX 不点亮 tB
  assert.equal(rb.tB.trailKey, '');
  approx(trailA.alpha, expectAlpha);

  // 超过 520ms 的余光不再绘制
  const expired = viewOf({ currentBeat: 5, occurrences, sustains: [], trails, nowMs: 1520 });
  assert.equal(expired.trailBeams.length, 0);
  assert.equal(expired.blocks.find(b => b.id === 'tA').trailAlpha, 0);
  assert.equal(expired.blocks.find(b => b.id === 'tB').trailAlpha, 0);

  // 反馈关闭：忽略 sustains/trails，不产生任何光束/余光
  const off = viewOf({ currentBeat: 5, occurrences, sustains, trails, nowMs: 1300, feedbackOn: false });
  assert.equal(off.sustainBeams.length, 0);
  assert.equal(off.trailBeams.length, 0);
  for (const b of off.blocks) {
    assert.equal(b.sustain, false);
    assert.equal(b.trailAlpha, 0);
  }
});

test('视觉拍位插值：仅播放且样本有效；循环内回绕；>400ms 未更新回落不快进', () => {
  const base = { playing: 1, beat: 2.5, bpm: 120, t: 1000, loop: 0, loopStart: 0, loopEnd: 0 };
  let r = V.vmDisplayBeat(base, 1300);
  assert.equal(r.interpolated, true);
  approx(r.beat, 3.1);
  assert.equal(r.wrapped, false);
  assert.equal(r.stale, false);

  // 停播：不插值
  r = V.vmDisplayBeat(Object.assign({}, base, { playing: 0 }), 5000);
  assert.equal(r.interpolated, false);
  assert.equal(r.beat, 2.5);

  // 循环回绕
  const lp = Object.assign({}, base, { beat: 7.5, loop: 1, loopStart: 4, loopEnd: 8 });
  r = V.vmDisplayBeat(lp, 1300);
  assert.equal(r.wrapped, true);
  approx(r.beat, 4.1);

  // 循环前不提前回绕
  r = V.vmDisplayBeat(Object.assign({}, base, { beat: 3.9, loop: 1, loopStart: 4, loopEnd: 8 }), 1300);
  assert.equal(r.wrapped, false);
  approx(r.beat, 4.5);

  // 过期样本：回落 snap.beat、不快进
  r = V.vmDisplayBeat(Object.assign({}, base, { beat: 7.5, loop: 1, loopStart: 4, loopEnd: 8 }), 1401);
  assert.equal(r.stale, true);
  assert.equal(r.interpolated, false);
  assert.equal(r.beat, 7.5);

  // 时钟倒退/坏数据
  r = V.vmDisplayBeat(base, 900);
  assert.equal(r.interpolated, false);
  assert.equal(r.beat, 2.5);
  r = V.vmDisplayBeat(Object.assign({}, base, { bpm: 0 }), 1200);
  assert.equal(r.interpolated, false);
  assert.equal(V.vmDisplayBeat(null, 1200).beat, 0);
});

test('逐键反馈计时：620ms 清晰 + 320ms 淡出；340ms 扩散环；同键覆盖；过期不显示', () => {
  const onsets = [
    { seq: 1, pitch: 60, kind: 'hit', accent: false, targetKey: 't1', t: 1000 },
    { seq: 2, pitch: 64, kind: 'early', accent: true, targetKey: 't2', t: 1000 },
    { seq: 3, pitch: 67, kind: 'late', accent: true, targetKey: 't3', t: 1000 },
  ];
  let fb = V.vmComputeFeedback(onsets, [], 1000);
  assert.equal(fb.symbols.length, 3);
  assert.deepEqual(fb.symbols.map(s => s.pitch), [60, 64, 67]);
  assert.deepEqual(fb.symbols.map(s => s.kind), ['hit', 'early', 'late']);
  for (const s of fb.symbols) {
    assert.equal(s.opacity, 1);
    assert.equal(s.phase, 'clear');
    assert.ok(s.flash > 0);
  }
  const hit = fb.symbols[0];
  assert.ok(hit.ring);
  approx(hit.ring.radius, 5);
  approx(hit.ring.alpha, 1);
  assert.equal(fb.symbols[1].ring, null);
  assert.equal(fb.symbols[2].ring, null);

  // age=50：环在扩散
  fb = V.vmComputeFeedback(onsets, [], 1050);
  approx(fb.symbols[0].ring.radius, 5 + 13 * (50 / 340));
  approx(fb.symbols[0].ring.alpha, 1 - 50 / 340);

  // age=700：清晰期已过，进入 320ms 淡出；环和短闪结束
  fb = V.vmComputeFeedback(onsets, [], 1700);
  for (const s of fb.symbols) {
    assert.equal(s.phase, 'fade');
    approx(s.opacity, 1 - (700 - 620) / 320);
    assert.equal(s.ring, null);
    assert.equal(s.flash, 0);
  }
  // age=939 仍有一点；940 起消失
  fb = V.vmComputeFeedback(onsets, [], 1939);
  approx(fb.symbols[0].opacity, 1 - (939 - 620) / 320);
  fb = V.vmComputeFeedback(onsets, [], 1940);
  assert.equal(fb.symbols.length, 0);

  // 非命中且非 accent 的早晚提示没有短闪
  fb = V.vmComputeFeedback([{ seq: 4, pitch: 60, kind: 'early', accent: false, t: 1000 }], [], 1050);
  assert.ok(fb.symbols[0].flash === 0);
  // 非 hit 即使 accent 也不产生扩散环
  assert.equal(fb.symbols[0].ring, null);

  // 同键覆盖：较新的 t / seq 胜出
  fb = V.vmComputeFeedback([
    { seq: 1, pitch: 60, kind: 'hit', t: 1000 },
    { seq: 2, pitch: 60, kind: 'late', accent: true, t: 1050 },
  ], [], 1080);
  assert.equal(fb.symbols.length, 1);
  assert.equal(fb.symbols[0].kind, 'late');
  assert.equal(fb.symbols[0].seq, 2);
  approx(fb.symbols[0].age, 30);
  // 同 t 时 seq 大者胜
  fb = V.vmComputeFeedback([
    { seq: 5, pitch: 60, kind: 'early', t: 1000 },
    { seq: 6, pitch: 60, kind: 'hit', t: 1000 },
  ], [], 1000);
  assert.equal(fb.symbols[0].kind, 'hit');
  // 非法 kind 忽略
  fb = V.vmComputeFeedback([{ seq: 1, pitch: 60, kind: 'none', t: 1000 }], [], 1000);
  assert.equal(fb.symbols.length, 0);

  // 余光计时
  const trails = [{ key: 's1', targetId: 't1', pitch: 60, role: 'left', onsetBeat: 2, endBeat: 4, endedAt: 2000 }];
  let tr = V.vmComputeFeedback([], trails, 2260);
  assert.equal(tr.trails.length, 1);
  approx(tr.trails[0].alpha, 1 - 260 / 520);
  tr = V.vmComputeFeedback([], trails, 2520);
  assert.equal(tr.trails.length, 0);
});

test('键盘几何缓存：同尺寸复用，尺寸变化/清除缓存后重建', () => {
  V.clearCaches();
  const a = viewOf({ currentBeat: 4 });
  const b = viewOf({ currentBeat: 5 });
  assert.equal(a.keyboard, b.keyboard, '同尺寸键盘几何应复用缓存');
  const c = viewOf({ currentBeat: 5, width: 760, height: 520 - TOP });
  assert.notEqual(c.keyboard, a.keyboard);
  V.clearCaches();
  const d = viewOf({ currentBeat: 4 });
  assert.notEqual(d.keyboard, a.keyboard);
});

test('容错：数组/对象两种 occurrence、坏项跳过、空输入', () => {
  const v = viewOf({
    currentBeat: 4,
    occurrences: [
      ['t1', 't1', 60, 5, 6, 'left', 90, 0, 0, 5, 6],
      ['t2@r1', 't2@r1', 64, 5.5, 6.5, 'right', 80, true, 1, 1.5, 2.5],
      null,
      { id: 'bad', pitch: 'x', onsetBeat: 5, endBeat: 6 },
      { id: 'zero', pitch: 67, onsetBeat: 5, endBeat: 5 },
      { id: 'badpitch', pitch: 200, onsetBeat: 5, endBeat: 6 },
    ],
  });
  assert.equal(v.blocks.length, 2);
  const ids = v.blocks.map(b => b.id);
  assert.deepEqual(ids, ['t1', 't2@r1']);
  const copy = v.blocks.find(b => b.visualId === 't2@r1');
  assert.equal(copy.isPreviewCopy, true);
  assert.equal(copy.roundIndex, 1);
  assert.equal(copy.role, 'right');
  // 空输入也不崩
  const empty = V.buildPracticeView({});
  assert.equal(empty.blocks.length, 0);
  assert.equal(empty.keyboard.totalWhites, 29);
});

test('持续重合/余光匹配容差：三连音拍位（occurrence round 5 位 vs sustain/trail 未取整）≤1e-4 命中同一 occurrence，不串下一同音；其它条件不放宽', () => {
  const occurrences = [
    { id: 'tri', role: 'left', pitch: 60, onsetBeat: 0.33333, endBeat: 1.0 },
    { id: 'nxt', role: 'left', pitch: 60, onsetBeat: 1.33333, endBeat: 1.66667 },
  ];
  // sustain 带未取整 1/3 与 1.00001（与 occurrence 差约 3.3e-6 / 1e-5）
  const sustains = [{ key: 's-tri', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 1 / 3, endBeat: 1.00001 }];
  const v = viewOf({ currentBeat: 0.5, occurrences, sustains, livePitches: [60] });
  const tri = v.blocks.find(b => b.id === 'tri');
  const nxt = v.blocks.find(b => b.id === 'nxt');
  assert.ok(tri && nxt);
  assert.equal(tri.sustain, true);
  assert.equal(tri.sustainKey, 's-tri');
  assert.equal(nxt.sustain, false, '下一同音不得被当前 sustain 点亮');
  assert.equal(nxt.sustainKey, '');
  assert.equal(v.sustainBeams.length, 1);

  // 同容差用于余光：未取整 trail 仍点亮同一 occurrence，不串 nxt
  const trails = [{ key: 's-tri', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 1 / 3, endBeat: 1.00001, endedAt: 1000 }];
  const v2 = viewOf({ currentBeat: 0.5, occurrences, trails, nowMs: 1300 });
  const tri2 = v2.blocks.find(b => b.id === 'tri');
  const nxt2 = v2.blocks.find(b => b.id === 'nxt');
  assert.equal(tri2.sustain, false);
  approx(tri2.trailAlpha, 1 - 300 / 520);
  assert.equal(tri2.trailKey, 's-tri');
  assert.equal(nxt2.trailAlpha, 0);
  assert.equal(v2.trailBeams.length, 1);

  // 起止拍差超过 1e-4 不匹配（不放宽容差）：光束仍在，但块不高亮
  const farOnset = viewOf({
    currentBeat: 0.5, occurrences,
    sustains: [{ key: 's-far-o', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 0.33333 + 2e-4, endBeat: 1.0 }],
    livePitches: [60],
  });
  assert.equal(farOnset.blocks.find(b => b.id === 'tri').sustain, false);
  assert.equal(farOnset.sustainBeams.length, 1, '光束按按键音高绘制，不因匹配置信而消失');
  const farEnd = viewOf({
    currentBeat: 0.5, occurrences,
    sustains: [{ key: 's-far-e', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 1 / 3, endBeat: 1.0 + 2e-4 }],
    livePitches: [60],
  });
  assert.equal(farEnd.blocks.find(b => b.id === 'tri').sustain, false);
  // 刚好在容差边界内（0.9e-4）仍匹配
  const within = viewOf({
    currentBeat: 0.5, occurrences,
    sustains: [{ key: 's-in', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 0.33333 + 0.9e-4, endBeat: 1.0 - 0.9e-4 }],
    livePitches: [60],
  });
  assert.equal(within.blocks.find(b => b.id === 'tri').sustain, true);

  // 其它条件不放宽：不同 pitch / 不同 targetId 不匹配
  const wrongPitch = viewOf({
    currentBeat: 0.5, occurrences,
    sustains: [{ key: 's-p', targetId: 'tri', pitch: 62, role: 'left', onsetBeat: 1 / 3, endBeat: 1.00001 }],
  });
  assert.equal(wrongPitch.blocks.find(b => b.id === 'tri').sustain, false);
  const wrongId = viewOf({
    currentBeat: 0.5, occurrences,
    sustains: [{ key: 's-id', targetId: 'other', pitch: 60, role: 'left', onsetBeat: 1 / 3, endBeat: 1.00001 }],
  });
  assert.equal(wrongId.blocks.find(b => b.id === 'tri').sustain, false);
  assert.equal(wrongId.blocks.find(b => b.id === 'nxt').sustain, false);
});
