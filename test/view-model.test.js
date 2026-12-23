'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/core/view-model.js');

test('49 键 C2–C6 几何：29 白键 + 20 黑键，覆盖 36–84 全部音高', () => {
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
  assert.equal(kb.keysByPitch[84].black, false);
  assert.equal(kb.keysByPitch[84].x, kb.unit * 28);
  assert.equal(kb.keysByPitch[48].name, 'C3');
  assert.equal(kb.keysByPitch[72].name, 'C5');
  // 黑键位于相邻白键交界处，总宽为白键 0.62
  assert.ok(Math.abs(kb.keysByPitch[37].x + kb.keysByPitch[37].w / 2 - kb.unit) < 1e-9);
  assert.ok(kb.keysByPitch[37].h < kb.keysByPitch[36].h);
  // C# D# 之后是 F（没有 E#）
  assert.equal(kb.keysByPitch[41].name, 'F2');
  assert.equal(kb.keysByPitch[42].black, true);
});

test('音名与角色标识：L / R / 未分手无标识', () => {
  assert.equal(V.noteName(60), 'C4');
  assert.equal(V.noteName(35), 'B1');
  assert.equal(V.noteName(85), 'C#6');
  assert.equal(V.roleGlyph('left'), 'L');
  assert.equal(V.roleGlyph('right'), 'R');
  assert.equal(V.roleGlyph('unsplit'), '');
  assert.equal(V.isBlackKey(61), true);
  assert.equal(V.isBlackKey(60), false);
});

test('瀑布几何：下沿=起音、上沿=结束时值；长音跨判定线只画剩余部分；已结束/未入窗不画', () => {
  const view = V.buildPracticeView({
    x: 0, y: 0, width: 1000, height: 600,
    currentBeat: 4, previewBeats: 8,
    targets: [
      { id: 'future', role: 'left', pitch: 60, velocity: 90, onsetBeat: 6, endBeat: 8 },
      { id: 'activeLong', role: 'right', pitch: 64, velocity: 90, onsetBeat: 2, endBeat: 10 },
      { id: 'ended', role: 'left', pitch: 67, velocity: 90, onsetBeat: 0, endBeat: 2 },
      { id: 'beyond', role: 'left', pitch: 69, velocity: 90, onsetBeat: 13, endBeat: 14 },
    ],
    livePitches: [64],
    loop: { enabled: false },
  });
  assert.equal(view.keyboardHeight, Math.round(600 * 0.24));
  assert.equal(view.judgementY, 600 - view.keyboardHeight);
  assert.equal(view.waterfall.height, view.judgementY);
  assert.equal(view.waterfall.pixelsPerBeat, view.judgementY / 8);

  const future = view.blocks.find(b => b.id === 'future');
  assert.ok(future);
  const ppb = view.waterfall.pixelsPerBeat;
  assert.ok(Math.abs(future.y + future.h - (view.judgementY - 2 * ppb)) < 1e-6); // 下沿在 onset 6
  assert.ok(Math.abs(future.y - (view.judgementY - 4 * ppb)) < 1e-6);         // 上沿在 end 8
  assert.equal(future.clippedBottom, false);
  assert.equal(future.clippedTop, false);
  assert.equal(future.glyph, 'L');

  const active = view.blocks.find(b => b.id === 'activeLong');
  assert.ok(active);
  assert.equal(active.clippedBottom, true); // 下沿已越过判定线
  assert.ok(Math.abs(active.y - (view.judgementY - 6 * ppb)) < 1e-6); // 上沿 end 10
  assert.ok(Math.abs(active.y + active.h - view.judgementY) < 1e-6); // 只画到判定线
  assert.equal(active.glyph, 'R');

  assert.equal(view.blocks.find(b => b.id === 'ended'), undefined);
  assert.equal(view.blocks.find(b => b.id === 'beyond'), undefined);

  // 键盘状态：64 实按 + 右键目标描边；60 左键目标；重合时两者都能看到
  const key64 = view.keyboard.keysByPitch[64];
  assert.equal(key64.live, true);
  assert.deepEqual(key64.targetRoles, ['right']);
  const key60 = view.keyboard.keysByPitch[60];
  assert.equal(key60.live, false);
  assert.deepEqual(key60.targetRoles, ['left']);
});

test('预览拍数只改可见窗口与像素/拍，不改变坐标规则', () => {
  const target = { id: 'n', role: 'left', pitch: 60, velocity: 90, onsetBeat: 6, endBeat: 8 };
  const v4 = V.buildPracticeView({ width: 800, height: 500, currentBeat: 4, previewBeats: 4, targets: [target] });
  const v16 = V.buildPracticeView({ width: 800, height: 500, currentBeat: 4, previewBeats: 16, targets: [target] });
  assert.ok(v4.waterfall.pixelsPerBeat > v16.waterfall.pixelsPerBeat * 3);
  assert.ok(v4.blocks.length === 1 && v16.blocks.length === 1);
  // 起音位于 future 的远端：16 拍预览可见，4 拍时 onset=8 恰好等于窗口右缘之外（这里 onset6仍可见）
  const far = { id: 'far', role: 'left', pitch: 60, velocity: 90, onsetBeat: 12, endBeat: 13 };
  assert.equal(V.buildPracticeView({ width: 800, height: 500, currentBeat: 4, previewBeats: 4, targets: [far] }).blocks.length, 0);
  assert.equal(V.buildPracticeView({ width: 800, height: 500, currentBeat: 4, previewBeats: 16, targets: [far] }).blocks.length, 1);
});

