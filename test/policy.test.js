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
