'use strict';

// 用假的 mgraphics/outlet 在 Node vm 中运行 build/ui.bundle.js，验证 M1 浮窗绘制逻辑不抛错、
// 按钮命中区域与点击发送的 cmd 消息正确。视觉像素仍需 Live/v8ui 实测。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const uiBundlePath = path.join(__dirname, '..', 'build', 'ui.bundle.js');

function loadUi(size) {
  const out = [];
  const g = {
    size: size || [1120, 780],
    autofill: 0,
    relative_coords: 0,
    _fs: 12,
    redraws: 0,
    texts: [],
    init() {},
    select_font_face() {},
    set_font_size(n) { this._fs = n; },
    text_measure(s) { return [String(s).length * this._fs * 0.62, this._fs]; },
    set_source_rgba() {},
    set_line_width() {},
    rectangle() {},
    fill() {},
    stroke() {},
    move_to(x, y) { this._x = x; this._y = y; },
    line_to() {},
    show_text(s) {
      this.texts.push(String(s));
      this.draws.push({ s: String(s), x: this._x, y: this._y, fs: this._fs });
    },
    redraw() { this.redraws++; },
    draws: [],
  };
  const context = {
    mgraphics: g,
    outlet: (index, ...args) => out.push([index, ...args]),
    Date, Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseFloat, parseInt,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(uiBundlePath, 'utf8'), context, { filename: 'ui.bundle.js' });
  return { context, g, out };
}

function baseSnap(overrides) {
  return Object.assign({
    t: 1000, beat: 1.25, bpm: 120, playing: 1, loop: 0, loopStart: 0, loopEnd: 4,
    previewBeats: 8, hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
    feedbackOn: 1, demoOn: 0, handMode: 'both', accompanyOn: 0,
    livePitches: [60], visibleTargets: 3, targets: 3, demoActive: 0,
    statusCode: 'ok', statusText: '', playingTrackName: 'Piano',
    targetList: [[60, 1, 2, 'left'], [64, 2, 3, 'right'], [67, 0, 4, 'unsplit']],
    tracks: [
      { key: '11', index: 0, name: 'Piano', role: 'none', isPlayingTrack: 1, clips: 0, midiClips: 0 },
      { key: '12', index: 1, name: 'LH', role: 'left', isPlayingTrack: 0, clips: 1, midiClips: 1 },
      { key: '13', index: 2, name: 'RH', role: 'right', isPlayingTrack: 0, clips: 1, midiClips: 1 },
      { key: '14', index: 3, name: 'UN', role: 'none', isPlayingTrack: 0, clips: 1, midiClips: 1 },
    ],
    lastKind: 'none', lastDeltaMs: null,
    tickAvg: 5, tickMin: 4, tickMax: 8, songUpdates: 20, songAvg: 10,
    snapshotLastMs: 1, snapshotCount: 5, error: '',
  }, overrides || {});
}

function feed(context, snap) {
  context.ylsnap(JSON.stringify(snap));
}

function findRegion(context, predicate) {
  return context.hitRegions.find(predicate);
}

function clickCenter(context, region) {
  context.onclick(region.x + region.w / 2, region.y + region.h / 2, 0, 0, 0, 0, 0, 0);
}

test('UI：无快照、正常快照与不同窗口尺寸下 paint 不抛错', () => {
  const { context, g } = loadUi();
  context.paint(); // snap == null
  assert.equal(g.redraws >= 0, true);
  feed(context, baseSnap());
  context.paint();
  assert.ok(context.hitRegions.length > 0);
  // 各种尺寸/状态重绘不抛错
  g.size = [760, 520]; context.onresize(760, 520); context.paint();
  g.size = [1400, 900]; context.paint();
  feed(context, baseSnap({
    statusCode: 'no_tracks', statusText: '还没有谱面轨：请在设置里指定角色。',
    targetList: [], targets: 0, visibleTargets: 0, tracks: [], livePitches: [],
  }));
  context.paint();
  // 循环/越界目标/暂停状态
  feed(context, baseSnap({
    playing: 0, loop: 1, loopStart: 0, loopEnd: 2, beat: 0.5,
    targetList: [[35, 1, 2, 'left'], [85, 1, 2, 'right'], [60, 0.2, 1.5, 'left']],
    livePitches: [60, 64],
  }));
  context.paint();
  assert.ok(g.texts.length > 0);
});