test('循环预览：播放头在 loop 内时短循环展开多轮、跨右边界裁断、标记折返线；副本仅为视觉', () => {
  const targets = [
    { id: 'A', role: 'left', pitch: 60, velocity: 80, onsetBeat: 5, endBeat: 6 },
    { id: 'B', role: 'right', pitch: 64, velocity: 80, onsetBeat: 7, endBeat: 9 }, // 跨 loopEnd=8
    { id: 'C', role: 'left', pitch: 67, velocity: 80, onsetBeat: 2, endBeat: 3 }, // loop 外
  ];
  const view = V.buildPracticeView({
    width: 1000, height: 600, currentBeat: 4.5, previewBeats: 8, targets,
    loop: { enabled: true, start: 4, end: 8 },
  });
  assert.equal(view.loopActive, true);
  assert.ok(view.loopInfo);
  assert.equal(view.loopInfo.length, 4);
  // 折返线在 beat 8 与 12
  assert.deepEqual(view.loopMarkers.map(m => [m.beat, m.nextBeat]), [[8, 4], [12, 8]]);
  const byVisual = {};
  for (const b of view.blocks) byVisual[b.visualId] = b;
  assert.ok(byVisual['A'] && byVisual['A'].isPreviewCopy === false);
  assert.ok(byVisual['A@r1'] && byVisual['A@r1'].isPreviewCopy === true);
  assert.equal(byVisual['A@r1'].onsetBeat, 9);
  assert.ok(byVisual['B']);
  assert.equal(byVisual['B'].endBeat, 8); // 跨右边界裁断到 8
  assert.ok(byVisual['B@r1']);
  assert.equal(byVisual['B@r1'].onsetBeat, 11);
  assert.equal(byVisual['B@r1'].endBeat, 12); // 下一轮同样裁断到下一折返点
  assert.equal(byVisual['A@r2'], undefined); // onset 13 在预览窗外
  assert.equal(byVisual['C'], undefined);    // loop 外目标不显示
  // 所有块都在瀑布区内且位于判定线上方
  for (const b of view.blocks) {
    assert.ok(b.y >= view.waterfall.top - 1e-6);
    assert.ok(b.y + b.h <= view.judgementY + 1e-6);
    assert.ok(b.h > 0);
  }
  // C 不在可见窗口，不应进入目标键描边
  assert.deepEqual(view.keyboard.keysByPitch[67].targetRoles, []);
});

test('循环关闭或播放头不在循环内：不展开副本、无折返线', () => {
  const targets = [{ id: 'A', role: 'left', pitch: 60, velocity: 80, onsetBeat: 5, endBeat: 6 }];
  const off = V.buildPracticeView({ width: 800, height: 500, currentBeat: 4.5, previewBeats: 8, targets, loop: { enabled: false, start: 4, end: 8 } });
  assert.equal(off.loopActive, false);
  assert.deepEqual(off.loopMarkers, []);
  assert.equal(off.blocks.length, 1);
  const outside = V.buildPracticeView({ width: 800, height: 500, currentBeat: 2, previewBeats: 8, targets: [{ id: 'X', role: 'left', pitch: 60, velocity: 80, onsetBeat: 10, endBeat: 11 }], loop: { enabled: true, start: 4, end: 8 } });
  assert.equal(outside.loopActive, false);
  assert.deepEqual(outside.loopMarkers, []);
});

test('超出 C2–C6 的目标不画音块，给上下边缘方向与音名提示', () => {
  const view = V.buildPracticeView({
    width: 800, height: 500, currentBeat: 0, previewBeats: 8,
    targets: [
      { id: 'low', role: 'left', pitch: 35, velocity: 80, onsetBeat: 1, endBeat: 2 },
      { id: 'high', role: 'right', pitch: 85, velocity: 80, onsetBeat: 1, endBeat: 2 },
      { id: 'high2', role: 'right', pitch: 85, velocity: 80, onsetBeat: 3, endBeat: 4 },
    ],
    loop: { enabled: false },
  });
  assert.equal(view.blocks.length, 0);
  assert.equal(view.outOfRangeBelow.length, 1);
  assert.equal(view.outOfRangeBelow[0].name, 'B1');
  assert.equal(view.outOfRangeAbove.length, 1);
  assert.equal(view.outOfRangeAbove[0].name, 'C#6');
  assert.equal(view.outOfRangeAbove[0].pitch, 85);
});

test('边界拍位：下沿正好到判定线时仍可见；onset 恰在预览窗远端不显示', () => {
  const view = V.buildPracticeView({
    width: 800, height: 500, currentBeat: 4, previewBeats: 4,
    targets: [
      { id: 'now', role: 'left', pitch: 60, velocity: 80, onsetBeat: 4, endBeat: 5 },
      { id: 'edge', role: 'left', pitch: 62, velocity: 80, onsetBeat: 8, endBeat: 9 },
    ],
    loop: { enabled: false },
  });
  const now = view.blocks.find(b => b.id === 'now');
  assert.ok(now);
  assert.ok(Math.abs(now.y + now.h - view.judgementY) < 1e-6);
  assert.equal(now.clippedBottom, false);
  assert.equal(view.blocks.find(b => b.id === 'edge'), undefined);
});
