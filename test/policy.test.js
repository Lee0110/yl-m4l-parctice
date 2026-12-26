'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/core/policy.js');

const TARGETS = [
  { id: 'l1', role: 'left' }, { id: 'r1', role: 'right' },
  { id: 'u1', role: 'unsplit' }, { id: 'u2', role: 'unsplit' },
];

test('默认设置符合 PRD 5.1.5', () => {
  const s = P.normalizeSettings({});
  assert.equal(s.handMode, 'both');
  assert.equal(s.demoOn, false);
  assert.equal(s.accompanyOn, false);
  assert.equal(s.previewBeats, 8);
  assert.equal(s.lowKey, 36);
  assert.equal(s.feedbackOn, true);
  assert.equal(s.hitMs, 40);
  assert.equal(s.earlyLateMs, 150);
  assert.equal(s.calibrationMs, 0);
});

test('示范/手部/伴弹组合穷举符合 5.5.2 表', () => {
  const modes = ['both', 'leftOnly', 'rightOnly'];
  for (const handMode of modes) {
    for (const demoOn of [false, true]) {
      for (const accompanyOn of [false, true]) {
        const raw = { handMode, demoOn, accompanyOn };
        const norm = P.normalizeSettings(raw);
        const pol = P.computePolicy(raw);
        if (handMode === 'both') {
          assert.deepEqual(pol.visibleRoles, ['left', 'right', 'unsplit']);
          assert.equal(norm.accompanyOn, false);
          assert.equal(pol.effectiveAccompany, false);
          assert.deepEqual(pol.autoRoles, demoOn ? ['left', 'right', 'unsplit'] : []);
        } else if (handMode === 'leftOnly') {
          assert.deepEqual(pol.visibleRoles, ['left']);
          assert.deepEqual(pol.hiddenRoles, ['right', 'unsplit']);
          assert.equal(pol.effectiveAccompany, accompanyOn);
          const expectedAuto = [];
          if (demoOn) expectedAuto.push('left');
          if (accompanyOn) expectedAuto.push('right');
          assert.deepEqual(pol.autoRoles, expectedAuto);
          assert.equal(P.hiddenUnsplitCount(pol, TARGETS), 2);
        } else {
          assert.deepEqual(pol.visibleRoles, ['right']);
          assert.deepEqual(pol.hiddenRoles, ['left', 'unsplit']);
          assert.equal(pol.effectiveAccompany, accompanyOn);
          const expectedAuto = [];
          if (demoOn) expectedAuto.push('right');
          if (accompanyOn) expectedAuto.push('left');
          assert.deepEqual(pol.autoRoles, expectedAuto);
          assert.equal(P.hiddenUnsplitCount(pol, TARGETS), 2);
        }
      }
    }
  }
});

test('切回双手模式自动关闭伴弹；单手模式保持用户设置', () => {
  const s1 = P.normalizeSettings({ handMode: 'leftOnly', accompanyOn: true });
  assert.equal(s1.accompanyOn, true);
  const s2 = P.normalizeSettings(Object.assign({}, s1, { handMode: 'both' }));
  assert.equal(s2.accompanyOn, false);
  const s3 = P.normalizeSettings({ handMode: 'rightOnly', accompanyOn: true, demoOn: true });
  assert.deepEqual(P.computePolicy(s3).autoRoles, ['right', 'left']);
});

test('默认值/边界归一', () => {
  assert.equal(P.normalizeSettings({ previewBeats: 5 }).previewBeats, 8);
  assert.equal(P.normalizeSettings({ previewBeats: 4 }).previewBeats, 4);
  assert.equal(P.normalizeSettings({ lowKey: 48 }).lowKey, 36);
  assert.equal(P.normalizeSettings({ calibrationMs: 999 }).calibrationMs, 200);
  assert.equal(P.normalizeSettings({ calibrationMs: -999 }).calibrationMs, -200);
  assert.equal(P.normalizeSettings({ handMode: 'weird' }).handMode, 'both');
  assert.equal(P.roleLabel('left'), '左手谱');
  assert.equal(P.roleLabel('right'), '右手谱');
  assert.equal(P.roleLabel('unsplit'), '未分手谱');
  assert.equal(P.roleLabel('none'), '不参与');
});

test('可见/自动演奏查询与未分手隐藏计数', () => {
  const pol = P.computePolicy({ handMode: 'leftOnly', demoOn: false, accompanyOn: true });
  assert.equal(P.roleVisible(pol, 'left'), true);
  assert.equal(P.roleVisible(pol, 'right'), false);
  assert.equal(P.roleAutoPlayed(pol, 'right'), true);
  assert.equal(P.roleAutoPlayed(pol, 'left'), false);
  assert.equal(P.hiddenUnsplitCount(pol, TARGETS), 2);
  const both = P.computePolicy({ handMode: 'both' });
  assert.equal(P.hiddenUnsplitCount(both, TARGETS), 0);
});