test('UI：点击示范/预览/反馈/panic 按钮发送正确 cmd 消息', () => {
  const { context, out } = loadUi();
  feed(context, baseSnap());
  context.paint();

  clickCenter(context, findRegion(context, r => r.action === 'set' && r.a === 'demoOn'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'demoOn', 1]);

  clickCenter(context, findRegion(context, r => r.action === 'preview' && r.a === 4));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'previewBeats', 4]);

  clickCenter(context, findRegion(context, r => r.action === 'set' && r.a === 'feedbackOn'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'feedbackOn', 0]);

  clickCenter(context, findRegion(context, r => r.action === 'panic'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'panic']);
});

test('UI：手部模式循环、伴弹按钮仅在单手模式可用、角色按钮循环且弹奏轨不可点', () => {
  const { context, out } = loadUi();
  feed(context, baseSnap({ handMode: 'both' }));
  context.paint();
  // 双手模式：没有伴弹按钮命中区
  assert.equal(findRegion(context, r => r.action === 'set' && r.a === 'accompanyOn' && r.b === 1), undefined);
  clickCenter(context, findRegion(context, r => r.action === 'cycleHand'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'handMode', 'leftOnly']);

  // 单手模式快照：伴弹可用
  feed(context, baseSnap({ handMode: 'leftOnly', accompanyOn: 0, demoOn: 0 }));
  context.paint();
  clickCenter(context, findRegion(context, r => r.action === 'set' && r.a === 'accompanyOn' && r.b === 1));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'accompanyOn', 1]);
  clickCenter(context, findRegion(context, r => r.action === 'cycleHand'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'set', 'handMode', 'rightOnly']);

  // 角色循环：LH 当前 left → 下一角色 right
  feed(context, baseSnap());
  context.paint();
  clickCenter(context, findRegion(context, r => r.action === 'roleCycle' && r.a === '12'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'role', '12', 'right']);
  // 未配置轨道 none → left
  clickCenter(context, findRegion(context, r => r.action === 'roleCycle' && r.a === '14'));
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'role', '14', 'left']);
  // 弹奏轨没有角色按钮
  assert.equal(findRegion(context, r => r.action === 'roleCycle' && r.a === '11'), undefined);
});

test('UI：诊断按钮切换诊断浮层，重绘后仍可点击；点击空白无命令', () => {
  const { context, out, g } = loadUi();
  feed(context, baseSnap());
  context.paint();
  assert.equal(context.diagOpen, false);
  clickCenter(context, findRegion(context, r => r.action === 'diag'));
  assert.equal(context.diagOpen, true);
  assert.ok(g.redraws >= 1);
  context.paint();
  // 诊断打开后文字包含诊断行
  assert.ok(g.texts.some(t => t.indexOf('LOM 拍位更新') >= 0 || t.indexOf('快照') >= 0 || t.indexOf('诊断') >= 0));
  const count = out.length;
  context.onclick(2, 2, 0, 0, 0, 0, 0, 0); // 空白处
  assert.equal(out.length, count);
  // 右键忽略
  const diag = findRegion(context, r => r.action === 'diag');
  context.onclick(diag.x + 2, diag.y + 2, 2, 0, 0, 0, 0, 0);
  assert.equal(out.length, count);
  clickCenter(context, diag);
  assert.equal(context.diagOpen, false);
});

test('UI：目标线程等待与循环开启时仍不抛错，循环折返标签出现', () => {
  const { context, g } = loadUi();
  feed(context, baseSnap({ loop: 1, loopStart: 0, loopEnd: 2, beat: 0.5, previewBeats: 8 }));
  context.paint();
  assert.ok(g.texts.some(t => t.indexOf('循环折返') >= 0));
  // 带越界目标的方向提示
  g.texts = [];
  feed(context, baseSnap({
    loop: 0, targetList: [[35, 1, 2, 'left'], [85, 1, 2, 'right']], visibleTargets: 2, targets: 2,
  }));
  context.paint();
  assert.ok(g.texts.some(t => t.indexOf('低于 C2') >= 0));
  assert.ok(g.texts.some(t => t.indexOf('高于 C6') >= 0));
});