test('PRD2 设置扩展：显示模式与诊断默认值和归一', () => {
  assert.equal(P.DISPLAY_HANDS, 'hands');
  assert.equal(P.DISPLAY_NOTES, 'notes');
  assert.equal(P.DEFAULT_SETTINGS.displayMode, 'hands');
  assert.equal(P.DEFAULT_SETTINGS.showDiagnostics, false);
  const s = P.normalizeSettings({});
  assert.equal(s.displayMode, 'hands');
  assert.equal(s.showDiagnostics, false);
  assert.equal(P.normalizeSettings({ displayMode: 'notes' }).displayMode, 'notes');
  assert.equal(P.normalizeSettings({ displayMode: 'hands' }).displayMode, 'hands');
  assert.equal(P.normalizeSettings({ displayMode: 'weird' }).displayMode, 'hands');
  assert.equal(P.normalizeSettings({ displayMode: 123 }).displayMode, 'hands');
  assert.equal(P.normalizeSettings({ displayMode: undefined }).displayMode, 'hands');
  assert.equal(P.normalizeSettings({ showDiagnostics: true }).showDiagnostics, true);
  assert.equal(P.normalizeSettings({ showDiagnostics: 1 }).showDiagnostics, true);
  assert.equal(P.normalizeSettings({ showDiagnostics: undefined }).showDiagnostics, false);
  assert.equal(P.normalizeDisplayMode('notes'), 'notes');
  assert.equal(P.normalizeDisplayMode('hands'), 'hands');
  assert.equal(P.normalizeDisplayMode('other'), 'hands');
});

test('PRD2 设置校验：命中窗口不得大于早晚窗口', () => {
  let s = P.normalizeSettings({ hitMs: 200, earlyLateMs: 100 });
  assert.equal(s.earlyLateMs, 100);
  assert.equal(s.hitMs, 100);
  s = P.normalizeSettings({ hitMs: 100, earlyLateMs: 100 });
  assert.equal(s.hitMs, 100);
  assert.equal(s.earlyLateMs, 100);
  s = P.normalizeSettings({ hitMs: 40, earlyLateMs: 150 });
  assert.equal(s.hitMs, 40);
  assert.equal(s.earlyLateMs, 150);
  // 先各自夹到合法范围，再收紧命中窗口，不放宽用户设定的早晚窗口
  s = P.normalizeSettings({ hitMs: 9999, earlyLateMs: 50 });
  assert.equal(s.hitMs, 50);
  assert.equal(s.earlyLateMs, 50);
  s = P.normalizeSettings({ hitMs: 50, earlyLateMs: 9999 });
  assert.equal(s.hitMs, 50);
  assert.equal(s.earlyLateMs, 5000);
  s = P.normalizeSettings({ hitMs: -5, earlyLateMs: 150 });
  assert.equal(s.hitMs, 0);
  s = P.normalizeSettings({ hitMs: 40, earlyLateMs: 20 });
  assert.equal(s.earlyLateMs, 20);
  assert.equal(s.hitMs, 20);
  s = P.normalizeSettings({ earlyLateMs: 0, hitMs: 40 });
  assert.equal(s.earlyLateMs, 0);
  assert.equal(s.hitMs, 0);
  // 缺省 / 非法值回退默认后仍满足约束
  s = P.normalizeSettings({ hitMs: 'abc', earlyLateMs: 'abc' });
  assert.equal(s.hitMs, 40);
  assert.equal(s.earlyLateMs, 150);
  s = P.normalizeSettings({ hitMs: 80, earlyLateMs: undefined });
  assert.equal(s.hitMs, 80);
  assert.equal(s.earlyLateMs, 150);
});

test('PRD2 设置校验：校准 ±200，预览 4/8/16', () => {
  assert.equal(P.normalizeSettings({ calibrationMs: 200 }).calibrationMs, 200);
  assert.equal(P.normalizeSettings({ calibrationMs: 201 }).calibrationMs, 200);
  assert.equal(P.normalizeSettings({ calibrationMs: -200 }).calibrationMs, -200);
  assert.equal(P.normalizeSettings({ calibrationMs: -201 }).calibrationMs, -200);
  assert.equal(P.normalizeSettings({ calibrationMs: 'x' }).calibrationMs, 0);
  for (const ok of [4, 8, 16]) {
    assert.equal(P.normalizeSettings({ previewBeats: ok }).previewBeats, ok);
  }
  for (const bad of [1, 2, 6, 12, 32, '8', null, undefined, -4]) {
    assert.equal(P.normalizeSettings({ previewBeats: bad }).previewBeats, 8);
  }
});

test('新增设置不改变现有手部/示范/伴弹策略语义', () => {
  const pol = P.computePolicy({
    displayMode: 'notes', showDiagnostics: true,
    handMode: 'leftOnly', demoOn: true, accompanyOn: true,
  });
  assert.equal(pol.settings.displayMode, 'notes');
  assert.equal(pol.settings.showDiagnostics, true);
  assert.deepEqual(pol.visibleRoles, ['left']);
  assert.deepEqual(pol.autoRoles, ['left', 'right']);
  assert.equal(pol.effectiveAccompany, true);
  const both = P.computePolicy({ displayMode: 'notes', handMode: 'both', demoOn: true, accompanyOn: true });
  assert.equal(both.accompanyOn, false);
  assert.deepEqual(both.autoRoles, ['left', 'right', 'unsplit']);
  assert.deepEqual(both.visibleRoles, ['left', 'right', 'unsplit']);
});