test('PERF-03 UI：优先使用低频 ylchart 目标缓存；缺图时请求一次，收到后绘制', () => {
  const { context, g, out } = loadUi();
  context.ylchart(JSON.stringify({ gen: 1, targets: [[60, 1, 2, 'left'], [64, 2, 3, 'right']] }));
  const s1 = baseSnap({ chartGen: 1 });
  delete s1.targetList;
  feed(context, s1);
  assert.equal(out.length, 0); // 代次一致，不请求
  context.paint();
  assert.ok(g.texts.includes('L'));
  assert.ok(g.texts.includes('R'));
  // 新代次快照先到、ylchart 未到：发一次 chart 请求，不重复轰炸
  g.texts = [];
  const s2 = baseSnap({ chartGen: 2, visibleTargets: 1, targets: 1 });
  delete s2.targetList;
  feed(context, s2);
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'chart']);
  const requests = out.length;
  feed(context, s2);
  assert.equal(out.length, requests);
  context.paint(); // 仍能画旧缓存，不抛错
  // 新图到达后使用新目标
  context.ylchart(JSON.stringify({ gen: 2, targets: [[67, 2.5, 3, 'left']] }));
  g.texts = [];
  context.paint();
  assert.equal(context.chartGen, 2);
  assert.ok(g.texts.includes('L')); // 新目标音块已按角色绘制
});

test('CR-10 UI：16 轨在缩窄窗口下分页可访问全部允许轨道，弹奏轨不可选，长名称截断仍可点', () => {
  const { context, g, out } = loadUi([760, 520]);
  const tracks = [];
  for (let i = 0; i < 16; i++) {
    tracks.push({
      key: 'tk' + i, index: i,
      name: i === 0 ? '钢琴弹奏轨' : (i === 1 ? '这是一个非常长的左手谱面轨道名称'.repeat(10) : '轨道' + i),
      role: i === 2 ? 'left' : 'none',
      isPlayingTrack: i === 0 ? 1 : 0,
      clips: 0, midiClips: 0,
    });
  }
  feed(context, baseSnap({ tracks }));
  context.paint();
  const seen = new Set();
  let pages = 0;
  for (let guard = 0; guard < 40; guard++) {
    pages++;
    for (const r of context.hitRegions) {
      if (r.action === 'roleCycle') seen.add(r.a);
    }
    const next = context.hitRegions.find(r => r.action === 'roleNext');
    if (!next) break;
    clickCenter(context, next);
    context.paint();
  }
  assert.ok(pages > 1, '多轨应分页');
  for (let i = 1; i < 16; i++) assert.ok(seen.has('tk' + i), '缺少可访问轨道 tk' + i);
  assert.equal(seen.has('tk0'), false, '弹奏轨不得出现角色按钮');
  // 长名称被截断仍渲染出按钮
  assert.ok(g.texts.some(t => t.indexOf('…') >= 0));
  // 点击某条非弹奏轨仍发送 role 命令
  const s = baseSnap({ tracks: tracks.slice(0, 4) });
  feed(context, s);
  context.paint();
  const target = context.hitRegions.find(r => r.action === 'roleCycle' && r.a === 'tk2');
  assert.ok(target);
  clickCenter(context, target);
  assert.deepEqual(out[out.length - 1], [0, 'cmd', 'role', 'tk2', 'right']);
});

test('实际渲染回归：标题栏「预览/目标」元信息不覆盖循环/播放状态 chip', () => {
  const { context, g } = loadUi();
  feed(context, baseSnap({ playing: 0, loop: 0 }));
  context.paint();
  const width = (d) => d.s.length * d.fs * 0.62;
  const meta = g.draws.find(d => d.s.indexOf('预览 8 拍') === 0);
  const loopChip = g.draws.find(d => d.s === '循环 关');
  const stoppedChip = g.draws.find(d => d.s === '已停止');
  assert.ok(meta && loopChip && stoppedChip);
  const chipWidth = (label) => Math.max(86, label.length * 14 * 0.62 + 24);
  const loopLeft = loopChip.x + width(loopChip) / 2 - chipWidth(loopChip.s) / 2;
  const stopLeft = stoppedChip.x + width(stoppedChip) / 2 - chipWidth(stoppedChip.s) / 2;
  assert.ok(meta.x + width(meta) <= loopLeft - 13.5,
    'meta right ' + (meta.x + width(meta)) + ' must end before loop chip left ' + loopLeft);
  assert.ok(loopLeft + chipWidth(loopChip.s) <= stopLeft - 7.5,
    'loop chip right must leave gap before playing chip left');
});
